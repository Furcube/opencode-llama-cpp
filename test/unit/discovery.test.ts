import { afterEach, describe, expect, it, vi } from "vitest"
import {
  applyState,
  baseURLFor,
  behaviorOptions,
  buildModels,
  buildProviderInfo,
  createEmptyState,
  discoverInto,
  DiscoveryManager,
  mergedOverrides,
  providerIdFor,
  slugify,
  type ProviderEditorLike,
  type ServerState,
} from "../../src/discovery"
import { LlamaApiClient } from "../../src/api/client"
import { behaviorFor } from "../../src/servers/behavior"
import { parseConfig } from "../../src/config"
import type { PluginConfig } from "../../src/types"
import {
  GENERIC_MODELS,
  ROUTER_MODELS,
  ROUTER_PROPS,
  LLAMA_MODELS,
  LLAMA_PROPS,
  SINGLE_MODELS,
  SINGLE_PROPS,
  SWAP_MODELS,
  SWAP_PROPS,
  SWAP_RUNNING,
  TEST_BASE_URL,
  networkError,
  routeFetch,
  configFor,
} from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const stubServer = (router: Parameters<typeof routeFetch>[0]) => {
  const { fetch, calls } = routeFetch(router)
  vi.stubGlobal("fetch", fetch)
  return { fetch, calls }
}

const llamaRouter = () => (url: string) => {
  if (url.endsWith("/health")) return { body: { status: "ok" } }
  if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
  if (url.endsWith("/props")) return { body: LLAMA_PROPS }
  return undefined
}

const stateFor = (config: PluginConfig): ServerState => {
  const server = config.servers[0]!
  return createEmptyState(server, providerIdFor(server.name))
}

// ---------------------------------------------------------------------------
// IDs and URLs
// ---------------------------------------------------------------------------

describe("slugify / providerIdFor", () => {
  it("lower-cases and dasherizes", () => {
    expect(slugify("My Server")).toBe("my-server")
    expect(slugify("lab_01 (remote)")).toBe("lab-01-remote")
    expect(slugify("  spaced  ")).toBe("spaced")
  })

  it("falls back to 'server' for unusable names", () => {
    expect(slugify("")).toBe("server")
    expect(slugify("___")).toBe("server")
    expect(providerIdFor("Local Lab")).toBe("llama-cpp-local-lab")
  })
})

describe("baseURLFor", () => {
  it("always ends with /v1 exactly once", () => {
    expect(baseURLFor("http://192.0.2.10:18080")).toBe("http://192.0.2.10:18080/v1")
    expect(baseURLFor("http://192.0.2.10:18080/")).toBe("http://192.0.2.10:18080/v1")
    expect(baseURLFor("http://192.0.2.10:18080/v1")).toBe("http://192.0.2.10:18080/v1")
    expect(baseURLFor("http://192.0.2.10:18080/proxy/v1/")).toBe("http://192.0.2.10:18080/proxy/v1")
    expect(baseURLFor("http://192.0.2.10:18080//v1")).toBe("http://192.0.2.10:18080/v1")
    expect(baseURLFor("http://192.0.2.10:18080/api//v1")).toBe("http://192.0.2.10:18080/api/v1")
  })
})

describe("buildProviderInfo", () => {
  it("builds an enabled openai-compatible provider record", () => {
    const config = configFor()
    const server = config.servers[0]!
    const info = buildProviderInfo(server, "llama-cpp-test")
    expect(info.id).toBe("llama-cpp-test")
    expect(info.name).toBe("llama.cpp (test)")
    expect(info.activation).toBe("enabled")
    expect(info.package).toBe("@opencode/ai/providers/openai-compatible")
    expect(info.settings).toMatchObject({ baseURL: `${TEST_BASE_URL}/v1`, provider: "llama-cpp-test" })
    expect(info.headers).toBeUndefined()
  })

  it("carries resolved headers when present", () => {
    const config = parseConfig(
      {
        servers: [{ url: TEST_BASE_URL, name: "test", headers: { "X-Proxy": "gateway" } }],
      },
      {},
    ).config
    const info = buildProviderInfo(config.servers[0]!, "llama-cpp-test")
    expect(info.headers).toEqual({ "X-Proxy": "gateway" })
  })
})

