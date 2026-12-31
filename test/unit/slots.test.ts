import { afterEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { createRecordingSessionHook, eventMatchesTypes } from "./fixtures"
import {
  annotateSlotGuidance,
  isSessionActive,
  parseSlotEvent,
  SlotOccupancy,
  slotGuidanceNote,
  SLOT_EVENT_TYPES,
  SLOT_GUIDANCE_MARKER,
  wireSlots,
  type CapacityProvider,
  type SlotGuidanceEventLike,
} from "../../src/slots"

const executionEvent = (type: string, sessionID: unknown) => ({ type, data: { sessionID } })

describe("parseSlotEvent", () => {
  it("marks execution starts and ends", () => {
    expect(parseSlotEvent(executionEvent("session.execution.started", "ses_1"))).toEqual({
      kind: "started",
      sessionID: "ses_1",
    })
    for (const type of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]) {
      expect(parseSlotEvent(executionEvent(type, "ses_1"))).toEqual({ kind: "ended", sessionID: "ses_1" })
    }
  })

  it("extracts deletions and model selections", () => {
    expect(parseSlotEvent(executionEvent("session.deleted", "ses_1"))).toEqual({
      kind: "deleted",
      sessionID: "ses_1",
    })
    expect(
      parseSlotEvent({
        type: "session.model.selected",
        data: { sessionID: "ses_1", model: { providerID: "llama-cpp-a", id: "m2" } },
      }),
    ).toEqual({ kind: "model-selected", sessionID: "ses_1", model: { providerID: "llama-cpp-a", id: "m2" } })
  })

  it("ignores other events and malformed payloads", () => {
    expect(parseSlotEvent(executionEvent("session.step.started", "ses_1"))).toBeUndefined()
    expect(parseSlotEvent(executionEvent("session.execution.started", ""))).toBeUndefined()
    expect(parseSlotEvent(executionEvent("session.execution.started", 42))).toBeUndefined()
    expect(parseSlotEvent({ type: "session.execution.started" })).toBeUndefined()
    expect(
      parseSlotEvent({ type: "session.model.selected", data: { sessionID: "ses_1", model: { id: "m2" } } }),
    ).toBeUndefined()
    expect(parseSlotEvent(null)).toBeUndefined()
    expect(parseSlotEvent("session.execution.started")).toBeUndefined()
  })
})

describe("isSessionActive", () => {
  it("is active when busy starts after the last idle end", () => {
    expect(isSessionActive({ busy: 200, idle: 100 })).toBe(true)
    expect(isSessionActive({ busy: 200 })).toBe(true)
    expect(isSessionActive({ busy: 100, idle: 200 })).toBe(false)
    expect(isSessionActive({ idle: 200 })).toBe(false)
    expect(isSessionActive({})).toBe(false)
    expect(isSessionActive({ busy: "200" })).toBe(false)
  })
})

describe("SlotOccupancy", () => {
  it("counts every active session per provider+model and frees on release", () => {
    const occupancy = new SlotOccupancy()
    occupancy.track("root-1", { providerID: "llama-cpp-a", id: "m1" })
    occupancy.track("root-2", { providerID: "llama-cpp-a", id: "m1" })
    occupancy.track("child-1", { providerID: "llama-cpp-a", id: "m1" })
    occupancy.track("child-2", { providerID: "llama-cpp-a", id: "m1" })
    occupancy.track("other-1", { providerID: "llama-cpp-a", id: "m2" })
    occupancy.track("other-2", { providerID: "llama-cpp-b", id: "m1" })
    expect(occupancy.used("llama-cpp-a", "m1")).toBe(4)
    expect(occupancy.used("llama-cpp-a", "m2")).toBe(1)
    expect(occupancy.used("llama-cpp-b", "m1")).toBe(1)
    expect(occupancy.refFor("root-1")).toEqual({ providerID: "llama-cpp-a", id: "m1" })
    expect(occupancy.refFor("unknown")).toBeUndefined()
    expect(occupancy.release("root-1")).toBe(true)
    expect(occupancy.used("llama-cpp-a", "m1")).toBe(3)
    expect(occupancy.release("root-1")).toBe(false)
    // Over-capacity occupancy is still counted (annotation clamps free at zero).
    occupancy.track("child-3", { providerID: "llama-cpp-a", id: "m1" })
    occupancy.track("child-4", { providerID: "llama-cpp-a", id: "m1" })
    expect(occupancy.used("llama-cpp-a", "m1")).toBe(5)
  })

  it("re-tracking a session replaces its model", () => {
    const occupancy = new SlotOccupancy()
    occupancy.track("ses-1", { providerID: "llama-cpp-a", id: "m1" })
    occupancy.track("ses-1", { providerID: "llama-cpp-a", id: "m2" })
    expect(occupancy.used("llama-cpp-a", "m1")).toBe(0)
    expect(occupancy.used("llama-cpp-a", "m2")).toBe(1)
    expect(occupancy.isTracked("ses-1")).toBe(true)
  })
})

