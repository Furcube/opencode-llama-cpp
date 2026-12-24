import type { ModelOverride } from "../types.ts"

/** The least-specific override key, always merged as the base layer. */
const WILDCARD_OVERRIDE_KEY = "*"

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
    // Explicit `undefined` fields must not clobber a defined value from a
    // less-specific layer (parseOverrides drops them; direct callers may not).
    const layer: ModelOverride = {}
    for (const [field, value] of Object.entries(overrides[key] ?? {})) {
      if (value !== undefined) (layer as Record<string, unknown>)[field] = value
    }
    result = { ...result, ...layer }
  }
  return result
}