// ---------------------------------------------------------------------------
// Model building
// ---------------------------------------------------------------------------

const behaviorForRouter = (
  router: Parameters<typeof routeFetch>[0],
  mode: Parameters<typeof behaviorFor>[0],
  config: PluginConfig = configFor(),
) => {
  stubServer(router)
  const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
  return behaviorFor(mode, client, behaviorOptions(config))
}

describe("buildModels", () => {
  it("sanitizes malformed created values into released time", async () => {
    // Model `created` is server-reported: strings/non-positives must not
    // leak into time.released (the host schema is Int).
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: { object: "list", data: [] } } : undefined),
      "generic",
    )
    const entries = [
      { id: "sec", created: 1_700_000_000 },
      { id: "ms", created: 1_700_000_000_000 },
      { id: "str", created: "1700000000" },
      { id: "neg", created: -5 },
    ] as never[]
    const { models } = await buildModels("p", entries, behavior, configFor(), {})
    const released = Object.fromEntries(models.map((m) => [m.id, m.time.released]))
    expect(released).toEqual({ sec: 1_700_000_000_000, ms: 1_700_000_000_000, str: 0, neg: 0 })
  })

  it("dedupes duplicate ids, keeping the first eligible (non-embedding) entry", async () => {
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: { object: "list", data: [] } } : undefined),
      "generic",
    )
    const entries = [
      // An embedding duplicate must not suppress the later chat entry.
      { id: "dup", capabilities: { embedding: true } },
      { id: "dup" },
      { id: "dup" },
      { id: "other" },
      { id: "other" },
    ] as never[]
    const { models, extra } = await buildModels("p", entries, behavior, configFor(), {})
    expect(models.map((m) => m.id)).toEqual(["dup", "other"])
    expect(Object.keys(extra).toSorted()).toEqual(["dup", "other"])
  })

  it("logs and skips a model whose resolution throws", async () => {
    const logged: string[] = []
    const behavior = {
      mode: "generic" as const,
      resolveModel: async () => {
        throw new Error("boom")
      },
    }
    const { models } = await buildModels("p", [{ id: "m1" }] as never[], behavior, configFor(), {}, (message) =>
      logged.push(message),
    )
    expect(models).toHaveLength(0)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("m1")
    expect(logged[0]).toContain("boom")
  })

  it("builds definitions from a llama.cpp server", async () => {
    const behavior = behaviorForRouter((url) => {
      if (url.includes("/props?model=")) return { body: LLAMA_PROPS }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      return undefined
    }, "legacy")
    const config = configFor()
    const { models } = await buildModels(
      "llama-cpp-test",
      LLAMA_MODELS.data as never[],
      behavior,
      config,
      config.overrides,
    )
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: "test-model-7b",
      modelID: "test-model-7b",
      providerID: "llama-cpp-test",
      name: "test-model-7b",
      type: "chat",
      capabilities: { tools: true, input: ["text", "image", "video"], output: ["text"] },
      limit: { context: 65536, output: 32768 },
      status: "active",
      enabled: true,
    })
    expect(models[0]!.cost).toEqual([])
    expect(models[0]!.variants).toEqual([
      { id: "minimal", settings: { reasoningEffort: "minimal" } },
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])
    expect(models[0]!.body).toEqual({ return_progress: true })
  })

  it("builds no variants and a thinking-disabled body for non-reasoning models", async () => {
    const modelsList = {
      object: "list",
      data: [{ id: "plain-model", object: "model", capabilities: { reasoning: false } }],
    }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "legacy",
    )
    const { models } = await buildModels("p", modelsList.data as never[], behavior, configFor(), {})
    expect(models[0]!.variants).toEqual([])
    expect(models[0]!.body).toEqual({ chat_template_kwargs: { enable_thinking: false }, return_progress: true })
  })

  it("omits return_progress when prefillProgress is false", async () => {
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: LLAMA_MODELS } : undefined),
      "legacy",
    )
    const { models } = await buildModels(
      "p",
      LLAMA_MODELS.data as never[],
      behavior,
      configFor({ prefillProgress: false }),
      {},
    )
    expect(models[0]!.body).toBeUndefined()
  })

  it("omits return_progress for llama-swap peers", async () => {
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: SWAP_MODELS } : undefined),
      "llama-swap",
    )
    const { models } = await buildModels("p", SWAP_MODELS.data as never[], behavior, configFor(), {})
    const byId = Object.fromEntries(models.map((m) => [m.id, m.body]))
    expect(byId["swap-local-8b"]).toEqual({ return_progress: true })
    // Peers still get the thinking-disabled body; only return_progress is withheld.
    expect(byId["swap-peer-70b"]).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  })

  it("defaults unknown tool support to false, not true", async () => {
    const modelsList = { object: "list", data: [{ id: "silent-model", object: "model" }] }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
    )
    const { models, extra } = await buildModels("p", modelsList.data as never[], behavior, configFor(), {})
    expect(models[0]!.capabilities.tools).toBe(false)
    expect(extra["silent-model"]!.toolsSource).toBe("unknown")
  })

  it("carries /props total_slots into extra as slot capacity", async () => {
    const behavior = behaviorForRouter((url) => {
      if (url.includes("/props?model=")) return { body: LLAMA_PROPS }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      return undefined
    }, "legacy")
    const { extra } = await buildModels("p", LLAMA_MODELS.data as never[], behavior, configFor(), {})
    expect(extra["test-model-7b"]!.slots).toBe(4)
    expect(extra["test-model-7b"]!.slotsSource).toBe("props.total_slots")
  })

  it("skips the thinking-disabled body on generic servers", async () => {
    // This plain model reports no reasoning: generic defaults give no variants and no thinking-disabled body.
    const modelsList = {
      object: "list",
      data: [{ id: "plain-model", object: "model" }],
    }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
    )
    const { models } = await buildModels("p", modelsList.data as never[], behavior, configFor(), {})
    expect(models[0]!.variants).toEqual([])
    expect(models[0]!.body).toBeUndefined()
  })

  it("narrows variants to server-reported effort levels", async () => {
    const modelsList = {
      object: "list",
      data: [
        { id: "efforts-model", object: "model", capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] } },
      ],
    }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
    )
    const { models } = await buildModels("p", modelsList.data as never[], behavior, configFor(), {})
    expect(models[0]!.variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
    ])
  })

  it("keeps detected context over the contextSize override", async () => {
    const config = configFor({ overrides: { "test-model-7b": { contextSize: 8192 } } })
    const behavior = behaviorForRouter(
      (url) => {
        if (url.includes("/props?model=")) return { body: SINGLE_PROPS }
        if (url.endsWith("/v1/models")) return { body: SINGLE_MODELS }
        return undefined
      },
      "single",
      config,
    )
    const { models } = await buildModels(
      "llama-cpp-test",
      SINGLE_MODELS.data as never[],
      behavior,
      config,
      config.overrides,
    )
    expect(models[0]!.limit.context).toBe(16384)
  })

  it("applies the contextSize override when detection reported nothing", async () => {
    const modelsList = { object: "list", data: [{ id: "silent-model", object: "model" }] }
    const config = configFor({ overrides: { "silent-model": { contextSize: 8192 } } })
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
      config,
    )
    const { models } = await buildModels("p", modelsList.data as never[], behavior, config, config.overrides)
    expect(models[0]!.limit).toEqual({ context: 8192, output: 8192 })
  })

  it("applies the maxTokens override", async () => {
    const behavior = behaviorForRouter((url) => {
      if (url.includes("/props?model=")) return { body: LLAMA_PROPS }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      return undefined
    }, "legacy")
    const config = configFor({ overrides: { "test-model-7b": { maxTokens: 4096, name: "Qwen Test" } } })
    const { models } = await buildModels(
      "llama-cpp-test",
      LLAMA_MODELS.data as never[],
      behavior,
      config,
      config.overrides,
    )
    expect(models[0]!.limit.output).toBe(4096)
    expect(models[0]!.name).toBe("Qwen Test")
  })

  it("applies the user filter and sort order", async () => {
    const modelsList = {
      object: "list",
      data: [
        { id: "zeta-7b", object: "model" },
        { id: "alpha-7b", object: "model" },
        { id: "other-model", object: "model" },
      ],
    }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
    )
    const { models: all } = await buildModels(
      "p",
      modelsList.data as never[],
      behavior,
      configFor({ sortBy: "desc" }),
      {},
    )
    expect(all.map((m) => m.id)).toEqual(["zeta-7b", "other-model", "alpha-7b"])

    const { models: filtered } = await buildModels(
      "p",
      modelsList.data as never[],
      behavior,
      configFor({ filter: ["-7b"] }),
      {},
    )
    expect(filtered.map((m) => m.id)).toEqual(["alpha-7b", "zeta-7b"])
  })

  it("skips embedding models", async () => {
    const modelsList = {
      object: "list",
      data: [
        { id: "chat-model", object: "model", capabilities: { chat: true, embedding: false } },
        { id: "embed-model", object: "model", capabilities: { chat: false, embedding: true } },
      ],
    }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
    )
    const { models } = await buildModels("p", modelsList.data as never[], behavior, configFor(), {})
    expect(models.map((m) => m.id)).toEqual(["chat-model"])
  })

  it("still registers a model with capabilities: null", async () => {
    // `capabilities: null` must degrade to undetected, not throw and drop the model.
    const modelsList = {
      object: "list",
      data: [{ id: "null-caps", object: "model", capabilities: null }],
    }
    const behavior = behaviorForRouter(
      (url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined),
      "generic",
    )
    const { models } = await buildModels("p", modelsList.data as never[], behavior, configFor(), {})
    expect(models.map((m) => m.id)).toEqual(["null-caps"])
  })
})

