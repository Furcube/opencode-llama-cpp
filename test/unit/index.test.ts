import { afterEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import plugin from "../../src/index"
import { LLAMA_MODELS, LLAMA_PROPS, TEST_BASE_URL, networkError, routeFetch } from "./fixtures"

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
  /** Disposal names that should reject (D3 teardown test). */
  failDisposes: Set<string>
  /** Signals passed to event.subscribe (H1/H2 wiring-failure tests). */
  subscribeSignals: (AbortSignal | undefined)[]
  /** Names passed to session.hook, in registration order. */
  hookNames: string[]
  /** Callbacks passed to session.hook, by hook name. */
  hookCallbacks: Map<string, unknown>
}

interface WiringFailures {
  /** tool.transform rejects after wireLifecycle succeeded (H1). */
  toolRejects?: boolean
  /** session.hook rejects while the selection subscription is live (H2). */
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
  const ctx = {
    options,
    provider: {
      reload: async () => {
        if (extras.reloadRejects !== undefined) throw extras.reloadRejects
        state.reloads += 1
      },
      transform: async (cb: (editor: { get: (id: string) => unknown; add: (input: unknown) => void }) => void) => {
        cb({
          get: (id) => state.providers.get(id),
          add: (input) => {
            const record = input as { info: { id: string }; models: unknown[] }
            state.providers.set(record.info.id, input)
            state.added.push(record)
          },
        })
        return { dispose: makeDispose("provider") }
      },
    },
    session: {
      hook: async (name: string, callback: unknown) => {
        state.hookNames.push(name)
        state.hookCallbacks.set(name, callback)
        if (wiring.hookRejects) throw new Error("hook rejected")
        return { dispose: makeDispose(`hook:${name}`) }
      },
      list: async () => ({ data: [], cursor: { next: null } }),
      get: async () => {
        throw new Error("no such session")
      },
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal; types?: string[] }) => {
        state.subscribeSignals.push(opts?.signal)
        const queue = [...(extras.initialEvents ?? [])]
        return (async function* () {
          while (queue.length > 0) {
            const event = queue.shift()
            // Host filtering: only subscribed types are delivered.
            if (
              opts?.types &&
              !(
                typeof event === "object" &&
                event !== null &&
                opts.types.includes((event as { type?: unknown }).type as string)
              )
            ) {
              continue
            }
            yield event
          }
        })()
      },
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
  it("discovers before registering the transform, then registers provider + tool", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })

    const cleanup = await plugin.setup(ctx)

    // The first discovery pass ran before the transform was registered, so the
    // provider arrives with its inventory already built.
    expect(state.added).toHaveLength(1)
    expect(state.added[0]!.info.id).toBe("llama-cpp-test")
    expect(state.added[0]!.models).toHaveLength(1)
    expect(state.toolAdds).toHaveLength(1)
    // Registration itself never fires a reload.
    expect(state.reloads).toBe(0)

    await cleanup?.()
  })

  it("fires provider reload on inventory change and stops cleanly on cleanup", async () => {
    const server = llamaServer()
    const { ctx, state } = mockHost({
      servers: [{ url: TEST_BASE_URL, name: "test" }],
      // The config layer clamps pollIntervalMs to a sane minimum (M6); use
      // it and wait deterministically for the poll pass instead of a fixed
      // sleep (a fixed margin can be too short on loaded CI).
      pollIntervalMs: 1000,
    })

    const cleanup = await plugin.setup(ctx)
    expect(state.reloads).toBe(0)

    // Change the inventory: the next poll pass must fire onChange -> reload.
    server.setModels({ object: "list", data: [{ id: "new-model", object: "model" }] })
    await vi.waitFor(() => expect(state.reloads).toBeGreaterThanOrEqual(1), { timeout: 5_000 })

    await cleanup?.()
    const reloadsAtCleanup = state.reloads
    // Window longer than one poll interval: a stray poll would be visible.
    await sleep(1_100)
    // Polling stopped: no further reloads after teardown.
    expect(state.reloads).toBe(reloadsAtCleanup)
    // Every registration was disposed, including both hooks distinctly.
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

    expect(state.hookNames).toEqual(["model.request"])
    await cleanup?.()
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
    // servers: [] is an explicit "no servers" — the plugin must not probe
    // the default URL or register anything (gap: index.ts inactive path).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { ctx, state } = mockHost({ servers: [] })

    const cleanup = await plugin.setup(ctx)

    expect(cleanup).toBeUndefined()
    expect(state.added).toHaveLength(0)
    expect(state.toolAdds).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no servers configured"))
  })

  it("logs failing servers during setup discovery", async () => {
    // Every server unreachable at discovery: the manager's log closure must
    // surface the outage (gap: index.ts manager log callback).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.stubGlobal("fetch", routeFetch(() => networkError()).fetch)
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })

    const cleanup = await plugin.setup(ctx)

    // The plugin stays active (no providers), but the outage is logged.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unhealthy"))
    expect(state.added).toHaveLength(0)
    await cleanup?.()
  })

  it("logs pre-request auto-load failures through the plugin logger", async () => {
    // A selection event for a managed model whose load fails must reach the
    // plugin's log closure (gap: index.ts deps log callback, first failure).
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
    // A rejecting provider.reload() must not become an unhandled rejection;
    // the polling onChange catch logs it (gap: index.ts reload catch).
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
    // Coverage gap: the String(err) branch of the reload-failure log.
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

  it("warns when a teardown step rejects during wiring-failure rollback", async () => {
    // H1 path PLUS a rejecting provider disposal: the rollback's own warn
    // branch must run (gap: index.ts catch-block teardown loop).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] }, { toolRejects: true })
    state.failDisposes.add("provider")

    await expect(plugin.setup(ctx)).rejects.toThrow("tool rejected")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cleanup step failed"))
  })

  it("tears down every registration even when one disposal rejects (D3)", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] })
    state.failDisposes.add("tool")

    const cleanup = await plugin.setup(ctx)
    // The rejecting disposal must not abort teardown or surface as an
    // unhandled rejection: every registration is still disposed.
    await cleanup?.()
    expect(state.disposed).toEqual(expect.arrayContaining(["provider", "tool", "hook:model.request", "hook:context"]))
  })

  it("tears down the lifecycle wiring when tool registration fails (H1)", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] }, { toolRejects: true })

    await expect(plugin.setup(ctx)).rejects.toThrow("tool rejected")
    // The lifecycle wiring that succeeded before the failure is torn down:
    // the selection subscription is aborted and the request hook disposed —
    // a failed setup must not stay half-active.
    expect(state.subscribeSignals[0]?.aborted).toBe(true)
    expect(state.disposed).toContain("hook:model.request")
    expect(state.disposed).toContain("hook:context")
    expect(state.disposed).toContain("provider")
  })

  it("aborts the selection subscription when hook registration fails (H2)", async () => {
    llamaServer()
    const { ctx, state } = mockHost({ servers: [{ url: TEST_BASE_URL, name: "test" }] }, { hookRejects: true })

    await expect(plugin.setup(ctx)).rejects.toThrow("hook rejected")
    // wireLifecycle aborts its own subscription before rethrowing, so the
    // listener cannot leak for the life of the process.
    expect(state.subscribeSignals[0]?.aborted).toBe(true)
    expect(state.disposed).toContain("provider")
  })
})
