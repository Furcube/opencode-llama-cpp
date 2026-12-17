import { describe, expect, it } from "vitest"
import { findOverrideForModel } from "../../src/utils/overrides"

describe("findOverrideForModel", () => {
  const overrides = {
    acme: { contextSize: 32768 },
    "acme-7b": { contextSize: 65536 },
    "": { contextSize: 1 }, // empty keys are ignored
  }

  it("returns undefined without overrides", () => {
    expect(findOverrideForModel(undefined, "anything")).toBeUndefined()
    expect(findOverrideForModel({}, "anything")).toBeUndefined()
  })

  it("matches by prefix", () => {
    expect(findOverrideForModel(overrides, "acme-7b-instruct")?.contextSize).toBe(65536)
    expect(findOverrideForModel(overrides, "acme-other")?.contextSize).toBe(32768)
  })

  it("prefers the longest (most specific) matching key", () => {
    expect(findOverrideForModel(overrides, "acme-7b-instruct")?.contextSize).toBe(65536)
  })

  it("ignores empty keys", () => {
    expect(findOverrideForModel({ "": { contextSize: 1 }, model: { contextSize: 2 } }, "model-x")?.contextSize).toBe(2)
    expect(findOverrideForModel({ "": { contextSize: 1 } }, "anything")).toBeUndefined()
  })

  it("returns undefined when nothing matches", () => {
    expect(findOverrideForModel(overrides, "llama-7b")).toBeUndefined()
  })

  it("falls back to the '*' wildcard key", () => {
    const withWildcard = { ...overrides, "*": { tools: false } }
    expect(findOverrideForModel(withWildcard, "llama-7b")?.tools).toBe(false)
  })

  it("prefers specific keys over the wildcard", () => {
    const withWildcard = { "*": { tools: false }, acme: { tools: true } }
    expect(findOverrideForModel(withWildcard, "acme-7b")?.tools).toBe(true)
    expect(findOverrideForModel(withWildcard, "other-model")?.tools).toBe(false)
  })

  it("never prefix-matches the '*' key", () => {
    // Even a model id starting with '*' gets the wildcard as fallback only,
    // never as a prefix match competing with real keys.
    expect(findOverrideForModel({ "*": { tools: false }, x: { tools: true } }, "*x")?.tools).toBe(false)
  })

  it("layers matching keys field by field (wildcard base under specific matches)", () => {
    // Review issue 4: a global prefix key must not silently shadow the
    // server-wide "*" default — fields compose, more specific wins per field.
    const layered = { "*": { contextSize: 4096, tools: false }, beta: { maxTokens: 100 } }
    expect(findOverrideForModel(layered, "beta3")).toEqual({ contextSize: 4096, tools: false, maxTokens: 100 })
    // Non-matching models still get the wildcard alone.
    expect(findOverrideForModel(layered, "llama7")).toEqual({ contextSize: 4096, tools: false })
  })

  it("composes two prefix keys, longer wins per field", () => {
    const result = findOverrideForModel(
      { acme: { contextSize: 32768, maxTokens: 100 }, "acme-7b": { contextSize: 65536 } },
      "acme-7b-instruct",
    )
    expect(result).toEqual({ contextSize: 65536, maxTokens: 100 })
  })
})