// ---------------------------------------------------------------------------
// discoverInto
// ---------------------------------------------------------------------------

describe("discoverInto", () => {
  it("discovers a healthy server and reports the change", async () => {
    stubServer(llamaRouter())
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const logs: string[] = []

    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(true)
    expect(state.mode).toBe("legacy")
    expect(state.health).toBe("ok")
    expect(state.models).toHaveLength(1)
    expect(state.hash.length).toBeGreaterThan(0)
    expect(logs).toEqual([])
  })

  it("reports no change on an identical second pass", async () => {
    stubServer(llamaRouter())
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await discoverInto(state, config, client, () => {})
    expect(await discoverInto(state, config, client, () => {})).toBe(false)
  })

  it("keeps last-known-good models through an outage and logs once", async () => {
    let down = false
    const { fetch } = routeFetch((url) => {
      if (down) return networkError()
      return llamaRouter()(url)
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const logs: string[] = []

    await discoverInto(state, config, client, (m) => logs.push(m))
    down = true
    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(false)
    expect(state.models).toHaveLength(1) // last-known-good kept
    expect(state.failing).toBe(true)
    expect(logs.filter((l) => l.includes("unhealthy"))).toHaveLength(1)

    // Further failures stay silent until recovery.
    await discoverInto(state, config, client, (m) => logs.push(m))
    expect(logs.filter((l) => l.includes("unhealthy"))).toHaveLength(1)

    down = false
    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(false) // same inventory
    expect(state.failing).toBe(false)
    expect(logs.some((l) => l.includes("recovered"))).toBe(true)
  })

  it("degrades to generic mode when bare /props returns a non-object", async () => {
    // A JSON string body on bare /props must not crash mode detection:
    // props() narrows via asProps, so the pass degrades to generic and
    // still builds the inventory from the models list.
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return { body: "just-a-string" }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const logs: string[] = []

    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(true)
    expect(state.failing).toBe(false)
    expect(state.mode).toBe("generic")
    expect(state.models).toHaveLength(1)
    expect(logs.some((m) => m.includes("discovery failed"))).toBe(false)
  })

  it("keeps inventory and mode through a transient /v1/models failure", async () => {
    // Regression: a failed models fetch degraded to an empty list while health
    // stayed ok, silently emptying the provider inventory mid-session.
    let modelsDown = false
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) {
        return modelsDown ? { status: 500, body: { error: { message: "boom" } } } : { body: LLAMA_MODELS }
      }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const logs: string[] = []

    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(true)
    expect(state.models).toHaveLength(1)

    modelsDown = true
    // The empty list means "fetch failed", not "no models": last-known-good survives.
    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(false)
    expect(state.models).toHaveLength(1)
    expect(state.mode).toBe("legacy")
    expect(state.failing).toBe(true)
    expect(logs.filter((l) => l.includes("model list fetch failed"))).toHaveLength(1)

    // Further failures stay silent until recovery.
    await discoverInto(state, config, client, (m) => logs.push(m))
    expect(logs.filter((l) => l.includes("model list fetch failed"))).toHaveLength(1)

    modelsDown = false
    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(false) // same inventory
    expect(state.failing).toBe(false)
    expect(logs.some((l) => l.includes("recovered"))).toBe(true)
  })

  it("retains mode AND model definitions through a transient /props failure", async () => {
    // Regression: a props blip must not degrade the inventory (fallback context, dropped body overlay) despite mode retention.
    const modelsList = {
      object: "list",
      data: [{ id: "plain-model", object: "model", max_model_len: 8192, capabilities: { reasoning: false } }],
    }
    // Minimal props (legacy detection, no modalities): props-up and props-down passes must produce identical definitions.
    const minimalProps = { build_info: "test-build 0.0.0" }
    let propsDown = false
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: modelsList }
      if (url.endsWith("/props")) {
        return propsDown ? { status: 500, body: { error: { message: "boom" } } } : { body: minimalProps }
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

    expect(await discoverInto(state, config, client, () => {})).toBe(true)
    expect(state.mode).toBe("legacy")
    expect(state.models[0]!.limit.context).toBe(8192)
    expect(state.models[0]!.body).toEqual({ chat_template_kwargs: { enable_thinking: false }, return_progress: true })
    expect(state.models[0]!.variants).toEqual([])

    propsDown = true
    // Props blip: mode, context, body overlay, and variants all retained;
    // the inventory is unchanged, so NO reload fires.
    expect(await discoverInto(state, config, client, () => {})).toBe(false)
    expect(state.mode).toBe("legacy")
    expect(state.health).toBe("ok")
    expect(state.failing).toBe(false) // a props blip is not an outage
    expect(state.models[0]!.limit.context).toBe(8192)
    expect(state.models[0]!.body).toEqual({ chat_template_kwargs: { enable_thinking: false }, return_progress: true })
    expect(state.models[0]!.variants).toEqual([])

    propsDown = false
    expect(await discoverInto(state, config, client, () => {})).toBe(false)
    expect(state.mode).toBe("legacy")
  })

  it("retains the mode through an empty-body 2xx /props response", async () => {
    // An empty 200 on /props must not flip a known mode to generic.
    let propsEmpty = false
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      if (url.endsWith("/props")) return propsEmpty ? { status: 200, text: "" } : { body: LLAMA_PROPS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

    expect(await discoverInto(state, config, client, () => {})).toBe(true)
    expect(state.mode).toBe("legacy")

    propsEmpty = true
    await discoverInto(state, config, client, () => {})
    expect(state.mode).toBe("legacy") // retained, not flipped to generic
  })

  it("reports a change when the mode changes", async () => {
    let swap = false
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (swap) {
        if (url.endsWith("/props")) return { body: SWAP_PROPS }
        if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
        if (url.endsWith("/running")) return { body: SWAP_RUNNING }
        return undefined
      }
      return llamaRouter()(url)
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

    await discoverInto(state, config, client, () => {})
    expect(state.mode).toBe("legacy")
    swap = true
    expect(await discoverInto(state, config, client, () => {})).toBe(true)
    expect(state.mode).toBe("llama-swap")
    expect(state.models.map((m) => m.id)).toContain("swap-local-8b")
  })

  it("never throws on unexpected failures", async () => {
    const { fetch } = routeFetch(() => {
      throw networkError("boom")
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const state = stateFor(config)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const logs: string[] = []
    expect(await discoverInto(state, config, client, (m) => logs.push(m))).toBe(false)
    expect(logs).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// DiscoveryManager
// ---------------------------------------------------------------------------

describe("DiscoveryManager", () => {
  const twoServers = [
    { url: "http://192.0.2.10:18080", name: "local" },
    { url: "http://192.0.2.11:18080", name: "remote" },
  ]

  it("keeps provider IDs unique even with duplicate server names", () => {
    const config = parseConfig(
      {
        servers: [
          { url: "http://192.0.2.10:18080", name: "lab" },
          { url: "http://192.0.2.11:18080", name: "lab" },
        ],
      },
      {},
    ).config
    const manager = new DiscoveryManager(config.servers, config)
    const ids = manager.state().map((s) => s.providerID)
    expect(ids).toEqual(["llama-cpp-lab", "llama-cpp-lab-2"])
  })

  it("discovers each server independently", async () => {
    const { fetch } = routeFetch((url) => {
      if (url.startsWith("http://192.0.2.10")) return llamaRouter()(url)
      if (url.startsWith("http://192.0.2.11")) {
        if (url.endsWith("/health")) return { body: { status: "ok" } }
        if (url.endsWith("/v1/models")) return { body: GENERIC_MODELS }
        return undefined // no /props -> generic mode
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = parseConfig({ servers: twoServers }, {}).config
    const manager = new DiscoveryManager(config.servers, config)
    const states = await manager.discoverAll()
    expect(states).toHaveLength(2)
    const local = states.find((s) => s.providerID === "llama-cpp-local")
    const remote = states.find((s) => s.providerID === "llama-cpp-remote")
    expect(local?.mode).toBe("legacy")
    expect(local?.models).toHaveLength(1)
    expect(remote?.mode).toBe("generic")
    expect(remote?.models).toHaveLength(1)
  })

  it("fires onChange only when an inventory changed", async () => {
    let down = false
    const { fetch } = routeFetch((url) => {
      if (down) return networkError()
      return llamaRouter()(url)
    })
    vi.stubGlobal("fetch", fetch)
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let changes = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        changes++
      },
    })

    await manager.discoverAll()
    expect(changes).toBe(0)

    expect(await manager.poll()).toBe(false) // identical
    expect(changes).toBe(0)

    down = true
    expect(await manager.poll()).toBe(false) // outage keeps inventory
    expect(changes).toBe(0)
    down = false
    expect(await manager.poll()).toBe(false) // recovered, same inventory
    expect(changes).toBe(0)
  })

  it("does not fire onChange after stop(), even for an in-flight poll", async () => {
    stubServer(llamaRouter())
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let changes = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        changes++
      },
    })
    // A stopped manager reports the change but fires no provider reload.
    manager.stop()
    expect(await manager.poll()).toBe(true)
    expect(changes).toBe(0)
  })

  it("retries a reload dropped by stop() once the manager is started again", async () => {
    stubServer(llamaRouter())
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let changes = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        changes++
      },
    })
    manager.stop()
    expect(await manager.poll()).toBe(true) // first inventory, but stopped: no reload
    expect(changes).toBe(0)
    manager.start(60_000)
    try {
      // Inventory is unchanged, but the pending reload must fire now.
      expect(await manager.poll()).toBe(false)
      expect(changes).toBe(1)
    } finally {
      manager.stop()
    }
  })

  it("re-arms a change coalesced after the notify loop exited but before the promise cleared", async () => {
    // Coalescing-window regression: a caller reaching notifyChange() after the loop's
    // final notifyQueued check but before run.finally clears notifyPromise would set the
    // flag with no run left to consume it — and reloadPending stays false, so no retry
    // recovers it. The finally re-arm delivers the late change.
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let calls = 0
    let releaseFirst: (() => void) | undefined
    let releaseSecond: (() => void) | undefined
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        calls += 1
        if (calls === 1)
          return new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        if (calls === 2)
          return new Promise<void>((resolve) => {
            releaseSecond = resolve
          })
        return Promise.resolve()
      },
    })
    const priv = manager as unknown as { notifyChange(): Promise<void> }
    void priv.notifyChange() // onChange #1 (gated)
    releaseFirst?.() // queues the loop resumption
    void priv.notifyChange() // coalesces while the loop is live → queues iteration 2
    await new Promise((resolve) => setTimeout(resolve, 0)) // resumption runs → onChange #2 (gated)
    releaseSecond?.() // queues the final resumption
    queueMicrotask(() => {
      void priv.notifyChange() // lands after the final check, before `finally` clears
    })
    await new Promise((resolve) => setTimeout(resolve, 0)) // settle + re-arm + onChange #3
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toBe(3) // the re-armed run delivered the late change
  })

  it("coalesces concurrent poll() calls into one pass", async () => {
    const { calls } = stubServer(llamaRouter())
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    calls.length = 0

    const [first, second] = await Promise.all([manager.poll(), manager.poll()])

    expect(first).toBe(second)
    expect(calls.filter((c) => c.url.endsWith("/health"))).toHaveLength(1)
    const state = manager.state()[0]!
    expect(state.refreshedAt).toBeTypeOf("number")
    expect(state.extra["test-model-7b"]).toMatchObject({
      status: expect.any(String),
      contextSource: expect.any(String),
      reasoning: expect.any(Boolean),
    })
  })

  it("fires onChange once for concurrent poll() calls", async () => {
    stubServer(llamaRouter())
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let changes = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        changes++
      },
    })
    await manager.discoverAll()

    await Promise.all([manager.poll(), manager.poll()])

    expect(changes).toBe(0)
    // Change the underlying inventory, then poll concurrently again.
    stubServer((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "new-model", object: "model" }] } }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    await Promise.all([manager.poll(), manager.poll()])
    expect(changes).toBe(1)
  })

  it("retries a throwing onChange on the next poll", async () => {
    stubServer(llamaRouter())
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let attempts = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        attempts++
        if (attempts === 1) throw new Error("boom")
      },
    })
    await manager.discoverAll()
    stubServer((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "new-model", object: "model" }] } }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })

    await manager.poll() // change discovered, onChange throws
    expect(attempts).toBe(1)
    await manager.poll() // identical inventory, but the pending reload retries
    expect(attempts).toBe(2)
  })

  it("retries a rejecting async onChange on the next poll", async () => {
    stubServer(llamaRouter())
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let attempts = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: async () => {
        attempts++
        if (attempts === 1) throw new Error("async boom")
      },
    })
    await manager.discoverAll()
    stubServer((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "new-model", object: "model" }] } }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })

    await manager.poll()
    expect(attempts).toBe(1)
    await manager.poll()
    expect(attempts).toBe(2)
  })

  it("start/stop controls the polling loop", async () => {
    vi.useFakeTimers()
    const { fetch } = routeFetch(llamaRouter())
    vi.stubGlobal("fetch", fetch)
    const config = parseConfig({ servers: twoServers.slice(0, 1) }, {}).config
    let changes = 0
    const manager = new DiscoveryManager(config.servers, config, {
      onChange: () => {
        changes++
      },
    })
    await manager.discoverAll()

    manager.start(1000)
    // Change the underlying inventory, then let one tick pass.
    stubServer((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "new-model", object: "model" }] } }
      if (url.endsWith("/props")) return { body: LLAMA_PROPS }
      return undefined
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(changes).toBe(1)

    manager.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(changes).toBe(1) // no further polls after stop
  })
})

