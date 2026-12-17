import type { Plugin } from "@opencode/plugin"
import type { DiscoveryManager } from "./discovery"
import type { PluginConfig } from "./types"

/**
 * Auto-load lifecycle, porting pi-llama-cpp's `reactToModelSelect` and
 * `autoloadOnMessage`:
 *
 * - `session.model.selected` fires `ensureLoaded` when the picked model is
 *   managed by the plugin and the mode supports loading (fast path — the
 *   model is resident before the first message).
 * - the `model.request` session hook guarantees the same before a request is
 *   dispatched (covers persisted selections that never re-fired the event).
 *
 * Both paths share one deduplicated `ensureLoaded` per provider/model, so
 * concurrent triggers issue a single load.
 */

export type SetupContext = Plugin.Context

export interface LifecycleDeps {
  manager: DiscoveryManager
  config: PluginConfig
  log: (message: string) => void
  /**
   * In-flight load deduplication (key -> pending load). Instance-scoped so
   * separate plugin instances never share load promises.
   */
  inflight: Map<string, Promise<EnsureLoadedResult>>
  /**
   * Load failures within the cooldown window (key -> {at, error}) — see
   * LOAD_FAILURE_COOLDOWN_MS.
   */
  loadFailures: Map<string, { at: number; error: string }>
}

/**
 * After a load failure, AUTOMATIC retries (the pre-request hook and the
 * selection listener) are paused for this long per model, so a broken
 * backend does not stall every message for the full load timeout. The first
 * failure is logged; cooldown returns are not re-logged. Explicit callers
 * (the tool's load action) bypass the cooldown via `{ retry: true }`.
 */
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
  /**
   * True when the CALLER's wait was cancelled (the load itself keeps running
   * in the background for all waiters — it cannot be cancelled server-side).
   */
  cancelled?: boolean
  /**
   * For cancelled results: whether a load was actually STARTED. `false` when
   * the caller's signal was already aborted before anything began (nothing
   * is running); `true` when the wait was cut short while the shared load
   * keeps running for other waiters (M4).
   */
  started?: boolean
  /** True when a retry was skipped because a recent load failure is within
   * the cooldown window (see LOAD_FAILURE_COOLDOWN_MS). */
  cooledDown?: boolean
}

/** Message returned to a waiter whose call was interrupted. */
const CANCELLED = "Model loading was cancelled"

/**
 * Ensure a managed model is loaded, waiting for in-flight loads. Never
 * throws: failures come back on the result.
 *
 * The shared load carries NO caller signal: once started, a llama.cpp load
 * runs to completion server-side (it cannot be cancelled) and every waiter
 * receives the same authoritative result. A caller's `signal` only ends that
 * caller's wait — other waiters (e.g. the pre-request hook) are unaffected.
 *
 * Automatic callers get a failure cooldown (see LOAD_FAILURE_COOLDOWN_MS);
 * explicit callers (the tool) pass `{ retry: true }` to always attempt.
 */
