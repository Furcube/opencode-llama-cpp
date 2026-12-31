import { afterEach, describe, expect, it, vi } from "vitest"
import { wireTool } from "../../src/tool"
import { DiscoveryManager } from "../../src/discovery"
import { parseConfig } from "../../src/config"
import type { PluginDeps } from "../../src/lifecycle"
import type { SetupContext } from "../../src/host"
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
  fastLoadConfig,
  makeDeps,
} from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Capture the tool definition wireTool registers for the given deps. */
async function captureTool(deps: PluginDeps) {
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

/** Hand-built `DiscoveryManager` fake: `state()` returns `states`, `stateFor` finds by `providerID`, `behaviorFor` returns `behavior`. */
function fakeManager(states: readonly unknown[], behavior: unknown) {
  return {
    state: () => states,
    stateFor: (providerID: string) =>
      states.find((state) => (state as { providerID?: unknown } | undefined)?.providerID === providerID),
    behaviorFor: () => behavior,
  }
}

/** Run an `unload` whose behavior resolves to a `skipped` outcome with the given reason; return the tool text. */
async function unloadSkippedText(reason: string | undefined): Promise<string> {
  vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
  const state = {
    providerID: "llama-cpp-test",
    server: { url: TEST_BASE_URL },
    mode: "router",
    health: "ok",
    models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
  }
  const manager = fakeManager([state], {
    mode: "router",
    supportsUnload: true,
    unload: async () => ({ outcome: "skipped" as const, reason }),
  })
  const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
  const tool = await captureTool(deps)
  const result = await tool.execute({ action: "unload", model: "llama-cpp-test/m1" }, {})
  return result.output.text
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
    // Contract literal, not the source constant: the registered tool name is a public contract.
    expect(tool.name).toBe("llama_models")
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
    // A PRE-START cancellation says nothing is running (the load was
    // never started — unlike a wait cut short mid-load).
    expect(result.output.text).toContain("before it started")
    expect(result.output.text).not.toContain("continues in the background")
    // An already-aborted signal must not even issue the load POST.
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(false)
  })

  it("reports a mid-wait cancellation as a continuing background load", async () => {
    // Slow load: props answer 503 (loading) for 30 polls (~150 ms at 5 ms)
    // before the model becomes loaded; abort during the wait.
    slowLoadRouter({ slowPolls: 30 })
    const config = fastLoadConfig({ loadPollTimeoutMs: 30_000 })
    const { tool } = await setupTool(config)
    const controller = new AbortController()
    const pending = tool.execute({ action: "load", model: "router-model-8b" }, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 50))
    controller.abort()
    const result = await pending
    // The wait ended, but the shared load keeps running for all waiters.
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

  it("reports already-unloaded models honestly", async () => {
    routerServer({ loaded: false })
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("already unloaded")
    expect(result.output.text).not.toContain("was unloaded from")
  })

  it("reports cancelled unloads as cancelled, not failed", async () => {
    routerServer({ loaded: true })
    const { tool } = await setupTool()
    const controller = new AbortController()
    controller.abort()
    const result = await tool.execute({ action: "unload", model: "router-model-8b" }, { signal: controller.signal })
    expect(result.output.text).toContain("was cancelled")
    expect(result.output.text).not.toContain("Failed")
  })

  it("reports a loading model as still transitioning on unload", async () => {
    // The "still transitioning" unload message (the collapsed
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
    // A status-probe failure must not break the whole listing.
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    const manager = fakeManager([state], {
      mode: "router",
      status: async () => {
        throw new Error("boom")
      },
    })
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const result = await tool.execute({ action: "list" }, {})
    expect(result.output.text).toContain("status: unknown")
    expect(result.output.text).toContain("m1")
  })

  it("reports load failures honestly", async () => {
    // The load-failure message (POST /models/load rejects).
    routerServer({ loaded: false, postLoad: false })
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "load", model: "router-model-8b" }, {})
    expect(result.output.text).toContain("Failed to load")
    expect(result.output.text).not.toContain("is loaded")
  })

  it("reports skipped loads for modes without load support", async () => {
    // The `was not loaded: <skipped>` message (generic mode).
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

  it("reports unloaded from the unload outcome without probing status", async () => {
    // The tool maps the outcome; `unload()` owns the status pre-checks, so
    // the tool itself must not probe `status` for unload.
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    const manager = fakeManager([state], {
      mode: "router",
      supportsUnload: true,
      status: async () => {
        throw new Error("tool must not probe status for unload")
      },
      unload: async () => ({ outcome: "unloaded" as const }),
    })
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const result = await tool.execute({ action: "unload", model: "llama-cpp-test/m1" }, {})
    expect(result.output.text).toContain("was unloaded")
  })

  it("reports a failed-state model honestly on unload", async () => {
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
    routerServer()
    const { tool } = await setupTool()
    const result = await tool.execute({ action: "load", model: "llama-cpp-test/nonexistent" }, {})
    expect(result.output.text).toContain("not found")
  })

  it("lists the no-servers and empty-inventory cases", async () => {
    // Empty-state and empty-inventory listings still report honestly.
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)

    const emptyManager = fakeManager([], undefined)
    const noServersTool = await captureTool(
      makeDeps(emptyManager as unknown as DiscoveryManager, parseConfig({}, {}).config),
    )
    const noServers = await noServersTool.execute({ action: "list" }, {})
    expect(noServers.output.text).toContain("No llama.cpp servers are configured")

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
    // The reference splits at the FIRST slash (provider ids never contain one), so slash-bearing model ids are addressable as "provider/org/model".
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

    // A bare slash-bearing id treats its first segment as a provider id.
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

  it("passes the call signal to unload", async () => {
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const state = {
      providerID: "llama-cpp-test",
      server: { url: TEST_BASE_URL },
      mode: "router",
      health: "ok",
      models: [{ id: "m1", limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] } }],
    }
    const seenSignals: Array<AbortSignal | undefined> = []
    const manager = fakeManager([state], {
      mode: "router",
      supportsUnload: true,
      status: async () => {
        throw new Error("tool must not probe status for unload")
      },
      unload: async (_id: string, signal?: AbortSignal) => {
        seenSignals.push(signal)
        return { outcome: "unloaded" as const }
      },
    })
    const deps = makeDeps(manager as unknown as DiscoveryManager, parseConfig({}, {}).config)
    const tool = await captureTool(deps)
    const controller = new AbortController()
    const result = await tool.execute({ action: "unload", model: "llama-cpp-test/m1" }, { signal: controller.signal })
    expect(result.output.text).toContain("was unloaded")
    expect(seenSignals).toEqual([controller.signal])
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
    const manager = fakeManager([state], {
      mode: "router",
      // Hang until the probe's signal aborts, like a slow /props probe.
      status: (_id: string, opts?: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          if (opts?.signal?.aborted) reject(new Error("aborted"))
          else opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        }),
    })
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

  it("reports peer and unmanaged skipped unloads as already unmanaged", async () => {
    expect(await unloadSkippedText("peer")).toBe("Model m1 was already unmanaged on llama-cpp-test; nothing to do.")
    expect(await unloadSkippedText("unmanaged")).toBe(
      "Model m1 was already unmanaged on llama-cpp-test; nothing to do.",
    )
  })

  it("reports unsupported skipped unloads as a mode without unload support", async () => {
    expect(await unloadSkippedText("unsupported")).toBe(
      "Server mode 'router' (llama-cpp-test) does not support unloading models.",
    )
  })

  it("reports other skipped unload reasons verbatim", async () => {
    expect(await unloadSkippedText("weird")).toBe("Model m1 is weird on llama-cpp-test and was not unloaded.")
    expect(await unloadSkippedText(undefined)).toBe("Model m1 is unknown on llama-cpp-test and was not unloaded.")
  })
})
