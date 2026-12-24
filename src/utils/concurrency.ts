/** Worker-pool map with bounded concurrency; results keep input order and rejections propagate. `undefined` items are skipped and stay `undefined`. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let nextIndex = 0
  let failed = false
  const workerCount = Math.max(1, Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : 1, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        if (failed) return
        const index = nextIndex++
        if (index >= items.length) return
        const item = items[index]
        if (item === undefined) continue
        try {
          results[index] = await fn(item, index)
        } catch (err) {
          failed = true
          throw err
        }
      }
    }),
  )
  return results
}