export async function ensureLoaded(
  deps: LifecycleDeps,
  providerID: string,
  modelID: string,
  signal?: AbortSignal,
  opts?: { retry?: boolean },
): Promise<EnsureLoadedResult> {
  // An already-interrupted caller must not start a load at all — and none is
  // running for it (M4: `started: false` distinguishes this from a wait cut
  // short mid-load).
  if (signal?.aborted) return { loaded: false, error: CANCELLED, cancelled: true, started: false }
  const key = `${providerID}/${modelID}`
  // Cooldown for automatic paths: return the recent failure as-is instead of
  // re-attempting (the hook fires per message; a broken backend would
  // otherwise stall every message for the full load timeout).
  if (!opts?.retry) {
    const failure = deps.loadFailures.get(key)
    if (failure) {
      if (Date.now() - failure.at < LOAD_FAILURE_COOLDOWN_MS) {
        return { loaded: false, error: failure.error, cooledDown: true }
      }
      deps.loadFailures.delete(key)
    }
  }
  let pending = deps.inflight.get(key)
  if (!pending) {
    const run = ensureLoadedOnce(deps, providerID, modelID)
      .then((result) => {
        // Record/clear the failure memory for the cooldown (shared by all
        // waiters of this run — recorded exactly once).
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
    // TOCTOU note: if the signal aborts between the caller's earlier
    // `signal?.aborted` check and this addEventListener, the abort is missed
    // here and the caller waits for the load instead of getting "cancelled"
    // — harmless (the wait still ends with the authoritative result).
    signal.addEventListener("abort", onAbort, { once: true })
    const cleanup = () => signal.removeEventListener("abort", onAbort)
    run.then(
      (result) => {
        cleanup()
        resolve(result)
      },
      (err) => {
        // Defensive: ensureLoadedOnce never rejects (failures come back on
        // the result), but a future change must not strand this promise.
        cleanup()
        reject(err)
      },
    )
  })
}

async function ensureLoadedOnce(deps: LifecycleDeps, providerID: string, modelID: string): Promise<EnsureLoadedResult> {
  const behavior = deps.manager.behaviorFor(providerID)
  if (!behavior) return { loaded: false, skipped: `provider ${providerID} is not managed` }
  if (!behavior.supportsLoad) return { loaded: false, skipped: `server mode ${behavior.mode} does not support loading` }
  try {
    const status = await behavior.status(modelID)
    if (status === "loaded" || status === "sleeping") return { loaded: true }
    // "unmanaged" means the plugin cannot load this model at all (llama-swap
    // peer): reporting success here would claim a load the plugin never
    // performed (and cannot perform).
    if (status === "unmanaged") {
      return { loaded: false, skipped: "it is an unmanaged model (llama-swap peer) — the plugin does not load it" }
    }
    // No caller signal here by design: the shared load runs to completion
    // for all waiters (see ensureLoaded).
    await behavior.load(modelID)
    return { loaded: true }
  } catch (err) {
    return { loaded: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** True when the plugin manages the provider. */
export function isManaged(deps: LifecycleDeps, providerID: string): boolean {
  return deps.manager.stateFor(providerID) !== undefined
}

/**
 * Extract a model ref defensively from an object carrying `.model`
 * (`{model: {providerID, id}}`). Shared by the event and hook extractors —
 * both host events nest the model, but the selection event wraps it in
 * `data`.
 */
function modelRefFrom(source: unknown): ModelRefLike | undefined {
  const model = (source as { model?: unknown })?.model
  if (typeof model !== "object" || model === null) return undefined
  const { providerID, id } = model as { providerID?: unknown; id?: unknown }
  if (typeof providerID !== "string" || typeof id !== "string") return undefined
  return { providerID, id }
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

/**
 * Wire auto-load into the session. Returns a cleanup that unsubscribes the
 * event listener and disposes the request hook.
 */
export async function wireLifecycle(ctx: SetupContext, deps: LifecycleDeps): Promise<() => Promise<void>> {
  const abort = new AbortController()

  // Fast path: react to model selection (pi's reactToModelSelect).
  if (deps.config.autoloadOnSelect) {
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.model.selected"],
          signal: abort.signal,
        })) {
          const model = modelRefFromEvent(event)
          if (!model || !isManaged(deps, model.providerID)) continue
          // Fire-and-forget: a slow load (up to loadPollTimeoutMs) must not
          // block subsequent selection events. ensureLoaded deduplicates
          // concurrent loads, and the model.request hook guarantees
          // request-time correctness regardless of this preload.
          void ensureLoaded(deps, model.providerID, model.id).then((result) => {
            // Log the first failure only; cooldown returns stay quiet.
            if (result.error && !result.cooledDown)
              deps.log(`auto-load failed for ${model.providerID}/${model.id}: ${result.error}`)
          })
        }
      } catch (err) {
        if (!abort.signal.aborted)
          deps.log(`model-select listener stopped: ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  }

  // Guarantee path: ensure loaded before a request is dispatched
  // (pi's autoloadOnMessage). Covers selections restored from storage.
  // If hook registration rejects, abort the selection subscription started
  // above so it cannot leak for the life of the process (H2), then rethrow.
  const registration = await ctx.session
    .hook("model.request", async (event) => {
      if (!deps.config.autoloadOnMessage) return
      const model = modelRefFromRequest(event)
      if (!model || !isManaged(deps, model.providerID)) return
      const result = await ensureLoaded(deps, model.providerID, model.id)
      // Log the first failure only; cooldown returns stay quiet (the failure
      // was already reported once).
      if (result.error && !result.cooledDown)
        deps.log(`pre-request load failed for ${model.providerID}/${model.id}: ${result.error}`)
    })
    .catch((err: unknown) => {
      abort.abort()
      throw err
    })

  return async () => {
    abort.abort()
    try {
      await registration.dispose()
    } catch {
      // Teardown is best-effort; a rejected dispose must not surface.
    }
  }
}
