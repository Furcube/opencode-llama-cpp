import { errorMessage, LlamaApiClient } from "./api/client.ts"
import { behaviorForState, createEmptyState, type ServerState } from "./discovery-state.ts"
import { discoverInto } from "./discovery-probe.ts"
import { providerIdFor } from "./provider-info.ts"
import type { CoreBehavior } from "./servers/behavior.ts"
import type { PluginConfig, ServerConfig } from "./types.ts"
import { uniqueId } from "./utils/unique-id.ts"

/** Per-server discovery state container + polling lifecycle. Servers are probed in parallel; each settles independently. */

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
      // A coalescer landing after the loop's final notifyQueued check (before the
      // promise clears) would otherwise leave its change unconsumed: re-arm one run.
      if (this.notifyQueued) {
        this.notifyQueued = false
        void this.notifyChange()
      }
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
