import { describe, expect, it } from "vitest"
import { mapWithConcurrency } from "../../src/utils/concurrency"

describe("mapWithConcurrency", () => {
  it("runs items concurrently up to the bound and keeps input order (M1)", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const items = Array.from({ length: 12 }, (_, i) => i)
    const result = await mapWithConcurrency(items, 4, async (n) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight -= 1
      return n * 2
    })
    // Order preserved.
    expect(result).toEqual(items.map((n) => n * 2))
    // Genuinely concurrent (not sequential) …
    expect(maxInFlight).toBeGreaterThan(1)
    // … and within the bound.
    expect(maxInFlight).toBeLessThanOrEqual(4)
  })

  it("handles empty input and concurrency above the item count", async () => {
    expect(await mapWithConcurrency([], 8, async () => 1)).toEqual([])
    expect(await mapWithConcurrency([1, 2], 8, async (n) => n + 1)).toEqual([2, 3])
  })

  it("propagates rejections (Promise.all semantics)", async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom")
        return n
      }),
    ).rejects.toThrow("boom")
  })
})
