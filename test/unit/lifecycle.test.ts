import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ensureLoaded,
  isManaged,
  modelRefFromEvent,
  modelRefFromRequest,
  wireLifecycle,
  LOAD_FAILURE_COOLDOWN_MS,
} from "../../src/lifecycle"
import { DiscoveryManager } from "../../src/discovery"
import {
  SWAP_MODELS,
  SWAP_PROPS,
  SWAP_RUNNING,
  createRecordingSessionHook,
  eventMatchesTypes,
  routeFetch,
  routerServer,
  slowLoadRouter,
  configFor,
  fastLoadConfig,
  makeDeps,
} from "./fixtures"
import type { SetupContext } from "../../src/host"
import type { PluginConfig } from "../../src/types"

afterEach(() => {
  vi.unstubAllGlobals()
})

async function managerFor(config: PluginConfig): Promise<DiscoveryManager> {
  const manager = new DiscoveryManager(config.servers, config)
  await manager.discoverAll()
  return manager
}

/** Deps whose behavior pre-check reports `"unloaded"` but whose `load()` then returns a `skipped` outcome — the race between the pre-checks and the load call. */
function loadSkippedDeps(reason: string | undefined) {
  const behavior = {
    mode: "router",
    supportsLoad: true,
    status: async () => "unloaded" as const,
    load: async () => ({ outcome: "skipped" as const, reason }),
  }
  const manager = { behaviorFor: () => behavior } as unknown as DiscoveryManager
  return makeDeps(manager, configFor())
}

describe("modelRef extraction", () => {
  it("reads model refs from session.model.selected events", () => {
    expect(
      modelRefFromEvent({ type: "session.model.selected", data: { model: { providerID: "llama-cpp-test", id: "m" } } }),
    ).toEqual({
      providerID: "llama-cpp-test",
      id: "m",
    })
    expect(modelRefFromEvent({ model: { providerID: "p", id: "i" } })).toEqual({ providerID: "p", id: "i" })
  })

  it("reads model refs from model.request hook events", () => {
    expect(modelRefFromRequest({ model: { providerID: "p", id: "i", variant: undefined } })).toEqual({
      providerID: "p",
      id: "i",
    })
  })

  it("returns undefined for malformed events", () => {
    expect(modelRefFromEvent({})).toBeUndefined()
    expect(modelRefFromEvent({ data: { model: {} } })).toBeUndefined()
    expect(modelRefFromEvent(undefined)).toBeUndefined()
    expect(modelRefFromRequest({})).toBeUndefined()
    expect(modelRefFromRequest({ model: null })).toBeUndefined()
  })

  it("rejects empty-string and array model refs", () => {
    expect(modelRefFromEvent({ data: { model: { providerID: "", id: "m" } } })).toBeUndefined()
    expect(modelRefFromEvent({ data: { model: { providerID: "p", id: "" } } })).toBeUndefined()
    expect(modelRefFromRequest({ model: [] })).toBeUndefined()
    expect(modelRefFromEvent({ data: [] })).toBeUndefined()
  })
})

