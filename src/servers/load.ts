import { ApiError, errorMessage, type LlamaApiClient, type RequestOptions } from "../api/client.ts"
import type { ServerMode } from "./detect.ts"
import { findEntry, isPeerEntry, type BehaviorContextWithStatus, type ModelStatus } from "./shared.ts"
import { shouldAttemptUnload, throwIfAborted, throwIfAbortedSignal } from "./status.ts"

/** Outcome of a `load()` call: the model was loaded by this call, was already resident, or the call was skipped. Real failures throw instead. */
export type LoadOutcome = { outcome: "loaded" | "already-loaded" | "skipped"; reason?: string }

/** Outcome of an `unload()` call: the model was unloaded by this call, was already unloaded, or the call was skipped. Real failures throw instead. */
export type UnloadOutcome = { outcome: "unloaded" | "already-unloaded" | "skipped"; reason?: string }

/** True when llama-swap does not manage the model (remote peer). */
export async function isPeerModel(client: LlamaApiClient, modelId: string, opts?: RequestOptions): Promise<boolean> {
  try {
    const models = await client.models({ live: true, ...opts }) // live: status path must not read discovery memo
    return isPeerEntry(findEntry(models, modelId))
  } catch {
    throwIfAborted(opts)
    return false
  }
}

/** Probe options bounded by remaining load budget (+ caller abort). `floorMs` keeps the first confirmation probe (near the shared deadline) from false-timing-out; later probes use remaining budget. */
function deadlineOpts(
  ctx: BehaviorContextWithStatus,
  deadline: number,
  signal?: AbortSignal,
  floorMs = 1,
): RequestOptions {
  return {
    signal,
    timeoutMs: Math.max(floorMs, deadline - ctx.now()),
  }
}

const CONFIRMATION_PROBE_FLOOR_MS = 250

