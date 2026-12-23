import { FALLBACK_CTX } from "./constants.ts"
import { normalizeServerUrl, parseUrls } from "./utils/urls.ts"
import { uniqueId } from "./utils/unique-id.ts"
import { resolveSecret } from "./utils/shell.ts"
import type { ModelOverride, ParseResult, PluginConfig, ServerConfig } from "./types.ts"

/**
 * Config parsing (pi priority): `OPENCODE_LLAMA_SERVERS` → `LLAMA_SERVER_URL`
 * → `options.servers` → default probe. Only a non-array `servers` is fatal;
 * other problems warn and fall back, so one typo cannot deactivate the plugin.
 */

/** Env var holding semicolon-separated server URLs; highest priority. */
export const ENV_SERVERS = "OPENCODE_LLAMA_SERVERS"
/** Legacy pi-compatible env var; used when `OPENCODE_LLAMA_SERVERS` is unset or empty. */
export const ENV_SERVERS_LEGACY = "LLAMA_SERVER_URL"
/** Default llama.cpp server URL probed when nothing is configured. */
export const DEFAULT_SERVER_URL = "http://127.0.0.1:8080"

/** Sane minimums: near-zero intervals would hammer servers; near-zero timeouts would fail everything. Clamped with a warning. */
const MIN_POLL_INTERVAL_MS = 1_000
const MIN_LOAD_POLL_INTERVAL_MS = 100
const MIN_LOAD_POLL_TIMEOUT_MS = 1_000
const MIN_REQUEST_TIMEOUT_MS = 100
/** `setInterval`/`setTimeout`/`AbortSignal.timeout` treat values above `2^31 - 1` as 1 ms; clamp interval/timeout scalars to it. */
const MAX_TIMER_MS = 2_147_483_647

/** HTTP token characters for a header name (RFC 9110 `token`); `fetch` throws on anything else. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** True when a value contains a control character (`\x00`–`\x1F`, `\x7F`), invalid in header values and API keys. */
function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Defaults for every scalar option; pi-llama-cpp compatible where applicable. */
export const DEFAULTS = {
  autoloadOnSelect: true,
  autoloadOnMessage: true,
  subagentSlotGuidance: true,
  sortBy: "asc",
  pollIntervalMs: 30_000,
  loadPollIntervalMs: 500,
  loadPollTimeoutMs: 60_000,
  requestTimeoutMs: 15_000,
  defaultContextSize: FALLBACK_CTX,
  maxOutputTokens: 32_768,
} as const

/** Parse `ctx.options` + env into a resolved {@link PluginConfig}. */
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
    subagentSlotGuidance:
      asBoolean(record.subagentSlotGuidance, "options.subagentSlotGuidance", warnings) ?? DEFAULTS.subagentSlotGuidance,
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
      clampInterval(
        asPositiveInt(record.loadPollTimeoutMs, "options.loadPollTimeoutMs", warnings),
        MIN_LOAD_POLL_TIMEOUT_MS,
        "options.loadPollTimeoutMs",
        warnings,
      ) ?? DEFAULTS.loadPollTimeoutMs,
    requestTimeoutMs:
      clampInterval(
        asPositiveInt(record.requestTimeoutMs, "options.requestTimeoutMs", warnings),
        MIN_REQUEST_TIMEOUT_MS,
        "options.requestTimeoutMs",
        warnings,
      ) ?? DEFAULTS.requestTimeoutMs,
    defaultContextSize:
      asPositiveInt(record.defaultContextSize, "options.defaultContextSize", warnings) ?? DEFAULTS.defaultContextSize,
    maxOutputTokens:
      asPositiveInt(record.maxOutputTokens, "options.maxOutputTokens", warnings) ?? DEFAULTS.maxOutputTokens,
    overrides,
  }

  return { config, errors, warnings }
}

// Server resolution

function resolveServers(input: unknown, env: NodeJS.ProcessEnv, errors: string[], warnings: string[]): ServerConfig[] {
  const warn = (message: string) => warnings.push(message)
  // Env wins (whitespace-only counts as unset); env is URL-only — no apiKey/headers/overrides.
  const envRaw = env[ENV_SERVERS]?.trim() || env[ENV_SERVERS_LEGACY]?.trim() || ""
  if (envRaw.length > 0) {
    const urls = parseUrls(envRaw, warn)
    // Dedup with normalizeServerUrl (client's normalizer): http://h and http://h/v1 are one server.
    const seen = new Set<string>()
    const servers: ServerConfig[] = []
    for (const rawUrl of urls) {
      // Number the servers actually kept, so names never skip.
      pushServerOnce(seen, servers, rawUrl, warn, (url) =>
        makeServer(url, `env-${servers.length + 1}`, { headers: {} }, {}, true),
      )
    }
    // Set-but-unusable env is authoritative: falling through would silently probe an unintended server.
    return servers
  }

  // Explicit list (even `[]`) means "these are the servers"; default probe only when absent.
  // `null` is a mistake, not "no servers" (`[]` is), so warn and fall through to the default.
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
      // Malformed entries warn and are dropped, not fatal.
      const record = asRecord(entry, "options.servers[] entry", warnings)
      if (!record) continue
      const rawUrl = record.url
      if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
        warnings.push("options.servers[] entry is missing a non-empty string url — entry skipped")
        continue
      }
      const name = asString(record.name, "options.servers[].name", warnings)
      const headers = asRecord(record.headers, "options.servers[].headers", warnings)
      const serverOverrides = parseOverrides(record.overrides, warnings, "options.servers[].overrides")
      // Secrets resolve lazily in `build` (dedup drops duplicates first) and are cached per entry.
      let secrets: ResolvedServerSecrets | undefined
      for (const parsedUrl of parseUrls(rawUrl, warn)) {
        pushServerOnce(seen, servers, parsedUrl, warn, (url) => {
          // One entry may expand to several URLs; keep names unique for provider IDs.
          const base = name ?? `server-${servers.length + 1}`
          const unique = uniqueId(base, usedNames)
          secrets ??= resolveServerSecrets(
            record.apiKey,
            headers,
            warnings,
            env,
            name ?? `server-${servers.length + 1}`,
          )
          return makeServer(url, unique, secrets, serverOverrides, true)
        })
      }
    }
    return servers
  }

  // 3. Default probe — nothing configured.
  return [makeServer(DEFAULT_SERVER_URL, "default", { headers: {} }, {}, false)]
}