describe("ensureLoaded", () => {
  it("never throws when behaviorFor throws (failure comes back on the result)", async () => {
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const config = configFor()
    const manager = await managerFor(config)
    vi.spyOn(manager, "behaviorFor").mockImplementation(() => {
      throw new Error("behavior lookup exploded")
    })
    const deps = makeDeps(manager, config)
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(result.loaded).toBe(false)
    expect(result.error).toBe("behavior lookup exploded")
    expect(result.skipped).toBeUndefined()
    expect(deps.coordinator.loadFailures.get("llama-cpp-test/router-model-8b")?.error).toBe("behavior lookup exploded")
  })

  it("skips unmanaged providers", async () => {
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const result = await ensureLoaded(deps, "some-other-provider", "model")
    expect(result).toEqual({ loaded: false, skipped: "provider some-other-provider is not managed" })
  })

  it("skips modes without load support", async () => {
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/v1/models")) return { body: { object: "list", data: [{ id: "foreign", object: "model" }] } }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const result = await ensureLoaded(deps, "llama-cpp-test", "foreign")
    expect(result.loaded).toBe(false)
    expect(result.skipped).toContain("does not support loading")
  })

  it("loads an unloaded model and reports success", async () => {
    const { calls, state } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(result.loaded).toBe(true)
    expect(state.loaded).toBe(true)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(true)
  })

  it("does not reload an already loaded model", async () => {
    const { calls, state } = routerServer({ loaded: true })
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(result.loaded).toBe(true)
    expect(calls.some((c) => c.method === "POST")).toBe(false)
    void state
  })

  it("reports load failures", async () => {
    routerServer({ loaded: false, postLoad: false })
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(result.loaded).toBe(false)
    expect(result.error).toContain("Model loading failed")
  })

  it("pauses automatic retries after a load failure (cooldown)", async () => {
    // Without a cooldown, every message to a broken server would stall for the full load timeout.
    const { calls } = routerServer({ loaded: false, postLoad: false })
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)

    const first = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(first.loaded).toBe(false)
    expect(first.error).toContain("Model loading failed")

    const second = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(second.cooledDown).toBe(true)
    expect(second.error).toBe(first.error)
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toHaveLength(1)

    const entry = deps.coordinator.loadFailures.get("llama-cpp-test/router-model-8b")
    expect(entry).toBeDefined()
    if (entry) entry.at = Date.now() - LOAD_FAILURE_COOLDOWN_MS - 1
    const third = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(third.cooledDown).toBeUndefined()
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toHaveLength(2)
  })

  it("waits for an in-flight load instead of returning the cooldown failure", async () => {
    // An in-flight explicit load must be awaited, not cut off by a stale cooldown failure.
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    deps.coordinator.loadFailures.set("llama-cpp-test/router-model-8b", {
      at: Date.now(),
      error: "Model loading failed",
    })
    deps.coordinator.inflight.set("llama-cpp-test/router-model-8b", Promise.resolve({ loaded: true }))
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    expect(result).toEqual({ loaded: true })
  })

  it("explicit (tool) loads bypass the cooldown", async () => {
    const { calls } = routerServer({ loaded: false, postLoad: false })
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)

    await ensureLoaded(deps, "llama-cpp-test", "router-model-8b") // fails -> cooldown armed
    const retry = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b", undefined, { retry: true })
    expect(retry.cooledDown).toBeUndefined()
    expect(retry.loaded).toBe(false)
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toHaveLength(2)

    routerServer({ loaded: false })
    const success = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b", undefined, { retry: true })
    expect(success.loaded).toBe(true)
    expect(deps.coordinator.loadFailures.has("llama-cpp-test/router-model-8b")).toBe(false)
  })

  it("deduplicates concurrent loads of the same model", async () => {
    const { calls } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const [a, b] = await Promise.all([
      ensureLoaded(deps, "llama-cpp-test", "router-model-8b"),
      ensureLoaded(deps, "llama-cpp-test", "router-model-8b"),
    ])
    expect(a.loaded).toBe(true)
    expect(b.loaded).toBe(true)
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toHaveLength(1)
  })

  it("does not report success for llama-swap peer models it never loaded", async () => {
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/health")) return { body: { status: "ok" } }
      if (url.endsWith("/props")) return { body: SWAP_PROPS }
      if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
      if (url.endsWith("/running")) return { body: SWAP_RUNNING }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)

    const result = await ensureLoaded(deps, "llama-cpp-test", "swap-peer-70b")
    expect(result.loaded).toBe(false)
    expect(result.skipped).toContain("unmanaged")
    expect(result.error).toBeUndefined()

    const local = await ensureLoaded(deps, "llama-cpp-test", "swap-local-8b")
    expect(local.loaded).toBe(true)
  })

  it("maps a peer skipped load outcome to the unmanaged wording", async () => {
    const result = await ensureLoaded(loadSkippedDeps("peer"), "llama-cpp-test", "router-model-8b")
    expect(result).toEqual({
      loaded: false,
      skipped: "it is an unmanaged model (llama-swap peer) — the plugin does not load it",
    })
  })

  it("maps an unsupported skipped load outcome to the mode wording", async () => {
    const result = await ensureLoaded(loadSkippedDeps("unsupported"), "llama-cpp-test", "router-model-8b")
    expect(result).toEqual({ loaded: false, skipped: "server mode router does not support loading" })
  })

  it("maps other skipped load outcomes to a generic load-skipped message", async () => {
    expect(await ensureLoaded(loadSkippedDeps("custom"), "llama-cpp-test", "router-model-8b")).toEqual({
      loaded: false,
      skipped: "load skipped: custom",
    })
    expect(await ensureLoaded(loadSkippedDeps(undefined), "llama-cpp-test", "router-model-8b")).toEqual({
      loaded: false,
      skipped: "load skipped",
    })
  })

  it("one waiter's cancellation does not poison the shared load", async () => {
    // Regression: a caller's signal must not be baked into the shared run.
    const { calls } = slowLoadRouter({ slowPolls: 40 })
    const config = fastLoadConfig({ loadPollTimeoutMs: 30_000 })
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)

    // Caller A interrupts mid-load; caller B waits on the same shared run.
    const controller = new AbortController()
    const a = ensureLoaded(deps, "llama-cpp-test", "router-model-8b", controller.signal)
    const b = ensureLoaded(deps, "llama-cpp-test", "router-model-8b")
    setTimeout(() => controller.abort(), 30)

    const resultA = await a
    const resultB = await b
    expect(resultA.loaded).toBe(false)
    expect(resultA.error).toContain("cancelled")
    expect(resultA.cancelled).toBe(true)
    expect(resultA.started).toBe(true)
    expect(resultB.loaded).toBe(true)
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toHaveLength(1)
  })

  it("distinguishes pre-start cancellation from a mid-wait abort", async () => {
    // An already-aborted signal starts nothing (started: false), unlike a wait cut short mid-load.
    const { calls } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const controller = new AbortController()
    controller.abort()
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b", controller.signal)
    expect(result.loaded).toBe(false)
    expect(result.cancelled).toBe(true)
    expect(result.started).toBe(false)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(false)
  })

  it("reports started when a pre-aborted caller joins an in-flight load", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    deps.coordinator.inflight.set("llama-cpp-test/router-model-8b", new Promise<never>(() => {}))
    const controller = new AbortController()
    controller.abort()
    const result = await ensureLoaded(deps, "llama-cpp-test", "router-model-8b", controller.signal)
    expect(result.cancelled).toBe(true)
    expect(result.started).toBe(true)
  })
})

