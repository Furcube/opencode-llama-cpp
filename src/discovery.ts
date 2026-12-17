import type { Model } from "@opencode/schema/model"
import type { Provider } from "@opencode/schema/provider"
import { LlamaApiClient } from "./api/client"
import type { ModelEntry } from "./api/endpoints"
import { effortVariants, nonReasoningBody } from "./reasoning"
import { behaviorFor, isEmbeddingModel, type BehaviorOptions, type ServerBehavior } from "./servers/behavior"
import { probeServer, type ServerHealth, type ServerMode } from "./servers/detect"
import { mapWithConcurrency } from "./utils/concurrency"
import { coercePositiveInt } from "./utils/numbers"
import { findOverrideForModel } from "./utils/overrides"
import { normalizeServerUrl } from "./utils/urls"
import type { ModelOverride, PluginConfig, ServerConfig } from "./types"

/**
 * OpenCode brands its ID strings (`Provider.ID`, `Model.ID`). The plugin host
 * does not decode these at runtime, so plain strings are cast at the
 * construction boundary — the values are exactly what `ID.make()` produces.
 */
type ProviderID = Provider.ID
type ModelID = Model.ID
const asProviderID = (value: string) => value as ProviderID
const asModelID = (value: string) => value as ModelID

/**
 * Discovery layer: turns configured servers into OpenCode provider
 * definitions, following the pattern of opencode's built-in local provider
 * plugins (`packages/core/src/plugin/provider/local.ts`):
 *
 * - probe + per-mode resolvers build the model inventory,
 * - the inventory is hash-diffed and only changed states trigger a reload,
 * - the last-known-good inventory survives transient outages,
 * - every server is discovered independently (one slow host cannot block
 *   the others).
 */

export type ProviderInfoInput = Provider.Info
export type ModelInfoInput = Model.Info

/** Mutable discovery state for one server. */
export interface ServerState {
  readonly server: ServerConfig
  readonly providerID: string
  health: ServerHealth
  mode: ServerMode
  /** Last-known-good model definitions. */
  models: ModelInfoInput[]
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
  // Shared normalizer (R-7): the provider base URL and the HTTP client's
  // base URL must never drift — `http://h//v1` used to yield `http://h///v1`.
  return `${normalizeServerUrl(url)}/v1`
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

/**
 * Effective overrides for a server: global overrides with the server's own
 * overrides layered on top. Layering is FIELD-level for the same model key:
 * the server wins per field, and fields the server did not set keep the
 * global value (so a global `contextSize` + per-server `maxTokens` on the
 * same key compose). Distinct keys both apply; longest prefix matching per
 * model happens later, in the resolvers.
 */
export function mergedOverrides(config: PluginConfig, server: ServerConfig): Record<string, ModelOverride> {
  if (Object.keys(server.overrides).length === 0) return config.overrides
  const merged: Record<string, ModelOverride> = { ...config.overrides }
  for (const [key, serverOverride] of Object.entries(server.overrides)) {
    merged[key] = { ...merged[key], ...serverOverride }
  }
  return merged
}

/**
 * Build model definitions from a models-list probe using the per-mode
 * behavior resolvers. Embedding models are skipped (sessions only serve
 * chat models); the user filter applies; results honor sortBy.
 *
 * Per-model resolution runs CONCURRENTLY with bounded concurrency (M1): a
 * slow server with N models would otherwise block setup for ~N × the
 * request timeout. The per-model resolver batch itself stays parallel
 * (Promise.all) — models are independent.
 */
export async function buildModels(
  providerID: string,
  entries: readonly ModelEntry[],
  behavior: ServerBehavior,
  config: PluginConfig,
  overrides?: Record<string, ModelOverride>,
): Promise<ModelInfoInput[]> {
  const effective = overrides ?? config.overrides
  const filter = config.filter.map((entry) => entry.toLowerCase())
  const resolved = await mapWithConcurrency(
    entries,
    DISCOVERY_CONCURRENCY,
    async (entry): Promise<ModelInfoInput | undefined> => {
      if (isEmbeddingModel(entry)) return undefined
      if (filter.length > 0 && !filter.some((needle) => entry.id.toLowerCase().includes(needle))) return undefined
      const [modalities, contextSize, tools, reasoningLevels, reasoning] = await Promise.all([
        behavior.capabilities(entry.id),
        behavior.contextSize(entry.id),
        behavior.toolsSupported(entry.id),
        behavior.reasoningLevels(entry.id),
        behavior.supportsReasoning(entry.id),
      ])
      const override = findOverrideForModel(effective, entry.id)
      const outputCap = override?.maxTokens ?? config.maxOutputTokens
      return {
        id: asModelID(entry.id),
        modelID: asModelID(entry.id),
        providerID: asProviderID(providerID),
        name: override?.name ?? entry.id,
        type: "chat",
        capabilities: {
          tools: tools ?? true,
          input: modalities,
          output: ["text"],
        },
        variants: effortVariants(reasoningLevels),
        // Non-reasoning models get the thinking-disabled chat template kwargs;
        // reasoning models expose their effort levels as variants instead.
        // Generic (unknown-shape) servers get neither: the kwargs are
        // llama.cpp-specific and reasoning defaults to false there anyway.
        ...(reasoning || behavior.mode === "generic" ? {} : { body: nonReasoningBody() }),
        limit: {
          context: contextSize,
          output: Math.max(1, Math.min(outputCap, contextSize)),
        },
        cost: [],
        status: "active",
        enabled: true,
        time: { released: entry.created !== undefined ? toReleasedMs(entry.created) : 0 },
        compatibility: { reasoningField: "reasoning_content" },
      }
    },
  )
  const models = resolved.filter((model): model is ModelInfoInput => model !== undefined)
  // Explicit locale: model sort order must not depend on the host's locale (M5).
  models.sort((a, b) => (config.sortBy === "desc" ? b.id.localeCompare(a.id, "en") : a.id.localeCompare(b.id, "en")))
  return models
}

/**
 * Max concurrent per-model resolution batches during discovery. Same bound
 * as the tool's status probes: kind to busy servers, yet parallel enough
 * that setup time scales with server count, not model count (M1).
 */
const DISCOVERY_CONCURRENCY = 8

/** Inventory hash: anything but health (health has no UI surface). */
function hashOf(mode: ServerMode, models: readonly ModelInfoInput[]): string {
  return JSON.stringify([mode, models])
}

/** Model `created` values are seconds; guard against ms-reporting servers.
 * Malformed `created` (strings, non-positive) degrades to 0 (M2). */
function toReleasedMs(created: number): number {
  const normalized = coercePositiveInt(created)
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
    providerInfo: buildProviderInfo(server, providerID),
    hash: "",
    failing: false,
  }
}

