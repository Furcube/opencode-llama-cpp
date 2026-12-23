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

  it("skips undefined items without abandoning the remaining ones", async () => {
    const seen: number[] = []
    const items: Array<number | undefined> = [1, undefined, 3]
    const result = await mapWithConcurrency(items, 2, async (n) => {
      if (n === undefined) throw new Error("undefined item reached the mapper")
      seen.push(n)
      return n * 10
    })
    expect(seen).toEqual([1, 3])
    expect(result).toHaveLength(3)
    expect(result[0]).toBe(10)
    expect(result[2]).toBe(30)
  })

  it("falls back to one worker for non-finite or fractional concurrency", async () => {
    const seen: number[] = []
    expect(await mapWithConcurrency([1, 2, 3], Number.NaN, async (n) => (seen.push(n), n * 2))).toEqual([2, 4, 6])
    expect(seen).toEqual([1, 2, 3])
    expect(await mapWithConcurrency([1, 2], Infinity, async (n) => n + 1)).toEqual([2, 3])
    expect(await mapWithConcurrency([1, 2], 0, async (n) => n + 1)).toEqual([2, 3])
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
