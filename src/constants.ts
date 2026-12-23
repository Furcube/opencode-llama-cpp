/** Ported from pi-llama-cpp's `src/constants.ts`. */

/** OpenAI-compatible endpoint prefix appended to the server base URL. */
export const ENDPOINT_PREFIX = "/v1"

/** Fallback context when no endpoint reports one and no `defaultContextSize` is set. */
export const FALLBACK_CTX = 128_000

/** Reasoning effort levels, in order; full fallback when a server cannot narrow them. */
export const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const

/** Max concurrent per-model probes (discovery/status); a pass scales with models / this, not models. */
export const MODEL_PROBE_CONCURRENCY = 8
