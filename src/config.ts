import { FALLBACK_CTX } from "./constants"
import { normalizeServerUrl, parseUrls } from "./utils/urls"
import { resolveSecret } from "./utils/shell"
import type { ModelOverride, ParseResult, PluginConfig, PluginOptionsInput, ServerConfig } from "./types"

/**
 * Config parsing and validation for the plugin.
 *
 * Sources, in priority order (pi-llama-cpp compatible):
 * 1. `OPENCODE_LLAMA_SERVERS` env var — semicolon-separated URLs.
 * 2. `LLAMA_SERVER_URL` env var — legacy pi-compatible fallback.
 * 3. `options.servers` from the plugin entry in opencode.json.
 * 4. Default probe of `DEFAULT_SERVER_URL`.
 *
 * Validation is dependency-free: server-resolution failures are fatal
 * (`errors` — the plugin stays inactive); every optional scalar and override
 * field falls back to its default with a `warnings` entry, so a single typo
 * can never deactivate the whole integration.
 */

/** Env var holding semicolon-separated server URLs; highest priority. */
export const ENV_SERVERS = "OPENCODE_LLAMA_SERVERS"
/** Legacy pi-compatible env var; used when `OPENCODE_LLAMA_SERVERS` is unset or empty. */
export const ENV_SERVERS_LEGACY = "LLAMA_SERVER_URL"
/** Default llama.cpp server URL probed when nothing is configured. */
export const DEFAULT_SERVER_URL = "http://127.0.0.1:8080"

/**
 * Sane minimums for the polling intervals (M6): a near-zero value would
 * hammer every server with full probe passes (or status probes during
 * loads) as fast as responses arrive. Values below the minimum are clamped
 * with a warning — the reentrancy guard alone does not rate-limit.
 */
const MIN_POLL_INTERVAL_MS = 1_000
const MIN_LOAD_POLL_INTERVAL_MS = 100

/** Defaults for every scalar option; pi-llama-cpp compatible where applicable. */
export const DEFAULTS = {
  autoloadOnSelect: true,
  autoloadOnMessage: true,
  sortBy: "asc",
  pollIntervalMs: 30_000,
  loadPollIntervalMs: 500,
  loadPollTimeoutMs: 60_000,
  requestTimeoutMs: 15_000,
  defaultContextSize: FALLBACK_CTX,
  maxOutputTokens: 32_768,
} as const

/**
 * Parses and validates raw plugin options (`ctx.options`) plus the process
 * environment into a fully resolved {@link PluginConfig}.
 *
 * @param options - Raw options object from the `plugins` entry in opencode.json.
 * @param env - Environment to read server URLs and `$VAR` secrets from; defaults to `process.env`.
 */
export function parseConfig(options: unknown, env: NodeJS.ProcessEnv = process.env): ParseResult {
  const errors: string[] = []
  const warnings: string[] = []
  const record = asRecord(options, "plugin options", warnings) ?? {}

  const servers = resolveServers(record.servers, env, errors, warnings)
  const overrides = parseOverrides(record.overrides, warnings)

  const config: PluginConfig = {
    servers,
    autoloadOnSelect:
      asBoolean(record.autoloadOnSelect, "options.autoloadOnSelect", warnings) ?? DEFAULTS.autoloadOnSelect,
    autoloadOnMessage:
      asBoolean(record.autoloadOnMessage, "options.autoloadOnMessage", warnings) ?? DEFAULTS.autoloadOnMessage,
    sortBy: asSortBy(record.sortBy, "options.sortBy", warnings) ?? DEFAULTS.sortBy,
    filter: asStringArray(record.filter, "options.filter", warnings) ?? [],
    pollIntervalMs:
      clampInterval(
        asPositiveInt(record.pollIntervalMs, "options.pollIntervalMs", warnings),
        MIN_POLL_INTERVAL_MS,
        "options.pollIntervalMs",
        warnings,
      ) ?? DEFAULTS.pollIntervalMs,
    loadPollIntervalMs:
      clampInterval(
        asPositiveInt(record.loadPollIntervalMs, "options.loadPollIntervalMs", warnings),
        MIN_LOAD_POLL_INTERVAL_MS,
        "options.loadPollIntervalMs",
        warnings,
      ) ?? DEFAULTS.loadPollIntervalMs,
    loadPollTimeoutMs:
      asPositiveInt(record.loadPollTimeoutMs, "options.loadPollTimeoutMs", warnings) ?? DEFAULTS.loadPollTimeoutMs,
    requestTimeoutMs:
      asPositiveInt(record.requestTimeoutMs, "options.requestTimeoutMs", warnings) ?? DEFAULTS.requestTimeoutMs,
    defaultContextSize:
      asPositiveInt(record.defaultContextSize, "options.defaultContextSize", warnings) ?? DEFAULTS.defaultContextSize,
    maxOutputTokens:
      asPositiveInt(record.maxOutputTokens, "options.maxOutputTokens", warnings) ?? DEFAULTS.maxOutputTokens,
    overrides,
  }

  return { config, errors, warnings }
}

