/**
 * E2E: the lifecycle (load/unload/switch) against the e2e target — a REAL
 * server (`LLAMA_E2E_URL`) or the sanity mock. This is the "dangerous"
 * surface, deliberately included. The suite does NOT detect dangerous vs safe
 * URLs: in REAL mode it always runs against the configured URL. Capability
 * gaps are reported as explicit runtime skips (`ctx.skip` with a reason),
 * never silent passes — so a skip is visibly a skip, and the feature matrix
 * below records what the target supports and what the run exercised.
 */
import { beforeAll, describe, expect, it } from "vitest"
import type { ServerBehavior } from "../../src/servers/behavior"
import { E2E_MODE, discoverE2e } from "./helpers"

describe("e2e: lifecycle against the e2e target", () => {
  let behavior: ServerBehavior
  let modelIDs: string[]

  beforeAll(async () => {
    const { manager, state } = await discoverE2e()
    const resolved = manager.behaviorFor(state.providerID)
    if (!resolved) throw new Error("e2e: discovered provider is not managed")
    behavior = resolved
    modelIDs = state.models.map((model) => model.id)
    if (modelIDs.length === 0) {
      throw new Error("e2e: server discovered no models — lifecycle e2e needs at least one")
    }
    // Feature matrix — records what this target supports and what the run exercises.
    console.log(
      `[e2e:${E2E_MODE}] feature matrix: mode=${behavior.mode} ` +
        `load=${behavior.supportsLoad ? "yes" : "no"} unload=${behavior.supportsUnload ? "yes" : "no"} ` +
        `models=${modelIDs.length} [${modelIDs.join(", ")}]`,
    )
  })

  it("loads the first discovered model", async (ctx) => {
    if (!behavior.supportsLoad) ctx.skip(`mode '${behavior.mode}' does not support loading`)
    const modelID = modelIDs[0]!
    // Idempotent: an already-loaded model short-circuits inside load().
    await behavior.load(modelID)
    expect(await behavior.status(modelID)).toBe("loaded")
    console.log(`[e2e:${E2E_MODE}] loaded ${modelID}`)
  })

  it("unloads it again", async (ctx) => {
    if (!behavior.supportsUnload) ctx.skip(`mode '${behavior.mode}' does not support unloading`)
    const modelID = modelIDs[0]!
    await behavior.unload(modelID)
    const status = await behavior.status(modelID)
    expect(["unloaded", "sleeping"]).toContain(status)
    console.log(`[e2e:${E2E_MODE}] unloaded ${modelID} (status: ${status})`)
  })

  it("switches: loads a second model while the first is loaded", async (ctx) => {
    if (!behavior.supportsLoad) ctx.skip(`mode '${behavior.mode}' does not support loading`)
    if (modelIDs.length < 2) ctx.skip(`target has only ${modelIDs.length} model(s) — nothing to switch to`)
    const [first, second] = [modelIDs[0]!, modelIDs[1]!]
    await behavior.load(first)
    expect(await behavior.status(first)).toBe("loaded")
    await behavior.load(second)
    expect(await behavior.status(second)).toBe("loaded")
    console.log(`[e2e:${E2E_MODE}] switch: ${first} + ${second} loaded`)
    // Unwind (best-effort) so the target is left as we found it.
    if (behavior.supportsUnload) {
      await behavior.unload(second)
      await behavior.unload(first)
    }
  })
})
