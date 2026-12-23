/** Worker-pool map with bounded concurrency; results keep input order, rejections propagate. `undefined` items (sparse-array holes) are skipped: `fn` is not called for them and their slot stays `undefined`. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : 1, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex++
        if (index >= items.length) return
        const item = items[index]
        if (item === undefined) continue
        results[index] = await fn(item, index)
      }
    }),
  )
  return results
}
