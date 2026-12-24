/** E2E: the discovery pipeline against the e2e target — a real server (LLAMA_E2E_URL) or the sanity mock. Runs in both modes; assertions are mode-agnostic. */
import { beforeAll, describe, expect, it } from "vitest"
import type { ServerState } from "../../src/discovery"
import { E2E_MODE, discoverE2e } from "./helpers"

describe("e2e: discovery against the e2e target", () => {
  let state: ServerState

  beforeAll(async () => {
    const target = await discoverE2e()
    state = target.state
  })

  it("discovers a healthy server with at least one model", () => {
    expect(state.health).toBe("ok")
    expect(state.models.length).toBeGreaterThanOrEqual(1)
    console.log(`[e2e:${E2E_MODE}] mode=${state.mode} models=${state.models.length}`)
    for (const model of state.models) console.log(`[e2e:${E2E_MODE}]   ${model.id}`)
  })

  it("builds well-formed, host-schema-valid definitions", () => {
    for (const def of state.models) {
      expect(def.id.length).toBeGreaterThan(0)
      expect(def.capabilities.input).toContain("text")
      // The host's Model.Info.limit is Schema.Int: never a string/float and never non-positive.
      expect(Number.isInteger(def.limit.context)).toBe(true)
      expect(def.limit.context).toBeGreaterThan(0)
      expect(Number.isInteger(def.limit.output)).toBe(true)
      expect(def.limit.output).toBeGreaterThan(0)
    }
  })
})
