import { errorMessage } from "./api/client.ts"
import { isRecord } from "./api/endpoints.ts"
import type { DiscoveryManager } from "./discovery.ts"
import { modelRefOf, type ModelRefLike, type SetupContext } from "./lifecycle.ts"

/**
 * Subagent slot guidance: tell the model, per request and only for that
 * request, how many llama.cpp parallel slots are free before it spawns a
 * subagent. Capacity comes from discovery (`/props` `total_slots`, or the
 * router preset `--parallel`); occupancy is every session with an active
 * execution — root sessions and subagent children alike — tracked in memory
 * from `session.execution.*` events (no server endpoint reports used slots).
 * Injection uses only the `context` hook, which reshapes the outgoing
 * request — never `experimental.step` (recorded in history) or
 * `execute.after` (becomes a persisted tool result).
 */

/** Marker prefixing every injected note; also guards against double-annotation. */
export const SLOT_GUIDANCE_MARKER = "[llama.cpp slots — right now]"

/** Sessions with an active execution, keyed by session ID (roots and children alike). */
export class SlotOccupancy {
  private readonly running = new Map<string, ModelRefLike>()

  track(sessionID: string, ref: ModelRefLike): void {
    this.running.set(sessionID, ref)
  }

  release(sessionID: string): boolean {
    return this.running.delete(sessionID)
  }

  isTracked(sessionID: string): boolean {
    return this.running.has(sessionID)
  }

  /** The model a session is currently tracked under, when tracked. */
  refFor(sessionID: string): ModelRefLike | undefined {
    return this.running.get(sessionID)
  }

  used(providerID: string, modelID: string): number {
    let count = 0
    for (const ref of this.running.values()) {
      if (ref.providerID === providerID && ref.id === modelID) count++
    }
    return count
  }
}

/** The transient slot note for one request. Any `free <= 0` is displayed as `0`. */
export function slotGuidanceNote(free: number, capacity: number, used: number): string {
  const running = `${used} active request${used === 1 ? "" : "s"}`
  if (free <= 0) {
    return `${SLOT_GUIDANCE_MARKER} 0/${capacity} slots free for this model (${running}). You can spawn 1 subagent, but can't do parallel work, wait for subagent to finish.`
  }
  return `${SLOT_GUIDANCE_MARKER} ${free}/${capacity} slots free for this model (${running}). Spawn at most ${free} more subagent${free === 1 ? "" : "s"} on this model.`
}

/** A slot-relevant host event: execution start/end, deletion, or a model change. */
export type SlotEvent =
  | { kind: "started"; sessionID: string }
  | { kind: "ended"; sessionID: string }
  | { kind: "deleted"; sessionID: string }
  | { kind: "model-selected"; sessionID: string; model: ModelRefLike }

/** Host event types `wireSlots` subscribes to and `parseSlotEvent` recognizes — one list, shared by both. */
export const SLOT_EVENT_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
  "session.model.selected",
] as const

function sessionIDOf(data: Record<string, unknown>): string | undefined {
  return typeof data.sessionID === "string" && data.sessionID.length > 0 ? data.sessionID : undefined
}

/** Extract a slot-relevant event; `undefined` for any other event shape. */
export function parseSlotEvent(event: unknown): SlotEvent | undefined {
  if (!isRecord(event) || typeof event.type !== "string" || !isRecord(event.data)) return undefined
  const sessionID = sessionIDOf(event.data)
  if (sessionID === undefined) return undefined
  switch (event.type) {
    case SLOT_EVENT_TYPES[0]:
      return { kind: "started", sessionID }
    case SLOT_EVENT_TYPES[1]:
    case SLOT_EVENT_TYPES[2]:
    case SLOT_EVENT_TYPES[3]:
      return { kind: "ended", sessionID }
    case SLOT_EVENT_TYPES[4]:
      return { kind: "deleted", sessionID }
    case SLOT_EVENT_TYPES[5]: {
      const model = modelRefOf(event.data.model)
      return model === undefined ? undefined : { kind: "model-selected", sessionID, model }
    }
    default:
      return undefined
  }
}

/** Structural view of a `context` hook event (the host type is assignable to this). */
export interface SlotGuidanceEventLike {
  readonly sessionID: string
  readonly model: { readonly providerID: string; readonly id: string }
  tools: Record<string, { description: string; input: unknown }>
}

