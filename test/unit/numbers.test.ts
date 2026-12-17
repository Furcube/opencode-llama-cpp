import { describe, expect, it } from "vitest"
import { coercePositiveInt } from "../../src/utils/numbers"

describe("coercePositiveInt", () => {
  it("passes positive integers through", () => {
    expect(coercePositiveInt(4096)).toBe(4096)
    expect(coercePositiveInt(1)).toBe(1)
  })

  it("truncates positive floats to integers", () => {
    expect(coercePositiveInt(8192.7)).toBe(8192)
    expect(coercePositiveInt(1.5)).toBe(1)
  })

  it("rejects values that truncate to zero (0 < v < 1)", () => {
    // Coverage gap: the `truncated > 0` guard's false branch.
    expect(coercePositiveInt(0.5)).toBeUndefined()
    expect(coercePositiveInt(0.999)).toBeUndefined()
  })

  it("rejects non-numbers, non-positives, and non-finite values", () => {
    expect(coercePositiveInt("8192")).toBeUndefined()
    expect(coercePositiveInt(0)).toBeUndefined()
    expect(coercePositiveInt(-5)).toBeUndefined()
    expect(coercePositiveInt(Number.NaN)).toBeUndefined()
    expect(coercePositiveInt(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(coercePositiveInt(null)).toBeUndefined()
    expect(coercePositiveInt(undefined)).toBeUndefined()
    expect(coercePositiveInt({})).toBeUndefined()
  })
})
