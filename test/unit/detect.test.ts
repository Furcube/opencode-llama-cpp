import { afterEach, describe, expect, it, vi } from "vitest"
import { LlamaApiClient } from "../../src/api/client"
import { detectMode, probeServer } from "../../src/servers/detect"
import {
  GENERIC_MODELS,
  HEALTH_OK,
  IK_LEGACY_MODELS,
  LLAMA_MODELS,
  LLAMA_PROPS,
  ROUTER_PROPS,
  SINGLE_MODELS,
  SINGLE_PROPS,
  SWAP_PROPS,
  SWAP_RUNNING,
  SWAP_MODELS,
  TEST_BASE_URL,
  networkError,
  routeFetch,
  timeoutError,
} from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

const data = (body: { data?: unknown[] }) => (body.data ?? []) as never[]

describe("detectMode", () => {
  it("detects llama-swap from the props src field", () => {
    expect(detectMode(SWAP_PROPS, data(SWAP_MODELS))).toBe("llama-swap")
  })

  it("detects router from the props role field", () => {
    expect(detectMode(ROUTER_PROPS, data({ data: [] }))).toBe("router")
  })

  it("detects legacy when llama.cpp props list max_model_len", () => {
    expect(detectMode(LLAMA_PROPS, data(LLAMA_MODELS))).toBe("legacy")
  })

  it("detects single for llama.cpp props without max_model_len", () => {
    expect(detectMode(SINGLE_PROPS, data(SINGLE_MODELS))).toBe("single")
  })

  it("detects single via the pre-build_info model_path shape", () => {
    expect(detectMode({ model_path: "/models/test.gguf" }, [])).toBe("single")
  })

  it("detects single when max_model_len is 0 (not reported)", () => {
    expect(detectMode(LLAMA_PROPS, [{ id: "m", max_model_len: 0 }] as never[])).toBe("single")
    expect(detectMode(LLAMA_PROPS, [{ id: "m", max_model_len: -1 }] as never[])).toBe("single")
  })

  it("detects legacy via the pre-build_info model_path shape with max_model_len", () => {
    expect(detectMode({ model_path: "/models/test.gguf" }, data(IK_LEGACY_MODELS))).toBe("legacy")
  })

  it("falls back to generic without props (404, HTML, or failure)", () => {
    expect(detectMode(undefined, data(GENERIC_MODELS))).toBe("generic")
    expect(detectMode({}, data(LLAMA_MODELS))).toBe("generic")
  })

  it("prefers src over role and llama.cpp shapes", () => {
    expect(detectMode({ src: "llama-swap", role: "router", build_info: "x" }, [])).toBe("llama-swap")
    expect(detectMode({ role: "router", build_info: "x" }, data(LLAMA_MODELS))).toBe("router")
  })
})

const stub = (router: Parameters<typeof routeFetch>[0]) => {
  vi.stubGlobal("fetch", routeFetch(router).fetch)
  return new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
}

