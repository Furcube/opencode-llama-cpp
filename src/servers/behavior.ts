import type { LlamaApiClient, RequestOptions } from "../api/client.ts"
import { FALLBACK_CTX } from "../constants.ts"
import type { ModelOverride } from "../types.ts"
import { findOverrideForModel } from "../utils/overrides.ts"
import type { ServerMode } from "./detect.ts"
import { capabilities, capabilitiesSourced } from "./capabilities.ts"
import { contextSize, contextSizeSourced } from "./context.ts"
import { reasoningLevels, reasoningLevelsSourced, supportsReasoning, supportsReasoningSourced } from "./reasoning.ts"
import { slots, slotsSourced } from "./capacity.ts"
import { lifecycleFor, type LoadOutcome, type UnloadOutcome } from "./load.ts"

export type { LoadOutcome, UnloadOutcome } from "./load.ts"
import { statusFor } from "./status.ts"
import { toolsSupported, toolsSupportedSourced } from "./tools.ts"
import type { BehaviorContext, BehaviorContextWithStatus, Modality, ModelStatus, Sourced } from "./shared.ts"

/** Per-mode behavior as plain functions, one per server by detected mode. Field resolvers never reject except `status()` (`CancelledError` on abort); `load`/`unload` throw on real failures. Production depends on `CoreBehavior`; `DetectionBehavior` adds single-field resolvers for `verify-server.ts`/tests. */

export interface BehaviorOptions {
  /** Per-model overrides (layered; `"*"` is the least-specific base — see `findOverrideForModel`). */
  overrides?: Record<string, ModelOverride>
  /** Final context-size fallback; `FALLBACK_CTX` when unset. */
  defaultContextSize: number
  /** Load-progress poll interval in ms. */
  loadPollIntervalMs: number
  /** Max wait for a load/unload in ms. */
  loadPollTimeoutMs: number
  sleep?: (ms: number) => Promise<void> // injectable for tests
  now?: () => number // injectable for tests
}

/** Provenance-annotated resolution of every detection-driven model field, plus its live load status. */
export interface ModelResolution {
  status: ModelStatus
  capabilities: Sourced<Modality[]>
  contextSize: Sourced<number>
  tools: Sourced<boolean | undefined>
  reasoning: Sourced<boolean>
  reasoningLevels: Sourced<string[]>
  /** Parallel-slot capacity (`/props` `total_slots`, or router preset `--parallel`); `undefined` when unreported. */
  slots: Sourced<number | undefined>
}

/** Production surface: the load lifecycle plus the single-pass model resolution discovery uses. */
export interface CoreBehavior {
  readonly mode: ServerMode
  /** Load state; `opts` bounds the probe by deadline/abort (lifecycle waits). */
  status(modelId: string, opts?: RequestOptions): Promise<ModelStatus>
  /** Resolve every detection-driven field (with provenance) and the live load status in one pass. */
  resolveModel(modelId: string): Promise<ModelResolution>
  readonly supportsLoad: boolean
  readonly supportsUnload: boolean
  /** Wait until ready; throws on failure/timeout, or `CancelledError` on abort (checked before peer/status, so already-aborted throws even for peers and for generic). Otherwise resolves with the outcome: loaded, already-loaded, or skipped (peer/unsupported). */
  load(modelId: string, signal?: AbortSignal): Promise<LoadOutcome>
  /** Wait until released; same abort rule. Otherwise resolves with the outcome: unloaded, already-unloaded, or skipped (peer/unsupported, or a non-attemptable status carried in `reason`). */
  unload(modelId: string, signal?: AbortSignal): Promise<UnloadOutcome>
}

/** Verification seam: single-field resolvers for `verify-server.ts`/tests. Production never depends on this; `behaviorFor` returns it because the factory builds the full implementation. */
export interface DetectionBehavior extends CoreBehavior {
  /** Resolve input modalities (text, plus image/video when detected). */
  capabilities(modelId: string): Promise<Modality[]>
  /** Resolve the context window in tokens. */
  contextSize(modelId: string): Promise<number>
  /** Reasoning effort levels the model accepts (empty array = no reasoning). */
  reasoningLevels(modelId: string): Promise<string[]>
  /** Whether the model reasons at all. */
  supportsReasoning(modelId: string): Promise<boolean>
  /** Whether the model supports tool calls; undefined when unknown. */
  toolsSupported(modelId: string): Promise<boolean | undefined>
  /** Parallel-slot capacity from `/props` `total_slots`, or router preset `--parallel`; undefined when unreported. */
  slots(modelId: string): Promise<number | undefined>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function behaviorFor(mode: ServerMode, client: LlamaApiClient, options: BehaviorOptions): DetectionBehavior {
  const baseCtx: BehaviorContext = {
    mode,
    client,
    sleep: options.sleep ?? defaultSleep,
    now: options.now ?? (() => Date.now()),
    fallbackCtx: options.defaultContextSize > 0 ? options.defaultContextSize : FALLBACK_CTX,
    overrideOf: (modelId: string) => findOverrideForModel(options.overrides, modelId),
    loadPollIntervalMs: options.loadPollIntervalMs,
    loadPollTimeoutMs: options.loadPollTimeoutMs,
  }
  const status = statusFor(baseCtx)
  const ctx: BehaviorContextWithStatus = { ...baseCtx, status }
  const lifecycle = lifecycleFor(ctx)

  async function resolveModel(modelId: string): Promise<ModelResolution> {
    // Resolve reasoning once and hand it to levels; start status once and share it with context (router consults it too).
    const reasoning = await supportsReasoningSourced(ctx, modelId)
    const statusPromise = status(modelId).catch(() => "unknown" as ModelStatus)
    const [statusValue, caps, ctxValue, tools, levels, slotCapacity] = await Promise.all([
      statusPromise,
      capabilitiesSourced(ctx, modelId),
      contextSizeSourced(ctx, modelId, statusPromise),
      toolsSupportedSourced(ctx, modelId),
      reasoningLevelsSourced(ctx, modelId, reasoning),
      slotsSourced(ctx, modelId),
    ])
    return {
      status: statusValue,
      capabilities: caps,
      contextSize: ctxValue,
      tools,
      reasoning,
      reasoningLevels: levels,
      slots: slotCapacity,
    }
  }

  return {
    mode,
    status,
    capabilities: (modelId) => capabilities(ctx, modelId),
    contextSize: (modelId) => contextSize(ctx, modelId),
    reasoningLevels: (modelId) => reasoningLevels(ctx, modelId),
    supportsReasoning: (modelId) => supportsReasoning(ctx, modelId),
    toolsSupported: (modelId) => toolsSupported(ctx, modelId),
    slots: (modelId) => slots(ctx, modelId),
    resolveModel,
    supportsLoad: lifecycle.supportsLoad,
    supportsUnload: lifecycle.supportsUnload,
    load: lifecycle.load,
    unload: lifecycle.unload,
  }
}
