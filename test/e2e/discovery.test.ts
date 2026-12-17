/**
 * E2E: the discovery pipeline against the e2e target — a REAL llama.cpp-family
 * server (`LLAMA_E2E_URL`) or the sanity mock. Runs in BOTH modes; the
 * assertions are mode-agnostic and hold against either target. Mock-only unit
 * tests live in test/unit/ — this suite is the only one allowed real servers.
 */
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
    // Debuggable report (replaces the old smoke script's output).
    console.log(`[e2e:${E2E_MODE}] mode=${state.mode} models=${state.models.length}`)
    for (const model of state.models) console.log(`[e2e:${E2E_MODE}]   ${model.id}`)
  })

  it("builds well-formed, host-schema-valid definitions", () => {
    for (const def of state.models) {
      expect(def.id.length).toBeGreaterThan(0)
      expect(def.capabilities.input).toContain("text")
      // The host's Model.Info.limit is Schema.Int: never a string/float and
      // never non-positive (the M2 guarantee, verified against a real
      // server rather than a mock).
      expect(Number.isInteger(def.limit.context)).toBe(true)
      expect(def.limit.context).toBeGreaterThan(0)
      expect(Number.isInteger(def.limit.output)).toBe(true)
      expect(def.limit.output).toBeGreaterThan(0)
    }
  })
})
