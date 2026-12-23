import type { Model } from "@opencode/schema/model"
import type { Provider } from "@opencode/schema/provider"
import { errorMessage, LlamaApiClient } from "./api/client.ts"
import { ENDPOINT_PREFIX, MODEL_PROBE_CONCURRENCY } from "./constants.ts"
import type { ModelEntry } from "./api/endpoints.ts"
import { effortVariants, nonReasoningBody } from "./reasoning.ts"
import {
  behaviorFor,
  isEmbeddingModel,
  type BehaviorOptions,
  type ModelStatus,
  type ServerBehavior,
} from "./servers/behavior.ts"
import { probeServer, type ServerHealth, type ServerMode } from "./servers/detect.ts"
import { mapWithConcurrency } from "./utils/concurrency.ts"
import { coerceServerPositiveInt } from "./utils/numbers.ts"
import { findOverrideForModel } from "./utils/overrides.ts"
import { normalizeServerUrl } from "./utils/urls.ts"
import { uniqueId } from "./utils/unique-id.ts"
import type { ModelOverride, PluginConfig, ServerConfig } from "./types.ts"

/** Host does not decode branded IDs at runtime; cast plain strings at construction (exactly `ID.make()` values). */
type ProviderID = Provider.ID
type ModelID = Model.ID
const asProviderID = (value: string) => value as ProviderID
const asModelID = (value: string) => value as ModelID

/** Discovery (after local.ts): probe + per-mode resolvers build the inventory; hash-diffed reloads; last-known-good survives outages; servers are independent. */

export type ProviderInfoInput = Provider.Info
export type ModelInfoInput = Model.Info

/** Plugin-side per-model extras (field provenance, load status, output cap); excluded from the inventory hash so source-only changes don't reload. */
export interface ModelExtra {
  status: ModelStatus
  contextSource: string
  toolsSource: string
  inputSource: string
  reasoning: boolean
  reasoningSource: string
  levelsSource: string
  outputCapSource: "override.maxTokens" | "config.maxOutputTokens"
  nameOverride: boolean
  /** Parallel-slot capacity from `/props` `total_slots`, or the router preset `--parallel`; `undefined` when unreported. */
  slots: number | undefined
  slotsSource: string
}

/** Mutable discovery state for one server. */
export interface ServerState {
  readonly server: ServerConfig
  readonly providerID: string
  health: ServerHealth
  mode: ServerMode
  /** Last-known-good model definitions. */
  models: ModelInfoInput[]
  /** Plugin-side extras for `models`, keyed by model id. */
  extra: Record<string, ModelExtra>
  /** When the last successful discovery pass refreshed this server. */
  refreshedAt: number | undefined
  providerInfo: ProviderInfoInput
  hash: string
  /** True between a failure and the next success (drives log-once). */
  failing: boolean
}

/** Lower-case a server name into a provider-ID-safe slug. */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug.length > 0 ? slug : "server"
}

/** Provider ID for a server: `llama-cpp-<slug>`. */
export function providerIdFor(name: string): string {
  return `llama-cpp-${slugify(name)}`
}

/** OpenAI-compatible base URL for a server (always carries `/v1`). */
export function baseURLFor(url: string): string {
  // Shared normalizer so provider/client base URLs never drift (`http://h//v1` → `http://h/v1`).
  return `${normalizeServerUrl(url)}${ENDPOINT_PREFIX}`
}

/** Build the provider record for a server (settings follow local.ts). */
export function buildProviderInfo(server: ServerConfig, providerID: string): ProviderInfoInput {
  const headers = Object.keys(server.headers).length > 0 ? { ...server.headers } : undefined
  return {
    id: asProviderID(providerID),
    name: `llama.cpp (${server.name})`,
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: baseURLFor(server.url),
      apiKey: server.apiKey ?? "",
      provider: providerID,
    },
    ...(headers ? { headers } : {}),
  }
}

/** Behavior options derived from plugin config and the effective override map. */
export function behaviorOptions(config: PluginConfig, overrides?: Record<string, ModelOverride>): BehaviorOptions {
  return {
    overrides: overrides ?? config.overrides,
    defaultContextSize: config.defaultContextSize,
    loadPollIntervalMs: config.loadPollIntervalMs,
    loadPollTimeoutMs: config.loadPollTimeoutMs,
  }
}