// ---------------------------------------------------------------------------
// Server resolution
// ---------------------------------------------------------------------------

function resolveServers(input: unknown, env: NodeJS.ProcessEnv, errors: string[], warnings: string[]): ServerConfig[] {
  const warn = (message: string) => warnings.push(message)
  // 1. Env override wins over everything (pi-llama-cpp: env > servers > legacy > default).
  // Whitespace-only values count as unset, so the legacy var is still consulted (B4).
  // Note: env sources are URL-only — apiKey/headers/overrides come from the
  // options path (env vars carry no per-server metadata beyond the URL).
  const envRaw = env[ENV_SERVERS]?.trim() || env[ENV_SERVERS_LEGACY]?.trim() || ""
  if (envRaw.length > 0) {
    const urls = parseUrls(envRaw, warn)
    // Same dedup as the options path: duplicate URLs would collide downstream.
    // Dedup (and the stored URL) use normalizeServerUrl — the same normalizer
    // the HTTP client uses (M3): http://h and http://h/v1 are ONE server.
    const seen = new Set<string>()
    const servers: ServerConfig[] = []
    for (const rawUrl of urls) {
      const url = normalizeServerUrl(rawUrl)
      if (seen.has(url)) {
        warn(`Ignoring duplicate server URL '${url}'`)
        continue
      }
      seen.add(url)
      // Number the servers actually kept, so names never skip.
      servers.push(makeServer(url, `env-${servers.length + 1}`, undefined, {}, {}, true, warnings, env))
    }
    // An env var that is set but yields no usable servers is authoritative:
    // falling through to options/default would silently probe an unintended
    // server and mask the misconfiguration (B3).
    return servers
  }

  // 2. Explicit servers from plugin options. An explicit list (even an empty
  //    one) means "these are the servers" — the default probe only runs when
  //    the option is absent. `null` is a JSON mistake (template leftover),
  //    not an explicit "no servers" — that is `[]` — so it warns and falls
  //    through to the default probe instead of deactivating the plugin (M11,
  //    consistent with the warn-and-recover policy for optional values).
  if (input === null) {
    warnings.push("options.servers is null — treating as unset (use [] to configure no servers)")
  }
  if (input !== undefined && input !== null) {
    const servers: ServerConfig[] = []
    if (!Array.isArray(input)) {
      errors.push("options.servers must be an array")
      return servers
    }
    const seen = new Set<string>()
    const usedNames = new Set<string>()
    for (const entry of input) {
      // Malformed entries are dropped with a warning, not fatal: one bad
      // entry in a multi-server config must not deactivate the valid ones
      // (D1). An explicit list that yields zero servers stays inactive via
      // the empty-list path in the plugin entry.
      const record = asRecord(entry, "options.servers[] entry", warnings)
      if (!record) continue
      const rawUrl = record.url
      if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
        warnings.push("options.servers[] entry is missing a non-empty string url — entry skipped")
        continue
      }
      const name = asString(record.name, "options.servers[].name", warnings)
      // Invalid headers are droppable like other optional fields: warn and
      // continue without them rather than deactivating the whole plugin.
      const headers = asRecord(record.headers, "options.servers[].headers", warnings)
      const serverOverrides = parseOverrides(record.overrides, warnings, "options.servers[].overrides")
      for (const parsedUrl of parseUrls(rawUrl, warn)) {
        // normalizeServerUrl keeps the dedup key identical to the client's
        // base URL (M3): /v1 variants of one server collapse to one entry.
        const url = normalizeServerUrl(parsedUrl)
        if (seen.has(url)) {
          warnings.push(`Ignoring duplicate server URL '${url}'`)
          continue
        }
        seen.add(url)
        // One entry may expand to several URLs; keep names unique so provider IDs never collide.
        const base = name ?? `server-${servers.length + 1}`
        let unique = base
        for (let suffix = 2; usedNames.has(unique); suffix++) unique = `${base}-${suffix}`
        usedNames.add(unique)
        servers.push(makeServer(url, unique, record.apiKey, headers, serverOverrides, true, warnings, env))
      }
    }
    return servers
  }

  // 3. Default probe — nothing configured.
  return [makeServer(DEFAULT_SERVER_URL, "default", undefined, {}, {}, false, warnings, env)]
}

