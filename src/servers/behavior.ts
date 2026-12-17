import { ApiError, errorMessage, LlamaApiClient } from "../api/client"
import { asErrorBody, type ErrorBody, type ModelCapabilitiesFlags, type ModelEntry } from "../api/endpoints"
import { FALLBACK_CTX, THINKING_LEVELS } from "../constants"
import type { ModelOverride } from "../types"
import { coercePositiveInt } from "../utils/numbers"
import { findOverrideForModel } from "../utils/overrides"
import type { ServerMode } from "./detect"

/**
 * Per-mode server behavior, ported from pi-llama-cpp's `src/servers/*` class
 * hierarchy to plain functions. One {@link ServerBehavior} per connected
 * server, selected by the detected {@link ServerMode}.
 *
 * Rules that never reject: every resolver degrades to a safe default instead
 * of throwing, so discovery can always build a model inventory. Only the
 * lifecycle methods (`load`/`unload`) throw, and only on real failures.
 */

/** Input modalities the plugin can declare for a discovered model. */
export type Modality = "text" | "image" | "video" | "audio"

/**
 * Model load state, mirroring pi-llama-cpp's `Status` enum. `unknown` is
 * plugin-specific: the state could not be determined (both status endpoints
 * failed) — pollers keep waiting instead of short-circuiting on a false
 * "unloaded", and the tool reports it honestly.
 */
export type ModelStatus = "loaded" | "loading" | "failed" | "sleeping" | "unloaded" | "unmanaged" | "unknown"

/** Thrown when a lifecycle wait is cancelled by the caller's abort signal. */
export class CancelledError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CancelledError"
  }
}

export interface BehaviorOptions {
  /** Per-model overrides (field-level layering of all matching keys; see
   * findOverrideForModel — the "*" wildcard is the least-specific base). */
  overrides?: Record<string, ModelOverride>
  /** Final context-size fallback; falls back to FALLBACK_CTX when unset. */
  defaultContextSize: number
  /** Load-progress poll interval in ms. */
  loadPollIntervalMs: number
  /** Max wait for a load/unload in ms. */
  loadPollTimeoutMs: number
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable for tests. */
  now?: () => number
}

