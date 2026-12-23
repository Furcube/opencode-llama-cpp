import { ApiError, errorMessage, type LlamaApiClient, type RequestOptions } from "../api/client.ts"
import { asErrorBody, type ErrorBody, type ModelCapabilitiesFlags, type ModelEntry } from "../api/endpoints.ts"
import { FALLBACK_CTX, THINKING_LEVELS } from "../constants.ts"
import type { ModelOverride } from "../types.ts"
import { asBool, coerceServerPositiveInt } from "../utils/numbers.ts"
import { findOverrideForModel } from "../utils/overrides.ts"
import type { ServerMode } from "./detect.ts"

/**
 * Per-mode behavior (pi `src/servers/*`, as plain functions): one
 * {@link ServerBehavior} per server, by detected {@link ServerMode}.
 * Field resolvers never reject (safe defaults), except `status()`, which
 * rejects with `CancelledError` when the caller's signal aborts; `load`/`unload` throw on real failures.
 */

/** Input modalities the plugin can declare for a discovered model. */
export type Modality = "text" | "image" | "video" | "audio"

/** Load state (pi `Status`); `unknown` = undeterminable — pollers keep waiting instead of short-circuiting on a false "unloaded". */
export type ModelStatus = "loaded" | "loading" | "failed" | "sleeping" | "unloaded" | "unmanaged" | "unknown"

/** Thrown when a lifecycle wait is cancelled by the caller's abort signal. */
export class CancelledError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CancelledError"
  }
}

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

