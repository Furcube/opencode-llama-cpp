/**
 * Coercion for numeric fields REPORTED BY SERVERS (models list, `/props`,
 * CLI args). Legal JSON can still carry malformed values — strings like
 * `"8192"`, floats, `null` — and the host's `Model.Info.limit` is declared
 * `Schema.Int`: never hand the host anything else. Malformed values yield
 * `undefined` so the caller falls through to the next source in its chain
 * (review round 8, M2).
 *
 * This is NOT the config validator in `src/config.ts` (same name, different
 * job: that one reports problems for user-supplied options).
 */
export function coercePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  // Non-integer numbers (8192.5) truncate rather than leaking a float into
  // an Int-typed field; 0.5 truncates to 0 and is rejected.
  const truncated = Math.trunc(value)
  return truncated > 0 ? truncated : undefined
}
