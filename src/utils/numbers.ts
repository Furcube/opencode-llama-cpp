/**
 * Server-reported positive int: truncates floats (host `limit` is `Schema.Int`);
 * malformed/non-positive yields `undefined` so callers fall through. Unlike
 * config `asPositiveInt`, this is silent and truncates.
 */
export function coerceServerPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  const truncated = Math.trunc(value)
  return truncated > 0 ? truncated : undefined
}

/** Only a real boolean counts as reported; `1`/`"false"`/`null` yield `undefined`. */
export function asBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}
