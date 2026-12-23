import { afterEach, describe, expect, it, vi } from "vitest"
import { TOOL_NAME, wireTool } from "../../src/tool"
import { DiscoveryManager } from "../../src/discovery"
import { parseConfig } from "../../src/config"
import type { LifecycleDeps, SetupContext } from "../../src/lifecycle"
import type { PluginConfig } from "../../src/types"
import {
  TEST_BASE_URL,
  ROUTER_MODELS,
  ROUTER_PROPS,
  PROPS_LOADED,
  PROPS_LOADING,
  PROPS_NOT_SERVED,
  routeFetch,
  routerServer,
  slowLoadRouter,
  configFor,
  makeDeps,
} from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Capture the tool definition wireTool registers for the given deps. */
async function captureTool(deps: LifecycleDeps) {
  let tool: {
    name: string
    description: string
    execute: (
      input: { action: "list" | "load" | "unload"; model?: string },
      context: unknown,
    ) => Promise<{ output: { text: string }; content: string }>
  } = undefined as never
  const ctx = {
    tool: {
      transform: (callback: (editor: { add: (value: typeof tool) => void }) => void) => {
        callback({ add: (value) => (tool = value) })
      },
    },
  } as unknown as SetupContext
  await wireTool(ctx, deps)
  return tool
}

async function setupTool(configIn?: PluginConfig) {
  const config = configIn ?? configFor()
  const manager = new DiscoveryManager(config.servers, config)
  await manager.discoverAll()
  const deps = makeDeps(manager, config)
  const tool = await captureTool(deps)
  return { tool, deps }
}