/** Behavior for one server state, built from the given mode and merged overrides. */
function behaviorForState(
  state: ServerState,
  config: PluginConfig,
  client: LlamaApiClient,
  mode: ServerMode = state.mode,
): ServerBehavior {
  return behaviorFor(mode, client, behaviorOptions(config, mergedOverrides(config, state.server)))
}

/** Global overrides layered field-by-field under the server's own (server wins per field, unset fields keep global). Prefix matching happens later. */
export function mergedOverrides(config: PluginConfig, server: ServerConfig): Record<string, ModelOverride> {
  if (Object.keys(server.overrides).length === 0) return config.overrides
  const merged: Record<string, ModelOverride> = { ...config.overrides }
  for (const [key, serverOverride] of Object.entries(server.overrides)) {
    merged[key] = { ...merged[key], ...serverOverride }
  }
  return merged
}

/** Build model definitions via per-mode resolvers; skip embeddings, apply filter/sortBy. Resolution is bounded-concurrent (not ~N × request timeout). */
export async function buildModels(
  providerID: string,
  entries: readonly ModelEntry[],
  behavior: ServerBehavior,
  config: PluginConfig,
  overrides: Record<string, ModelOverride>,
): Promise<{ models: ModelInfoInput[]; extra: Record<string, ModelExtra> }> {
  const filter = config.filter.map((entry) => entry.toLowerCase())
  // Dedupe synchronously, before async resolution (concurrent check/add would race);
  // first *eligible* entry wins — embedding/filter checks run first.
  const seen = new Set<string>()
  const deduped: ModelEntry[] = []
  for (const entry of entries) {
    if (isEmbeddingModel(entry)) continue
    if (filter.length > 0 && !filter.some((needle) => entry.id.toLowerCase().includes(needle))) continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    deduped.push(entry)
  }
  const resolved = await mapWithConcurrency(
    deduped,
    MODEL_PROBE_CONCURRENCY,
    async (entry): Promise<{ model: ModelInfoInput; extra: ModelExtra } | undefined> => {
      try {
        // One pass per model (provenance + live status); a failing model is skipped, not fatal to the pass.
        const res = await behavior.resolveModel(entry.id)
        const override = findOverrideForModel(overrides, entry.id)
        const outputCap = override?.maxTokens ?? config.maxOutputTokens
        return {
          model: {
            id: asModelID(entry.id),
            modelID: asModelID(entry.id),
            providerID: asProviderID(providerID),
            name: override?.name ?? entry.id,
            type: "chat",
            capabilities: {
              tools: res.tools.value ?? false,
              input: res.capabilities.value,
              output: ["text"],
            },
            variants: effortVariants(res.reasoningLevels.value),
            // Non-reasoning: thinking-disabled kwargs; reasoning: effort variants. Generic gets neither (llama.cpp-specific kwargs, reasoning defaults false).
            ...(res.reasoning.value || behavior.mode === "generic" ? {} : { body: nonReasoningBody() }),
            limit: {
              context: res.contextSize.value,
              output: Math.max(1, Math.min(outputCap, res.contextSize.value)),
            },
            cost: [],
            status: "active",
            enabled: true,
            time: { released: entry.created !== undefined ? toReleasedMs(entry.created) : 0 },
            compatibility: { reasoningField: "reasoning_content" },
          },
          extra: {
            status: res.status,
            contextSource: res.contextSize.source,
            toolsSource: res.tools.source,
            inputSource: res.capabilities.source,
            reasoning: res.reasoning.value,
            reasoningSource: res.reasoning.source,
            levelsSource: res.reasoningLevels.source,
            outputCapSource: override?.maxTokens !== undefined ? "override.maxTokens" : "config.maxOutputTokens",
            nameOverride: override?.name !== undefined,
            slots: res.slots.value,
            slotsSource: res.slots.source,
          },
        }
      } catch {
        return undefined
      }
    },
  )
  const kept = resolved.filter((r): r is { model: ModelInfoInput; extra: ModelExtra } => r !== undefined)
  // Explicit locale: model sort order must not depend on the host's locale.
  kept.sort((a, b) =>
    config.sortBy === "desc" ? b.model.id.localeCompare(a.model.id, "en") : a.model.id.localeCompare(b.model.id, "en"),
  )
  const extra: Record<string, ModelExtra> = {}
  for (const r of kept) extra[r.model.id] = r.extra
  return { models: kept.map((r) => r.model), extra }
}