/**
 * Append the current free-slot note to the spawn tools (`subagent`, and
 * `execute` for Code Mode `agent()`). Returns true when a tool was annotated.
 * No-op when capacity is unknown — never invent a limit. The requesting
 * session counts as used for this model when it is not already tracked
 * under this model (including when tracked under a different model), so
 * its own inclusion is deterministic even before its `started` event has
 * been processed; other sessions' counts still depend on event lag.
 */
export function annotateSlotGuidance(
  event: SlotGuidanceEventLike,
  capacityFor: (providerID: string, modelID: string) => number | undefined,
  occupancy: SlotOccupancy,
): boolean {
  const capacity = capacityFor(event.model.providerID, event.model.id)
  if (capacity === undefined || capacity <= 0) return false
  const trackedRef = occupancy.refFor(event.sessionID)
  const alreadyCounted = trackedRef?.providerID === event.model.providerID && trackedRef.id === event.model.id
  const used = occupancy.used(event.model.providerID, event.model.id) + (alreadyCounted ? 0 : 1)
  const note = slotGuidanceNote(Math.max(0, capacity - used), capacity, used)
  let annotated = false
  for (const name of ["subagent", "execute"]) {
    const tool = event.tools[name]
    if (tool !== undefined && !tool.description.includes(SLOT_GUIDANCE_MARKER)) {
      tool.description = `${tool.description}\n\n${note}`
      annotated = true
    }
  }
  return annotated
}

/** Resolve a session's model; `undefined` when the session or model is unavailable. */
async function resolveSessionModel(ctx: SetupContext, sessionID: string): Promise<ModelRefLike | undefined> {
  try {
    return modelRefOf((await ctx.session.get({ sessionID }))?.model)
  } catch {
    // Untracked session: capacity guidance stays approximate rather than crashing the loop.
  }
  return undefined
}

/** A session is executing when its latest `busy` starts after the last `idle` end. */
export function isSessionActive(time: unknown): boolean {
  if (!isRecord(time)) return false
  return typeof time.busy === "number" && (typeof time.idle !== "number" || time.busy > time.idle)
}

/**
 * Seed occupancy from sessions already executing at plugin load. Best-effort
 * snapshot taken concurrently with event buffering (see `wireSlots`):
 * events emitted while seeding are replayed in order after the snapshot,
 * so a start/end during seeding is not lost — only events the iterator
 * itself drops are unrecoverable.
 */
async function seedOccupancy(ctx: SetupContext, occupancy: SlotOccupancy, signal?: AbortSignal): Promise<void> {
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  while (true) {
    if (signal?.aborted) return
    if (cursor !== undefined) {
      // Any repeated cursor (immediate or a cycle like A -> B -> A) ends
      // paging; trusting it would loop forever and never settle the seed.
      if (seenCursors.has(cursor)) return
      seenCursors.add(cursor)
    }
    const page = await ctx.session.list(cursor === undefined ? { limit: 100 } : { limit: 100, cursor })
    if (signal?.aborted) return
    for (const session of page.data ?? []) {
      const model = modelRefOf(session.model)
      if (model && isSessionActive(session.time)) occupancy.track(session.id, model)
    }
    const next = page.cursor?.next
    if (typeof next !== "string" || next.length === 0) return
    cursor = next
  }
}

