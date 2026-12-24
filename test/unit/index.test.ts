import { afterEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import plugin from "../../src/index"
import {
  LLAMA_MODELS,
  LLAMA_PROPS,
  TEST_BASE_URL,
  createRecordingSessionHook,
  filteredQueueSubscribe,
  networkError,
  routeFetch,
} from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface HostState {
  reloads: number
  added: { info: { id: string }; models: unknown[] }[]
  providers: Map<string, unknown>
  toolAdds: unknown[]
  disposed: string[]
  /** Disposal names that should reject (teardown test). */
  failDisposes: Set<string>
  /** Signals passed to event.subscribe (wiring-failure tests). */
  subscribeSignals: (AbortSignal | undefined)[]
  /** Names passed to session.hook, in registration order. */
  hookNames: string[]
  /** Callbacks passed to session.hook, by hook name. */
  hookCallbacks: Map<string, unknown>
}

interface WiringFailures {
  /** tool.transform rejects after wireLifecycle succeeded. */
  toolRejects?: boolean
  /** session.hook rejects while the selection subscription is live. */
  hookRejects?: boolean
}

interface HostExtras {
  /** Events the event bus yields once at subscription (selection wiring). */
  initialEvents?: unknown[]
  /** Value provider.reload throws (polling reload-failure log path). */
  reloadRejects?: unknown
}

/** Minimal host Context mock covering the domains the plugin setup touches. */
function mockHost(
  options: unknown,
  wiring: WiringFailures = {},
  extras: HostExtras = {},
): { ctx: Plugin.Context; state: HostState } {
  const state: HostState = {
    reloads: 0,
    added: [],
    providers: new Map(),
    toolAdds: [],
    disposed: [],
    failDisposes: new Set(),
    subscribeSignals: [],
    hookNames: [],
    hookCallbacks: new Map(),
  }
  const makeDispose = (name: string) => async () => {
    state.disposed.push(name)
    if (state.failDisposes.has(name)) throw new Error(`${name} dispose exploded`)
  }
  const sessionHook = createRecordingSessionHook({
    reject: wiring.hookRejects,
    onDispose: (name) => {
      state.disposed.push(`hook:${name}`)
      if (state.failDisposes.has(`hook:${name}`)) throw new Error(`hook:${name} dispose exploded`)
    },
  })
  const providerTransforms: ((editor: {
    get: (id: string) => unknown
    add: (input: unknown) => void
  }) => void)[] = []
  const runProviderTransforms = () => {
    for (const cb of providerTransforms) {
      cb({
        get: (id) => state.providers.get(id),
        add: (input) => {
          const record = input as { info: { id: string }; models: unknown[] }
          state.providers.set(record.info.id, input)
          state.added.push(record)
        },
      })
    }
  }
  const ctx = {
    options,
    provider: {
      reload: async () => {
        if (extras.reloadRejects !== undefined) throw extras.reloadRejects
        state.reloads += 1
        runProviderTransforms()
      },
      transform: async (
        cb: (editor: { get: (id: string) => unknown; add: (input: unknown) => void }) => void,
      ) => {
        providerTransforms.push(cb)
        runProviderTransforms()
        return { dispose: makeDispose("provider") }
      },
    },
    session: {
      hook: (name: string, callback: unknown) => {
        state.hookNames = sessionHook.names
        state.hookCallbacks = sessionHook.hooks
        return sessionHook.hook(name, callback)
      },
      list: async () => ({ data: [], cursor: { next: null } }),
      get: async () => {
        throw new Error("no such session")
      },
    },
    event: {
      subscribe: filteredQueueSubscribe(extras.initialEvents ?? [], (opts) => {
        state.subscribeSignals.push(opts?.signal)
      }),
    },
    tool: {
      transform: async (cb: (editor: { add: (tool: unknown) => void }) => void) => {
        if (wiring.toolRejects) throw new Error("tool rejected")
        cb({ add: (tool) => state.toolAdds.push(tool) })
        return { dispose: makeDispose("tool") }
      },
    },
    command: {
      transform: async (cb: (editor: { add: (def: unknown) => void }) => void) => {
        cb({ add: () => {} })
        return { dispose: makeDispose("command") }
      },
    },
    rpc: {
      register: async () => ({
        events: { emit: async () => {} },
        dispose: makeDispose("rpc"),
      }),
    },
  }
  return { ctx: ctx as unknown as Plugin.Context, state }
}

/** llama.cpp server whose models list can be swapped mid-test. */
function llamaServer() {
  let modelsBody: unknown = LLAMA_MODELS
  const { fetch } = routeFetch((url) => {
    if (url.endsWith("/health")) return { body: { status: "ok" } }
    if (url.endsWith("/v1/models")) return { body: modelsBody }
    if (url.endsWith("/props")) return { body: LLAMA_PROPS }
    return undefined
  })
  vi.stubGlobal("fetch", fetch)
  return {
    setModels: (body: unknown) => {
      modelsBody = body
    },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("plugin setup wiring", () => {
  it("registers the transform empty, then propagates discovery without waiting", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })

    const cleanup = await plugin.setup(ctx)

    // Setup returns before the first pass settles; the provider arrives via
    // the change reload once discovery completes.
    expect(state.toolAdds).toHaveLength(1)
    await vi.waitFor(() => expect(state.added).toHaveLength(1), { timeout: 5_000 })
    expect(state.added[0]!.info.id).toBe("llama-cpp-test")
    expect(state.added[0]!.models).toHaveLength(1)

    await cleanup?.()
  })

  it("fires provider reload on inventory change and stops cleanly on cleanup", async () => {
    const server = llamaServer()
    const { ctx, state } = mockHost({
      servers: [{ url: TEST_BASE_URL, name: "test" }],
      // Use the clamped poll interval and wait deterministically instead of a fixed sleep.
      pollIntervalMs: 1000,
    })

    const cleanup = await plugin.setup(ctx)
    expect(state.reloads).toBe(0)

    server.setModels({ object: "list", data: [{ id: "new-model", object: "model" }] })
    await vi.waitFor(() => expect(state.reloads).toBeGreaterThanOrEqual(1), { timeout: 5_000 })

    await cleanup?.()
    const reloadsAtCleanup = state.reloads
    await sleep(1_100)
    expect(state.reloads).toBe(reloadsAtCleanup)
    expect(state.disposed).toEqual(expect.arrayContaining(["provider", "tool", "hook:model.request", "hook:context"]))
  })

  it("registers the slot-guidance context hook by default", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })

    const cleanup = await plugin.setup(ctx)

    expect(state.hookNames).toContain("model.request")
    expect(state.hookNames).toContain("context")
    expect(state.hookCallbacks.get("model.request")).toBeTypeOf("function")
    expect(state.hookCallbacks.get("context")).toBeTypeOf("function")
    await cleanup?.()
    expect(state.disposed).toContain("hook:model.request")
    expect(state.disposed).toContain("hook:context")
  })

  it("skips slot guidance when subagentSlotGuidance is false", async () => {
    llamaServer()
    const { ctx, state } = mockHost({
      servers: [{ url: TEST_BASE_URL, name: "test" }],
      subagentSlotGuidance: false,
    })

    const cleanup = await plugin.setup(ctx)

    expect(state.hookNames).toEqual(["model.request", "http.response"])
    await cleanup?.()
  })

  it("registers the prefill http.response hook by default and skips it when prefillProgress is false", async () => {
    llamaServer()
    const { ctx, state } = mockHost({
      servers: [{ url: TEST_BASE_URL, name: "test" }],
      subagentSlotGuidance: false,
    })

    const cleanup = await plugin.setup(ctx)
    expect(state.hookNames).toContain("http.response")
    await cleanup?.()
    expect(state.disposed).toContain("hook:http.response")

    llamaServer()
    const off = mockHost({
      servers: [{ url: TEST_BASE_URL, name: "test" }],
      subagentSlotGuidance: false,
      prefillProgress: false,
    })
    const cleanupOff = await plugin.setup(off.ctx)
    expect(off.state.hookNames).toEqual(["model.request"])
    await cleanupOff?.()
  })

  it("stays inactive on fatal config errors without touching the host", async () => {
    const { fetch } = routeFetch(() => undefined)
    vi.stubGlobal("fetch", fetch)
    const { ctx, state } = mockHost({ servers: "not-an-array" })

    const cleanup = await plugin.setup(ctx)

    expect(cleanup).toBeUndefined()
    expect(state.added).toHaveLength(0)
    expect(state.toolAdds).toHaveLength(0)
    expect(state.reloads).toBe(0)
  })

  it("stays inactive with an explicit empty server list", async () => {
    // servers: [] is explicit "no servers": no default probe, nothing registered.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { ctx, state } = mockHost({ servers: [] })

    const cleanup = await plugin.setup(ctx)

    expect(cleanup).toBeUndefined()
    expect(state.added).toHaveLength(0)
    expect(state.toolAdds).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no servers configured"))
  })

  it("logs failing servers during setup discovery", async () => {
    // An unreachable server at discovery must surface via the manager's log closure.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.stubGlobal("fetch", routeFetch(() => networkError()).fetch)
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })

    const cleanup = await plugin.setup(ctx)

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("unhealthy")), {
      timeout: 5_000,
    })
    expect(state.added).toHaveLength(0)
    await cleanup?.()
  })

  it("logs pre-request auto-load failures through the plugin logger", async () => {
    // A failed auto-load for a managed model must reach the plugin's log closure.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    llamaServer() // serves the models list; the load POST is unrouted (404)
    const { ctx } = mockHost(
      { servers: [{ url: TEST_BASE_URL, name: "test" }] },
      {},
      {
        initialEvents: [
          { type: "session.model.selected", data: { model: { providerID: "llama-cpp-test", id: "test-model-7b" } } },
        ],
      },
    )

    const cleanup = await plugin.setup(ctx)

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("auto-load failed")), {
      timeout: 2_000,
    })
    await cleanup?.()
  })

  it("logs provider reload failures during polling", async () => {
    // A rejecting provider.reload() must be logged, not become an unhandled rejection.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const server = llamaServer()
    const { ctx } = mockHost(
      { servers: [{ url: TEST_BASE_URL, name: "test" }], pollIntervalMs: 1_000 },
      {},
      { reloadRejects: new Error("reload exploded") },
    )

    const cleanup = await plugin.setup(ctx)
    server.setModels({ object: "list", data: [{ id: "new-model", object: "model" }] })

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("reload exploded")), {
      timeout: 5_000,
    })
    await cleanup?.()
  })

  it("stringifies non-Error reload rejections in the polling log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const server = llamaServer()
    const { ctx } = mockHost(
      { servers: [{ url: TEST_BASE_URL, name: "test" }], pollIntervalMs: 1_000 },
      {},
      { reloadRejects: "plain string rejection" },
    )

    const cleanup = await plugin.setup(ctx)
    server.setModels({ object: "list", data: [{ id: "new-model", object: "model" }] })

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("plain string rejection")), {
      timeout: 5_000,
    })
    await cleanup?.()
  })

  it("warns when a teardown step rejects during cleanup", async () => {
    // A rejecting provider disposal must surface via the teardown warn branch, not be swallowed.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })
    state.failDisposes.add("provider")

    const cleanup = await plugin.setup(ctx)
    await cleanup?.()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cleanup step failed"))
  })

  it("tears down every registration even when one disposal rejects", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })
    state.failDisposes.add("tool")

    const cleanup = await plugin.setup(ctx)
    // A rejecting disposal must not abort teardown: every registration is still disposed.
    await cleanup?.()
    expect(state.disposed).toEqual(expect.arrayContaining(["provider", "tool", "hook:model.request", "hook:context"]))
  })

  it("tears down the lifecycle wiring when tool registration fails", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] }, { toolRejects: true })

    await expect(plugin.setup(ctx)).rejects.toThrow("tool rejected")
    // Lifecycle wiring that succeeded before the failure is torn down: a failed setup must not stay half-active.
    expect(state.subscribeSignals[0]?.aborted).toBe(true)
    expect(state.disposed).toContain("hook:model.request")
    expect(state.disposed).toContain("hook:context")
    // Provider transform registers after the tool, so a tool failure leaves nothing to dispose.
    expect(state.disposed).not.toContain("provider")
  })

  it("aborts the selection subscription when hook registration fails", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] }, { hookRejects: true })

    await expect(plugin.setup(ctx)).rejects.toThrow("hook rejected")
    // wireLifecycle aborts its own subscription before rethrowing, so the listener cannot leak.
    expect(state.subscribeSignals[0]?.aborted).toBe(true)
    // Provider transform registers after lifecycle, so it is never reached on this failure.
    expect(state.disposed).not.toContain("provider")
  })
})
