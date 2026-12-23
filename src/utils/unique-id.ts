/** Return `base` if unused, else `base-2`, `base-3`, …; record the result in `used`. */
export function uniqueId(base: string, used: Set<string>): string {
  let id = base
  for (let suffix = 2; used.has(id); suffix++) id = `${base}-${suffix}`
  used.add(id)
  return id
}
