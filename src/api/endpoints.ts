/**
 * Response shapes of the llama.cpp server endpoints we consume.
 *
 * Types are deliberately loose where servers disagree (llama.cpp builds,
 * ik_llama.cpp, llama-swap, and derivatives each add fields); runtime guards
 * narrow only what the plugin actually branches on.
 */

/** Error object as returned by llama.cpp-family servers (`{"error": {...}}`). */
export interface ErrorBody {
  message?: string
  type?: string
  /** Numeric or string code; llama.cpp uses 503 (loading) and 400 (not loaded). */
  code?: number | string | null
}

/** `GET /health` */
export interface HealthResponse {
  status?: string
  /** Model id -> state map (e.g. `"resident"`), present on llama.cpp builds. */
  models?: Record<string, string>
}

/** `chat_template_caps` block of `/props`: what the chat template supports. */
export interface ChatTemplateCaps {
  supports_tools?: boolean
  supports_tool_calls?: boolean
  supports_system_role?: boolean
  supports_parallel_tool_calls?: boolean
  supports_preserve_reasoning?: boolean
  supports_string_content?: boolean
  supports_typed_content?: boolean
  supports_object_arguments?: boolean
  supports_reasoning_effort?: boolean
  reasoning_effort_levels?: string[]
}

/** `GET /props` (and `GET /props?model=<id>&autoload=false`). */
export interface PropsResponse {
  build_info?: string
  model_path?: string
  /** `"llama-swap"` on llama-swap instances; the mode discriminator. */
  src?: string
  /** `"router"` on llama.cpp routers; otherwise `"model"` or absent. */
  role?: string
  /** Runtime context size; absent on some builds (use `default_generation_settings.n_ctx`). */
  n_ctx?: number
  is_sleeping?: boolean
  total_slots?: number
  model_alias?: string
  modalities?: { vision?: boolean; video?: boolean; audio?: boolean }
  chat_template_caps?: ChatTemplateCaps
  default_generation_settings?: { n_ctx?: number; params?: Record<string, unknown> }
  /** Present when the request itself failed (e.g. model not loaded). */
  error?: ErrorBody
}

/** llama-swap metadata block forwarded in `/v1/models` `meta.llamaswap`. */
export interface ModelMetaLlamaSwap {
  /** `"peer"` marks a remote model llama-swap does not manage. */
  type?: string
  reasoning_effort_levels?: string[]
  reasoning_effort_default?: string
  supports_reasoning?: boolean
}

/** `/v1/models` entry `meta` block. */
export interface ModelMeta {
  n_ctx?: number
  llamaswap?: ModelMetaLlamaSwap
}

/** `/v1/models` entry `architecture` block (llama-swap / OpenRouter-style). */
export interface ModelArchitecture {
  input_modalities?: string[]
}

/** `/v1/models` entry `status` block (router mode; carries CLI args when unloaded). */
export interface ModelStatusInfo {
  value?: string
  args?: string[]
}

/**
 * `capabilities` block of some llama.cpp builds: an
 * object of boolean feature flags. ik_llama.cpp instead reports a plain
 * string array (e.g. `["multimodal"]`); see {@link ModelEntry.capabilities}.
 */
export interface ModelCapabilitiesFlags {
  chat?: boolean
  tools?: boolean
  reasoning?: boolean
  grammar?: boolean
  embedding?: boolean
  image?: boolean
  video?: boolean
  audio?: boolean
  decision?: unknown
  reasoning_efforts?: string[] | null
}

/** One entry of `GET /v1/models` `data`. */
export interface ModelEntry {
  id: string
  object?: string
  created?: number
  owned_by?: string
  /** Training/full context length; 0 means "not reported" on some builds. */
  max_model_len?: number
  /**
   * Effective runtime context reported by llama.cpp routers (tracks the
   * configured `--ctx-size`, clamped by KV-cache constraints when loaded).
   */
  context_length?: number
  meta?: ModelMeta
  architecture?: ModelArchitecture
  status?: ModelStatusInfo
  /** Load state on llama.cpp builds (e.g. `"resident"`). */
  state?: string
  /** Feature flags (llama.cpp builds) or a capability string array (ik_llama.cpp). */
  capabilities?: ModelCapabilitiesFlags | string[]
}

/** `GET /v1/models` (and `GET /models` on llama.cpp builds). */
export interface ModelsListResponse {
  object?: string
  /** Required in practice: `asModelsList` only returns the list when `data`
   * is an array (the cast below enforces the narrowing). */
  data: ModelEntry[]
}

/** One entry of `GET /running` (llama-swap). */
export interface RunningEntry {
  model?: string
  /** `"starting"` | `"ready"` | `"stopping"` on llama-swap. */
  state?: string
}

/** `GET /running` (llama-swap). */
export interface RunningResponse {
  running?: RunningEntry[]
}

// ---------------------------------------------------------------------------
// Runtime guards
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isModelEntry(value: unknown): value is ModelEntry {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0
}

/**
 * Narrow an unknown body to a models list. Returns `undefined` when the body
 * is not a plausible list response, so callers can degrade instead of crash.
 */
export function asModelsList(body: unknown): ModelsListResponse | undefined {
  if (!isRecord(body)) return undefined
  if (!Array.isArray(body.data)) return undefined
  // data is validated as an array above; the double cast carries the
  // narrowing past Record<string, unknown> (data is required on the type).
  return body as unknown as ModelsListResponse
}

/** Extract a props body; `undefined` when the response is not a JSON object (e.g. HTML). */
export function asProps(body: unknown): PropsResponse | undefined {
  return isRecord(body) ? (body as PropsResponse) : undefined
}

/** Extract error details from an unknown error body. */
export function asErrorBody(body: unknown): ErrorBody | undefined {
  if (!isRecord(body)) return undefined
  const raw = body.error
  if (typeof raw === "string") return { message: raw }
  if (isRecord(raw)) return raw as ErrorBody
  return undefined
}
