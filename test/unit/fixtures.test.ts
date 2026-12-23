import { afterEach, describe, expect, it, vi } from "vitest"
import { installSanityMockServer } from "../e2e/mock-server"
import { routerServer, slowLoadRouter, TEST_BASE_URL } from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("routerServer fixture hardening", () => {
  it("only flips loaded for the served model id", async () => {
    const { state } = routerServer()
    const wrong = await fetch(`${TEST_BASE_URL}/models/load`, {
      method: "POST",
      body: JSON.stringify({ model: "ghost-7b" }),
    })
    expect(wrong.status).toBe(404)
    expect(state.loaded).toBe(false)

    const missing = await fetch(`${TEST_BASE_URL}/models/load`, { method: "POST", body: "{}" })
    expect(missing.status).toBe(404)
    expect(state.loaded).toBe(false)

    const right = await fetch(`${TEST_BASE_URL}/models/load`, {
      method: "POST",
      body: JSON.stringify({ model: "router-model-8b" }),
    })
    expect(right.status).toBe(200)
    expect(state.loaded).toBe(true)

    const wrongUnload = await fetch(`${TEST_BASE_URL}/models/unload`, {
      method: "POST",
      body: JSON.stringify({ model: "ghost-7b" }),
    })
    expect(wrongUnload.status).toBe(404)
    expect(state.loaded).toBe(true)
  })
})

describe("e2e sanity mock hardening", () => {
  it("returns an error for a missing or unknown model id instead of success", async () => {
    installSanityMockServer()
    const unknown = await fetch(`${TEST_BASE_URL}/models/load`, {
      method: "POST",
      body: JSON.stringify({ model: "ghost-7b" }),
    })
    expect(unknown.status).toBe(404)
    const missing = await fetch(`${TEST_BASE_URL}/models/load`, { method: "POST", body: "{}" })
    expect(missing.status).toBe(404)
    const known = await fetch(`${TEST_BASE_URL}/models/load`, {
      method: "POST",
      body: JSON.stringify({ model: "router-loaded-8b" }),
    })
    expect(known.status).toBe(200)
  })
})

describe("slowLoadRouter fixture hardening", () => {
  it("does not start a slow load for an unknown model id", async () => {
    const { getPolls } = slowLoadRouter({ slowPolls: 1 })
    const wrong = await fetch(`${TEST_BASE_URL}/models/load`, {
      method: "POST",
      body: JSON.stringify({ model: "ghost-7b" }),
    })
    expect(wrong.status).toBe(404)
    const props = await fetch(`${TEST_BASE_URL}/props?model=router-model-8b&autoload=false`)
    expect(props.status).toBe(404)
    expect(getPolls()).toBe(0)
  })
})
