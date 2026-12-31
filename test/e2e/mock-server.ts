/** In-process mock router server for SANITY mode, reusing the sanitized payload fixtures from test/unit/fixtures.ts. Stateful multi-model lifecycle: POST /models/{load,unload} flip per-model state and per-model /props reflect it. Installed by setup.ts when LLAMA_E2E_URL is unset; the URL is a TEST-NET-1 host (RFC 5737, unroutable) since the mock intercepts fetch. */
import { vi } from "vitest"
import {
  PROPS_LOADED,
  PROPS_NOT_SERVED,
  ROUTER_MODELS,
  TEST_BASE_URL,
  routeFetch,
  routerLifecyclePost,
  routerStaticRoutes,
} from "../unit/fixtures"

/** TEST-NET-1 URL the sanity mock intercepts (value is arbitrary). */
export const SANITY_URL = TEST_BASE_URL

/** Model ids the sanity mock serves (from the shared router models fixture). */
const KNOWN_MODEL_IDS = new Set<string>(ROUTER_MODELS.data.map((model) => model.id))

/**
 * Install the sanity mock (stubs global fetch). Starts with NO models loaded
 * so the load/switch tests exercise real transitions. Returns the request log.
 */
export function installSanityMockServer() {
  const loaded = new Set<string>()
  const { fetch, calls } = routeFetch((url, method, init) => {
    const lifecycleReply = routerLifecyclePost(url, method, init, {
      isKnown: (modelId) => modelId !== undefined && KNOWN_MODEL_IDS.has(modelId),
      onLoad: (modelId) => {
        loaded.add(modelId)
      },
      onUnload: (modelId) => {
        loaded.delete(modelId)
      },
      unknownMessage: (modelId) => `unknown model '${modelId ?? ""}'`,
    })
    if (lifecycleReply) return lifecycleReply
    const staticReply = routerStaticRoutes(url, method, loaded)
    if (staticReply) return staticReply
    if (url.includes("/props?model=")) {
      const id = decodeURIComponent(new URL(url).searchParams.get("model") ?? "")
      return loaded.has(id) ? { body: PROPS_LOADED } : { status: 404, body: PROPS_NOT_SERVED }
    }
    return undefined
  })
  vi.stubGlobal("fetch", fetch)
  return { calls }
}