async function pollStatus(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  target: ModelStatus,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<void> {
  const action = target === "loaded" ? "loading" : "unloading"
  // Shared deadline keeps the worst case at one loadPollTimeoutMs (callers may have spent part of it on a blocking wait); report available budget, not configured timeout.
  const deadline = deadlineAt ?? ctx.now() + ctx.loadPollTimeoutMs
  const budgetMs = deadline - ctx.now()
  let firstProbe = true
  for (;;) {
    throwIfAbortedSignal(signal, `Model ${action} was cancelled`) // cooperative stop
    const current = await ctx.status(
      modelId,
      deadlineOpts(ctx, deadline, signal, firstProbe ? CONFIRMATION_PROBE_FLOOR_MS : 1),
    )
    firstProbe = false
    if (current === target || current === "sleeping") return // sleeping is terminal for both targets
    // "failed" is terminal for LOAD only; during UNLOAD teardown transiently reports "failed" (routers: HTTP 500 while process dies) — keep polling.
    if (current === "failed" && target === "loaded") {
      throw new Error(`Model ${action} failed: ${modelId}`)
    }
    const remaining = deadline - ctx.now()
    if (remaining <= 0) {
      throw new Error(`Model ${action} timed out after ${Math.max(0, budgetMs)} ms: ${modelId}`)
    }
    await ctx.sleep(Math.min(ctx.loadPollIntervalMs, remaining)) // ≤ remaining: a transition on the deadline still counts; overshoot ≤ one probe
  }
}

/** Re-check after a failed unload POST (concurrent unload may have released it). True = gone/sleeping; false = poll (transitional/unknown/failed are not terminal); throws only for terminal `loaded`/`unmanaged`. Deadline-bounded. */
async function recheckAfterUnloadFailure(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  err: unknown,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const raced = ctx.now() < deadline ? await ctx.status(modelId, deadlineOpts(ctx, deadline, signal)) : undefined
  if (raced === "unloaded" || raced === "sleeping") return true
  if (raced !== undefined && raced !== "loading" && raced !== "unknown" && raced !== "failed") {
    throw new Error(`Model unload failed: ${modelId} (${errorMessage(err)})`, { cause: err })
  }
  return false
}

async function loadSwap(ctx: BehaviorContextWithStatus, modelId: string, signal?: AbortSignal): Promise<LoadOutcome> {
  throwIfAbortedSignal(signal, "Model loading was cancelled")
  // One shared budget for peer check, blocking wait, and poll: worst case stays at loadPollTimeoutMs.
  const deadline = ctx.now() + ctx.loadPollTimeoutMs
  if (await isPeerModel(ctx.client, modelId, deadlineOpts(ctx, deadline, signal)))
    return { outcome: "skipped", reason: "peer" }
  try {
    await ctx.client.swapLoad(modelId, deadlineOpts(ctx, deadline, signal)) // blocking; bounded by remaining budget
  } catch (err) {
    throwIfAbortedSignal(signal, "Model loading was cancelled")
    // Check ApiError kind, not isTimeoutError (that only matches raw fetch aborts).
    if (err instanceof ApiError && err.kind === "timeout") {
      throw new Error(`Model loading timed out after ${ctx.loadPollTimeoutMs} ms: ${modelId}`, { cause: err })
    }
    throw new Error(`Model loading failed: ${modelId}`, { cause: err })
  }
  await pollStatus(ctx, modelId, "loaded", signal, deadline)
  return { outcome: "loaded" }
}

async function loadLlamaCpp(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  signal?: AbortSignal,
): Promise<LoadOutcome> {
  throwIfAbortedSignal(signal, "Model loading was cancelled")
  // llama.cpp family: skip POST if resident/in-flight. One shared deadline for pre-check, POST, and poll (worst case = one loadPollTimeoutMs).
  const deadline = ctx.now() + ctx.loadPollTimeoutMs
  const current = await ctx.status(modelId, deadlineOpts(ctx, deadline, signal))
  if (current === "loaded" || current === "sleeping") return { outcome: "already-loaded" }
  if (current !== "loading" && ctx.now() < deadline) {
    try {
      await ctx.client.loadModel(modelId, deadlineOpts(ctx, deadline, signal))
    } catch (err) {
      throwIfAbortedSignal(signal, "Model loading was cancelled")
      // Concurrent-load race (e.g. 409): re-check and poll if a load is now in flight/resident; only terminal states surface the POST failure. Skipped once budget spent.
      const raced = ctx.now() < deadline ? await ctx.status(modelId, deadlineOpts(ctx, deadline, signal)) : undefined
      if (
        // "unknown" says nothing — fall through to pollStatus instead of reporting failure
        raced !== undefined &&
        raced !== "loading" &&
        raced !== "loaded" &&
        raced !== "sleeping" &&
        raced !== "unknown"
      ) {
        throw new Error(`Model loading failed: ${modelId} (${errorMessage(err)})`, { cause: err })
      }
    }
  }
  await pollStatus(ctx, modelId, "loaded", signal, deadline)
  return { outcome: "loaded" }
}

/** Shared unload flow for llama-swap and router under one deadline: abort check → optional peer pre-check → status pre-check (`shouldAttemptUnload`) → POST → re-check on failure → poll to "unloaded". Callers differ only in `peerCheck` and `post`. */
async function unloadWithPost(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  signal: AbortSignal | undefined,
  opts: { peerCheck: boolean; post: (opts: RequestOptions) => Promise<void> },
): Promise<UnloadOutcome> {
  throwIfAbortedSignal(signal, "Model unloading was cancelled")
  // One shared deadline (as load) so pre-checks can't extend the wait past loadPollTimeoutMs.
  const deadline = ctx.now() + ctx.loadPollTimeoutMs
  if (opts.peerCheck && (await isPeerModel(ctx.client, modelId, deadlineOpts(ctx, deadline, signal))))
    return { outcome: "skipped", reason: "peer" }
  // Proceed only on loaded/sleeping/unknown (unknown says nothing about residency);
  // other states emit no "unloaded" transition — short-circuit instead of polling to timeout.
  const current = await ctx.status(modelId, deadlineOpts(ctx, deadline, signal))
  if (!shouldAttemptUnload(current)) {
    return current === "unloaded" ? { outcome: "already-unloaded" } : { outcome: "skipped", reason: current }
  }
  try {
    await opts.post(deadlineOpts(ctx, deadline, signal))
  } catch (err) {
    throwIfAbortedSignal(signal, "Model unloading was cancelled")
    if (await recheckAfterUnloadFailure(ctx, modelId, err, deadline, signal)) return { outcome: "unloaded" }
  }
  await pollStatus(ctx, modelId, "unloaded", signal, deadline)
  return { outcome: "unloaded" }
}

async function unloadSwap(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  signal?: AbortSignal,
): Promise<UnloadOutcome> {
  return unloadWithPost(ctx, modelId, signal, {
    peerCheck: true,
    post: (opts) => ctx.client.swapUnload(modelId, opts),
  })
}

async function unloadRouter(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  signal?: AbortSignal,
): Promise<UnloadOutcome> {
  return unloadWithPost(ctx, modelId, signal, {
    peerCheck: false,
    post: (opts) => ctx.client.unloadModel(modelId, opts),
  })
}

async function noopLoad(_ctx: BehaviorContextWithStatus, _modelId: string, signal?: AbortSignal): Promise<LoadOutcome> {
  // Same abort contract as loadable strategies: skipped when unaborted, `CancelledError` when aborted.
  throwIfAbortedSignal(signal, "Model loading was cancelled")
  return { outcome: "skipped", reason: "unsupported" }
}

async function noopUnload(
  _ctx: BehaviorContextWithStatus,
  _modelId: string,
  signal?: AbortSignal,
): Promise<UnloadOutcome> {
  // Same abort contract as unloadable strategies: skipped when unaborted, `CancelledError` when aborted.
  throwIfAbortedSignal(signal, "Model unloading was cancelled")
  return { outcome: "skipped", reason: "unsupported" }
}

interface LifecycleStrategy {
  supportsLoad: boolean
  supportsUnload: boolean
  load: (ctx: BehaviorContextWithStatus, modelId: string, signal?: AbortSignal) => Promise<LoadOutcome>
  unload: (ctx: BehaviorContextWithStatus, modelId: string, signal?: AbortSignal) => Promise<UnloadOutcome>
}

/** Props-family modes other than router: llama.cpp load, no unload. */
const propsFamilyStrategy: LifecycleStrategy = {
  supportsLoad: true,
  supportsUnload: false,
  load: loadLlamaCpp,
  unload: noopUnload,
}

const lifecycleStrategies: Record<ServerMode, LifecycleStrategy> = {
  generic: {
    supportsLoad: false,
    supportsUnload: false,
    load: noopLoad,
    unload: noopUnload,
  },
  single: propsFamilyStrategy,
  legacy: propsFamilyStrategy,
  router: {
    supportsLoad: true,
    supportsUnload: true,
    load: loadLlamaCpp,
    unload: unloadRouter,
  },
  "llama-swap": {
    supportsLoad: true,
    supportsUnload: true,
    load: loadSwap,
    unload: unloadSwap,
  },
}

export function lifecycleFor(ctx: BehaviorContextWithStatus): {
  supportsLoad: boolean
  supportsUnload: boolean
  load: (modelId: string, signal?: AbortSignal) => Promise<LoadOutcome>
  unload: (modelId: string, signal?: AbortSignal) => Promise<UnloadOutcome>
} {
  const strategy = lifecycleStrategies[ctx.mode]
  return {
    supportsLoad: strategy.supportsLoad,
    supportsUnload: strategy.supportsUnload,
    load: (modelId, signal) => strategy.load(ctx, modelId, signal),
    unload: (modelId, signal) => strategy.unload(ctx, modelId, signal),
  }
}
