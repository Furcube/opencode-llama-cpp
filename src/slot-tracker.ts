import { isRecord } from "./api/endpoints.ts"
import type { SetupContext } from "./host.ts"
import { modelRefOf } from "./model-ref.ts"
import { SlotOccupancy } from "./slot-occupancy.ts"
import type { ModelRefLike } from "./types.ts"

/** Occupancy bookkeeping for slot events: parsing, seeding, and race handling for async model lookups. `wireSlots` keeps subscription pumping, buffering, `ready` gating, seeding orchestration, hook registration, and teardown. */

/** A slot-relevant host event: execution start/end, deletion, or a model change. */
export type SlotEvent =
  | { kind: "started"; sessionID: string }
  | { kind: "ended"; sessionID: string }
  | { kind: "deleted"; sessionID: string }
  | { kind: "model-selected"; sessionID: string; model: ModelRefLike }

/**
 * Single source of truth for slot events: host type → parser. Each parser
 * receives the (already validated) event `data` and `sessionID` and returns
 * the `SlotEvent`, or `undefined` when the payload is unusable
 * (`model-selected` without a valid model). `SLOT_EVENT_TYPES` is derived
 * from these keys, so the subscribe list and `parseSlotEvent` cannot drift.
 */
export type SlotEventType =
  | "session.execution.started"
  | "session.execution.succeeded"
  | "session.execution.failed"
  | "session.execution.interrupted"
  | "session.deleted"
  | "session.model.selected"

type SlotEventParser = (data: Record<string, unknown>, sessionID: string) => SlotEvent | undefined

const slotEventParsers: Record<SlotEventType, SlotEventParser> = {
  "session.execution.started": (_data, sessionID) => ({ kind: "started", sessionID }),
  "session.execution.succeeded": (_data, sessionID) => ({ kind: "ended", sessionID }),
  "session.execution.failed": (_data, sessionID) => ({ kind: "ended", sessionID }),
  "session.execution.interrupted": (_data, sessionID) => ({ kind: "ended", sessionID }),
  "session.deleted": (_data, sessionID) => ({ kind: "deleted", sessionID }),
  "session.model.selected": (data, sessionID) => {
    const model = modelRefOf(data.model)
    return model === undefined ? undefined : { kind: "model-selected", sessionID, model }
  },
}

/** Host event types `wireSlots` subscribes to and `parseSlotEvent` recognizes. */
export const SLOT_EVENT_TYPES: readonly SlotEventType[] = Object.keys(slotEventParsers) as SlotEventType[]

function sessionIDOf(data: Record<string, unknown>): string | undefined {
  return typeof data.sessionID === "string" && data.sessionID.length > 0 ? data.sessionID : undefined
}

/** Extract a slot-relevant event; `undefined` for any other event shape. */
export function parseSlotEvent(event: unknown): SlotEvent | undefined {
  if (!isRecord(event) || typeof event.type !== "string" || !isRecord(event.data)) return undefined
  const sessionID = sessionIDOf(event.data)
  if (sessionID === undefined) return undefined
  const parser = (slotEventParsers as Record<string, SlotEventParser | undefined>)[event.type]
  return parser?.(event.data, sessionID)
}

/** A session is executing when its latest `busy` starts after the last `idle` end. */
export function isSessionActive(time: unknown): boolean {
  if (!isRecord(time)) return false
  return typeof time.busy === "number" && (typeof time.idle !== "number" || time.busy > time.idle)
}

/**
 * Seed occupancy from sessions already executing at plugin load. Buffered
 * events replay in order after the snapshot, so a start/end during seeding
 * is not lost — only events the iterator itself drops are unrecoverable.
 */
export async function seedOccupancy(ctx: SetupContext, occupancy: SlotOccupancy, signal?: AbortSignal): Promise<void> {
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

/** Generation/pending-resolution race handling for async model lookups. Owns `occupancy`, `generations`, `pendingResolutions`, and `pendingModels`; `wireSlots` keeps the rest. */
export class SlotTracker {
  readonly occupancy = new SlotOccupancy()
  // Per-session generation, bumped on every start/release: a resolution
  // applies only if still current (`started -> ended -> started` during a
  // `session.get` tracks the second execution). `pendingModels` holds the
  // latest model-selected while a resolution is in flight, over the stale `session.get` result.
  private readonly generations = new Map<string, number>()
  private readonly pendingResolutions = new Map<string, number>()
  private readonly pendingModels = new Map<string, ModelRefLike>()

  private readonly resolveModel: (sessionID: string) => Promise<ModelRefLike | undefined>
  private readonly signal?: AbortSignal

  constructor(resolveModel: (sessionID: string) => Promise<ModelRefLike | undefined>, signal?: AbortSignal) {
    this.resolveModel = resolveModel
    this.signal = signal
  }

  /** Start tracking a session once its (async) model lookup resolves, if still current. */
  handleStarted(sessionID: string): void {
    const generation = (this.generations.get(sessionID) ?? 0) + 1
    this.generations.set(sessionID, generation)
    this.pendingResolutions.set(sessionID, (this.pendingResolutions.get(sessionID) ?? 0) + 1)
    void this.resolveModel(sessionID).then((ref) => {
      const isCurrent = this.generations.get(sessionID) === generation
      const remaining = (this.pendingResolutions.get(sessionID) ?? 1) - 1
      if (remaining <= 0) {
        this.pendingResolutions.delete(sessionID)
        this.generations.delete(sessionID)
      } else {
        this.pendingResolutions.set(sessionID, remaining)
      }
      if (!isCurrent || this.signal?.aborted) {
        // Drained: drop any remembered selection so a later execution
        // uses its fresh `session.get`, not this stale pending model.
        // Keep it only while another resolution is still in flight.
        if (remaining <= 0) this.pendingModels.delete(sessionID)
        return
      }
      const chosen = this.pendingModels.get(sessionID) ?? ref
      this.pendingModels.delete(sessionID)
      if (chosen) this.occupancy.track(sessionID, chosen)
    })
  }

  /** Release a session (terminal/deleted), invalidating any in-flight lookup. */
  handleRelease(sessionID: string): void {
    if ((this.pendingResolutions.get(sessionID) ?? 0) > 0) {
      this.generations.set(sessionID, (this.generations.get(sessionID) ?? 0) + 1)
    } else {
      this.generations.delete(sessionID)
    }
    this.pendingModels.delete(sessionID)
    this.occupancy.release(sessionID)
  }

  /** Process one raw host event; unrecognized events are ignored. */
  handleEvent(event: unknown): void {
    const info = parseSlotEvent(event)
    if (!info) return
    switch (info.kind) {
      case "started":
        this.handleStarted(info.sessionID)
        break
      case "ended":
      case "deleted":
        this.handleRelease(info.sessionID)
        break
      case "model-selected":
        if ((this.pendingResolutions.get(info.sessionID) ?? 0) > 0) {
          this.pendingModels.set(info.sessionID, info.model)
        } else if (this.occupancy.isTracked(info.sessionID)) {
          // Only refresh a session already counted; idle sessions stay untracked.
          this.occupancy.track(info.sessionID, info.model)
        }
        break
    }
  }
}