export interface ServerBehavior {
  readonly mode: ServerMode
  /** Resolve one model's load state. */
  status(modelId: string): Promise<ModelStatus>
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
  readonly supportsLoad: boolean
  readonly supportsUnload: boolean
  /** Load a model and wait until it is ready. Throws on failure/timeout. */
  load(modelId: string, signal?: AbortSignal): Promise<void>
  /** Unload a model and wait until it is released. Throws on failure/timeout. */
  unload(modelId: string, signal?: AbortSignal): Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Modes that expose the llama.cpp `/props` family. */
function usesProps(mode: ServerMode): boolean {
  return mode === "single" || mode === "legacy" || mode === "router"
}

export function behaviorFor(mode: ServerMode, client: LlamaApiClient, options: BehaviorOptions): ServerBehavior {
  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? (() => Date.now())
  const fallbackCtx = options.defaultContextSize > 0 ? options.defaultContextSize : FALLBACK_CTX
  const overrideOf = (modelId: string) => findOverrideForModel(options.overrides, modelId)
  const propsFamily = usesProps(mode)

  // ---------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------

  async function llamaCppStatus(modelId: string): Promise<ModelStatus> {
    try {
      // Live: status must report current state, never the discovery-pass memo.
      return statusFromProps(await client.propsForModel(modelId, { live: true }))
    } catch (err) {
      if (err instanceof ApiError) {
        // llama.cpp builds answer 404 for models they do not serve.
        if (err.status === 404) return "unloaded"
        if (err.status === 503) return "loading"
        // llama.cpp routers answer HTTP 400 with {error:{code,message}} for
        // unloaded models — the body carries the same signal as props.error.
        const body = asErrorBody(err.body)
        if (body) return statusFromProps({ error: body })
      }
      return "failed"
    }
  }

  async function swapStatus(modelId: string): Promise<ModelStatus> {
    if (await isPeerModel(client, modelId)) return "unmanaged"
    // /v1/models reports any starting process as "loaded", so consult
    // /running first to distinguish loading from fully loaded.
    try {
      // running() is undefined for an empty 2xx body — optional chaining.
      const response = await client.running()
      const entry = response?.running?.find((r) => r.model === modelId)
      if (entry) {
        if (entry.state === "starting") return "loading"
        if (entry.state === "ready") return "loaded"
        // stopping: the process is still loaded and on its way out. Report it
        // as "loading" (in transition) so pollers keep waiting for the actual
        // end state instead of short-circuiting on a half-done transition.
        if (entry.state === "stopping") return "loading"
      }
    } catch {
      // Fall through to /v1/models status.
    }
    try {
      const models = await client.models()
      const model = models.find((m) => m.id === modelId)
      return model?.status?.value === "loaded" ? "loaded" : "unloaded"
    } catch {
      // Both status endpoints failed: the state is genuinely unknown. A
      // false "unloaded" here would short-circuit unload polls to a bogus
      // success while the server may still hold the model (D4).
      return "unknown"
    }
  }

  async function status(modelId: string): Promise<ModelStatus> {
    if (mode === "llama-swap") return swapStatus(modelId)
    if (mode === "generic") return "unmanaged"
    return llamaCppStatus(modelId)
  }

  // ---------------------------------------------------------------------
  // Capabilities (modalities)
  // ---------------------------------------------------------------------

  /**
   * Detected input modalities, or undefined when no source (props, list
   * metadata) reported anything for this model.
   */
  async function detectCapabilities(modelId: string): Promise<Modality[] | undefined> {
    if (propsFamily) {
      try {
        const props = await client.propsForModel(modelId)
        if (props.modalities !== undefined) {
          const out: Modality[] = ["text"]
          if (props.modalities.vision) out.push("image")
          if (props.modalities.video) out.push("video")
          if (props.modalities.audio) out.push("audio")
          return out
        }
        // Props answered but said nothing about modalities (partial props,
        // error bodies that pass asProps): fall through to the models list
        // — and ultimately the vision override — instead of silently
        // registering text-only (M1). An explicit `modalities: {...}` above
        // (including all-false) still counts as detection.
      } catch {
        // Fall through to the models list.
      }
    }
    try {
      const models = await client.models()
      const model = models.find((m) => m.id === modelId)
      if (!model) return undefined
      return listModalities(model)
    } catch {
      return undefined
    }
  }

  /**
   * Input modalities. Detection wins; the vision override is a DEFAULT that
   * applies only when detection reported nothing.
   */
  async function capabilities(modelId: string): Promise<Modality[]> {
    const detected = await detectCapabilities(modelId)
    if (detected) return detected
    const vision = overrideOf(modelId)?.vision
    if (vision === true) return ["text", "image"]
    return ["text"]
  }

  // ---------------------------------------------------------------------
  // Context size
  // ---------------------------------------------------------------------

  /**
   * Context window. Detection wins; the contextSize override is a DEFAULT
   * for when no server endpoint reported a value; then the config fallback.
   */
  async function contextSize(modelId: string): Promise<number> {
    const detected = await detectContextSize(modelId)
    if (detected !== undefined) return detected
    const override = overrideOf(modelId)?.contextSize
    if (override && override > 0) return override
    return fallbackCtx
  }

  async function detectContextSize(modelId: string): Promise<number | undefined> {
    try {
      if (mode === "router") return await routerContext(client, modelId, status)
      if (mode === "legacy") return await legacyContext(client, modelId)
      if (mode === "single") return await singleContext(client, modelId)
      return await listContext(client, modelId)
    } catch {
      return undefined
    }
  }

  // ---------------------------------------------------------------------
  // Reasoning & tools
  // ---------------------------------------------------------------------

  async function reasoningLevels(modelId: string): Promise<string[]> {
    // Reasoning models expose effort levels; non-reasoning ones expose none.
    if (!(await supportsReasoning(modelId))) return []
    try {
      if (mode === "llama-swap") {
        const models = await client.models()
        const levels = models.find((m) => m.id === modelId)?.meta?.llamaswap?.reasoning_effort_levels
        return levels && levels.length > 0 ? levels : [...THINKING_LEVELS]
      }
      if (propsFamily) {
        try {
          const props = await client.propsForModel(modelId)
          const caps = props.chat_template_caps
          if (
            caps?.supports_reasoning_effort &&
            caps.reasoning_effort_levels &&
            caps.reasoning_effort_levels.length > 0
          ) {
            return caps.reasoning_effort_levels
          }
        } catch {
          // Fall through to the models list.
        }
      }
      const models = await client.models()
      const efforts = capabilityFlags(models.find((m) => m.id === modelId))?.reasoning_efforts
      return efforts && efforts.length > 0 ? efforts : [...THINKING_LEVELS]
    } catch {
      return [...THINKING_LEVELS]
    }
  }

  /** Detected reasoning support, or undefined when no source reported it. */
  async function detectReasoning(modelId: string): Promise<boolean | undefined> {
    try {
      if (mode === "llama-swap") {
        const models = await client.models()
        return models.find((m) => m.id === modelId)?.meta?.llamaswap?.supports_reasoning
      }
      const models = await client.models()
      return capabilityFlags(models.find((m) => m.id === modelId))?.reasoning
    } catch {
      return undefined
    }
  }

  /**
   * Whether the model reasons. Detection wins; the reasoning override is a
   * DEFAULT for when detection reported nothing. The final default is true
   * for the llama.cpp family (pi-llama-cpp parity — they handle
   * `reasoning_effort`); generic (unknown-shape) servers report nothing about
   * reasoning, so advertising variants there would be misleading and the
   * `reasoning_effort` body field may be rejected.
   */
  async function supportsReasoning(modelId: string): Promise<boolean> {
    const detected = await detectReasoning(modelId)
    if (detected !== undefined) return detected
    return overrideOf(modelId)?.reasoning ?? mode !== "generic"
  }

  /** Detected tool support, or undefined when no source reported it. */
  async function detectTools(modelId: string): Promise<boolean | undefined> {
    try {
      if (propsFamily) {
        try {
          const props = await client.propsForModel(modelId)
          const caps = props.chat_template_caps
          if (caps?.supports_tool_calls !== undefined) {
            return caps.supports_tool_calls
          }
          // Some builds report the older `supports_tools` flag name.
          if (caps?.supports_tools !== undefined) {
            return caps.supports_tools
          }
        } catch {
          // Fall through to the models list.
        }
      }
      const models = await client.models()
      return capabilityFlags(models.find((m) => m.id === modelId))?.tools
    } catch {
      return undefined
    }
  }

  /**
   * Whether the model supports tool calls. Detection wins; the tools
   * override is a DEFAULT for when detection reported nothing; undefined
   * when neither reported anything.
   */
  async function toolsSupported(modelId: string): Promise<boolean | undefined> {
    const detected = await detectTools(modelId)
    if (detected !== undefined) return detected
    return overrideOf(modelId)?.tools
  }

  // ---------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------

  const supportsLoad = mode !== "generic"
  const supportsUnload = mode === "router" || mode === "llama-swap"

  async function pollStatus(
    modelId: string,
    target: ModelStatus,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): Promise<void> {
    const action = target === "loaded" ? "loading" : "unloading"
    // Callers that already spent part of the load budget (the blocking
    // swapLoad wait) pass a shared deadline so the worst case stays at one
    // loadPollTimeoutMs instead of ~2x (M9).
    const deadline = deadlineAt ?? now() + options.loadPollTimeoutMs
    for (;;) {
      // Cooperative stop: the tool path passes its call signal so a user
      // interrupt does not wait out the full load timeout.
      if (signal?.aborted) throw new CancelledError(`Model ${action} was cancelled`)
      const current = await status(modelId)
      if (current === target || (target === "loaded" && current === "sleeping")) return
      // "failed" while waiting for a LOAD is a genuine failure — fail fast.
      // While waiting for an UNLOAD the model is being torn down and
      // transiently reports "failed" (real routers answer HTTP 500 "proxy
      // error" while the process dies); that is not a reliable terminal
      // signal, so keep polling until the model is gone or the deadline hits.
      if (current === "failed" && target === "loaded") {
        throw new Error(`Model ${action} failed: ${modelId}`)
      }
      const remaining = deadline - now()
      if (remaining <= 0) {
        throw new Error(`Model ${action} timed out after ${options.loadPollTimeoutMs} ms: ${modelId}`)
      }
      // Sleep at most the remaining time, then re-check: the overshoot past
      // the deadline is bounded by one status request, not a full interval.
      await sleep(Math.min(options.loadPollIntervalMs, remaining))
      if (now() >= deadline) {
        throw new Error(`Model ${action} timed out after ${options.loadPollTimeoutMs} ms: ${modelId}`)
      }
    }
  }

  async function load(modelId: string, signal?: AbortSignal): Promise<void> {
    if (mode === "generic") return
    if (signal?.aborted) throw new CancelledError("Model loading was cancelled")
    if (mode === "llama-swap") {
      if (await isPeerModel(client, modelId)) return
      // One shared load budget for the blocking wait AND the status poll
      // (M9): the documented "max wait for a model load" is respected even
      // in the worst case.
      const deadline = now() + options.loadPollTimeoutMs
      try {
        // The upstream call blocks until llama-swap finishes loading, so it
        // is bounded by the load timeout rather than the request timeout.
        await client.swapLoad(modelId, options.loadPollTimeoutMs)
      } catch (err) {
        // swapLoad surfaces classified ApiErrors (request() classifies every
        // fetch-level failure) — check the kind, NOT isTimeoutError (which
        // only recognizes raw fetch errors; ApiError.name is "ApiError").
        if (err instanceof ApiError && err.kind === "timeout") {
          throw new Error(`Model loading timed out after ${options.loadPollTimeoutMs} ms: ${modelId}`, { cause: err })
        }
        throw new Error(`Model loading failed: ${modelId}`, { cause: err })
      }
      await pollStatus(modelId, "loaded", signal, deadline)
      return
    }
    // llama.cpp family: skip the POST when a load is already in flight or the
    // model is resident, then wait for readiness.
    const current = await status(modelId)
    if (current === "loaded" || current === "sleeping") return
    if (current !== "loading") {
      try {
        await client.loadModel(modelId)
      } catch (err) {
        throw new Error(`Model loading failed: ${modelId} (${errorMessage(err)})`, { cause: err })
      }
    }
    await pollStatus(modelId, "loaded", signal)
    return
  }

  async function unload(modelId: string, signal?: AbortSignal): Promise<void> {
    if (!supportsUnload) return
    if (signal?.aborted) throw new CancelledError("Model unloading was cancelled")
    if (mode === "llama-swap") {
      if (await isPeerModel(client, modelId)) return
      try {
        await client.swapUnload(modelId)
      } catch (err) {
        throw new Error(`Model unload failed: ${modelId} (${errorMessage(err)})`, { cause: err })
      }
      await pollStatus(modelId, "unloaded", signal)
      return
    }
    // Router: models in any other state emit no "unloaded" transition, so
    // short-circuit them instead of polling until the timeout.
    const current = await status(modelId)
    if (current !== "loaded" && current !== "sleeping") return
    try {
      await client.unloadModel(modelId)
    } catch (err) {
      throw new Error(`Model unload failed: ${modelId} (${errorMessage(err)})`, { cause: err })
    }
    await pollStatus(modelId, "unloaded", signal)
  }

  return {
    mode,
    status,
    capabilities,
    contextSize,
    reasoningLevels,
    supportsReasoning,
    toolsSupported,
    supportsLoad,
    supportsUnload,
    load,
    unload,
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** True when llama-swap does not manage the model (remote peer). */
export async function isPeerModel(client: LlamaApiClient, modelId: string): Promise<boolean> {
  try {
    const models = await client.models()
    return models.find((m) => m.id === modelId)?.meta?.llamaswap?.type === "peer"
  } catch {
    return false
  }
}

/** Map a props response (or its error body) to a load status. */
function statusFromProps(props: { is_sleeping?: boolean; error?: ErrorBody }): ModelStatus {
  if (props.is_sleeping) return "sleeping"
  const error = props.error
  if (!error) return "loaded"
  // Some builds report error.code as a string rather than a number.
  const raw = error.code
  const code = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN
  if (code === 503) return "loading"
  // llama.cpp-family builds answer HTTP 400 with {error:{code,message}} for
  // unloaded models. Derivatives may rephrase the message, so match it
  // loosely and accept the generic bad_request type as the same signal.
  if (code === 400 && (/not loaded/i.test(error.message ?? "") || error.type === "bad_request")) return "unloaded"
  return "failed"
}

/** Capability flags object of a models-list entry (ik_llama arrays -> undefined). */
function capabilityFlags(model: ModelEntry | undefined): ModelCapabilitiesFlags | undefined {
  const caps = model?.capabilities
  if (caps === undefined || Array.isArray(caps)) return undefined
  return caps
}

/**
 * True when a models-list entry reports itself as an embedding model
 * (llama.cpp flag object). Embedding models are not chat models and are
 * not offered for sessions, so discovery skips them.
 */
export function isEmbeddingModel(model: ModelEntry): boolean {
  return capabilityFlags(model)?.embedding === true
}

/**
 * Modalities from a models-list entry, covering the observed shapes:
 * - llama.cpp builds: `capabilities` flag object (`image`, `video`)
 * - ik_llama.cpp: `capabilities` string array containing `"multimodal"`
 * - llama-swap / OpenRouter style: `architecture.input_modalities`
 * Returns undefined when the entry reports no modality information at all.
 */
export function listModalities(model: ModelEntry | undefined): Modality[] | undefined {
  const caps = model?.capabilities
  if (Array.isArray(caps)) {
    return caps.includes("multimodal") ? ["text", "image"] : ["text"]
  }
  if (caps) {
    const out: Modality[] = ["text"]
    let reported = false
    // An explicit flag (including an explicit false) is authoritative
    // detection — symmetric with the /props path, so an all-false flags
    // object means text-only and does NOT fall through to the vision
    // override.
    if (caps.image !== undefined) {
      reported = true
      if (caps.image) out.push("image")
    }
    if (caps.video !== undefined) {
      reported = true
      if (caps.video) out.push("video")
    }
    if (caps.audio !== undefined) {
      reported = true
      if (caps.audio) out.push("audio")
    }
    if (reported) return out
    // Flag object present but silent on modalities — fall through.
  }
  const mods = model?.architecture?.input_modalities
  const filtered = mods?.filter((m): m is Modality => m === "text" || m === "image" || m === "video" || m === "audio")
  if (filtered && filtered.length > 0) return [...new Set(filtered)]
  return undefined
}

/**
 * Read a context field off the model's models-list entry, coerced (M2):
 * malformed values yield undefined so the caller falls through to the next
 * source instead of reaching the host. Shared by the single/legacy/generic
 * chains — they differ only in the field read and whether `/props` extends
 * the result.
 */
async function fieldContext(
  client: LlamaApiClient,
  modelId: string,
  pick: (model: ModelEntry) => unknown,
): Promise<number | undefined> {
  const models = await client.models()
  const model = models.find((m) => m.id === modelId)
  return model ? coercePositiveInt(pick(model)) : undefined
}

/** pi's single-mode chain: `meta.n_ctx`, extended with `/props` runtime values. */
async function singleContext(client: LlamaApiClient, modelId: string): Promise<number | undefined> {
  return (await fieldContext(client, modelId, (m) => m.meta?.n_ctx)) ?? (await propsContextOrNull(client, modelId))
}

/** pi's legacy chain: `max_model_len` when non-zero, else `/props` `n_ctx`. */
async function legacyContext(client: LlamaApiClient, modelId: string): Promise<number | undefined> {
  return (await fieldContext(client, modelId, (m) => m.max_model_len)) ?? (await propsContextOrNull(client, modelId))
}

/** Runtime context from `/props`: `n_ctx`, then `default_generation_settings.n_ctx`. */
async function propsContextOrNull(client: LlamaApiClient, modelId: string): Promise<number | undefined> {
  try {
    const props = await client.propsForModel(modelId)
    const nCtx = coercePositiveInt(props.n_ctx)
    if (nCtx !== undefined) return nCtx
    const settings = coercePositiveInt(props.default_generation_settings?.n_ctx)
    if (settings !== undefined) return settings
  } catch {
    // Degrade to undefined.
  }
  return undefined
}

/** pi's generic/swap chain: `meta.n_ctx` from the models list. */
async function listContext(client: LlamaApiClient, modelId: string): Promise<number | undefined> {
  return fieldContext(client, modelId, (m) => m.meta?.n_ctx)
}

/**
 * pi's router chain: `meta.n_ctx` when loaded, else parse the server's CLI
 * args for `--ctx-size` (upstream `--fit-ctx` is a boolean flag without a
 * value — the value form is handled defensively; the boolean form degrades
 * through NaN to the fallback). Extended with the router's
 * `context_length` field and `/props` runtime values as fallbacks.
 */
async function routerContext(
  client: LlamaApiClient,
  modelId: string,
  status: (modelId: string) => Promise<ModelStatus>,
): Promise<number | undefined> {
  let models: ModelEntry[] = []
  try {
    models = await client.models()
  } catch {
    models = []
  }
  const model = models.find((m) => m.id === modelId)
  if ((await status(modelId)) === "loaded") {
    const fromMeta = coercePositiveInt(model?.meta?.n_ctx)
    if (fromMeta !== undefined) return fromMeta
    return (await propsContextOrNull(client, modelId)) ?? contextLength(model)
  }
  const args = model?.status?.args
  if (args) {
    // Space-separated (`--ctx-size 4096`) and equals (`--ctx-size=4096`)
    // forms both parse; boolean flags (next token is another flag) parse as
    // NaN and fall through to the fallback chain.
    const ctxSize = parseArgNumber(args, "--ctx-size")
    if (ctxSize !== undefined) return ctxSize
    const fitCtx = parseArgNumber(args, "--fit-ctx")
    if (fitCtx !== undefined) return fitCtx
  }
  return contextLength(model)
}

/**
 * Parse a numeric CLI-argument value from a model's reported args: the
 * space-separated form (`--ctx-size 4096`) and the equals form
 * (`--ctx-size=4096`). A boolean flag whose next token is another flag
 * parses as NaN and yields undefined. Values <= 0 are rejected (every other
 * context source guards `> 0`; a negative/zero context would corrupt host
 * token budgeting).
 */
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

function contextLength(model: ModelEntry | undefined): number | undefined {
  return coercePositiveInt(model?.context_length)
}
