/**
 * Shared types for plugin configuration and resolved state.
 *
 * Raw inputs come from the plugin's `plugins` entry in opencode.json
 * (`ctx.options`) and environment variables; resolved values are what the
 * discovery and lifecycle layers consume.
 */

/** Per-server configuration as written in the plugin options (raw, unresolved). */
export interface ServerConfigInput {
  /** Server URL. May hold several URLs separated by `;`. */
  url: string
  /** Display name; also used as the provider ID suffix. Defaults to `server-<n>`. */
  name?: string
  /** API key. Supports `$ENV`, `${ENV}`, `!command`, and `$$`/`$!` escapes. */
  apiKey?: string
  /** Extra HTTP headers sent with every request to this server. Values support the same syntax as `apiKey`. */
  headers?: Record<string, string>
  /**
   * Per-model overrides for models discovered on THIS server; they take
   * precedence over the global `overrides` for the same key. The special
   * key `"*"` acts as a server-wide default (applied when nothing more
   * specific matches).
   */
  overrides?: Record<string, ModelOverride>
}

/** A server whose URL and secrets are resolved and validated. */
export interface ServerConfig {
  /** Normalized URL: trimmed, trailing slashes stripped. */
  url: string
  /** Display name / provider ID suffix. */
  name: string
  /** Resolved API key; undefined when unset or unresolvable. */
  apiKey?: string
  /** Resolved headers; values that could not be resolved are dropped with a warning. */
  headers: Record<string, string>
  /** Per-server model overrides; `"*"` is the server-wide default key. */
  overrides: Record<string, ModelOverride>
  /** True when the URL came from explicit configuration (options or env); false for the default probe. */
  explicit: boolean
}

/**
 * Per-model overrides, keyed by model ID. The special key `"*"` acts as a
 * default applied when no key matches a model ID.
 *
 * Semantics: `contextSize`, `tools`, `vision` and `reasoning` are DEFAULTS —
 * they apply only when server detection reported no value for the field;
 * detected values always win. `maxTokens` and `name` are pure user settings
 * (nothing is detected for them) and always apply.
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

/**
 * Result of parsing plugin options.
 *
 * `config` is always usable: server-resolution failures are the only fatal
 * problems (`errors` — the plugin stays inactive); every optional scalar and
 * override field falls back to its default and is reported in `warnings`.
 */
export interface ParseResult {
  config: PluginConfig
  /** Fatal problems: servers could not be resolved (the plugin stays inactive). */
  errors: string[]
  /** Non-fatal problems: invalid values fell back to defaults (invalid URLs
   * dropped, unresolvable secrets, invalid scalars/overrides). */
  warnings: string[]
}
