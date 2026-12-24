import { errorMessage, LlamaApiClient } from "./api/client.ts"
import { buildModels, type ModelExtra, type ModelInfoInput } from "./model-builder.ts"
import { buildProviderInfo, providerIdFor, type ProviderInfoInput } from "./provider-info.ts"
import { behaviorFor, type BehaviorOptions, type CoreBehavior } from "./servers/behavior.ts"
import { probeServer, type ServerHealth, type ServerMode } from "./servers/detect.ts"
import type { ModelOverride, PluginConfig, ServerConfig } from "./types.ts"
import { uniqueId } from "./utils/unique-id.ts"

export { baseURLFor, buildProviderInfo, providerIdFor, slugify, type ProviderInfoInput } from "./provider-info.ts"
export { buildModels, type ModelExtra, type ModelInfoInput } from "./model-builder.ts"

/** Discovery: probe + per-mode resolvers build the inventory; hash-diffed reloads; last-known-good survives outages; servers are independent. */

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
): CoreBehavior {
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

/** Fresh empty state for one server (used by `DiscoveryManager` and tests). */
export function createEmptyState(server: ServerConfig, providerID: string): ServerState {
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
  // Every pass refetches; a failed fetch keeps last-known-good (see `modelsFailed`).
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
    const { models, extra } = await buildModels(state.providerID, probe.models, behavior, config, overrides, log)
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

/** Per-server discovery state + polling loop. Servers are probed in parallel; each settles independently. */
export class DiscoveryManager {
  private readonly config: PluginConfig
  private readonly states = new Map<string, ServerState>()
  private readonly clients = new Map<string, LlamaApiClient>()
  private readonly options: DiscoveryManagerOptions
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly inFlight = new Map<string, { promise: Promise<boolean>; notify: boolean }>()
  private notifyPromise: Promise<void> | undefined
  private notifyQueued = false
  private reloadPending = false
  private stopped = false

  constructor(servers: readonly ServerConfig[], config: PluginConfig, options: DiscoveryManagerOptions = {}) {
    this.config = config
    this.options = options
    const usedIDs = new Set<string>()
    for (const server of servers) {
      const providerID = uniqueId(providerIdFor(server.name), usedIDs) // unique even if config names repeat
      const state = createEmptyState(server, providerID)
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

  /** Behavior resolver for a server state, built from the latest detected mode. Undefined when the provider is not managed. */
  behaviorFor(providerID: string): CoreBehavior | undefined {
    const state = this.stateFor(providerID)
    const client = state && this.clients.get(providerID)
    if (!state || !client) return undefined
    return behaviorForState(state, this.config, client)
  }

  /** Await a pass over every server (no `onChange` of its own); each server settles independently. Joining an in-flight notify-enabled pass awaits that pass's reload. */
  async discoverAll(): Promise<readonly ServerState[]> {
    await Promise.all(this.state().map((state) => this.discoverServer(state, false)))
    return this.state()
  }

  /** Fire one pass per server without waiting; each settles independently, propagating `onChange` as soon as its inventory changes. */
  discoverAny(): void {
    void Promise.allSettled(this.state().map((state) => this.discoverServer(state, true)))
    // A reload dropped by stop() retries on the immediate pass, not the next tick.
    void this.retryPendingReload()
  }

  /** One pass per server (true when any inventory changed); concurrent callers share each server's in-flight pass. */
  async poll(): Promise<boolean> {
    const pendingBefore = this.reloadPending
    const results = await Promise.all(this.state().map((state) => this.discoverServer(state, true)))
    const changed = results.some(Boolean)
    // A reload dropped before this pass (stop() or a failed onChange) retries even
    // when this pass changed nothing; a failure during this pass retries next time.
    if (pendingBefore && this.reloadPending) await this.notifyChange()
    return changed
  }

  /** Retry a dropped reload; a no-op when nothing is pending. */
  private retryPendingReload(): Promise<void> {
    return this.reloadPending ? this.notifyChange() : Promise.resolve()
  }

  /** One coalesced pass for a server; `onChange` fires as soon as this server's inventory changes. */
  private discoverServer(state: ServerState, notify: boolean): Promise<boolean> {
    const existing = this.inFlight.get(state.providerID)
    if (existing) {
      // A joining caller that wants notification upgrades the in-flight pass,
      // so a notify:false starter (discoverAll) cannot swallow a poll's reload.
      if (notify) existing.notify = true
      return existing.promise
    }
    const entry: { promise: Promise<boolean>; notify: boolean } = {
      promise: undefined as never,
      notify,
    }
    entry.promise = (async () => {
      try {
        const changed = await this.discover(state)
        if (changed && entry.notify) await this.notifyChange()
        return changed
      } finally {
        if (this.inFlight.get(state.providerID) === entry) this.inFlight.delete(state.providerID)
      }
    })()
    this.inFlight.set(state.providerID, entry)
    return entry.promise
  }

  /** Serialized `onChange`: requests during a flight queue one more run, so a change is never lost. Dropped reloads (stop/failure) stay pending. */
  private notifyChange(): Promise<void> {
    if (this.notifyPromise) {
      this.notifyQueued = true
      return this.notifyPromise
    }
    const run = (async () => {
      do {
        this.notifyQueued = false
        if (this.stopped) {
          this.reloadPending = true
          break
        }
        try {
          await this.options.onChange?.()
          this.reloadPending = false
        } catch (err) {
          this.reloadPending = true
          try {
            this.options.log?.(`provider reload failed: ${errorMessage(err)}`)
          } catch {
            // A throwing logger must not reject the pass or mask the pending retry.
          }
        }
      } while (this.notifyQueued)
    })()
    this.notifyPromise = run
    void run.finally(() => {
      if (this.notifyPromise === run) this.notifyPromise = undefined
    })
    return run
  }

  /** Start the polling loop with an immediate pass; an already-running loop is replaced. */
  start(intervalMs: number): void {
    this.stop()
    this.stopped = false
    this.discoverAny()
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

/** Minimal structural view of the plugin provider editor, so the transform body can be shared and unit-tested without importing host internals. */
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
