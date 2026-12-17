import type { ModelOverride } from "../types"

/** The special override key applied when no model-specific key matches. */
export const WILDCARD_OVERRIDE_KEY = "*"

/**
 * Resolve the override for a model ID by LAYERING every matching key from
 * least to most specific: prefix keys (a model ID matches when it starts with
 * the key; longer keys are more specific) compose field by field — the more
 * specific key wins per field — with the `"*"` wildcard as the least-specific
 * base layer. Empty keys are ignored; `"*"` never prefix-matches.
 *
 * Layering (instead of single-key precedence) means a global prefix key can
 * never silently shadow a server-wide `"*"` default: their fields compose,
 * e.g. global `{qwen: {maxTokens}}` + server `{"*": {contextSize}}` yields
 * both fields for model `qwen3`.
 */
export function findOverrideForModel(
  overrides: Record<string, ModelOverride> | undefined,
  modelId: string,
): ModelOverride | undefined {
  if (!overrides) return undefined
  const matching: { key: string; specificity: number }[] = []
  for (const key of Object.keys(overrides)) {
    if (key.length === 0) continue
    if (key === WILDCARD_OVERRIDE_KEY) matching.push({ key, specificity: -1 })
    else if (modelId.startsWith(key)) matching.push({ key, specificity: key.length })
  }
  if (matching.length === 0) return undefined
  matching.sort((a, b) => a.specificity - b.specificity)
  let result: ModelOverride | undefined
  for (const { key } of matching) {
    result = { ...result, ...overrides[key] }
  }
  return result
}