/** Inventory hash: only reload-relevant fields (excludes health and `time.released`, which some servers stamp per request). */
function hashOf(mode: ServerMode, models: readonly ModelInfoInput[]): string {
  return JSON.stringify([
    mode,
    models.map((m) => ({
      id: m.id,
      providerID: m.providerID,
      name: m.name,
      capabilities: m.capabilities,
      limit: m.limit,
      variants: m.variants,
      body: m.body,
      status: m.status,
      enabled: m.enabled,
    })),
  ])
}

/** Model `created` values are seconds; guard against ms-reporting servers.
 * Malformed `created` (strings, non-positive) degrades to 0. */
function toReleasedMs(created: number): number {
  const normalized = coerceServerPositiveInt(created)
  if (normalized === undefined) return 0
  return normalized > 1e12 ? normalized : normalized * 1000
}

function emptyState(server: ServerConfig, providerID: string): ServerState {
  return {
    server,
    providerID,
    health: "unreachable",
    mode: "generic",
    models: [],
    extra: {},
    refreshedAt: undefined,
    providerInfo: buildProviderInfo(server, providerID),
    hash: "",
    failing: false,
  }
}

/** One discovery pass for a server, in place. True when inventory/mode changed. Never throws: failures keep last-known-good, logged once per outage. */
export async function discoverInto(
  state: ServerState,
  config: PluginConfig,
  client: LlamaApiClient,
  log: (message: string) => void,
): Promise<boolean> {
  // Every pass refetches (FAILED fetch keeps last-known-good, see modelsFailed).
  client.invalidateCaches()
  // Log-once-per-outage, explicit servers only (default probe stays quiet).
  const markFailing = (reason: string) => {
    if (state.failing) return
    state.failing = true
    if (state.server.explicit) {
      const kept = state.models.length > 0 ? " — keeping last-known-good models" : ""
      log(`server ${state.providerID} ${reason}${kept}`)
    }
  }
  try {
    const probe = await probeServer(client)
    state.health = probe.health
    if (probe.health !== "ok") {
      markFailing(`unhealthy (${probe.health})`) // keep last-known-good inventory/mode
      return false
    }
    if (probe.modelsFailed) {
      markFailing("model list fetch failed") // empty list means "fetch failed", not "no models"
      return false
    }
    // Trust detection only when /props answered; keep effective mode local until the build succeeds (a transient generic flip would disable lifecycle and orphan a new mode on the old inventory).
    const effectiveMode: ServerMode = !probe.propsFailed ? probe.mode : state.mode
    const wasFailing = state.failing
    state.failing = false
    const overrides = mergedOverrides(config, state.server)
    const behavior = behaviorForState(state, config, client, effectiveMode)
    const { models, extra } = await buildModels(state.providerID, probe.models, behavior, config, overrides)
    state.mode = effectiveMode
    // Record extras/refresh even when the inventory is unchanged (hash check below).
    state.extra = extra
    state.refreshedAt = Date.now()
    const reportRecovery = () => {
      // Same gating as failures: recovery never appears without a preceding failure.
      if (wasFailing && state.server.explicit) log(`server ${state.providerID} recovered`)
    }
    const next = hashOf(state.mode, models)
    if (next === state.hash) {
      reportRecovery()
      return false
    }
    state.models = models
    state.hash = next
    reportRecovery()
    return true
  } catch (err) {
    markFailing(`discovery failed: ${errorMessage(err)}`) // same explicit-only gating
    return false
  }
}

export interface DiscoveryManagerOptions {
  /** Discovery failures are logged once per failure window and on recovery;
   * `poll()` also logs provider-reload (`onChange`) failures. */
  log?: (message: string) => void
  /** Called after a poll pass that changed the inventory. May be async; a
   * rejection leaves the reload pending for the next pass to retry. */
  onChange?: () => void | Promise<void>
}

/** Per-server discovery state + polling loop: `discoverAll()` → register transform → `start()`. */
export class DiscoveryManager {
  private readonly config: PluginConfig
  private readonly states = new Map<string, ServerState>()
  private readonly clients = new Map<string, LlamaApiClient>()
  private readonly options: DiscoveryManagerOptions
  private timer: ReturnType<typeof setInterval> | undefined
  private passPromise: Promise<boolean> | undefined
  private pollPromise: Promise<boolean> | undefined
  private reloadPending = false
  private stopped = false

