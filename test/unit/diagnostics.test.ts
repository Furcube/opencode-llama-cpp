import { afterEach, describe, expect, it, vi } from "vitest"
import { buildDiagnosticsReport } from "../../src/diagnostics.ts"
import { DiscoveryManager, type ServerState } from "../../src/discovery.ts"
import { configFor, routerServer, TEST_BASE_URL } from "./fixtures.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Hand-built model definition for branch-focused diagnostics cases (only the fields the report reads). */
function diagModel(overrides: Record<string, unknown> = {}) {
  return {
    id: "m1",
    name: "m1",
    limit: { context: 16384, output: 8192 },
    capabilities: { tools: true, input: ["text", "image"] },
    variants: [],
    ...overrides,
  }
}

/** Hand-built `ModelExtra` with every provenance field populated. */
function diagExtra(overrides: Record<string, unknown> = {}) {
  return {
    status: "loaded",
    contextSource: "--ctx-size",
    toolsSource: "props",
    inputSource: "modalities",
    reasoning: true,
    reasoningSource: "capabilities",
    levelsSource: "capabilities",
    outputCapSource: "config.maxOutputTokens",
    nameOverride: false,
    slots: 4,
    slotsSource: "/props total_slots",
    ...overrides,
  }
}

/** Hand-built `ServerState` with one model and a populated extra entry; overrides replace top-level fields wholesale. */
function diagState(overrides: Record<string, unknown> = {}) {
  return {
    providerID: "llama-cpp-test",
    server: { url: TEST_BASE_URL },
    health: "ok",
    mode: "router",
    models: [diagModel()],
    extra: { m1: diagExtra() },
    refreshedAt: 1700000000000,
    failing: false,
    ...overrides,
  } as unknown as ServerState
}

describe("buildDiagnosticsReport", () => {
  it("reports refreshed state with provenance and status, without probing", async () => {
    routerServer()
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()

    const text = buildDiagnosticsReport(manager.state())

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

    const text = buildDiagnosticsReport(manager.state())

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

    const text = buildDiagnosticsReport(manager.state())

    expect(text).toContain("last pass failed")
    expect(text).toContain("(last-known-good)")
  })

  it("reports unknown provenance when a model has no extra entry", () => {
    const text = buildDiagnosticsReport([diagState({ extra: {} })])

    expect(text).toContain("status: unknown")
    expect(text).toContain("context: 16384 (unknown)")
    expect(text).toContain("tools: unknown (unknown)")
    expect(text).toContain("input: text+image (unknown)")
    expect(text).toContain("reasoning: unknown (unknown)")
    expect(text).toContain("output: 8192 (min(unknown, context))")
    expect(text).toContain("slots: unknown (unknown)")
    expect(text).not.toContain("(override.name)")
  })

  it("reports tools as unknown when toolsSource is unknown, even if tools are supported", () => {
    const text = buildDiagnosticsReport([diagState({ extra: { m1: diagExtra({ toolsSource: "unknown" }) } })])

    expect(text).toContain("tools: unknown (unknown)")
  })

  it("distinguishes tools yes/no when toolsSource is known", () => {
    expect(buildDiagnosticsReport([diagState()])).toContain("tools: yes (props)")
    expect(
      buildDiagnosticsReport([diagState({ models: [diagModel({ capabilities: { tools: false, input: ["text"] } })] })]),
    ).toContain("tools: no (props)")
  })

  it("reports reasoning no/yes and levels with and without a levels source", () => {
    expect(buildDiagnosticsReport([diagState({ extra: { m1: diagExtra({ reasoning: false }) } })])).toContain(
      "reasoning: no (capabilities)",
    )
    expect(buildDiagnosticsReport([diagState()])).toContain("reasoning: yes (capabilities)")

    const withLevels = diagState({
      models: [
        diagModel({
          variants: [
            { settings: { reasoningEffort: "low" } },
            { settings: {} },
            {},
            { settings: { reasoningEffort: "high" } },
          ],
        }),
      ],
    })
    expect(buildDiagnosticsReport([withLevels])).toContain("levels: low/high (capabilities)")

    const levelsNoSource = diagState({
      models: [diagModel({ variants: [{ settings: { reasoningEffort: "low" } }] })],
      extra: { m1: diagExtra({ levelsSource: undefined }) },
    })
    expect(buildDiagnosticsReport([levelsNoSource])).toContain("levels: low (unknown)")
  })

  it("reports an override name when nameOverride is set", () => {
    const text = buildDiagnosticsReport([
      diagState({ models: [diagModel({ name: "Renamed" })], extra: { m1: diagExtra({ nameOverride: true }) } }),
    ])

    expect(text).toContain('name: "Renamed" (override.name)')
  })

  it("reports missing slots with and without a slots source", () => {
    expect(buildDiagnosticsReport([diagState()])).toContain("slots: 4 (/props total_slots)")
    expect(buildDiagnosticsReport([diagState({ extra: { m1: diagExtra({ slots: undefined }) } })])).toContain(
      "slots: unknown (/props total_slots)",
    )
    expect(
      buildDiagnosticsReport([diagState({ extra: { m1: diagExtra({ slots: undefined, slotsSource: undefined }) } })]),
    ).toContain("slots: unknown (unknown)")
  })

  it("reports unknown sources when extra is present but its fields are missing", () => {
    const text = buildDiagnosticsReport([diagState({ extra: { m1: {} } })])

    expect(text).toContain("status: unknown")
    expect(text).toContain("context: 16384 (unknown)")
    expect(text).toContain("tools: yes (unknown)")
    expect(text).toContain("input: text+image (unknown)")
    expect(text).toContain("reasoning: no (unknown)")
    expect(text).toContain("output: 8192 (min(unknown, context))")
    expect(text).toContain("slots: unknown (unknown)")
  })

  it("marks a failed pass with no models as none yet", () => {
    const text = buildDiagnosticsReport([diagState({ models: [], extra: {}, failing: true, refreshedAt: undefined })])

    expect(text).toContain("refreshed: never")
    expect(text).toContain("models: 0")
    expect(text).toContain("(last pass failed; inventory below is last-known-good, none yet)")
  })

  it("marks a missing-extra status as last-known-good on a failed pass", () => {
    const text = buildDiagnosticsReport([diagState({ extra: {}, failing: true })])

    expect(text).toContain("status: unknown (last-known-good)")
  })
})