function makeServer(
  url: string,
  name: string,
  apiKeyRaw: unknown,
  headers: Record<string, unknown> | undefined,
  overrides: Record<string, ModelOverride>,
  explicit: boolean,
  warnings: string[],
  env: NodeJS.ProcessEnv,
): ServerConfig {
  const server: ServerConfig = { url, name, headers: {}, overrides, explicit }

  if (apiKeyRaw !== undefined) {
    if (typeof apiKeyRaw !== "string" || apiKeyRaw.trim().length === 0) {
      warnings.push(`Server '${name}': ignored non-string or empty apiKey`)
    } else {
      const apiKey = resolveSecret(apiKeyRaw.trim(), env)
      if (apiKey === undefined) warnings.push(`Server '${name}': could not resolve apiKey — continuing without it`)
      else server.apiKey = apiKey
    }
  }

  if (headers !== undefined) {
    for (const [header, rawValue] of Object.entries(headers)) {
      if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
        warnings.push(`Server '${name}': ignored non-string or empty header '${header}'`)
        continue
      }
      const resolved = resolveSecret(rawValue.trim(), env)
      if (resolved === undefined) warnings.push(`Server '${name}': could not resolve header '${header}' — omitted`)
      else server.headers[header] = resolved
    }
  }

  return server
}

// ---------------------------------------------------------------------------
// Overrides
// ---------------------------------------------------------------------------

function parseOverrides(raw: unknown, warnings: string[], label = "options.overrides"): Record<string, ModelOverride> {
  const record = asRecord(raw, label, warnings)
  if (record === undefined) return {}
  const overrides: Record<string, ModelOverride> = {}
  const seenKeys = new Map<string, string>() // trimmed id -> raw key as written
  for (const [key, value] of Object.entries(record)) {
    const modelID = key.trim()
    if (modelID.length === 0) {
      warnings.push(`${label} contains an empty model ID`)
      continue
    }
    // Keys that trim to the same model ID would silently overwrite; warn so
    // the later-wins behavior is visible.
    const previousKey = seenKeys.get(modelID)
    if (previousKey !== undefined) {
      warnings.push(
        `${label} has duplicate keys '${previousKey}' and '${key}' (both trim to '${modelID}') — the later entry wins`,
      )
    }
    seenKeys.set(modelID, key)
    const entry = asRecord(value, `${label}['${key}']`, warnings)
    if (entry === undefined) continue
    const override: ModelOverride = {}
    const contextSize = asPositiveInt(entry.contextSize, `${label}['${key}'].contextSize`, warnings)
    if (contextSize !== undefined) override.contextSize = contextSize
    const maxTokens = asPositiveInt(entry.maxTokens, `${label}['${key}'].maxTokens`, warnings)
    if (maxTokens !== undefined) override.maxTokens = maxTokens
    const tools = asBoolean(entry.tools, `${label}['${key}'].tools`, warnings)
    if (tools !== undefined) override.tools = tools
    const vision = asBoolean(entry.vision, `${label}['${key}'].vision`, warnings)
    if (vision !== undefined) override.vision = vision
    const reasoning = asBoolean(entry.reasoning, `${label}['${key}'].reasoning`, warnings)
    if (reasoning !== undefined) override.reasoning = reasoning
    const name = asString(entry.name, `${label}['${key}'].name`, warnings)
    if (name !== undefined) override.name = name
    overrides[modelID] = override
  }
  return overrides
}

// ---------------------------------------------------------------------------
// Field validators — each returns undefined for absent values, pushes a
// problem to the given `problems` list (the fatal `errors` list, or the
// non-fatal `warnings` list — invalid values then fall back to defaults).
// ---------------------------------------------------------------------------

function asRecord(value: unknown, label: string, problems: string[]): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problems.push(`${label} must be an object`)
    return undefined
  }
  return value as Record<string, unknown>
}

function asString(value: unknown, label: string, problems: string[]): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim().length === 0) {
    problems.push(`${label} must be a non-empty string`)
    return undefined
  }
  return value.trim()
}

function asBoolean(value: unknown, label: string, problems: string[]): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    problems.push(`${label} must be a boolean`)
    return undefined
  }
  return value
}

function asPositiveInt(value: unknown, label: string, problems: string[]): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    problems.push(`${label} must be a positive integer`)
    return undefined
  }
  return value
}

function asSortBy(value: unknown, label: string, problems: string[]): "asc" | "desc" | undefined {
  if (value === undefined) return undefined
  if (value !== "asc" && value !== "desc") {
    problems.push(`${label} must be "asc" or "desc"`)
    return undefined
  }
  return value
}

/** Clamp a validated interval scalar to its sane minimum, warning when clamped (M6). */
function clampInterval(value: number | undefined, min: number, label: string, warnings: string[]): number | undefined {
  if (value === undefined) return undefined
  if (value < min) {
    warnings.push(`${label}=${value} is below the sane minimum of ${min} ms — clamped`)
    return min
  }
  return value
}

function asStringArray(value: unknown, label: string, problems: string[]): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    problems.push(`${label} must be an array of non-empty strings`)
    return undefined
  }
  return (value as string[]).map((item) => item.trim())
}

/** Convenience re-export so callers can type the raw options shape. */
export type { PluginOptionsInput }
