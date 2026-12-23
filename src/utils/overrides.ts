import type { ModelOverride } from "../types.ts"

/** The least-specific override key, always merged as the base layer. */
export const WILDCARD_OVERRIDE_KEY = "*"

/**
 * Layer every matching key least→most specific, field by field: prefix keys
 * (longer = more specific) compose over the `"*"` base layer; `"*"` never
 * prefix-matches, empty keys are ignored, matching is case-sensitive.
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
