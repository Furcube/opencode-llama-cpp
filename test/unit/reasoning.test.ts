import { describe, expect, it } from "vitest"
import { effortVariants, nonReasoningBody } from "../../src/reasoning"

describe("effortVariants", () => {
  it("builds one variant per level with reasoningEffort settings", () => {
    const variants = effortVariants(["low", "high"])
    expect(variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
    ])
  })

  it("returns an empty list for no levels", () => {
    expect(effortVariants([])).toEqual([])
  })
})

describe("nonReasoningBody", () => {
  it("disables thinking via llama.cpp chat template kwargs", () => {
    expect(nonReasoningBody()).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  })
})
