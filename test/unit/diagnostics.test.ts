import { afterEach, describe, expect, it, vi } from "vitest"
import { buildDiagnosticsReport } from "../../src/diagnostics.ts"
import { DiscoveryManager } from "../../src/discovery.ts"
import { configFor, routerServer } from "./fixtures.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("buildDiagnosticsReport", () => {
  it("reports refreshed state with provenance and status, without probing", async () => {
    routerServer()
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()

    const text = buildDiagnosticsReport(manager)

    expect(text).toContain("health: ok")
    expect(text).toContain("mode: router")
    expect(text).toMatch(/refreshed: \d{4}-\d{2}-\d{2}T/)
    expect(text).toContain("router-model-8b")
    expect(text).toContain("status: unloaded")
    expect(text).toContain("context: 16384 (--ctx-size)")
    expect(text).toContain("output: 16384 (min(config.maxOutputTokens, context))")
    expect(text).toContain("slots: unknown (unknown)")
  })

  it("reports never-refreshed state without inventing data", () => {
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)

    const text = buildDiagnosticsReport(manager)

    expect(text).toContain("refreshed: never")
    expect(text).toContain("models: 0")
  })

  it("marks a failed pass as last-known-good and does not invent extras", async () => {
    routerServer()
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    const state = manager.state()[0]!
    state.failing = true

    const text = buildDiagnosticsReport(manager)

    expect(text).toContain("last pass failed")
    expect(text).toContain("(last-known-good)")
  })
})
