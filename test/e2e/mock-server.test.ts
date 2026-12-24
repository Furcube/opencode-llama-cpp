/** E2E sanity-mock hardening: unknown/missing model ids on lifecycle endpoints return 404 and do not flip load state. Sanity-only (skipped in REAL mode). Each test reinstalls a fresh mock and unstubs fetch afterwards. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { E2E_IS_REAL } from "./helpers"
import { installSanityMockServer, SANITY_URL } from "./mock-server"

const KNOWN_MODEL = "router-model-8b"

async function postLifecycle(path: "/models/load" | "/models/unload", body: unknown): Promise<Response> {
  return fetch(`${SANITY_URL}${path}`, { method: "POST", body: JSON.stringify(body) })
}

async function propsStatus(modelID: string): Promise<number> {
  const response = await fetch(`${SANITY_URL}/props?model=${encodeURIComponent(modelID)}&autoload=false`)
  return response.status
}

describe.skipIf(E2E_IS_REAL)("e2e sanity mock: unknown-model lifecycle handling", () => {
  beforeEach(() => {
    installSanityMockServer()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("returns 404 for unknown/missing model ids on load without flipping state", async () => {
    const unknown = await postLifecycle("/models/load", { model: "ghost-7b" })
    expect(unknown.status).toBe(404)
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toContain(
      "unknown model 'ghost-7b'",
    )

    const missing = await postLifecycle("/models/load", {})
    expect(missing.status).toBe(404)

    expect(await propsStatus(KNOWN_MODEL)).toBe(404)
    expect((await fetch(`${SANITY_URL}/v1/models`)).status).toBe(200)
    expect((await fetch(`${SANITY_URL}/unrouted`)).status).toBe(404)
  })

  it("returns 404 for unknown/missing model ids on unload without flipping state", async () => {
    expect((await postLifecycle("/models/load", { model: KNOWN_MODEL })).status).toBe(200)
    expect(await propsStatus(KNOWN_MODEL)).toBe(200)

    const unknown = await postLifecycle("/models/unload", { model: "ghost-7b" })
    expect(unknown.status).toBe(404)
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toContain(
      "unknown model 'ghost-7b'",
    )

    expect((await postLifecycle("/models/unload", {})).status).toBe(404)

    expect(await propsStatus(KNOWN_MODEL)).toBe(200)

    expect((await postLifecycle("/models/unload", { model: KNOWN_MODEL })).status).toBe(200)
    expect(await propsStatus(KNOWN_MODEL)).toBe(404)
  })
})