describe("llama_models tool", () => {
  it("registers with the expected name", async () => {
    routerServer()
    const { tool } = await setupTool()
    expect(tool.name).toBe(TOOL_NAME)
    expect(tool.description).toContain("llama.cpp")
  })

  it("lists models with live status", async () => {
    const { calls } = routerServer()
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "list" }, {})
    expect(result.output.text).toContain("llama-cpp-test")
    expect(result.output.text).toContain("router-model-8b")
    expect(result.output.text).toContain("status: unloaded")
    expect(result.content).toBe(result.output.text)
    void calls
  })

  it("loads a model by bare id", async () => {
    const { calls, state } = routerServer()
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "load", model: "router-model-8b" }, {})
    expect(result.output.text).toMatch(/is loaded on llama-cpp-test/)
    expect(state.loaded).toBe(true)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(true)
  })

  it("loads a model by provider/model reference", async () => {
    const { state } = routerServer()
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "load", model: "llama-cpp-test/router-model-8b" }, {})
    expect(result.output.text).toMatch(/is loaded/)
    expect(state.loaded).toBe(true)
  })

  it("reports unknown models and missing arguments", async () => {
    routerServer()
    const { tool } = await setupTool()
    const unknown = await tool.execute({ action: "load", model: "ghost-model" }, {})
    expect(unknown.output.text).toContain("not found")
    const missing = await tool.execute({ action: "load" }, {})
    expect(missing.output.text).toContain("requires a model reference")
  })

  it("stops a load cooperatively when the call signal aborts", async () => {
    const { calls } = routerServer()
    const { tool } = await setupTool()
    const controller = new AbortController()
    controller.abort()
    const result = await tool.execute({ action: "load", model: "router-model-8b" }, { signal: controller.signal })
    expect(result.output.text).toContain("was cancelled")
    // M4: a PRE-START cancellation says nothing is running (the load was
    // never started — unlike a wait cut short mid-load).
    expect(result.output.text).toContain("before it started")
    expect(result.output.text).not.toContain("continues in the background")
    // An already-aborted signal must not even issue the load POST.
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(false)
  })

  it("reports a mid-wait cancellation as a continuing background load (M4)", async () => {
    // Slow load: props answer 503 (loading) for 30 polls (~150 ms at 5 ms)
    // before the model becomes loaded; abort during the wait.
    slowLoadRouter({ slowPolls: 30 })
    const config = configFor({ loadPollTimeoutMs: 30_000 })
    // Direct field set: the config layer clamps loadPollIntervalMs to a sane
    // minimum (M6); this test needs a fast interval for a short slow-load.
    config.loadPollIntervalMs = 5
    const { tool } = await setupTool(config)
    const controller = new AbortController()
    const pending = tool.execute({ action: "load", model: "router-model-8b" }, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 50))
    controller.abort()
    const result = await pending
    // M4: the wait ended, but the shared load keeps running for all waiters.
    expect(result.output.text).toContain("continues in the background")
    expect(result.output.text).not.toContain("before it started")
  })

  it("resolves a bare id present on two servers to the first in config order", async () => {
    // Both servers serve the same bare model id; the reference is ambiguous
    // by design and resolves to the FIRST server in config order.
    let postDone = false
    const { fetch, calls } = routeFetch((url, method) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models"))
        return { body: { object: "list", data: [{ id: "shared-model", object: "model" }] } }
      if (method === "POST" && url.endsWith("/models/load")) {
        postDone = true
        return { body: { success: true } }
      }
      // Unloaded until the load POST lands — the load must actually run.
      if (url.includes("/props?model="))
        return postDone ? { body: PROPS_LOADED } : { status: 404, body: PROPS_NOT_SERVED }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = parseConfig(
      {
        servers: [
          { url: "http://192.0.2.10:18080", name: "alpha" },
          { url: "http://192.0.2.11:18080", name: "beta" },
        ],
      },
      {},
    ).config
    const { tool } = await setupTool(config)
    const result = await tool.execute({ action: "load", model: "shared-model" }, {})
    // First in config order (alpha) wins — and the load POST went to alpha.
    expect(result.output.text).toContain("llama-cpp-alpha")
    expect(result.output.text).not.toContain("llama-cpp-beta")
    expect(
      calls.some((c) => c.method === "POST" && c.url.startsWith("http://192.0.2.10") && c.url.endsWith("/models/load")),
    ).toBe(true)
  })

  it("unloads a loaded model", async () => {
    const { state, calls } = routerServer({ loaded: true })
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("was unloaded")
    expect(state.loaded).toBe(false)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/unload"))).toBe(true)
  })

  it("reports already-unloaded models honestly (R-6)", async () => {
    routerServer({ loaded: false })
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("already unloaded")
    expect(result.output.text).not.toContain("was unloaded from")
  })

  it("reports cancelled unloads as cancelled, not failed (M4)", async () => {
    routerServer({ loaded: true })
    const { tool } = await setupTool()
    const controller = new AbortController()
    controller.abort()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, { signal: controller.signal })
    expect(result.output.text).toContain("was cancelled")
    expect(result.output.text).not.toContain("Failed")
  })

  it("reports a loading model as still transitioning on unload", async () => {
    // Coverage gap: the "still transitioning" unload message (the collapsed
    // loading state — could be starting OR stopping).
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
      if (url.includes("/props?model=")) return { status: 503, body: PROPS_LOADING }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("still transitioning")
    expect(result.output.text).not.toContain("was unloaded")
  })

  it("reports unload failures honestly", async () => {
    // Coverage gap: the generic unload-failure message (not a cancellation).
    const { fetch } = routeFetch((url, method) => {
      if (method === "POST" && url.endsWith("/models/unload")) {
        return { status: 500, body: { error: { message: "boom" } } }
      }
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
      if (url.includes("/props?model=")) return { body: PROPS_LOADED }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("Failed to unload")
    expect(result.output.text).not.toContain("was unloaded from")
  })

  it("shows unknown when a status probe throws (tool resilience)", async () => {
    // Coverage gap: the list's status-probe catch. Current status
    // implementations never throw, but the tool must not let a future
    // resolver change break the whole listing.
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    const manager = {
      state: () => [state],
      behaviorFor: () => ({
        mode: "router",
        status: async () => {
          throw new Error("boom")
        },
      }),
    }
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const result = await tool.execute({ action: "list" }, {})
    expect(result.output.text).toContain("status: unknown")
    expect(result.output.text).toContain("m1")
  })

  it("reports load failures honestly", async () => {
    // Coverage gap: the load-failure message (POST /models/load rejects).
    routerServer({ loaded: false, postLoad: false })
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "load", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("Failed to load")
    expect(result.output.text).not.toContain("is loaded")
  })

  it("reports skipped loads for modes without load support", async () => {
    // Coverage gap: the `was not loaded: <skipped>` message (generic mode).
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "foreign", object: "model" }] } }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    const deps = makeDeps(manager, config)
    const tool = await captureTool(deps)
    const result = await tool.execute({ action: "load", model: "foreign" }, {})
    expect(result.output.text).toContain("was not loaded")
    expect(result.output.text).toContain("does not support loading")
  })

  it("unloads despite a throwing status pre-check", async () => {
    // Coverage gap: the unload pre-check's catch (status throws -> "unknown",
    // the unload still proceeds).
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    let statusCalls = 0
    const manager = {
      state: () => [state],
      stateFor: (id: string) => (id === "llama-cpp-test" ? state : undefined),
      behaviorFor: () => ({
        mode: "router",
        supportsUnload: true,
        // Pre-check throws (treated as "unknown", unload proceeds); the
        // post-unload re-check sees the model gone.
        status: async () => {
          statusCalls++
          if (statusCalls === 1) throw new Error("boom")
          return "unloaded"
        },
        unload: async () => {},
      }),
    }
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const result = await tool.execute({ action: "unload", model: "llama-cpp-test/m1" }, {})
    expect(result.output.text).toContain("was unloaded")
  })

  it("reports a failed-state model honestly on unload", async () => {
    // Coverage gap: the "failed state" unload message.
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
      if (url.includes("/props?model=")) return { status: 500, body: { error: { message: "boom" } } }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("failed state")
    expect(result.output.text).not.toContain("was unloaded")
  })

  it("reports provider-qualified references to unknown models", async () => {
    // Coverage gap: resolveTarget's managed-provider-but-unknown-model branch.
    routerServer()
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "load", model: "llama-cpp-test/nonexistent" }, {})
    expect(result.output.text).toContain("not found")
  })

  it("lists the no-servers and empty-inventory cases", async () => {
    // Coverage gaps: listModels' empty-state message and the empty-inventory
    // line (a healthy server that serves no models still lists honestly).
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)

    // (1) No servers in the manager state.
    const emptyManager = { state: () => [], behaviorFor: () => undefined }
    const noServersTool = await captureTool(
      makeDeps(emptyManager as unknown as DiscoveryManager, parseConfig({}, {}).config),
    )
    const noServers = await noServersTool.execute({ action: "list" }, {})
    expect(noServers.output.text).toContain("No llama.cpp servers are configured")

    // (2) A healthy server with an empty models list.
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [] } }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    const emptyListTool = await captureTool(makeDeps(manager, config))
    const emptyList = await emptyListTool.execute({ action: "list" }, {})
    expect(emptyList.output.text).toContain("health: ok")
    expect(emptyList.output.text).toContain("(no models discovered)")
  })

  it("addresses model ids containing slashes via the provider-qualified form", async () => {
    // Review issue 1: the reference splits at the FIRST slash — provider ids
    // never contain "/" — so slash-bearing model ids (HF-style, llama-swap
    // keys) are addressable as "provider/org/model".
    const state = { loaded: false }
    const { fetch, calls } = routeFetch((url, method) => {
      if (method === "POST" && url.endsWith("/models/load")) {
        state.loaded = true
        return { body: { success: true } }
      }
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models")) {
        return { body: { object: "list", data: [{ id: "org/slash-model-8b", object: "model" }] } }
      }
      if (url.includes("/props?model=")) {
        return state.loaded ? { body: PROPS_LOADED } : { status: 404, body: PROPS_NOT_SERVED }
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    const deps = makeDeps(manager, config)
    const tool = await captureTool(deps)
    const loaded = await tool.execute(
      { action: "load", model: "llama-cpp-test/org/slash-model-8b" },
      { signal: new AbortController().signal },
    )
    expect(loaded.output.text).toContain("is loaded")
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(true)

    // A bare slash-bearing id is ambiguous by design: its first segment is
    // treated as a provider id (documented in the tool description).
    const bare = await tool.execute({ action: "load", model: "org/slash-model-8b" }, {})
    expect(bare.output.text).toContain("was not found")
  })

  it("list skips live probes for unhealthy servers", async () => {
    let healthDown = false
    const { fetch, calls } = routeFetch((url, method) => {
      if (method === "POST" && url.endsWith("/models/load")) return { body: { success: true } }
      if (url.endsWith("/health")) return healthDown ? { status: 500, body: {} } : { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: ROUTER_PROPS }
      if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
      if (url.includes("/props?model=")) return { status: 404, body: PROPS_NOT_SERVED }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    healthDown = true
    await manager.poll() // health -> unreachable, inventory kept
    const propsCallsBefore = calls.filter((c) => c.url.includes("/props?model=")).length

    const deps = makeDeps(manager, config)
    const tool = await captureTool(deps)

    const result = await tool.execute({ action: "list" }, {})
    expect(result.output.text).toContain("health: unreachable")
    expect(result.output.text).toContain("status: unknown")
    // No new live probes against the unhealthy server (they would only burn timeouts).
    expect(calls.filter((c) => c.url.includes("/props?model=")).length).toBe(propsCallsBefore)
  })

  it("list honours the call signal", async () => {
    routerServer()
    const { tool } = await setupTool()
    const controller = new AbortController()
    controller.abort()
    const result = await tool.execute({ action: "list" }, { signal: controller.signal })
    expect(result.output.text).toContain("cancelled")
  })

  it("passes the call signal to unload status probes", async () => {
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    const seenSignals: Array<AbortSignal | undefined> = []
    const manager = {
      state: () => [state],
      stateFor: (id: string) => (id === "llama-cpp-test" ? state : undefined),
      behaviorFor: () => ({
        mode: "router",
        supportsUnload: true,
        status: async (_id: string, opts?: { signal?: AbortSignal }) => {
          seenSignals.push(opts?.signal)
          return seenSignals.length === 1 ? "loaded" : "unloaded"
        },
        unload: async () => {},
      }),
    }
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const controller = new AbortController()
    const result = await tool.execute({ action: "unload", model: "llama-cpp-test/m1" }, { signal: controller.signal })
    expect(result.output.text).toContain("was unloaded")
    expect(seenSignals).toEqual([controller.signal, controller.signal])
  })

  it("passes the call signal to list status probes and returns promptly on abort", async () => {
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    const manager = {
      state: () => [state],
      behaviorFor: () => ({
        mode: "router",
        // Hang until the probe's signal aborts, like a slow /props probe.
        status: (_id: string, opts?: { signal?: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            if (opts?.signal?.aborted) reject(new Error("aborted"))
            else opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
          }),
      }),
    }
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const controller = new AbortController()
    const pending = tool.execute({ action: "list" }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 10)
    // Without the signal the probe would hang indefinitely; the abort must
    // end the listing promptly (probe catch keeps the model as "unknown").
    const result = await pending
    expect(result.output.text).toContain("m1")
    expect(result.output.text).toContain("status: unknown")
  })

  it("rejects unload for modes without unload support", async () => {
    // generic mode (no /props): supportsUnload = false
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "foreign", object: "model" }] } }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = new DiscoveryManager(config.servers, config)
    await manager.discoverAll()
    const deps = makeDeps(manager, config)
    const tool = await captureTool(deps)
    const result = await tool.execute({ action: "unload", model: "foreign" }, { signal: new AbortController().signal })
    expect(result.output.text).toContain("does not support unloading")
  })
})
