import { describe, expect, it } from "vitest"
import { asBool, coerceServerPositiveInt } from "../../src/utils/numbers"

describe("coerceServerPositiveInt", () => {
  it("passes positive integers through", () => {
    expect(coerceServerPositiveInt(4096)).toBe(4096)
    expect(coerceServerPositiveInt(1)).toBe(1)
  })

  it("truncates positive floats to integers", () => {
    expect(coerceServerPositiveInt(8192.7)).toBe(8192)
    expect(coerceServerPositiveInt(1.5)).toBe(1)
  })

  it("rejects values that truncate to zero (0 < v < 1)", () => {
    // Coverage gap: the `truncated > 0` guard's false branch.
    expect(coerceServerPositiveInt(0.5)).toBeUndefined()
    expect(coerceServerPositiveInt(0.999)).toBeUndefined()
  })

  it("rejects non-numbers, non-positives, and non-finite values", () => {
    expect(coerceServerPositiveInt("8192")).toBeUndefined()
    expect(coerceServerPositiveInt(0)).toBeUndefined()
    expect(coerceServerPositiveInt(-5)).toBeUndefined()
    expect(coerceServerPositiveInt(Number.NaN)).toBeUndefined()
    expect(coerceServerPositiveInt(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(coerceServerPositiveInt(null)).toBeUndefined()
    expect(coerceServerPositiveInt(undefined)).toBeUndefined()
    expect(coerceServerPositiveInt({})).toBeUndefined()
  })
})

describe("asBool", () => {
  it("passes booleans through", () => {
    expect(asBool(true)).toBe(true)
    expect(asBool(false)).toBe(false)
  })

  it("treats non-booleans as not reported", () => {
    expect(asBool(1)).toBeUndefined()
    expect(asBool(0)).toBeUndefined()
    expect(asBool("false")).toBeUndefined()
    expect(asBool("true")).toBeUndefined()
    expect(asBool(null)).toBeUndefined()
    expect(asBool(undefined)).toBeUndefined()
    expect(asBool({})).toBeUndefined()
  })
})
