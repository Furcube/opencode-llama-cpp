/** Run every step; report rejections to `onError` (if given), never surface them. */
export async function teardownAll(
  steps: readonly (() => Promise<unknown>)[],
  onError?: (reason: unknown) => void,
): Promise<void> {
  // Defer each step so a synchronous throw becomes a rejection, not a skip.
  const results = await Promise.allSettled(steps.map((step) => Promise.resolve().then(step)))
  for (const result of results) {
    if (result.status === "rejected") {
      try {
        onError?.(result.reason)
      } catch {
        // A throwing reporter must not surface or skip the remaining reports.
      }
    }
  }
}
