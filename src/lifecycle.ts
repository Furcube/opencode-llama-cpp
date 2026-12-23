import type { Plugin } from "@opencode/plugin"
import { errorMessage } from "./api/client.ts"
import { isRecord } from "./api/endpoints.ts"
import type { DiscoveryManager } from "./discovery.ts"

/**
 * Auto-load (pi `reactToModelSelect`/`autoloadOnMessage`): selection fires
 * `ensureLoaded` (fast path); the `model.request` hook waits before dispatch
 * (failures logged, request proceeds). Both share one deduped load per provider/model.
 */

export type SetupContext = Plugin.Context

export interface LifecycleDeps {
  manager: DiscoveryManager
  /** Auto-load when a model is picked in the model selector. */
  autoloadOnSelect: boolean
  /** Ensure the model is loaded before dispatching a request. */
  autoloadOnMessage: boolean
  log: (message: string) => void
  /** In-flight dedup (key → pending load); instance-scoped so instances never share promises. */
  inflight: Map<string, Promise<EnsureLoadedResult>>
  /** Recent load failures (key → {at, error}); see `LOAD_FAILURE_COOLDOWN_MS`. */
  loadFailures: Map<string, { at: number; error: string }>
}

/** Automatic retries pause this long per model after a failure (broken backend must not stall every message); first failure logged only. Explicit callers bypass via `{ retry: true }`. */
export const LOAD_FAILURE_COOLDOWN_MS = 30_000

/** Model reference as carried by session events and request hooks. */
export interface ModelRefLike {
  providerID: string
  id: string
}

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
 * Ensure a managed model is loaded; never throws (failures on the result).
 * The shared load carries NO caller signal — it runs to completion server-side
 * and every waiter gets the same result; a signal only ends that caller's wait.
 * Automatic callers get the failure cooldown; explicit callers pass `{ retry: true }`.
 */
export async function ensureLoaded(
  deps: LifecycleDeps,
  providerID: string,
  modelID: string,
  signal?: AbortSignal,
  opts?: { retry?: boolean },
): Promise<EnsureLoadedResult> {
  const key = `${providerID}/${modelID}`
  // Already-aborted caller starts nothing, but `started` must reflect an in-flight load from another waiter.
  if (signal?.aborted) return { loaded: false, error: CANCELLED, cancelled: true, started: deps.inflight.has(key) }
  let pending = deps.inflight.get(key)
  // Automatic-path cooldown: return the recent failure instead of re-attempting; an in-flight load is waited for instead.
  if (!pending && !opts?.retry) {
    const failure = deps.loadFailures.get(key)
    if (failure) {
      if (Date.now() - failure.at < LOAD_FAILURE_COOLDOWN_MS) {
        return { loaded: false, error: failure.error, cooledDown: true }
      }
      deps.loadFailures.delete(key)
    }
  }
  if (!pending) {
    const run = ensureLoadedOnce(deps, providerID, modelID)
      .then((result) => {
        // Record/clear failure memory once for all waiters of this run.
        if (result.error) deps.loadFailures.set(key, { at: Date.now(), error: result.error })
        else deps.loadFailures.delete(key)
        return result
      })
      .finally(() => deps.inflight.delete(key))
    pending = run
    deps.inflight.set(key, pending)
  }
  if (!signal) return pending
  return waitForOrAbort(pending, signal).then((result) => (result.cancelled ? { ...result, started: true } : result))
}

/** Await the shared result, but give up early when the caller's signal aborts. */
function waitForOrAbort(run: Promise<EnsureLoadedResult>, signal: AbortSignal): Promise<EnsureLoadedResult> {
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

async function ensureLoadedOnce(deps: LifecycleDeps, providerID: string, modelID: string): Promise<EnsureLoadedResult> {
  try {
    const behavior = deps.manager.behaviorFor(providerID)
    if (!behavior) return { loaded: false, skipped: `provider ${providerID} is not managed` }
    if (!behavior.supportsLoad)
      return { loaded: false, skipped: `server mode ${behavior.mode} does not support loading` }
    const status = await behavior.status(modelID)
    if (status === "loaded" || status === "sleeping") return { loaded: true }
    // "unmanaged" (llama-swap peer): never claim a load the plugin cannot perform.
    if (status === "unmanaged") {
      return { loaded: false, skipped: "it is an unmanaged model (llama-swap peer) — the plugin does not load it" }
    }
    await behavior.load(modelID) // no caller signal: shared load runs to completion (see ensureLoaded)
    return { loaded: true }
  } catch (err) {
    return { loaded: false, error: errorMessage(err) }
  }
}

/** True when the plugin manages the provider. */
export function isManaged(deps: LifecycleDeps, providerID: string): boolean {
  return deps.manager.stateFor(providerID) !== undefined
}

/** Validate a raw model value (`{ providerID, id }`); `undefined` when malformed, empty, or an array. */
export function modelRefOf(value: unknown): ModelRefLike | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.providerID !== "string" || value.providerID.length === 0) return undefined
  if (typeof value.id !== "string" || value.id.length === 0) return undefined
  return { providerID: value.providerID, id: value.id }
}

/** Defensive `.model` extractor shared by event/hook extractors (selection event wraps it in `data`). */
function modelRefFrom(source: unknown): ModelRefLike | undefined {
  if (!isRecord(source)) return undefined
  return modelRefOf(source.model)
}

/** Extract a model ref from a `session.model.selected` event, defensively. */
export function modelRefFromEvent(event: unknown): ModelRefLike | undefined {
  const data = (event as { data?: unknown })?.data ?? event
  return modelRefFrom(data)
}

/** Extract a model ref from a `model.request` hook event. */
export function modelRefFromRequest(event: unknown): ModelRefLike | undefined {
  return modelRefFrom(event)
}

/** Wire auto-load; returns cleanup (unsubscribe listener, dispose hook). */
export async function wireLifecycle(ctx: SetupContext, deps: LifecycleDeps): Promise<() => Promise<void>> {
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
          if (!model || !isManaged(deps, model.providerID)) continue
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
  // If registration rejects, abort the selection subscription so it cannot leak.
  // Set synchronously by cleanup before `registration.dispose()` is awaited,
  // so a hook invocation racing teardown no-ops instead of starting a load.
  let disposed = false
  let registration: Awaited<ReturnType<typeof ctx.session.hook>>
  try {
    registration = await ctx.session.hook("model.request", async (event) => {
      if (disposed) return
      if (!deps.autoloadOnMessage) return
      const model = modelRefFromRequest(event)
      if (!model || !isManaged(deps, model.providerID)) return
      // Host event carries no AbortSignal, so no cancellation: a hanging load delays dispatch up to loadPollTimeoutMs.
      const result = await ensureLoaded(deps, model.providerID, model.id)
      // First failure only (cooldown returns already reported).
      if (result.error && !result.cooledDown)
        deps.log(`pre-request load failed for ${model.providerID}/${model.id}: ${result.error}`)
    })
  } catch (err) {
    abort.abort() // rejected promise or sync throw: don't leak the selection subscription
    throw err
  }

  return async () => {
    disposed = true
    abort.abort()
    try {
      await registration.dispose()
    } catch {
      // Teardown is best-effort; a rejected dispose must not surface.
    }
  }
}