describe("slotGuidanceNote", () => {
  it("reports free slots when some remain", () => {
    const note = slotGuidanceNote(2, 4, 2)
    expect(note).toContain(SLOT_GUIDANCE_MARKER)
    expect(note).toContain("2/4 slots free")
    expect(note).toContain("Spawn at most 2 more subagents")
  })

  it("allows one sequential subagent when none remain, but no parallel work", () => {
    const note = slotGuidanceNote(0, 4, 4)
    expect(note).toContain("0/4 slots free")
    expect(note).toContain("You can spawn 1 subagent, but can't do parallel work, wait for subagent to finish.")
  })

  it("singularizes one active request and one free slot", () => {
    expect(slotGuidanceNote(1, 2, 1)).toContain("1 active request")
    expect(slotGuidanceNote(1, 2, 1)).toContain("1 more subagent on this model")
  })
})

const event = (tools: SlotGuidanceEventLike["tools"], sessionID = "ses_parent"): SlotGuidanceEventLike => ({
  sessionID,
  model: { providerID: "llama-cpp-a", id: "m1" },
  tools,
})
const capacityFor = (providerID: string, modelID: string) =>
  providerID === "llama-cpp-a" && modelID === "m1" ? 4 : undefined

describe("annotateSlotGuidance", () => {
  it("counts the untracked requester itself, plus tracked sessions", () => {
    const occupancy = new SlotOccupancy()
    occupancy.track("child-1", { providerID: "llama-cpp-a", id: "m1" })
    const e = event({
      subagent: { description: "Spawns an agent.", input: {} },
      execute: { description: "Runs a script.", input: {} },
      read: { description: "Reads a file.", input: {} },
    })
    expect(annotateSlotGuidance(e, { capacityFor }, occupancy)).toBe(true)
    expect(e.tools.subagent!.description).toContain("2/4 slots free")
    expect(e.tools.execute!.description).toContain("2/4 slots free")
    expect(e.tools.read!.description).toBe("Reads a file.")
  })

  it("does not double-count a requester that is already tracked", () => {
    const occupancy = new SlotOccupancy()
    occupancy.track("ses_parent", { providerID: "llama-cpp-a", id: "m1" })
    const e = event({ subagent: { description: "Spawns an agent.", input: {} } })
    expect(annotateSlotGuidance(e, { capacityFor }, occupancy)).toBe(true)
    expect(e.tools.subagent!.description).toContain("3/4 slots free")
  })

  it("counts a requester tracked under a different model for the current model", () => {
    const occupancy = new SlotOccupancy()
    occupancy.track("ses_parent", { providerID: "llama-cpp-a", id: "m2" })
    const e = event({ subagent: { description: "Spawns an agent.", input: {} } })
    expect(annotateSlotGuidance(e, { capacityFor }, occupancy)).toBe(true)
    expect(e.tools.subagent!.description).toContain("3/4 slots free")
  })

  it("does not annotate twice", () => {
    const e = event({ subagent: { description: "Spawns an agent.", input: {} } })
    expect(annotateSlotGuidance(e, { capacityFor }, new SlotOccupancy())).toBe(true)
    expect(annotateSlotGuidance(e, { capacityFor }, new SlotOccupancy())).toBe(false)
    expect(e.tools.subagent!.description.match(/llama\.cpp slots/g)).toHaveLength(1)
  })

  it("no-ops when capacity is unknown or no spawn tool is present", () => {
    const occupancy = new SlotOccupancy()
    const unmanaged = event({ subagent: { description: "Spawns an agent.", input: {} } })
    expect(annotateSlotGuidance(unmanaged, { capacityFor: () => undefined }, occupancy)).toBe(false)
    expect(unmanaged.tools.subagent!.description).toBe("Spawns an agent.")
    const noTool = event({ read: { description: "Reads a file.", input: {} } })
    expect(annotateSlotGuidance(noTool, { capacityFor }, occupancy)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// wireSlots integration (fake host)
// ---------------------------------------------------------------------------

interface FakeHost {
  ctx: Plugin.Context
  hooks: Map<string, (event: unknown) => void>
  signals: (AbortSignal | undefined)[]
  /** `types` passed to each `event.subscribe` call. */
  subscribeTypes: string[][]
  disposed: string[]
  listCalls: Array<{ limit?: number; cursor?: string }>
  /** Deliver an event to the live stream, after the initial queue drains. */
  emit: (event: unknown) => void
}

/** Live fake hosts: a top-level afterEach disposes them so tests that skip cleanup() do not leave the live-stream pollers running. */
const liveHosts: Array<() => void> = []

afterEach(() => {
  for (const dispose of liveHosts.splice(0)) dispose()
})

function fakeHost(options: {
  events?: unknown[]
  subscribeThrows?: boolean
  sessions?: Record<string, { model?: { providerID: string; id: string } } | Error>
  /** Per-session models returned by successive `session.get` calls. */
  getModels?: Record<string, Array<{ providerID: string; id: string }>>
  listPages?: Array<{ data: unknown[]; cursor: { next?: string | null } }>
  listByCursor?: {
    first: { data: unknown[]; cursor: { next?: string | null } }
    byCursor: Record<string, { data: unknown[]; cursor: { next?: string | null } }>
  }
  getDelay?: (sessionID: string) => Promise<unknown>
  listDelay?: () => Promise<unknown>
  listThrows?: boolean
  /** End the stream after the queued events instead of staying open until aborted. */
  streamEnds?: boolean
  /** Throw from the stream after the queued events are delivered. */
  streamThrowsAfterQueue?: boolean
  /** Reject `session.hook` registration. */
  hookRejects?: boolean
}): FakeHost {
  const sessionHook = createRecordingSessionHook({ reject: options.hookRejects })
  const hooks = sessionHook.hooks as Map<string, (event: unknown) => void>
  const signals: (AbortSignal | undefined)[] = []
  const subscribeTypes: string[][] = []
  const disposed = sessionHook.disposed
  const listCalls: Array<{ limit?: number; cursor?: string }> = []
  const pages = [...(options.listPages ?? [])]
  const liveQueue: unknown[] = []
  const streamState = { disposed: false }
  const ctx = {
    session: {
      hook: (name: string, callback: (event: unknown) => void) => sessionHook.hook(name, callback),
      get: async ({ sessionID }: { sessionID: string }) => {
        if (options.getDelay) await options.getDelay(sessionID)
        const sequence = options.getModels?.[sessionID]
        if (sequence && sequence.length > 0) return { model: sequence.shift() }
        const entry = options.sessions?.[sessionID]
        if (entry instanceof Error) throw entry
        if (!entry) throw new Error(`no such session ${sessionID}`)
        return entry
      },
      list: async (input?: { limit?: number; cursor?: string }) => {
        listCalls.push(input ?? {})
        if (options.listThrows) throw new Error("list down")
        if (options.listDelay) await options.listDelay()
        if (options.listByCursor) {
          if (input?.cursor === undefined) return options.listByCursor.first
          const page = options.listByCursor.byCursor[input.cursor]
          if (!page) throw new Error(`unknown cursor: ${input.cursor}`)
          return page
        }
        return pages.shift() ?? { data: [], cursor: { next: null } }
      },
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal; types?: string[] }) => {
        signals.push(opts?.signal)
        subscribeTypes.push([...(opts?.types ?? [])])
        if (options.subscribeThrows) throw new Error("event bus down")
        const isSubscribed = (candidate: unknown): boolean => eventMatchesTypes(candidate, opts?.types)
        const queue = [...(options.events ?? [])]
        return (async function* () {
          while (queue.length > 0) {
            const queued = queue.shift()
            if (isSubscribed(queued)) yield queued
          }
          if (options.streamThrowsAfterQueue) throw new Error("stream exploded")
          if (options.streamEnds) return
          // Live stream: stay open until the caller aborts (or the test host is disposed), like the host.
          while (!streamState.disposed && !opts?.signal?.aborted) {
            if (liveQueue.length > 0) {
              const live = liveQueue.shift()
              if (isSubscribed(live)) yield live
              continue
            }
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
        })()
      },
    },
  }
  liveHosts.push(() => {
    streamState.disposed = true
  })
  return {
    ctx: ctx as unknown as Plugin.Context,
    hooks,
    signals,
    subscribeTypes,
    disposed,
    listCalls,
    emit: (incoming: unknown) => liveQueue.push(incoming),
  }
}

const capacityProviderFor = (slots: number | undefined): CapacityProvider => ({
  capacityFor: (providerID: string, modelID: string) =>
    providerID === "llama-cpp-a" && modelID === "m1" ? slots : undefined,
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

// Deferred `session.get` resolver for the pending-race test.
let resolveGet: (value: unknown) => void = () => {}

const annotateWith = (host: FakeHost, sessionID = "ses_parent"): SlotGuidanceEventLike => {
  const e = event({ subagent: { description: "Spawns an agent.", input: {} } }, sessionID)
  host.hooks.get("context")?.(e)
  return e
}

const capacityProviderForModels = (slotsByModel: Record<string, number>): CapacityProvider => ({
  capacityFor: (providerID: string, modelID: string) =>
    providerID === "llama-cpp-a" ? slotsByModel[modelID] : undefined,
})

const annotateWithModel = (host: FakeHost, modelID: string, sessionID = "ses_parent"): SlotGuidanceEventLike => {
  const e: SlotGuidanceEventLike = {
    sessionID,
    model: { providerID: "llama-cpp-a", id: modelID },
    tools: { subagent: { description: "Spawns an agent.", input: {} } },
  }
  host.hooks.get("context")?.(e)
  return e
}

describe("wireSlots", () => {
  it("subscribes to exactly SLOT_EVENT_TYPES (derived from the parse table)", async () => {
    const host = fakeHost({})
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    expect(host.subscribeTypes).toHaveLength(1)
    expect(host.subscribeTypes[0]).toEqual([...SLOT_EVENT_TYPES])
    // An unlisted type does not parse.
    expect(parseSlotEvent({ type: "session.step.started", data: { sessionID: "ses_1" } })).toBeUndefined()
  })

  it("tracks started sessions and releases them on terminal events", async () => {
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        executionEvent("session.execution.succeeded", "ses_child"),
      ],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
    })
    const cleanup = await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
    await cleanup()
    expect(host.signals[0]?.aborted).toBe(true)
    expect(host.disposed).toContain("context")
  })

  it("seeds sessions already executing at plugin load", async () => {
    const host = fakeHost({
      listPages: [
        {
          data: [
            { id: "ses_active", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } },
            { id: "ses_idle", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 100, idle: 200 } },
          ],
          cursor: { next: null },
        },
      ],
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("2/4 slots free")
  })

  it("does not track a session whose model lookup fails, and keeps annotating", async () => {
    const host = fakeHost({
      events: [executionEvent("session.execution.started", "ses_bad")],
      sessions: { ses_bad: new Error("gone") },
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
  })

  it("suppresses a stale track when the terminal arrives before the model lookup resolves", async () => {
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        executionEvent("session.execution.succeeded", "ses_child"),
      ],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
      getDelay: () => new Promise((resolve) => (resolveGet = resolve)),
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    resolveGet(undefined)
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
  })

  it("releases on session.deleted", async () => {
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        executionEvent("session.deleted", "ses_child"),
      ],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
    })
    const cleanup = await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
    await cleanup()
  })

  it("refreshes the model on model.selected", async () => {
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        {
          type: "session.model.selected",
          data: { sessionID: "ses_child", model: { providerID: "llama-cpp-a", id: "m2" } },
        },
      ],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
  })

  it("stops annotating when the event subscription dies", async () => {
    const logs: string[] = []
    const host = fakeHost({ subscribeThrows: true })
    await wireSlots(host.ctx, capacityProviderFor(4), (message) => logs.push(message))
    expect(logs.some((line) => line.includes("slot tracker stopped"))).toBe(true)
    expect(annotateWith(host).tools.subagent!.description).toBe("Spawns an agent.")
  })

  it("logs and stops annotating when the event stream throws mid-iteration", async () => {
    const logs: string[] = []
    const host = fakeHost({
      events: [executionEvent("session.execution.started", "ses_child")],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
      streamThrowsAfterQueue: true,
    })
    await wireSlots(host.ctx, capacityProviderFor(4), (message) => logs.push(message))
    await vi.waitFor(() =>
      expect(logs.some((line) => line.includes("slot tracker stopped") && line.includes("stream exploded"))).toBe(true),
    )
    expect(annotateWith(host).tools.subagent!.description).toBe("Spawns an agent.")
  })

  it("rejects and aborts the event subscription when hook registration fails", async () => {
    const host = fakeHost({
      events: [executionEvent("session.execution.started", "ses_child")],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
      hookRejects: true,
    })
    await expect(wireSlots(host.ctx, capacityProviderFor(4), () => {})).rejects.toThrow("hook rejected")
    expect(host.signals[0]?.aborted).toBe(true)
    host.emit(executionEvent("session.execution.started", "ses_child"))
    await flush()
    expect(host.signals[0]?.aborted).toBe(true)
    expect(annotateWith(host).tools.subagent!.description).toBe("Spawns an agent.")
  })

  it("seeds across paginated session lists", async () => {
    const host = fakeHost({
      listPages: [
        {
          data: [{ id: "ses_1", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: "p2" },
        },
        {
          data: [{ id: "ses_2", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: null },
        },
      ],
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(host.listCalls).toHaveLength(2)
    expect(host.listCalls[1]?.cursor).toBe("p2")
    expect(annotateWith(host).tools.subagent!.description).toContain("1/4 slots free")
  })

  it("keeps annotating from live events when seeding fails", async () => {
    const logs: string[] = []
    const host = fakeHost({ listThrows: true })
    await wireSlots(host.ctx, capacityProviderFor(4), (message) => logs.push(message))
    await flush()
    expect(logs.some((line) => line.includes("slot seed failed"))).toBe(true)
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
  })

  it("keeps annotating from the partial seed when a later page cursor is unknown", async () => {
    const logs: string[] = []
    const host = fakeHost({
      listByCursor: {
        first: {
          data: [{ id: "ses_active", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: "bogus" },
        },
        byCursor: {},
      },
    })
    await wireSlots(host.ctx, capacityProviderFor(4), (message) => logs.push(message))
    await flush()
    // The unknown cursor throws, but the first page was already tracked and the hook still goes live.
    expect(logs.some((line) => line.includes("slot seed failed"))).toBe(true)
    expect(host.listCalls.map((call) => call.cursor)).toEqual([undefined, "bogus"])
    expect(annotateWith(host).tools.subagent!.description).toContain("2/4 slots free")
  })

  it("stops annotating when the iterator ends normally", async () => {
    const host = fakeHost({ streamEnds: true })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toBe("Spawns an agent.")
  })

  it("does not annotate until seeding settles", async () => {
    const listResolvers: Array<(value: unknown) => void> = []
    const host = fakeHost({
      listPages: [
        {
          data: [{ id: "ses_active", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: null },
        },
      ],
      listDelay: () => new Promise((resolve) => listResolvers.push(resolve)),
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    expect(annotateWith(host).tools.subagent!.description).toBe("Spawns an agent.")
    listResolvers.forEach((resolve) => resolve(undefined))
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("2/4 slots free")
  })

  it("tracks a restarted execution when started/ended/started races a lookup", async () => {
    const getResolvers: Array<(value: unknown) => void> = []
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        executionEvent("session.execution.succeeded", "ses_child"),
        executionEvent("session.execution.started", "ses_child"),
      ],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
      getDelay: () => new Promise((resolve) => getResolvers.push(resolve)),
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(getResolvers).toHaveLength(2)
    getResolvers.forEach((resolve) => resolve(undefined))
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("2/4 slots free")
  })

  it("applies a model.selected arriving while a lookup is pending", async () => {
    const getResolvers: Array<(value: unknown) => void> = []
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        {
          type: "session.model.selected",
          data: { sessionID: "ses_child", model: { providerID: "llama-cpp-a", id: "m2" } },
        },
      ],
      sessions: { ses_child: { model: { providerID: "llama-cpp-a", id: "m1" } } },
      getDelay: () => new Promise((resolve) => getResolvers.push(resolve)),
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(getResolvers).toHaveLength(1)
    getResolvers.forEach((resolve) => resolve(undefined))
    await flush()
    expect(annotateWith(host).tools.subagent!.description).toContain("3/4 slots free")
  })

  it("does not re-enable annotation when cleanup lands during an in-flight seed", async () => {
    const listResolvers: Array<(value: unknown) => void> = []
    const host = fakeHost({
      listPages: [
        {
          data: [{ id: "ses_active", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: "p2" },
        },
        { data: [], cursor: { next: null } },
      ],
      listDelay: () => new Promise((resolve) => listResolvers.push(resolve)),
    })
    const cleanup = await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await cleanup()
    // A seed finishing after teardown must neither page on nor flip the hook back on.
    listResolvers.forEach((resolve) => resolve(undefined))
    await flush()
    await flush()
    expect(host.listCalls).toHaveLength(1)
    expect(annotateWith(host).tools.subagent!.description).toBe("Spawns an agent.")
  })

  it("does not let a stale pending model override a fresh lookup on restart", async () => {
    const getResolvers: Array<(value: unknown) => void> = []
    const host = fakeHost({
      events: [
        executionEvent("session.execution.started", "ses_child"),
        executionEvent("session.execution.succeeded", "ses_child"),
        {
          type: "session.model.selected",
          data: { sessionID: "ses_child", model: { providerID: "llama-cpp-a", id: "m2" } },
        },
      ],
      getModels: {
        ses_child: [
          { providerID: "llama-cpp-a", id: "m1" },
          { providerID: "llama-cpp-a", id: "m3" },
        ],
      },
      getDelay: () => new Promise((resolve) => getResolvers.push(resolve)),
    })
    await wireSlots(host.ctx, capacityProviderForModels({ m1: 4, m2: 4, m3: 4 }), () => {})
    await flush()
    expect(getResolvers).toHaveLength(1)
    // The first lookup goes stale; its pending m2 selection must be dropped once the resolution drains.
    getResolvers[0]!(undefined)
    await flush()
    host.emit({
      type: "session.model.selected",
      data: { sessionID: "ses_child", model: { providerID: "llama-cpp-a", id: "m3" } },
    })
    await flush()
    host.emit(executionEvent("session.execution.started", "ses_child"))
    await flush()
    expect(getResolvers).toHaveLength(2)
    getResolvers[1]!(undefined)
    await flush()
    expect(annotateWithModel(host, "m3").tools.subagent!.description).toContain("2/4 slots free")
  })

  it("terminates seeding on a two-cycle cursor and still goes live", async () => {
    const host = fakeHost({
      listByCursor: {
        first: {
          data: [{ id: "ses_1", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: "A" },
        },
        byCursor: {
          A: {
            data: [{ id: "ses_2", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
            cursor: { next: "B" },
          },
          B: {
            data: [{ id: "ses_3", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
            cursor: { next: "A" },
          },
        },
      },
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(host.listCalls).toHaveLength(3)
    expect(host.listCalls.map((call) => call.cursor)).toEqual([undefined, "A", "B"])
    expect(annotateWith(host).tools.subagent!.description).toContain("0/4 slots free")
  })

  it("terminates seeding on a self-loop cursor and still goes live", async () => {
    const host = fakeHost({
      listByCursor: {
        first: {
          data: [{ id: "ses_1", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
          cursor: { next: "A" },
        },
        byCursor: {
          A: {
            data: [{ id: "ses_2", model: { providerID: "llama-cpp-a", id: "m1" }, time: { busy: 200, idle: 100 } }],
            cursor: { next: "A" },
          },
        },
      },
    })
    await wireSlots(host.ctx, capacityProviderFor(4), () => {})
    await flush()
    expect(host.listCalls).toHaveLength(2)
    expect(host.listCalls.map((call) => call.cursor)).toEqual([undefined, "A"])
    expect(annotateWith(host).tools.subagent!.description).toContain("1/4 slots free")
  })
})
