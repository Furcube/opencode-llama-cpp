/** Shared constants, ported from pi-llama-cpp's `src/constants.ts`. */

/** OpenAI-compatible endpoint prefix appended to the server base URL. */
export const ENDPOINT_PREFIX = "/v1"

/**
 * Fallback context window when no server endpoint reports one and no
 * `defaultContextSize` option is set. Mirrors pi-llama-cpp's FALLBACK_CTX.
 */
export const FALLBACK_CTX = 128_000

/**
 * Reasoning effort levels understood by llama.cpp's chat templates, in order.
 * Serves as the full fallback set when a server cannot narrow the levels for
 * a specific model.
 */
export const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
