import { errorMessage } from "./api/client.ts"
import type { DiscoveryManager } from "./discovery.ts"
import type { SetupContext } from "./host.ts"
import { modelRefFromEvent, modelRefFromRequest } from "./model-ref.ts"
import type { CoreBehavior } from "./servers/behavior.ts"
import { disposeQuietly, registerHookWithAbort } from "./utils/wiring.ts"

export { modelRefOf, modelRefFromEvent, modelRefFromRequest } from "./model-ref.ts"

/** Auto-load: selection fires `ensureLoaded` (fast path); the `model.request` hook waits before dispatch (failures logged, request proceeds). Both share one deduped load per provider/model. */

export interface PluginDeps {
  manager: DiscoveryManager
  /** Auto-load when a model is picked in the model selector. */
  autoloadOnSelect: boolean
  /** Ensure the model is loaded before dispatching a request. */
  autoloadOnMessage: boolean
  log: (message: string) => void
  /** Shared load dedup/cooldown state (instance-scoped, so instances never share promises). */
  coordinator: LoadCoordinator
}

/** Narrow deps for `wireCommands`: only the manager and logger. */
export type CommandDeps = Pick<PluginDeps, "manager" | "log">

/** Narrow deps for `wireTool` (and `ensureLoaded`): manager plus the coordinator; the autoload flags and logger are never read. */
export type ToolDeps = Pick<PluginDeps, "manager" | "coordinator">

/** Automatic retries pause this long per model after a failure (broken backend must not stall every message); first failure logged only. Explicit callers bypass via `{ retry: true }`. */
export const LOAD_FAILURE_COOLDOWN_MS = 30_000

export interface EnsureLoadedResult {
  /** True when the model is resident (or became resident). */
  loaded: boolean
  /** Why nothing was done, when not loaded. */
  skipped?: string
  /** Load failure message, when the load was attempted and failed. */
  error?: string
  /** Caller's wait was cancelled; the load itself keeps running (cannot be cancelled server-side). */
  cancelled?: boolean
  /** For cancelled results: a load was started — `false` only when already aborted with none in flight. */
  started?: boolean
  /** Retry skipped: recent failure within the cooldown window. */
  cooledDown?: boolean
}

/** Message returned to a waiter whose call was interrupted. */
const CANCELLED = "Model loading was cancelled"

/**
 * Skipped-load wording shared by the status pre-checks and the load-outcome
 * mapping, so a peer/unsupported model reports identically on either path
 * (the outcome can race a pre-check, e.g. a peer appearing between them).
 */
const PEER_SKIPPED = "it is an unmanaged model (llama-swap peer) — the plugin does not load it"
const unsupportedLoadSkipped = (mode: CoreBehavior["mode"]) => `server mode ${mode} does not support loading`

/** Shared load state for one plugin instance: in-flight dedup and the failure cooldown, plus the single load run and per-caller wait. */
export class LoadCoordinator {
  /** In-flight dedup (key → pending load); instance-scoped so instances never share promises. */
  readonly inflight = new Map<string, Promise<EnsureLoadedResult>>()
  /** Recent load failures (key → {at, error}); see `LOAD_FAILURE_COOLDOWN_MS`. */
  readonly loadFailures = new Map<string, { at: number; error: string }>()

  private readonly manager: DiscoveryManager

  constructor(manager: DiscoveryManager) {
    this.manager = manager
  }

  /**
   * Ensure a managed model is loaded; never throws (failures on the result).
   * The shared load carries NO caller signal — it runs to completion; a
   * signal only ends that caller's wait. Automatic callers get the failure cooldown; explicit
   * callers pass `{ retry: true }`.
   */
  async ensureLoaded(
    providerID: string,
    modelID: string,
    signal?: AbortSignal,
    opts?: { retry?: boolean },
  ): Promise<EnsureLoadedResult> {
    const key = `${providerID}/${modelID}`
    // Already-aborted caller starts nothing, but `started` must reflect an in-flight load from another waiter.
    if (signal?.aborted) return { loaded: false, error: CANCELLED, cancelled: true, started: this.inflight.has(key) }
    let pending = this.inflight.get(key)
    // Automatic-path cooldown: return the recent failure instead of re-attempting; an in-flight load is waited for instead.
    if (!pending && !opts?.retry) {
      const failure = this.loadFailures.get(key)
      if (failure) {
        if (Date.now() - failure.at < LOAD_FAILURE_COOLDOWN_MS) {
          return { loaded: false, error: failure.error, cooledDown: true }
        }
        this.loadFailures.delete(key)
      }
    }
    if (!pending) {
      const run = this.ensureLoadedOnce(providerID, modelID)
        .then((result) => {
          // Record/clear failure memory once for all waiters of this run.
          if (result.error) this.loadFailures.set(key, { at: Date.now(), error: result.error })
          else this.loadFailures.delete(key)
          return result
        })
        .finally(() => this.inflight.delete(key))
      pending = run
      this.inflight.set(key, pending)
    }
    if (!signal) return pending
    return this.waitForOrAbort(pending, signal).then((result) =>
      result.cancelled ? { ...result, started: true } : result,
    )
  }