  constructor(servers: readonly ServerConfig[], config: PluginConfig, options: DiscoveryManagerOptions = {}) {
    this.config = config
    this.options = options
    const usedIDs = new Set<string>()
    for (const server of servers) {
      const providerID = uniqueId(providerIdFor(server.name), usedIDs) // unique even if config names repeat
      const state = emptyState(server, providerID)
      this.states.set(providerID, state) // keyed by providerID (unique), never URL
      this.clients.set(
        providerID,
        new LlamaApiClient(server.url, {
          apiKey: server.apiKey,
          headers: server.headers,
          timeoutMs: config.requestTimeoutMs,
        }),
      )
    }
  }

  /** Current state for every server (transform input). */
  state(): readonly ServerState[] {
    return [...this.states.values()]
  }

  /** State for one provider ID, when the plugin manages it. */
  stateFor(providerID: string): ServerState | undefined {
    return this.states.get(providerID)
  }

  /**
   * Behavior resolver for a server state, built from the latest detected
   * mode. Undefined when the provider is not managed by the plugin.
   */
  behaviorFor(providerID: string): ServerBehavior | undefined {
    const state = this.stateFor(providerID)
    const client = state && this.clients.get(providerID)
    if (!state || !client) return undefined
    return behaviorForState(state, this.config, client)
  }

  /** Initial discovery pass; safe to call before registering transforms. */
  async discoverAll(): Promise<readonly ServerState[]> {
    await this.runPass()
    return this.state()
  }

  /** One discovery pass over all servers, coalesced while in flight. */
  private runPass(): Promise<boolean> {
    if (this.passPromise) return this.passPromise
    this.passPromise = (async () => {
      try {
        const results = await Promise.all(this.state().map((state) => this.discover(state)))
        return results.some(Boolean)
      } finally {
        this.passPromise = undefined
      }
    })()
    return this.passPromise
  }

  /** One polling pass (true when any inventory changed). Coalesced: concurrent callers share one promise, so `onChange` fires once. */
  poll(): Promise<boolean> {
    if (this.pollPromise) return this.pollPromise
    this.pollPromise = (async () => {
      try {
        const changed = await this.runPass()
        if (changed || this.reloadPending) {
          if (this.stopped) {
            // stop() during an in-flight poll: don't reload; keep pending (hash already updated, so it would otherwise never re-report) for a later start().
            this.reloadPending = true
          } else {
            // Failed onChange stays pending: hash already updated, so the change would otherwise never re-report.
            try {
              await this.options.onChange?.()
              this.reloadPending = false
            } catch (err) {
              this.reloadPending = true
              this.options.log?.(`provider reload failed: ${errorMessage(err)}`)
            }
          }
        }
        return changed
      } finally {
        this.pollPromise = undefined
      }
    })()
    return this.pollPromise
  }

  /** Start the polling loop; an already-running loop is replaced. */
  start(intervalMs: number): void {
    this.stop()
    this.stopped = false
    this.timer = setInterval(() => {
      void this.poll().catch(() => {}) // stray throws must not become unhandled rejections
    }, intervalMs)
    // Never keep the process alive just for discovery.
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  /** Stop the polling loop. */
  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.stopped = true
  }

  private async discover(state: ServerState): Promise<boolean> {
    const client = this.clients.get(state.providerID)
    if (!client) return false
    return discoverInto(state, this.config, client, this.options.log ?? (() => {}))
  }
}

/**
 * Minimal structural view of the plugin provider editor, so the transform
 * body can be shared and unit-tested without importing host internals.
 */
export interface ProviderEditorLike {
  /** The host returns a `ProviderRecord`; only truthiness is used here. */
  get(providerID: string): unknown
  add(input: { info: ProviderInfoInput; models: readonly ModelInfoInput[] }): void
}

/** Apply state to a provider editor. Empty inventories never add a provider; an existing one with emptied inventory is replaced. */
export function applyState(editor: ProviderEditorLike, state: ServerState): void {
  if (state.models.length === 0 && !editor.get(state.providerID)) return
  editor.add({ info: state.providerInfo, models: state.models })
}