/**
 * Run one discovery pass for a server, updating `state` in place.
 * Returns true when the inventory (or mode) changed and a reload is due.
 * Never throws: failures keep the last-known-good inventory and are logged
 * once per outage, mirroring local.ts.
 */
export async function discoverInto(
  state: ServerState,
  config: PluginConfig,
  client: LlamaApiClient,
  log: (message: string) => void,
): Promise<boolean> {
  // Never serve a stale inventory: every pass refetches the model list — but
  // a FAILED fetch keeps the last-known-good inventory (see modelsFailed).
  client.invalidateModelsCache()
  // Log-once-per-outage gating shared by every failure path: only explicitly
  // configured servers are reported (the default probe stays quiet).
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
      // Unreachable/unauthorized: keep the last-known-good inventory and mode.
      markFailing(`unhealthy (${probe.health})`)
      return false
    }
    if (probe.modelsFailed) {
      // A transient /v1/models failure yields an empty list that means
      // "fetch failed", not "server serves no models". Emptying the
      // inventory here would silently drop every model mid-session; keep
      // last-known-good models and mode.
      markFailing("model list fetch failed")
      return false
    }
    // Mode: trust detection only when /props answered. A transient props
    // failure degrades detection to generic; flipping a known legacy/router
    // server to generic would disable the lifecycle, drop model body
    // overlays, and cause two extra provider reloads for one pass.
    if (!probe.propsFailed) state.mode = probe.mode
    const wasFailing = state.failing
    state.failing = false
    const overrides = mergedOverrides(config, state.server)
    // Build the inventory with the RETAINED mode: during a props blip
    // probe.mode degrades to generic, and behavior resolvers + the inventory
    // hash keyed off it would degrade the model definitions (context chain,
    // body overlays, variants) — causing exactly the reloads mode retention
    // exists to prevent, and desyncing inventory from the lifecycle path
    // (DiscoveryManager.behaviorFor uses state.mode).
    const behavior = behaviorFor(state.mode, client, behaviorOptions(config, overrides))
    const models = await buildModels(state.providerID, probe.models, behavior, config, overrides)
    const next = hashOf(state.mode, models)
    if (next === state.hash) {
      // Mirror the failure-log gating: only explicitly configured servers are
      // reported, so recovery never appears without a preceding failure.
      if (wasFailing && state.server.explicit) log(`server ${state.providerID} recovered`)
      return false
    }
    state.models = models
    state.hash = next
    if (wasFailing && state.server.explicit) log(`server ${state.providerID} recovered`)
    return true
  } catch (err) {
    // Same explicit-gating as the other failure paths: the default probe
    // stays quiet, and recovery logging never appears without a failure.
    markFailing(`discovery failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

export interface DiscoveryManagerOptions {
  /** Called once per failure window and on recovery. */
  log?: (message: string) => void
  /** Called after a poll pass that changed the inventory. */
  onChange?: () => void
}

/**
 * Owns the per-server discovery state and the polling loop.
 *
 * Usage (plugin setup):
 * 1. `await manager.discoverAll()` — first pass before the transform is registered.
 * 2. register `ctx.provider.transform` applying `manager.state()`.
 * 3. `manager.start(pollIntervalMs)` — subsequent passes fire `onChange`.
 */
export class DiscoveryManager {
  private readonly states = new Map<string, ServerState>()
  private readonly clients = new Map<string, LlamaApiClient>()
  private readonly options: DiscoveryManagerOptions
  private timer: ReturnType<typeof setInterval> | undefined
  private polling = false
  private stopped = false

  constructor(
    private readonly servers: readonly ServerConfig[],
    private readonly config: PluginConfig,
    options: DiscoveryManagerOptions = {},
  ) {
    this.options = options
    const usedIDs = new Set<string>()
    for (const server of this.servers) {
      // Config de-duplicates names, but guard anyway: provider IDs must be unique.
      let providerID = providerIdFor(server.name)
      for (let suffix = 2; usedIDs.has(providerID); suffix++) providerID = `${providerIdFor(server.name)}-${suffix}`
      usedIDs.add(providerID)
      // emptyState already builds the providerInfo record.
      const state = emptyState(server, providerID)
      // Keyed by providerID (unique by construction above) — never by URL,
      // which config-level dedup makes unique only per source path.
      this.states.set(providerID, state)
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
    return this.state().find((state) => state.providerID === providerID)
  }

  /**
   * Behavior resolver for a server state, built from the latest detected
   * mode. Undefined when the provider is not managed by the plugin.
   */
  behaviorFor(providerID: string): ServerBehavior | undefined {
    const state = this.stateFor(providerID)
    if (!state) return undefined
    const client = this.clients.get(providerID)
    if (!client) return undefined
    return behaviorFor(state.mode, client, behaviorOptions(this.config, mergedOverrides(this.config, state.server)))
  }

  /** Initial discovery pass; safe to call before registering transforms. */
  async discoverAll(): Promise<readonly ServerState[]> {
    await Promise.all(this.state().map((state) => this.discover(state)))
    return this.state()
  }

  /** One polling pass. Returns true when any inventory changed. */
  async poll(): Promise<boolean> {
    if (this.polling) return false
    this.polling = true
    try {
      const results = await Promise.all(this.state().map((state) => this.discover(state)))
      const changed = results.some(Boolean)
      if (changed && !this.stopped) {
        // A throwing onChange must not reject the pass (and thus the floating
        // interval promise); the next pass simply re-reports the change. The
        // stopped guard closes the stop()-during-in-flight-poll window: a
        // teardown must not trigger a provider reload.
        try {
          this.options.onChange?.()
        } catch {
          // Swallowed by design — discovery state is already updated.
        }
      }
      return changed
    } finally {
      this.polling = false
    }
  }

  /** Start the polling loop; an already-running loop is replaced. */
  start(intervalMs: number): void {
    this.stop()
    this.stopped = false
    this.timer = setInterval(() => {
      // poll() guards its own bodies; the catch keeps a stray throw from
      // becoming an unhandled rejection in the interval callback.
      void this.poll().catch(() => {})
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
  get(providerID: string): unknown
  add(input: { info: ProviderInfoInput; models: readonly ModelInfoInput[] }): void
}

/**
 * Apply the current discovery state to a provider editor. Empty inventories
 * never add a provider (mirrors local.ts); an existing provider with an
 * emptied inventory is replaced (models removed).
 */
export function applyState(editor: ProviderEditorLike, state: ServerState): void {
  if (state.models.length === 0 && !editor.get(state.providerID)) return
  editor.add({ info: state.providerInfo, models: state.models })
}