// ---------------------------------------------------------------------------
// Per-server overrides
// ---------------------------------------------------------------------------

describe("per-server overrides", () => {
  it("layers server overrides over global ones in behaviorFor", async () => {
    const { fetch } = routeFetch((url, method) => {
      if (method === "POST") return { body: { success: true } }
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = parseConfig(
      {
        overrides: { "*": { tools: false } },
        servers: [{ url: TEST_BASE_URL, name: "test", overrides: { "router-model-8b": { tools: true } } }],
      },
      {},
    ).config
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    const behavior = manager.behaviorFor("llama-cpp-test")
    expect(behavior).toBeDefined()
    expect((await behavior!.resolveModel("router-model-8b")).tools.value).toBe(true)
    expect((await behavior!.resolveModel("router-loaded-8b")).tools.value).toBe(false)
  })

  it("applies the wildcard default in buildModels", async () => {
    const modelsList = { object: "list", data: [{ id: "any-model", object: "model" }] }
    const behavior = behaviorForGeneric(modelsList)
    const config = configFor({ overrides: { "*": { name: "Default Name", maxTokens: 2048 } } })
    const { models } = await buildModels("p", modelsList.data as never[], behavior, config, config.overrides)
    expect(models[0]!.name).toBe("Default Name")
    expect(models[0]!.limit.output).toBe(2048)
  })

  it("merges server overrides field-by-field over global ones", () => {
    // Same model key in both layers: fields compose, server wins per field.
    const config = parseConfig(
      {
        overrides: { qwen: { contextSize: 65536 } },
        servers: [{ url: TEST_BASE_URL, overrides: { qwen: { maxTokens: 4096 } } }],
      },
      {},
    ).config
    const merged = mergedOverrides(config, config.servers[0]!)
    expect(merged["qwen"]).toEqual({ contextSize: 65536, maxTokens: 4096 })
  })
})

/** Generic-mode behavior over a fixed models list (no /props). */
function behaviorForGeneric(modelsList: unknown) {
  const { fetch } = routeFetch((url) => (url.endsWith("/v1/models") ? { body: modelsList } : undefined))
  vi.stubGlobal("fetch", fetch)
  const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
  return behaviorFor("generic", client, {
    defaultContextSize: 128_000,
    loadPollIntervalMs: 100,
    loadPollTimeoutMs: 1000,
  })
}

// ---------------------------------------------------------------------------
// applyState
// ---------------------------------------------------------------------------

const editor = (
  existing: Record<string, { models: unknown } | undefined> = {},
): ProviderEditorLike & {
  added: unknown[]
} => {
  const added: unknown[] = []
  return {
    added,
    get: (id: string) => existing[id],
    add: (input: unknown) => added.push(input),
  }
}

describe("applyState", () => {
  it("skips empty inventories for unknown providers", () => {
    const state = stateFor(configFor())
    state.models = []
    const ed = editor()
    applyState(ed, state)
    expect(ed.added).toHaveLength(0)
  })

  it("adds providers with models", () => {
    const state = stateFor(configFor())
    state.models = [{ id: "m", modelID: "m", providerID: state.providerID } as never]
    const ed = editor()
    applyState(ed, state)
    expect(ed.added).toHaveLength(1)
  })

  it("replaces an existing provider even when its inventory emptied", () => {
    const state = stateFor(configFor())
    state.models = []
    const ed = editor({ [state.providerID]: { models: new Map() } })
    applyState(ed, state)
    expect(ed.added).toHaveLength(1)
  })
})
