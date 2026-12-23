import { describe, expect, it } from "vitest"
import { uniqueId } from "../../src/utils/unique-id"

describe("uniqueId", () => {
  it("returns the base unchanged on first use", () => {
    const used = new Set<string>()
    expect(uniqueId("server", used)).toBe("server")
    expect([...used]).toEqual(["server"])
  })

  it("appends -2, -3, … until unique", () => {
    const used = new Set<string>(["server", "server-2"])
    expect(uniqueId("server", used)).toBe("server-3")
    expect(uniqueId("server", used)).toBe("server-4")
    expect(used.has("server-3")).toBe(true)
    expect(used.has("server-4")).toBe(true)
  })

  it("skips taken suffixed ids without filling gaps", () => {
    const used = new Set<string>(["server-2"])
    expect(uniqueId("server", used)).toBe("server")
  })
})