/** Normalize, de-duplicate, and push one server; `build` runs only for new URLs. */
function pushServerOnce(
  seen: Set<string>,
  servers: ServerConfig[],
  rawUrl: string,
  warn: (message: string) => void,
  build: (url: string) => ServerConfig,
): void {
  const url = normalizeServerUrl(rawUrl) // dedup key = client's base URL (/v1 variants collapse)
  if (seen.has(url)) {
    warn(`Ignoring duplicate server URL '${url}'`)
    return
  }
  seen.add(url)
  servers.push(build(url))
}

interface ResolvedServerSecrets {
  apiKey?: string
  headers: Record<string, string>
}

/** Resolve a server entry's apiKey/headers once; unresolvable values are dropped with warnings. */
function resolveServerSecrets(
  apiKeyRaw: unknown,
  headers: Record<string, unknown> | undefined,
  warnings: string[],
  env: NodeJS.ProcessEnv,
  name: string,
): ResolvedServerSecrets {
  const resolved: ResolvedServerSecrets = { headers: {} }
  if (apiKeyRaw !== undefined) {
    if (typeof apiKeyRaw !== "string" || apiKeyRaw.trim().length === 0) {
      warnings.push(`Server '${name}': ignored non-string or empty apiKey`)
    } else if (hasControlChar(apiKeyRaw.trim())) {
      warnings.push(`Server '${name}': ignored apiKey containing control characters`)
    } else {
      const apiKey = resolveSecret(apiKeyRaw.trim(), env)
      if (apiKey === undefined) warnings.push(`Server '${name}': could not resolve apiKey — continuing without it`)
      else if (hasControlChar(apiKey)) {
        warnings.push(`Server '${name}': ignored apiKey containing control characters`)
      } else resolved.apiKey = apiKey
    }
  }
  if (headers !== undefined) {
    for (const [header, rawValue] of Object.entries(headers)) {
      if (!HEADER_NAME_RE.test(header)) {
        warnings.push(`Server '${name}': ignored invalid header name '${header}'`)
        continue
      }
      if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
        warnings.push(`Server '${name}': ignored non-string or empty header '${header}'`)
        continue
      }
      if (hasControlChar(rawValue.trim())) {
        warnings.push(`Server '${name}': ignored header '${header}' containing control characters`)
        continue
      }
      const value = resolveSecret(rawValue.trim(), env)
      if (value === undefined) warnings.push(`Server '${name}': could not resolve header '${header}' — omitted`)
      else if (hasControlChar(value)) {
        warnings.push(`Server '${name}': ignored header '${header}' containing control characters`)
      } else resolved.headers[header] = value
    }
  }
  return resolved
}

function makeServer(
  url: string,
  name: string,
  secrets: ResolvedServerSecrets,
  overrides: Record<string, ModelOverride>,
  explicit: boolean,
): ServerConfig {
  return {
    url,
    name,
    ...(secrets.apiKey !== undefined ? { apiKey: secrets.apiKey } : {}),
    headers: { ...secrets.headers },
    overrides,
    explicit,
  }
}

// Overrides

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
    // Duplicate keys trimming to one ID: later wins — drop earlier up front so it holds even if the later is malformed.
    const previousKey = seenKeys.get(modelID)
    if (previousKey !== undefined) {
      warnings.push(
        `${label} has duplicate keys '${previousKey}' and '${key}' (both trim to '${modelID}') — the later entry wins`,
      )
      delete overrides[modelID]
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

// Field validators: `undefined` for absent values, warn (never fatal) for invalid ones → defaults.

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

/** Clamp a validated interval/timeout scalar to its sane minimum and timer maximum, warning when clamped. */
function clampInterval(value: number | undefined, min: number, label: string, warnings: string[]): number | undefined {
  if (value === undefined) return undefined
  if (value < min) {
    warnings.push(`${label}=${value} is below the sane minimum of ${min} ms — clamped`)
    return min
  }
  if (value > MAX_TIMER_MS) {
    warnings.push(`${label}=${value} exceeds the maximum of ${MAX_TIMER_MS} ms — clamped`)
    return MAX_TIMER_MS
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
