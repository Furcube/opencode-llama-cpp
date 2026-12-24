/** Return `base` if unused, else `base-2`, `base-3`, …; record the result in `used`. Empty base falls back to `"id"`. */
export function uniqueId(base: string, used: Set<string>): string {
  const stem = base.length > 0 ? base : "id"
  let id = stem
  for (let suffix = 2; used.has(id); suffix++) id = `${stem}-${suffix}`
  used.add(id)
  return id
}
