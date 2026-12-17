/**
 * Map items through an async function with bounded concurrency (the
 * worker-pool pattern already used by the tool's status probes). Results
 * keep input order. Rejections propagate (Promise.all semantics) — callers
 * decide per-item error handling before calling.
 *
 * Under `noUncheckedIndexedAccess` the in-range item still types as
 * `T | undefined`; the guard below follows the same pattern as the tool's
 * probe loop (items are structurally non-null at every call site).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex++
        if (index >= items.length) return
        const item = items[index]
        if (item === undefined) return
        results[index] = await fn(item, index)
      }
    }),
  )
  return results
}