/** Wire occupancy tracking + the `context` hook; returns cleanup (abort subscription, dispose hook). */
export async function wireSlots(
  ctx: SetupContext,
  manager: DiscoveryManager,
  log: (message: string) => void,
): Promise<() => Promise<void>> {
  const occupancy = new SlotOccupancy()
  const abort = new AbortController()
  // Fail-closed: annotate only while the iterator is running and seeding
  // has settled. `ready` is set once after the seed (success or failure)
  // and clears the moment the iterator ends, normally or not.
  let ready = false
  // Per-session generation: bumped on every start and every release, so a
  // model resolution applies only if its generation is still current
  // (a `started -> ended -> started` while a `session.get` is in flight
  // therefore ends up tracked for the second execution). `pendingModels`
  // holds the latest model-selected for sessions with a resolution in
  // flight, preferred over the (possibly stale) `session.get` result.
  const generations = new Map<string, number>()
  const pendingResolutions = new Map<string, number>()
  const pendingModels = new Map<string, ModelRefLike>()

  const trackStarted = (sessionID: string): void => {
    const generation = (generations.get(sessionID) ?? 0) + 1
    generations.set(sessionID, generation)
    pendingResolutions.set(sessionID, (pendingResolutions.get(sessionID) ?? 0) + 1)
    void resolveSessionModel(ctx, sessionID).then((ref) => {
      const isCurrent = generations.get(sessionID) === generation
      const remaining = (pendingResolutions.get(sessionID) ?? 1) - 1
      if (remaining <= 0) {
        pendingResolutions.delete(sessionID)
        generations.delete(sessionID)
      } else {
        pendingResolutions.set(sessionID, remaining)
      }
      if (!isCurrent || abort.signal.aborted) {
        // Drained: drop any remembered selection so a later execution
        // uses its fresh `session.get`, not this stale pending model.
        // Keep it only while another resolution is still in flight.
        if (remaining <= 0) pendingModels.delete(sessionID)
        return
      }
      const chosen = pendingModels.get(sessionID) ?? ref
      pendingModels.delete(sessionID)
      if (chosen) occupancy.track(sessionID, chosen)
    })
  }

  const release = (sessionID: string): void => {
    if ((pendingResolutions.get(sessionID) ?? 0) > 0) {
      generations.set(sessionID, (generations.get(sessionID) ?? 0) + 1)
    } else {
      generations.delete(sessionID)
    }
    pendingModels.delete(sessionID)
    occupancy.release(sessionID)
  }

  const processEvent = (event: unknown): void => {
    const info = parseSlotEvent(event)
    if (!info) return
    switch (info.kind) {
      case "started":
        trackStarted(info.sessionID)
        break
      case "ended":
      case "deleted":
        release(info.sessionID)
        break
      case "model-selected":
        if ((pendingResolutions.get(info.sessionID) ?? 0) > 0) {
          pendingModels.set(info.sessionID, info.model)
        } else if (occupancy.isTracked(info.sessionID)) {
          // Only refresh a session already counted; idle sessions stay untracked.
          occupancy.track(info.sessionID, info.model)
        }
        break
    }
  }

  void (async () => {
    let events: AsyncIterable<unknown>
    try {
      events = ctx.event.subscribe({
        types: [...SLOT_EVENT_TYPES],
        signal: abort.signal,
      })
    } catch (err) {
      if (!abort.signal.aborted) log(`slot tracker stopped: ${errorMessage(err)}`)
      return
    }
    // The host adapter's `subscribe()` is lazy: iteration is what starts
    // the subscription. Start a pump immediately and buffer into a FIFO
    // queue, so events emitted while seeding are replayed in order after
    // the snapshot instead of being lost.
    const buffered: unknown[] = []
    let pumpDone = false
    let waiter: (() => void) | undefined
    const notify = () => {
      const resolve = waiter
      waiter = undefined
      resolve?.()
    }
    void (async () => {
      try {
        for await (const event of events) {
          buffered.push(event)
          notify()
        }
      } catch (err) {
        if (!abort.signal.aborted) log(`slot tracker stopped: ${errorMessage(err)}`)
      } finally {
        pumpDone = true
        ready = false
        notify()
      }
    })()
    try {
      await seedOccupancy(ctx, occupancy, abort.signal)
    } catch (err) {
      if (!abort.signal.aborted) log(`slot seed failed: ${errorMessage(err)}`)
    }
    // Seed settled (success or failure): go live only if the pump is
    // still running and teardown has not begun; a seed finishing after
    // cleanup must not re-enable the hook.
    if (!pumpDone && !abort.signal.aborted) ready = true
    while (true) {
      while (buffered.length > 0) processEvent(buffered.shift()!)
      if (pumpDone) break
      await new Promise<void>((resolve) => {
        waiter = resolve
      })
    }
  })()

  // If registration rejects, abort the subscription so it cannot leak.
  let registration: Awaited<ReturnType<typeof ctx.session.hook>>
  try {
    registration = await ctx.session.hook("context", (event) => {
      if (!ready) return
      annotateSlotGuidance(
        event,
        (providerID, modelID) => manager.stateFor(providerID)?.extra[modelID]?.slots,
        occupancy,
      )
    })
  } catch (err) {
    ready = false
    abort.abort()
    throw err
  }

  return async () => {
    ready = false
    abort.abort()
    try {
      await registration.dispose()
    } catch {
      // Teardown is best-effort; a rejected dispose must not surface.
    }
  }
}