describe("isManaged", () => {
  it("recognizes plugin providers only", async () => {
    vi.stubGlobal("fetch", routeFetch(() => undefined).fetch)
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    expect(isManaged(deps, "llama-cpp-test")).toBe(true)
    expect(isManaged(deps, "anthropic")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// wireLifecycle with a mocked host context
// ---------------------------------------------------------------------------

interface MockHost {
  ctx: SetupContext
  events: Array<{ type: string; data?: unknown }>
  emit: (event: { type: string; data?: unknown }) => void
  requestHook: ((event: unknown) => Promise<void>) | undefined
  disposed: boolean
  aborted: boolean
}

function mockHost(opts: { crashAfter?: number } = {}): MockHost {
  const events: Array<{ type: string; data?: unknown }> = []
  const host: MockHost = {
    events,
    emit: (event) => events.push(event),
    requestHook: undefined,
    disposed: false,
    aborted: false,
    ctx: undefined as unknown as SetupContext,
  }
  const sessionHook = createRecordingSessionHook({
    onDispose: () => {
      host.disposed = true
    },
  })
  host.ctx = {
    event: {
      subscribe: (options?: { signal?: AbortSignal; types?: string[] }) => ({
        [Symbol.asyncIterator]: () => {
          let index = 0
          return {
            next: async () => {
              // Crash simulation: after `crashAfter` events the iterator
              // throws — the wiring must log the listener's death via the
              // selection-loop catch path.
              if (opts.crashAfter !== undefined && index >= opts.crashAfter) {
                throw new Error("iterator exploded")
              }
              for (;;) {
                if (index < events.length) {
                  const event = events[index++]
                  if (event === undefined) continue
                  // Host filtering: only subscribed types are delivered.
                  if (!eventMatchesTypes(event, options?.types)) continue
                  return { done: false as const, value: event }
                }
                if (options?.signal?.aborted) return { done: true as const, value: undefined }
                await new Promise((resolve) => setTimeout(resolve, 5))
              }
            },
          }
        },
      }),
    },
    session: {
      // Recording hook fake (shared); mirror the model.request callback.
      hook: (name: string, callback: (event: unknown) => Promise<void>) => {
        if (name === "model.request") host.requestHook = callback
        return sessionHook.hook(name, callback)
      },
    },
  } as unknown as SetupContext
  return host
}

describe("wireLifecycle", () => {
  it("auto-loads on session.model.selected for managed models", async () => {
    const { calls, state } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const host = mockHost()

    const cleanup = await wireLifecycle(host.ctx, deps)
    host.emit({
      type: "session.model.selected",
      data: { model: { providerID: "llama-cpp-test", id: "router-model-8b" } },
    })
    await vi.waitFor(() => expect(state.loaded).toBe(true))
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(true)

    cleanup()
    expect(host.disposed).toBe(true)
  })

  it("ignores selections of unmanaged providers and disabled autoload", async () => {
    const { calls } = routerServer()
    const config = configFor({ autoloadOnSelect: false })
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const host = mockHost()

    await wireLifecycle(host.ctx, deps)
    host.emit({
      type: "session.model.selected",
      data: { model: { providerID: "llama-cpp-test", id: "router-model-8b" } },
    })
    host.emit({ type: "session.model.selected", data: { model: { providerID: "anthropic", id: "claude" } } })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("processes selection events without waiting for a slow load", async () => {
    // The selection loop must not await loads inline — a slow load would
    // otherwise queue every subsequent selection event behind it.
    const SLOW_POLLS = 40
    const { getPolls } = slowLoadRouter({ slowPolls: SLOW_POLLS })
    const config = fastLoadConfig({ loadPollTimeoutMs: 30_000 })
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)

    const consumedAt: number[] = []
    const t0 = Date.now()
    const events = [
      { type: "session.model.selected", data: { model: { providerID: "llama-cpp-test", id: "router-model-8b" } } },
      { type: "session.model.selected", data: { model: { providerID: "llama-cpp-test", id: "router-model-8b" } } },
    ]
    const ctx = {
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]: () => {
            let index = 0
            return {
              next: async () => {
                if (index < events.length) {
                  consumedAt.push(Date.now() - t0)
                  return { done: false as const, value: events[index++] }
                }
                return { done: true as const, value: undefined }
              },
            }
          },
        }),
      },
      session: { hook: async () => ({ dispose: async () => {} }) },
    } as unknown as SetupContext

    const cleanup = await wireLifecycle(ctx, deps)
    // Both events are consumed promptly: with inline awaiting, the second
    // consumption would land ~SLOW_POLLS * 5ms ≈ 200ms later.
    await vi.waitFor(() => expect(consumedAt.length).toBe(2), { timeout: 100 })
    // Let the shared load finish so no work outlives the test.
    await vi.waitFor(() => expect(getPolls()).toBeGreaterThanOrEqual(SLOW_POLLS), { timeout: 2000 })
    await cleanup()
  })

  it("ensures loaded via the model.request hook", async () => {
    const { state } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const host = mockHost()

    await wireLifecycle(host.ctx, deps)
    expect(host.requestHook).toBeTypeOf("function")
    await host.requestHook!({ model: { providerID: "llama-cpp-test", id: "router-model-8b" } })
    expect(state.loaded).toBe(true)

    await host.requestHook!({ model: { providerID: "openai", id: "gpt" } })
  })
  it("does not call ensureLoaded when the hook fires after cleanup starts", async () => {
    const { calls, state } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const host = mockHost()

    const cleanup = await wireLifecycle(host.ctx, deps)
    const cleanupPromise = cleanup()
    // Disposal guard is set synchronously before dispose() is awaited.
    await host.requestHook!({ model: { providerID: "llama-cpp-test", id: "router-model-8b" } })
    await cleanupPromise
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(state.loaded).toBe(false)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(false)
  })

  it("does not deliver events outside the subscribed types", async () => {
    const { calls } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const host = mockHost()

    const cleanup = await wireLifecycle(host.ctx, deps)
    // Same payload as a selection, but a different type: the host fake
    // filters it out, so no load starts even though the shape would parse.
    host.emit({
      type: "session.other",
      data: { model: { providerID: "llama-cpp-test", id: "router-model-8b" } },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls.some((c) => c.method === "POST")).toBe(false)
    await cleanup()
  })

  it("respects autoloadOnMessage = false", async () => {
    const { state } = routerServer()
    const config = configFor({ autoloadOnMessage: false })
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    const host = mockHost()

    await wireLifecycle(host.ctx, deps)
    await host.requestHook!({ model: { providerID: "llama-cpp-test", id: "router-model-8b" } })
    expect(state.loaded).toBe(false)
  })

  it("logs pre-request load failures once; cooldown repeats stay quiet", async () => {
    // First failure logs; cooldown repeats stay quiet.
    const { state } = routerServer({ loaded: false, postLoad: false })
    const config = configFor()
    const manager = await managerFor(config)
    const logs: string[] = []
    const deps = makeDeps(manager, config, (m) => logs.push(m))
    const host = mockHost()

    await wireLifecycle(host.ctx, deps)
    await host.requestHook!({ model: { providerID: "llama-cpp-test", id: "router-model-8b" } })
    expect(state.loaded).toBe(false)
    expect(logs.filter((m) => m.includes("pre-request load failed"))).toHaveLength(1)

    await host.requestHook!({ model: { providerID: "llama-cpp-test", id: "router-model-8b" } })
    expect(logs.filter((m) => m.includes("pre-request load failed"))).toHaveLength(1)
  })

  it("aborts the selection subscription when hook() throws synchronously", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps = makeDeps(manager, config)
    let subscribeSignal: AbortSignal | undefined
    const ctx = {
      event: {
        subscribe: (options?: { signal?: AbortSignal }) => {
          subscribeSignal = options?.signal
          return {
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ done: true as const, value: undefined }),
            }),
          }
        },
      },
      session: {
        hook: () => {
          throw new Error("hook exploded synchronously")
        },
      },
    } as unknown as SetupContext

    await expect(wireLifecycle(ctx, deps)).rejects.toThrow("hook exploded synchronously")
    expect(subscribeSignal?.aborted).toBe(true)
  })

  it("logs and stops the selection listener when the event iterator crashes", async () => {
    // The selection-loop catch — a crashing event iterator
    // must be reported (not silently swallowed) and must not have started
    // any load.
    const { state, calls } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const logs: string[] = []
    const deps = makeDeps(manager, config, (m) => logs.push(m))
    const host = mockHost({ crashAfter: 0 })

    const cleanup = await wireLifecycle(host.ctx, deps)
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(logs.some((m) => m.includes("model-select listener stopped"))).toBe(true)
    expect(state.loaded).toBe(false)
    expect(calls.some((c) => c.method === "POST")).toBe(false)
    await cleanup()
  })
})
