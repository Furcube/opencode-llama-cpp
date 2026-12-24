/** Plugin configuration types: raw inputs (`ctx.options`, env) and resolved values consumed by discovery/lifecycle. */

/** Model reference as carried by session events and request hooks. */
export interface ModelRefLike {
  providerID: string
  id: string
}

/** Per-server configuration as written in the plugin options (raw, unresolved). */
export interface ServerConfigInput {
  /** Server URL. May hold several URLs separated by `;`. */
  url: string
  /** Display name / provider ID suffix; default by source: `server-<n>`, `env-<n>`, or `default`. */
  name?: string
  /** API key. Supports `$ENV`, `${ENV}`, `!command`, and `$$`/`$!` escapes. */
  apiKey?: string
  /** Extra HTTP headers sent with every request to this server. Values support the same syntax as `apiKey`. */
  headers?: Record<string, string>
  /** Per-model overrides for this server (win per field over global); `"*"` is the least-specific base layer. */
  overrides?: Record<string, ModelOverride>
}

/** A server whose URL and secrets are resolved and validated. */
export interface ServerConfig {
  /** Normalized URL: trimmed, trailing slashes and trailing `/v1` segments stripped. */
  url: string
  /** Display name / provider ID suffix. */
  name: string
  /** Resolved API key; undefined when unset or unresolvable. */
  apiKey?: string
  /** Resolved headers; values that could not be resolved are dropped with a warning. */
  headers: Record<string, string>
  /** Per-server model overrides; `"*"` is the least-specific base layer. */
  overrides: Record<string, ModelOverride>
  /** True when the URL came from explicit configuration (options or env); false for the default probe. */
  explicit: boolean
}

/**
 * Per-model overrides, keyed by model ID; `"*"` is the least-specific base layer, always merged field-by-field.
 * `contextSize`/`tools`/`vision`/`reasoning` are DEFAULTS (detected values win); `maxTokens`/`name` always apply.
 */
export interface ModelOverride {
  /** Default context window in tokens when no server endpoint reports one. */
  contextSize?: number
  /** Max output tokens per request (user setting). */
  maxTokens?: number
  /** Default tool support when the server reports none. */
  tools?: boolean
  /** Default image input when detection reports no modalities. */
  vision?: boolean
  /** Default reasoning support when no source reports it. */
  reasoning?: boolean
  /** Display name (user setting). */
  name?: string
}

/** Plugin options as written in the `plugins` entry of opencode.json. All fields optional. */
export interface PluginOptionsInput {
  /** Servers to connect to. Highest-priority source after the env override. */
  servers?: ServerConfigInput[]
  /** Load a model when it is picked in the model selector. Default true. */
  autoloadOnSelect?: boolean
  /** Ensure the model is loaded before dispatching a request. Default true. */
  autoloadOnMessage?: boolean
  /** Tell the model how many llama.cpp slots are free before it spawns subagents. Default true. */
  subagentSlotGuidance?: boolean
  /** Ask llama.cpp for prompt-progress data and show a prefill progress bar in the TUI/GUI. Default true. */
  prefillProgress?: boolean
  /** Uncached-token threshold for showing the prefill bar at once; below it, the bar waits 300 ms. Default 1024; 0 disables the token gate. */
  prefillSignificantTokens?: number
  /** Model sort order. Default "asc". */
  sortBy?: "asc" | "desc"
  /** Substring filter; only models matching at least one entry are exposed. Empty means all. */
  filter?: string[]
  /** Model-list discovery poll interval in ms. Default 30000. */
  pollIntervalMs?: number
  /** Load-progress poll interval in ms. Default 500. */
  loadPollIntervalMs?: number
  /** Max wait for a model load in ms. Default 60000. */
  loadPollTimeoutMs?: number
  /** Per-request HTTP timeout in ms. Default 15000. */
  requestTimeoutMs?: number
  /** Fallback context window in tokens when the server reports none. Default 128000. */
  defaultContextSize?: number
  /** Default max output tokens per request. Default 32768. */
  maxOutputTokens?: number
  /** Per-model overrides, keyed by model ID. */
  overrides?: Record<string, ModelOverride>
}

/** Fully resolved plugin configuration. */
export interface PluginConfig {
  servers: ServerConfig[]
  autoloadOnSelect: boolean
  autoloadOnMessage: boolean
  subagentSlotGuidance: boolean
  prefillProgress: boolean
  prefillSignificantTokens: number
  sortBy: "asc" | "desc"
  filter: string[]
  pollIntervalMs: number
  loadPollIntervalMs: number
  loadPollTimeoutMs: number
  requestTimeoutMs: number
  defaultContextSize: number
  maxOutputTokens: number
  overrides: Record<string, ModelOverride>
}

/** Parse result. Only a non-array `servers` is fatal (`errors`); other problems are warnings with defaults. Check `errors.length === 0` before using `config`. */
export interface ParseResult {
  config: PluginConfig
  /** Fatal problems: `servers` was not an array (the plugin stays inactive). */
  errors: string[]
  /** Non-fatal problems: invalid values fell back to defaults (invalid URLs dropped, unresolvable secrets, invalid scalars/overrides). */
  warnings: string[]
}