/** A resolved value plus where it came from (endpoint field, override, or fallback). */
export interface Sourced<T> {
  value: T
  source: string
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

/**
 * Verification seam: production uses only `resolveModel`, `status`,
 * `load`/`unload` and the `supports*` flags. Single-field resolvers exist
 * for `verify-server.ts`/tests to exercise each detection path independently.
 */
export interface ServerBehavior {
  readonly mode: ServerMode
  /** Load state; `opts` bounds the probe by deadline/abort (lifecycle waits). */
  status(modelId: string, opts?: RequestOptions): Promise<ModelStatus>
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
  /** Resolve every detection-driven field (with provenance) and the live load status in one pass. */
  resolveModel(modelId: string): Promise<ModelResolution>
  readonly supportsLoad: boolean
  readonly supportsUnload: boolean
  /** Wait until ready; throws on failure/timeout, or `CancelledError` on abort for loadable modes (checked before peer/status, so already-aborted throws even for peers). Silent return for generic (even aborted) and, unaborted, peers and already loaded/sleeping models — pre-check `status` to distinguish. */
  load(modelId: string, signal?: AbortSignal): Promise<void>
  /** Wait until released; same abort rule for unloadable modes. Silent return for non-unloadable modes (even aborted) and, unaborted, peers and non-loaded/sleeping (router and swap: also non-unknown) models — pre-check `supportsUnload`/`status`. */
  unload(modelId: string, signal?: AbortSignal): Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Modes that expose the llama.cpp `/props` family. */
function usesProps(mode: ServerMode): boolean {
  return mode === "single" || mode === "legacy" || mode === "router"
}

/** Throw `CancelledError` when the probe's caller signal has aborted. */
function throwIfAborted(opts?: RequestOptions): void {
  if (opts?.signal?.aborted) throw new CancelledError("Model status check was cancelled")
}

/** The models-list entry for `modelId`, when present. */
function findEntry(models: readonly ModelEntry[], modelId: string): ModelEntry | undefined {
  return models.find((m) => m.id === modelId)
}

export function behaviorFor(mode: ServerMode, client: LlamaApiClient, options: BehaviorOptions): ServerBehavior {
  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? (() => Date.now())
  const fallbackCtx = options.defaultContextSize > 0 ? options.defaultContextSize : FALLBACK_CTX
  const overrideOf = (modelId: string) => findOverrideForModel(options.overrides, modelId)
  const propsFamily = usesProps(mode)

  // Status

  async function llamaCppStatus(modelId: string, opts?: RequestOptions): Promise<ModelStatus> {
    try {
      return statusFromProps(await client.propsForModel(modelId, { live: true, ...opts })) // live: never the discovery memo
    } catch (err) {
      throwIfAborted(opts) // caller abort classifies as timeout; surface as cancellation
      if (err instanceof ApiError) {
        // Transport/unauthorized failures say nothing about state (a 401 body may carry code 400) — "unknown", not "failed".
        if (
          err.kind === "timeout" ||
          err.kind === "unreachable" ||
          err.kind === "invalid_response" ||
          err.kind === "unauthorized"
        ) {
          return "unknown"
        }
        if (err.status === 404) return "unloaded" // builds answer 404 for models they don't serve
        if (err.status === 503) return "loading"
        const body = asErrorBody(err.body) // only a parseable error body justifies a state (incl. "failed")
        if (body) return statusFromProps({ error: body })
      }
      return "unknown"
    }
  }

  async function swapStatus(modelId: string, opts?: RequestOptions): Promise<ModelStatus> {
    // One live /v1/models fetch shared by peer check and fallback (failed fetch retries, success is reused).
    let modelsPromise: Promise<ModelEntry[]> | undefined
    const fetchModelsOnce = (): Promise<ModelEntry[]> => (modelsPromise ??= client.models({ live: true, ...opts }))
    try {
      const models = await fetchModelsOnce()
      if (isPeerEntry(findEntry(models, modelId))) return "unmanaged"
    } catch {
      throwIfAborted(opts)
      modelsPromise = undefined
    }
    // /v1/models reports starting processes as "loaded", so consult /running first.
    try {
      const response = await client.running(opts) // undefined on empty 2xx body
      const entry = response?.running?.find((r) => r.model === modelId)
      if (entry) {
        if (entry.state === "starting") return "loading"
        if (entry.state === "ready") return "loaded"
        if (entry.state === "stopping") return "loading" // still loaded, in transition — keep pollers waiting
      }
    } catch {
      throwIfAborted(opts) // fall through to /v1/models
    }
    try {
      const models = await fetchModelsOnce() // live fallback; reuses peer fetch if it succeeded
      const model = findEntry(models, modelId)
      return model?.status?.value === "loaded" ? "loaded" : "unloaded"
    } catch {
      throwIfAborted(opts)
      return "unknown" // both endpoints failed: a false "unloaded" would fake unload success
    }
  }

  async function status(modelId: string, opts?: RequestOptions): Promise<ModelStatus> {
    if (mode === "llama-swap") return swapStatus(modelId, opts)
    if (mode === "generic") return "unmanaged"
    return llamaCppStatus(modelId, opts)
  }

  // Capabilities (modalities)

  /** Detected modalities with provenance, or `undefined` when no source reported anything. */
  async function detectCapabilities(modelId: string): Promise<Sourced<Modality[]> | undefined> {
    if (propsFamily) {
      try {
        const props = await client.propsForModel(modelId)
        // Only ≥1 recognized boolean flag counts (empty `{}`/non-booleans report nothing); `/props` names the image flag `vision`.
        const detected = modalitiesFromFlags(
          {
            image: asBool(props.modalities?.vision),
            video: asBool(props.modalities?.video),
            audio: asBool(props.modalities?.audio),
          },
          "props.modalities",
        )
        if (detected) return detected
        // Props said nothing (partial/empty modalities, error body): fall through to list/override, don't pin text-only.
      } catch {
        // Fall through to the models list.
      }
    }
    try {
      const models = await client.models()
      const model = findEntry(models, modelId)
      if (!model) return undefined
      return listModalitiesSourced(model)
    } catch {
      return undefined
    }
  }

  /** Input modalities: detection wins; vision override is a default when detection reported nothing. */
  async function capabilities(modelId: string): Promise<Modality[]> {
    return (await capabilitiesSourced(modelId)).value
  }

  async function capabilitiesSourced(modelId: string): Promise<Sourced<Modality[]>> {
    const detected = await detectCapabilities(modelId)
    if (detected) return detected
    const vision = overrideOf(modelId)?.vision
    if (vision === true) return { value: ["text", "image"], source: "override.vision" }
    return { value: ["text"], source: "default (text only)" }
  }

  // Context size

  /** Context window: detection → contextSize override (default) → config fallback. */
  async function contextSize(modelId: string): Promise<number> {
    return (await contextSizeSourced(modelId)).value
  }

  async function contextSizeSourced(modelId: string, statusPromise?: Promise<ModelStatus>): Promise<Sourced<number>> {
    const detected = await detectContextSize(modelId, statusPromise)
    if (detected !== undefined) return detected
    const override = overrideOf(modelId)?.contextSize
    if (override && override > 0) return { value: override, source: "override.contextSize" }
    return { value: fallbackCtx, source: "defaultContextSize" }
  }

  async function detectContextSize(
    modelId: string,
    statusPromise?: Promise<ModelStatus>,
  ): Promise<Sourced<number> | undefined> {
    try {
      if (mode === "router") return await routerContext(client, modelId, statusPromise ?? status(modelId))
      if (mode === "legacy") return await legacyContext(client, modelId)
      if (mode === "single") return await singleContext(client, modelId)
      return await listContext(client, modelId)
    } catch {
      return undefined
    }
  }

  // Reasoning & tools

  async function reasoningLevels(modelId: string): Promise<string[]> {
    return (await reasoningLevelsSourced(modelId)).value
  }

  async function reasoningLevelsSourced(modelId: string, reasoning?: Sourced<boolean>): Promise<Sourced<string[]>> {
    const resolved = reasoning ?? (await supportsReasoningSourced(modelId)) // non-reasoning → no levels
    if (!resolved.value) return { value: [], source: `not reasoning (${resolved.source})` }
    try {
      if (mode === "llama-swap") {
        const models = await client.models()
        const levels = findEntry(models, modelId)?.meta?.llamaswap?.reasoning_effort_levels
        return reasoningLevelsFrom(levels, "meta.llamaswap.reasoning_effort_levels")
      }
      if (propsFamily) {
        try {
          const props = await client.propsForModel(modelId)
          const caps = props.chat_template_caps
          const effortSupport = asBool(caps?.supports_reasoning_effort)
          if (effortSupport === false) {
            return { value: [], source: "chat_template_caps.supports_reasoning_effort" }
          }
          if (effortSupport === true && caps?.reasoning_effort_levels !== undefined) {
            return reasoningLevelsFrom(caps.reasoning_effort_levels, "chat_template_caps.reasoning_effort_levels")
          }
        } catch {
          // Fall through to the models list.
        }
      }
      const models = await client.models()
      const efforts = capabilityFlags(findEntry(models, modelId))?.reasoning_efforts
      return reasoningLevelsFrom(efforts, "capabilities.reasoning_efforts")
    } catch {
      return { value: [...THINKING_LEVELS], source: "THINKING_LEVELS fallback" }
    }
  }

  /** Detected reasoning support with provenance, or undefined when no source reported it. */
  async function detectReasoning(modelId: string): Promise<Sourced<boolean> | undefined> {
    try {
      if (mode === "llama-swap") {
        const models = await client.models()
        const detected = asBool(findEntry(models, modelId)?.meta?.llamaswap?.supports_reasoning)
        return detected === undefined ? undefined : { value: detected, source: "meta.llamaswap.supports_reasoning" }
      }
      const models = await client.models()
      const detected = capabilityFlags(findEntry(models, modelId))?.reasoning
      return detected === undefined ? undefined : { value: detected, source: "capabilities.reasoning" }
    } catch {
      return undefined
    }
  }

  /** Whether the model reasons: detection → override (default) → true for llama.cpp family (pi parity), false for generic. */
  async function supportsReasoning(modelId: string): Promise<boolean> {
    return (await supportsReasoningSourced(modelId)).value
  }

  async function supportsReasoningSourced(modelId: string): Promise<Sourced<boolean>> {
    const detected = await detectReasoning(modelId)
    if (detected !== undefined) return detected
    const override = overrideOf(modelId)?.reasoning
    if (override !== undefined) return { value: override, source: "override.reasoning" }
    return mode === "generic"
      ? { value: false, source: "generic default" }
      : { value: true, source: "llama.cpp-family default" }
  }

  /** Detected tool support with provenance, or undefined when no source reported it. */
  async function detectTools(modelId: string): Promise<Sourced<boolean> | undefined> {
    try {
      if (propsFamily) {
        try {
          const props = await client.propsForModel(modelId)
          const caps = props.chat_template_caps
          const toolCalls = asBool(caps?.supports_tool_calls)
          if (toolCalls !== undefined) {
            return { value: toolCalls, source: "chat_template_caps.supports_tool_calls" }
          }
          // Some builds report the older `supports_tools` flag name.
          const tools = asBool(caps?.supports_tools)
          if (tools !== undefined) {
            return { value: tools, source: "chat_template_caps.supports_tools" }
          }
        } catch {
          // Fall through to the models list.
        }
      }
      const models = await client.models()
      const detected = capabilityFlags(findEntry(models, modelId))?.tools
      return detected === undefined ? undefined : { value: detected, source: "capabilities.tools" }
    } catch {
      return undefined
    }
  }

  /** Tool support: detection → tools override (default) → `undefined` when neither reported. */
  async function toolsSupported(modelId: string): Promise<boolean | undefined> {
    return (await toolsSupportedSourced(modelId)).value
  }

  async function toolsSupportedSourced(modelId: string): Promise<Sourced<boolean | undefined>> {
    const detected = await detectTools(modelId)
    if (detected !== undefined) return detected
    const override = overrideOf(modelId)?.tools
    if (override !== undefined) return { value: override, source: "override.tools" }
    return { value: undefined, source: "unknown" }
  }

  /** Parallel-slot capacity: `/props` `total_slots`, else router preset `--parallel`; `undefined` when unreported. */
  async function slots(modelId: string): Promise<number | undefined> {
    return (await slotsSourced(modelId)).value
  }

  async function slotsSourced(modelId: string): Promise<Sourced<number | undefined>> {
    if (propsFamily) {
      try {
        const props = await client.propsForModel(modelId)
        const total = coerceServerPositiveInt(props.total_slots)
        if (total !== undefined) return { value: total, source: "props.total_slots" }
        // Missing `total_slots`: only the router gets the `--parallel`
        // fallback below; other props-family modes fall through to unknown.
      } catch {
        // Same router-only fall-through as the missing-`total_slots` path
        // above; unreported means unknown, not zero.
      }
    }
    // Router presets carry `--parallel` in `/v1/models` `status.args` even while
    // unloaded, where `/props` reports nothing; loaded values above win.
    if (mode === "router") {
      try {
        const models = await client.models()
        const parallel = parseArgNumber(findEntry(models, modelId)?.status?.args ?? [], "--parallel")
        if (parallel !== undefined) return { value: parallel, source: "status.args --parallel" }
      } catch {
        // Fall through to unknown.
      }
    }
    return { value: undefined, source: "unknown" }
  }

  // Lifecycle

  const supportsLoad = mode !== "generic"
  const supportsUnload = mode === "router" || mode === "llama-swap"

  /** Probe options bounded by remaining load budget (+ caller abort). `floorMs` keeps the first confirmation probe (near the shared deadline) from false-timing-out; later probes use remaining budget. */
  const deadlineOpts = (deadline: number, signal?: AbortSignal, floorMs = 1): RequestOptions => ({
    signal,
    timeoutMs: Math.max(floorMs, deadline - now()),
  })
  const CONFIRMATION_PROBE_FLOOR_MS = 250

  async function pollStatus(
    modelId: string,
    target: ModelStatus,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<void> {
    const action = target === "loaded" ? "loading" : "unloading"
    // Shared deadline keeps the worst case at one loadPollTimeoutMs (callers may have spent part of it on a blocking wait); report available budget, not configured timeout.
    const deadline = deadlineAt ?? now() + options.loadPollTimeoutMs
    const budgetMs = deadline - now()
    let firstProbe = true
    for (;;) {
      if (signal?.aborted) throw new CancelledError(`Model ${action} was cancelled`) // cooperative stop
      const current = await status(
        modelId,
        deadlineOpts(deadline, signal, firstProbe ? CONFIRMATION_PROBE_FLOOR_MS : 1),
      )
      firstProbe = false
      if (current === target || current === "sleeping") return // sleeping is terminal for both targets
      // "failed" is terminal for LOAD only; during UNLOAD teardown transiently reports "failed" (routers: HTTP 500 while process dies) — keep polling.
      if (current === "failed" && target === "loaded") {
        throw new Error(`Model ${action} failed: ${modelId}`)
      }
      const remaining = deadline - now()
      if (remaining <= 0) {
        throw new Error(`Model ${action} timed out after ${Math.max(0, budgetMs)} ms: ${modelId}`)
      }
      await sleep(Math.min(options.loadPollIntervalMs, remaining)) // ≤ remaining: a transition on the deadline still counts; overshoot ≤ one probe
    }
  }

  async function load(modelId: string, signal?: AbortSignal): Promise<void> {
    if (mode === "generic") return
    if (signal?.aborted) throw new CancelledError("Model loading was cancelled")
    if (mode === "llama-swap") {
      // One shared budget for peer check, blocking wait, and poll: worst case stays at loadPollTimeoutMs.
      const deadline = now() + options.loadPollTimeoutMs
      if (await isPeerModel(client, modelId, deadlineOpts(deadline, signal))) return
      try {
        await client.swapLoad(modelId, deadlineOpts(deadline, signal)) // blocking; bounded by remaining budget
      } catch (err) {
        if (signal?.aborted) throw new CancelledError("Model loading was cancelled")
        // Check ApiError kind, NOT isTimeoutError (raw fetch errors only; ApiError.name is "ApiError").
        if (err instanceof ApiError && err.kind === "timeout") {
          throw new Error(`Model loading timed out after ${options.loadPollTimeoutMs} ms: ${modelId}`, { cause: err })
        }
        throw new Error(`Model loading failed: ${modelId}`, { cause: err })
      }
      await pollStatus(modelId, "loaded", signal, deadline)
      return
    }
    // llama.cpp family: skip POST if resident/in-flight. One shared deadline for pre-check, POST, and poll (worst case = one loadPollTimeoutMs).
    const deadline = now() + options.loadPollTimeoutMs
    const current = await status(modelId, deadlineOpts(deadline, signal))
    if (current === "loaded" || current === "sleeping") return
    if (current !== "loading" && now() < deadline) {
      try {
        await client.loadModel(modelId, deadlineOpts(deadline, signal))
      } catch (err) {
        if (signal?.aborted) throw new CancelledError("Model loading was cancelled")
        // Concurrent-load race (e.g. 409): re-check and poll if a load is now in flight/resident; only terminal states surface the POST failure. Skipped once budget spent.
        const raced = now() < deadline ? await status(modelId, deadlineOpts(deadline, signal)) : undefined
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
    await pollStatus(modelId, "loaded", signal, deadline)
    return
  }

  /** Re-check after a failed unload POST (concurrent unload may have released it). True = gone/sleeping; false = poll (transitional/unknown/failed are not terminal); throws only for terminal `loaded`/`unmanaged`. Deadline-bounded. */
  async function recheckAfterUnloadFailure(
    modelId: string,
    err: unknown,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const raced = now() < deadline ? await status(modelId, deadlineOpts(deadline, signal)) : undefined
    if (raced === "unloaded" || raced === "sleeping") return true
    if (raced !== undefined && raced !== "loading" && raced !== "unknown" && raced !== "failed") {
      throw new Error(`Model unload failed: ${modelId} (${errorMessage(err)})`, { cause: err })
    }
    return false
  }

  async function unload(modelId: string, signal?: AbortSignal): Promise<void> {
    if (!supportsUnload) return
    if (signal?.aborted) throw new CancelledError("Model unloading was cancelled")
    // One shared deadline (as load) so pre-checks can't extend the wait past loadPollTimeoutMs.
    const deadline = now() + options.loadPollTimeoutMs
    if (mode === "llama-swap") {
      if (await isPeerModel(client, modelId, deadlineOpts(deadline, signal))) return
      const current = await status(modelId, deadlineOpts(deadline, signal)) // proceed only on loaded/sleeping/unknown (unknown says nothing about residency)
      if (current !== "loaded" && current !== "sleeping" && current !== "unknown") return
      try {
        await client.swapUnload(modelId, deadlineOpts(deadline, signal))
      } catch (err) {
        if (signal?.aborted) throw new CancelledError("Model unloading was cancelled")
        if (await recheckAfterUnloadFailure(modelId, err, deadline, signal)) return
      }
      await pollStatus(modelId, "unloaded", signal, deadline)
      return
    }
    // Router: other states emit no "unloaded" transition — short-circuit instead of polling to timeout.
    // `unknown` says nothing about residency, so proceed like the llama-swap branch.
    const current = await status(modelId, deadlineOpts(deadline, signal))
    if (current !== "loaded" && current !== "sleeping" && current !== "unknown") return
    try {
      await client.unloadModel(modelId, deadlineOpts(deadline, signal))
    } catch (err) {
      if (signal?.aborted) throw new CancelledError("Model unloading was cancelled")
      if (await recheckAfterUnloadFailure(modelId, err, deadline, signal)) return
    }
    await pollStatus(modelId, "unloaded", signal, deadline)
  }

  async function resolveModel(modelId: string): Promise<ModelResolution> {
    // Resolve reasoning once, hand it to levels (never disagree/re-detect); start status once and share it with context (router consults it too).
    const reasoning = await supportsReasoningSourced(modelId)
    const statusPromise = status(modelId).catch(() => "unknown" as ModelStatus)
    const [statusValue, caps, ctx, tools, levels, slotCapacity] = await Promise.all([
      statusPromise,
      capabilitiesSourced(modelId),
      contextSizeSourced(modelId, statusPromise),
      toolsSupportedSourced(modelId),
      reasoningLevelsSourced(modelId, reasoning),
      slotsSourced(modelId),
    ])
    return {
      status: statusValue,
      capabilities: caps,
      contextSize: ctx,
      tools,
      reasoning,
      reasoningLevels: levels,
      slots: slotCapacity,
    }
  }

  return {
    mode,
    status,
    capabilities,
    contextSize,
    reasoningLevels,
    supportsReasoning,
    toolsSupported,
    slots,
    resolveModel,
    supportsLoad,
    supportsUnload,
    load,
    unload,
  }
}

// Shared helpers

/** Sanitize reported levels: non-empty strings, deduped in first-seen order; fall back to THINKING_LEVELS if none survive. */
function reasoningLevelsFrom(raw: unknown, source: string): Sourced<string[]> {
  const seen = new Set<string>()
  const levels: string[] = []
  if (Array.isArray(raw)) {
    for (const level of raw) {
      if (typeof level === "string" && level.length > 0 && !seen.has(level)) {
        seen.add(level)
        levels.push(level)
      }
    }
  }
  return levels.length > 0
    ? { value: levels, source }
    : { value: [...THINKING_LEVELS], source: "THINKING_LEVELS fallback" }
}

/** True when a models-list entry is a llama-swap peer (remote, unmanaged). */
function isPeerEntry(model: ModelEntry | undefined): boolean {
  return model?.meta?.llamaswap?.type === "peer"
}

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

/** Map a props response (or its error body) to a load status. */
function statusFromProps(props: { is_sleeping?: boolean; error?: ErrorBody }): ModelStatus {
  if (props.is_sleeping === true) return "sleeping"
  const error = props.error
  if (!error) return "loaded"
  const raw = error.code // some builds report it as a string
  const code = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN
  if (code === 503) return "loading"
  // 400 "not loaded" (loosely matched; derivatives rephrase) / bad_request → unloaded; codeless errors carry it in the message.
  if (code === 400 && (/not loaded/i.test(error.message ?? "") || error.type === "bad_request")) return "unloaded"
  if (/not loaded/i.test(error.message ?? "")) return "unloaded"
  return "failed"
}

/** Capability flags of a models-list entry. ik_llama.cpp's string array is synthesized into flags (absent = undefined, not false). */
function capabilityFlags(model: ModelEntry | undefined): ModelCapabilitiesFlags | undefined {
  const caps = model?.capabilities
  if (!caps) return undefined
  if (Array.isArray(caps)) {
    const flags: ModelCapabilitiesFlags = {}
    if (caps.includes("tools")) flags.tools = true
    if (caps.includes("reasoning")) flags.reasoning = true
    if (caps.includes("embedding")) flags.embedding = true
    return flags
  }
  // Object form: only real booleans (+ `reasoning_efforts`) — `1`/`"false"` counts as not reported.
  const flags: ModelCapabilitiesFlags = {}
  for (const key of ["chat", "tools", "reasoning", "grammar", "embedding", "image", "video", "audio"] as const) {
    const value = asBool(caps[key])
    if (value !== undefined) flags[key] = value
  }
  if (caps.reasoning_efforts !== undefined) flags.reasoning_efforts = caps.reasoning_efforts
  return flags
}

/** True when an entry is an embedding model (not offered for sessions, so discovery skips it). */
export function isEmbeddingModel(model: ModelEntry): boolean {
  return capabilityFlags(model)?.embedding === true
}

/** Modalities from coerced flags (shared by `/props`/list paths). ≥1 defined flag — even all-false — counts as detection; none → `undefined` (fall through, don't pin text-only). */
function modalitiesFromFlags(
  flags: { image?: boolean; video?: boolean; audio?: boolean },
  source: string,
): Sourced<Modality[]> | undefined {
  if (flags.image === undefined && flags.video === undefined && flags.audio === undefined) return undefined
  const out: Modality[] = ["text"]
  if (flags.image) out.push("image")
  if (flags.video) out.push("video")
  if (flags.audio) out.push("audio")
  return { value: out, source }
}

/** Modalities from a models-list entry: flag object, ik `"multimodal"` array, or `architecture.input_modalities`. `undefined` when nothing is reported. */
export function listModalitiesSourced(model: ModelEntry | undefined): Sourced<Modality[]> | undefined {
  const caps = model?.capabilities
  if (Array.isArray(caps)) {
    // Only "multimodal" is a signal; otherwise fall through (don't pin text-only).
    if (caps.includes("multimodal")) return { value: ["text", "image"], source: "capabilities[]" }
  } else if (caps) {
    // Explicit boolean (even false) is authoritative, symmetric with /props — all-false means text-only, no override fall-through.
    const detected = modalitiesFromFlags(
      { image: asBool(caps.image), video: asBool(caps.video), audio: asBool(caps.audio) },
      "capabilities flags",
    )
    if (detected) return detected
    // Flag object present but silent on modalities — fall through.
  }
  const mods = model?.architecture?.input_modalities
  const filtered = mods?.filter((m): m is Modality => m === "text" || m === "image" || m === "video" || m === "audio")
  if (filtered && filtered.length > 0) {
    const deduped = [...new Set(filtered)]
    return {
      // always prepend "text" when absent (other sources do too)
      value: deduped.includes("text") ? deduped : ["text", ...deduped],
      source: "architecture.input_modalities",
    }
  }
  return undefined
}

/** Coerced context field from a models-list entry (malformed → `undefined`, fall through). Shared by single/legacy/generic chains. */
async function fieldContextSourced(
  client: LlamaApiClient,
  modelId: string,
  pick: (model: ModelEntry) => unknown,
  source: string,
): Promise<Sourced<number> | undefined> {
  try {
    const models = await client.models()
    const model = findEntry(models, modelId)
    const value = model ? coerceServerPositiveInt(pick(model)) : undefined
    return value === undefined ? undefined : { value, source }
  } catch {
    return undefined // degrade so the caller's `/props` fallback still runs
  }
}

/** pi's single-mode chain: `meta.n_ctx`, then `/props` runtime values. */
async function singleContext(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  return (
    (await fieldContextSourced(client, modelId, (m) => m.meta?.n_ctx, "meta.n_ctx")) ??
    (await propsContextOrNull(client, modelId))
  )
}

/** pi's legacy chain: `max_model_len` when non-zero, else `/props` `n_ctx`. */
async function legacyContext(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  return (
    (await fieldContextSourced(client, modelId, (m) => m.max_model_len, "max_model_len")) ??
    (await propsContextOrNull(client, modelId))
  )
}

/** Runtime context from `/props`: `n_ctx`, then `default_generation_settings.n_ctx`. */
async function propsContextOrNull(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  try {
    const props = await client.propsForModel(modelId)
    const nCtx = coerceServerPositiveInt(props.n_ctx)
    if (nCtx !== undefined) return { value: nCtx, source: "props.n_ctx" }
    const settings = coerceServerPositiveInt(props.default_generation_settings?.n_ctx)
    if (settings !== undefined) return { value: settings, source: "default_generation_settings.n_ctx" }
  } catch {
    // Degrade to undefined.
  }
  return undefined
}

/** pi's generic/swap chain: `meta.n_ctx` from the models list. */
async function listContext(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  return fieldContextSourced(client, modelId, (m) => m.meta?.n_ctx, "meta.n_ctx")
}

/** pi's router chain: loaded/sleeping → `meta.n_ctx` → `/props` → `context_length`; every other status (`unloaded`, `loading`, `failed`, `unknown`) → CLI `--ctx-size`/`--fit-ctx` (boolean form degrades via NaN) → `context_length`. The non-resident path never consults `/props`. */
async function routerContext(
  client: LlamaApiClient,
  modelId: string,
  statusPromise: Promise<ModelStatus>,
): Promise<Sourced<number> | undefined> {
  let models: ModelEntry[] = []
  try {
    models = await client.models()
  } catch {
    models = []
  }
  const model = findEntry(models, modelId)
  const currentStatus = await statusPromise
  if (currentStatus === "loaded" || currentStatus === "sleeping") {
    // sleeping is resident: keep live `meta.n_ctx`
    const fromMeta = coerceServerPositiveInt(model?.meta?.n_ctx)
    if (fromMeta !== undefined) return { value: fromMeta, source: "meta.n_ctx" }
    return (await propsContextOrNull(client, modelId)) ?? contextLengthSourced(model)
  }
  const args = model?.status?.args
  if (args) {
    // Space (`--ctx-size 4096`) and equals (`--ctx-size=4096`) forms parse; boolean flags parse as NaN and fall through.
    const ctxSize = parseArgNumber(args, "--ctx-size")
    if (ctxSize !== undefined) return { value: ctxSize, source: "--ctx-size" }
    const fitCtx = parseArgNumber(args, "--fit-ctx")
    if (fitCtx !== undefined) return { value: fitCtx, source: "--fit-ctx" }
  }
  return contextLengthSourced(model)
}

/** Parse a numeric CLI-arg value (space or `=` form). Boolean flags (next token is a flag) parse as NaN → `undefined`; values ≤ 0 rejected. */
function parseArgNumber(args: readonly string[], flag: string): number | undefined {
  const index = args.indexOf(flag)
  if (index !== -1) {
    const next = args[index + 1]
    if (next !== undefined) {
      const parsed = Number.parseInt(next, 10)
      if (!Number.isNaN(parsed) && parsed > 0) return parsed
    }
  }
  const prefix = `${flag}=`
  for (const arg of args) {
    if (arg.startsWith(prefix)) {
      const parsed = Number.parseInt(arg.slice(prefix.length), 10)
      if (!Number.isNaN(parsed) && parsed > 0) return parsed
    }
  }
  return undefined
}

function contextLengthSourced(model: ModelEntry | undefined): Sourced<number> | undefined {
  const value = coerceServerPositiveInt(model?.context_length)
  return value === undefined ? undefined : { value, source: "context_length" }
}