describe("probeServer", () => {
  it("probes health, models and props in one pass", async () => {
    const client = stub((url) => {
      if (url.endsWith("/health")) return { body: HEALTH_OK }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    const result = await probeServer(client)
    expect(result).toMatchObject({ mode: "legacy", health: "ok" })
    expect(result.models).toHaveLength(1)
    expect(result.props?.build_info).toBe("test-build 0.0.0")
  })

  it("treats an empty /props body as a props failure (mode retention)", async () => {
    // A 200 + `{}` carries no discriminator, so discovery must retain the known mode.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { body: HEALTH_OK }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: {} }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.propsFailed).toBe(true)
    expect(result.models).toHaveLength(1)
  })

  it("treats a 200 /props with an error body as a props failure (mode retention)", async () => {
    // A 200 carrying `{error: ...}` is a failed answer, not a mode signal.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { body: HEALTH_OK }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: { error: { code: 400, message: "model is not loaded" } } }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.propsFailed).toBe(true)
    expect(result.props?.error?.message).toBe("model is not loaded")
    expect(result.models).toHaveLength(1)
  })

  it("tolerates a missing /props endpoint (generic mode, models still probed)", async () => {
    const client = stub((url) => {
      if (url.endsWith("/health")) return { body: HEALTH_OK }
      if (url.endsWith("/v1/models")) return { body: GENERIC_MODELS }
      return undefined // /props -> 404
    })
    const result = await probeServer(client)
    expect(result.mode).toBe("generic")
    expect(result.health).toBe("ok")
    expect(result.props).toBeUndefined()
    expect(result.models).toHaveLength(1)
  })

  it("tolerates a missing /health endpoint (models and props still decide)", async () => {
    // Builds without a /health route must not be dropped: the remaining endpoints decide.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 404, body: { error: { message: "not found" } } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("ok")
    expect(result.mode).toBe("legacy")
    expect(result.models).toHaveLength(1)
    expect(result.modelsFailed).toBe(false)
    expect(result.propsFailed).toBe(false)
  })

  it("downgrades health when the health route is absent and both content endpoints fail", async () => {
    // With no /health route, both content endpoints failing means the server is down.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 404, body: { error: { message: "not found" } } }
      if (url.endsWith("/v1/models")) return { status: 500, body: { error: { message: "boom" } } }
      if (url.endsWith("/props")) return { status: 500, body: { error: { message: "boom" } } }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("unreachable")
    expect(result.modelsFailed).toBe(true)
    expect(result.propsFailed).toBe(true)
  })

  it("keeps health ok when the health route is absent but models work", async () => {
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 404, body: { error: { message: "not found" } } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { status: 500, body: { error: { message: "boom" } } }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("ok")
    expect(result.modelsFailed).toBe(false)
    expect(result.propsFailed).toBe(true)
  })

  it("tolerates a /health 503 (no model loaded) when models and props work", async () => {
    // A 503 means no model loaded; dropping the server would deadlock autoload.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 503, body: { error: { message: "model is not loaded" } } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("ok")
    expect(result.mode).toBe("legacy")
    expect(result.models).toHaveLength(1)
    expect(result.modelsFailed).toBe(false)
    expect(result.propsFailed).toBe(false)
  })

  it("downgrades health when /health answers 503 and both content endpoints fail", async () => {
    // Same downgrade as the 404 case: both content endpoints failing means down.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 503, body: { error: { message: "model is not loaded" } } }
      if (url.endsWith("/v1/models")) return { status: 500, body: { error: { message: "boom" } } }
      if (url.endsWith("/props")) return { status: 500, body: { error: { message: "boom" } } }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("unreachable")
    expect(result.modelsFailed).toBe(true)
    expect(result.propsFailed).toBe(true)
  })

  it("still short-circuits when /health answers 500", async () => {
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 500, body: { error: { message: "boom" } } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("unreachable")
    expect(result.models).toEqual([])
  })

  it("short-circuits a /health timeout as timeout", async () => {
    const client = stub((url) => (url.endsWith("/health") ? timeoutError() : undefined))
    const result = await probeServer(client)
    expect(result.health).toBe("timeout")
    expect(result.models).toEqual([])
  })

  it("tolerates a 2xx /health with an unparseable body", async () => {
    // A plain-text 200 on /health is still an answer; registration must not be blocked by it.
    const client = stub((url) => {
      if (url.endsWith("/health")) return { status: 200, text: "OK" }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.health).toBe("ok")
    expect(result.mode).toBe("legacy")
    expect(result.models).toHaveLength(1)
  })

  it("marks the server unauthorized when models or props reject credentials", async () => {
    for (const guarded of ["/v1/models", "/props"]) {
      const client = stub((url) => {
        if (url.endsWith("/health")) return { body: HEALTH_OK }
        if (url.endsWith(guarded)) return { status: 401, body: { error: { message: "bad key" } } }
        if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
        if (url.endsWith("/props")) return { body: LLAMA_PROPS }
        return undefined
      })
      const result = await probeServer(client)
      expect(result.health).toBe("unauthorized")
      expect(result.models).toEqual([])
    }
  })

  it("short-circuits on health failures", async () => {
    const unreachable = stub(() => networkError())
    expect(await probeServer(unreachable)).toMatchObject({ health: "unreachable", mode: "generic", models: [] })

    const timedOut = stub(() => timeoutError())
    expect(await probeServer(timedOut)).toMatchObject({ health: "timeout" })

    const denied = stub((url) => (url.endsWith("/health") ? { status: 401, body: {} } : undefined))
    expect(await probeServer(denied)).toMatchObject({ health: "unauthorized" })
  })

  it("keeps models empty when only the models list fails", async () => {
    const client = stub((url) => {
      if (url.endsWith("/health")) return { body: HEALTH_OK }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    const result = await probeServer(client)
    expect(result.models).toEqual([])
    // llama.cpp-shaped props with an empty model list classify as single.
    expect(result.mode).toBe("single")
  })

  it("detects llama-swap through the probe", async () => {
    const client = stub((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
      if (url.endsWith("/running")) return { body: SWAP_RUNNING }
      if (url.endsWith("/props")) return { body: SWAP_PROPS }
      return undefined
    })
    expect((await probeServer(client)).mode).toBe("llama-swap")
  })
})
