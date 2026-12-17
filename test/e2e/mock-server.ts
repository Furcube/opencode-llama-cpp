/**
 * In-process mock router server for SANITY mode — reuses the sanitized
 * payload fixtures from test/unit/fixtures.ts (single source of truth for the
 * server shapes).
 *
 * Stateful multi-model lifecycle: POST /models/{load,unload} flip per-model
 * state and per-model /props reflect it, so the full e2e suite (including the
 * switch test) runs without a real server. Installed by setup.ts when
 * LLAMA_E2E_URL is unset. The URL value is irrelevant (the mock intercepts
 * fetch) — SANITY_URL is a TEST-NET-1 host (RFC 5737, guaranteed unroutable).
 */
import { vi } from "vitest"
import {
  PROPS_LOADED,
  PROPS_NOT_SERVED,
  ROUTER_MODELS,
  ROUTER_PROPS,
  TEST_BASE_URL,
  routeFetch,
} from "../unit/fixtures"

/** TEST-NET-1 URL the sanity mock intercepts (value is arbitrary). */
export const SANITY_URL = TEST_BASE_URL

interface LoadUnloadBody {
  model?: string
}

/** Extract the model id from a lifecycle POST body (`{ model }`). */
function modelFromInit(init: RequestInit): string | undefined {
  if (typeof init.body !== "string") return undefined
  try {
    return (JSON.parse(init.body) as LoadUnloadBody).model
  } catch {
    return undefined
  }
}

/**
 * Install the sanity mock (stubs global fetch). Starts with NO models loaded
 * so the load/switch tests exercise real transitions. Returns the request log.
 */
export function installSanityMockServer() {
  const loaded = new Set<string>()
  const { fetch, calls } = routeFetch((url, method, init) => {
    if (method === "POST" && url.endsWith("/models/load")) {
      const modelID = modelFromInit(init)
      if (modelID) loaded.add(modelID)
      return { body: { success: true } }
    }
    if (method === "POST" && url.endsWith("/models/unload")) {
      const modelID = modelFromInit(init)
      if (modelID) loaded.delete(modelID)
      return { body: { success: true } }
    }
    if (url.endsWith("/health")) return { body: { status: "ok" } }
    if (url.endsWith("/props")) return { body: ROUTER_PROPS }
    if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
    if (url.includes("/props?model=")) {
      const id = decodeURIComponent(new URL(url).searchParams.get("model") ?? "")
      return loaded.has(id) ? { body: PROPS_LOADED } : { status: 404, body: PROPS_NOT_SERVED }
    }
    return undefined
  })
  vi.stubGlobal("fetch", fetch)
  return { calls }
}