  /** Await the shared result, but give up early when the caller's signal aborts. */
  private waitForOrAbort(run: Promise<EnsureLoadedResult>, signal: AbortSignal): Promise<EnsureLoadedResult> {
    return new Promise<EnsureLoadedResult>((resolve, reject) => {
      const onAbort = () => resolve({ loaded: false, error: CANCELLED, cancelled: true })
      // Same tick as the `signal?.aborted` check in ensureLoaded, so no abort can interleave.
      signal.addEventListener("abort", onAbort, { once: true })
      const cleanup = () => signal.removeEventListener("abort", onAbort)
      run.then(
        (result) => {
          cleanup()
          resolve(result)
        },
        (err) => {
          cleanup() // defensive: ensureLoadedOnce never rejects, but don't strand this promise
          reject(err)
        },
      )
    })
  }

  private async ensureLoadedOnce(providerID: string, modelID: string): Promise<EnsureLoadedResult> {
    try {
      const behavior: Pick<CoreBehavior, "mode" | "supportsLoad" | "status" | "load"> | undefined =
        this.manager.behaviorFor(providerID)
      if (!behavior) return { loaded: false, skipped: `provider ${providerID} is not managed` }
      if (!behavior.supportsLoad) return { loaded: false, skipped: unsupportedLoadSkipped(behavior.mode) }
      const status = await behavior.status(modelID)
      if (status === "loaded" || status === "sleeping") return { loaded: true }
      // "unmanaged" (llama-swap peer): never claim a load the plugin cannot perform.
      if (status === "unmanaged") {
        return { loaded: false, skipped: PEER_SKIPPED }
      }
      const outcome = await behavior.load(modelID) // no caller signal: shared load runs to completion (see ensureLoaded)
      if (outcome.outcome === "skipped") {
        // Race with the pre-checks above (e.g. a peer appearing between them):
        // preserve the same skipped wording as those pre-checks.
        if (outcome.reason === "peer") return { loaded: false, skipped: PEER_SKIPPED }
        if (outcome.reason === "unsupported") return { loaded: false, skipped: unsupportedLoadSkipped(behavior.mode) }
        return { loaded: false, skipped: `load skipped${outcome.reason ? `: ${outcome.reason}` : ""}` }
      }
      return { loaded: true }
    } catch (err) {
      return { loaded: false, error: errorMessage(err) }
    }
  }
}

/** Deps-shaped entry point: delegate to the shared {@link LoadCoordinator}. */
export async function ensureLoaded(
  deps: ToolDeps,
  providerID: string,
  modelID: string,
  signal?: AbortSignal,
  opts?: { retry?: boolean },
): Promise<EnsureLoadedResult> {
  return deps.coordinator.ensureLoaded(providerID, modelID, signal, opts)
}

/** True when the plugin manages the provider. */
export function isManaged(deps: Pick<PluginDeps, "manager">, providerID: string): boolean {
  return deps.manager.stateFor(providerID) !== undefined
}

/** Polls until the first discovery pass has landed the inventory (`refreshedAt` set after the build) or the deadline/abort passes. */
async function waitForManaged(
  deps: Pick<PluginDeps, "manager">,
  providerID: string,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + 2_000
  while (deps.manager.stateFor(providerID)?.refreshedAt === undefined) {
    if (signal.aborted || Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

/** Wire auto-load; returns cleanup (unsubscribe listener, dispose hook). */
export async function wireLifecycle(ctx: SetupContext, deps: PluginDeps): Promise<() => Promise<void>> {
  const abort = new AbortController()

  // Fast path: react to model selection.
  if (deps.autoloadOnSelect) {
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.model.selected"],
          signal: abort.signal,
        })) {
          const model = modelRefFromEvent(event)
          if (!model) continue
          // Wiring precedes the first discovery pass: wait briefly for the inventory instead of firing against an empty state.
          if (!isManaged(deps, model.providerID) || !(await waitForManaged(deps, model.providerID, abort.signal)))
            continue
          // Fire-and-forget: slow loads must not block later selections (hook waits at request time anyway).
          void ensureLoaded(deps, model.providerID, model.id).then((result) => {
            // First failure only; cooldown returns stay quiet.
            if (result.error && !result.cooledDown)
              deps.log(`auto-load failed for ${model.providerID}/${model.id}: ${result.error}`)
          })
        }
      } catch (err) {
        if (!abort.signal.aborted) deps.log(`model-select listener stopped: ${errorMessage(err)}`)
      }
    })()
  }

  // Request-time path: wait before dispatch (failures logged, request proceeds); covers restored selections.
  // Registration failure aborts the selection subscription. `disposed` is
  // set synchronously by cleanup before `dispose()`, so a racing hook no-ops.
  let disposed = false
  const registration = await registerHookWithAbort(ctx, abort, "model.request", async (event) => {
    if (disposed) return
    if (!deps.autoloadOnMessage) return
    const model = modelRefFromRequest(event)
    if (!model || !isManaged(deps, model.providerID)) return
    // First-pass window: wait briefly for the inventory instead of firing against the empty generic state.
    if (!(await waitForManaged(deps, model.providerID, abort.signal))) return
    // Host event carries no AbortSignal, so no cancellation: a hanging load delays dispatch up to loadPollTimeoutMs.
    const result = await ensureLoaded(deps, model.providerID, model.id)
    // First failure only (cooldown returns already reported).
    if (result.error && !result.cooledDown)
      deps.log(`pre-request load failed for ${model.providerID}/${model.id}: ${result.error}`)
  })

  return async () => {
    disposed = true
    abort.abort()
    await disposeQuietly(registration)
  }
}
