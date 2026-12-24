import { errorMessage } from "./api/client.ts"
import type { SetupContext } from "./host.ts"
import { modelRefOf } from "./model-ref.ts"
import { SlotOccupancy } from "./slot-occupancy.ts"
import { seedOccupancy, SLOT_EVENT_TYPES, SlotTracker } from "./slot-tracker.ts"
import type { ModelRefLike } from "./types.ts"
import { disposeQuietly, registerHookWithAbort } from "./utils/wiring.ts"

export { SlotOccupancy } from "./slot-occupancy.ts"
export {
  isSessionActive,
  parseSlotEvent,
  SLOT_EVENT_TYPES,
  SlotTracker,
  type SlotEvent,
  type SlotEventType,
} from "./slot-tracker.ts"

/**
 * Subagent slot guidance: per request, tell the model how many llama.cpp
 * parallel slots are free. Capacity comes from discovery (`/props`
 * `total_slots`, or router preset `--parallel`); occupancy is tracked from
 * `session.execution.*` events (no endpoint reports used slots). Inject
 * only via the `context` hook — never `experimental.step`/`execute.after`, which persist.
 */

/** Marker prefixing every injected note; also guards against double-annotation. */
export const SLOT_GUIDANCE_MARKER = "[llama.cpp slots — right now]"

/** The transient slot note for one request. Any `free <= 0` is displayed as `0`. */
export function slotGuidanceNote(free: number, capacity: number, used: number): string {
  const running = `${used} active request${used === 1 ? "" : "s"}`
  if (free <= 0) {
    return `${SLOT_GUIDANCE_MARKER} 0/${capacity} slots free for this model (${running}). You can spawn 1 subagent, but can't do parallel work, wait for subagent to finish.`
  }
  return `${SLOT_GUIDANCE_MARKER} ${free}/${capacity} slots free for this model (${running}). Spawn at most ${free} more subagent${free === 1 ? "" : "s"} on this model.`
}

/** Structural view of a `context` hook event (the host type is assignable to this). */
export interface SlotGuidanceEventLike {
  readonly sessionID: string
  readonly model: { readonly providerID: string; readonly id: string }
  tools: Record<string, { description: string; input: unknown }>
}

/**
 * Parallel-slot capacity for a provider/model, as discovered. `undefined`
 * means unreported — fail-closed: no annotation is emitted for that model.
 */
export interface CapacityProvider {
  capacityFor(providerID: string, modelID: string): number | undefined
}

/**
 * Append the current free-slot note to the spawn tools (`subagent`, and
 * `execute` for Code Mode `agent()`). Returns true when a tool was annotated.
 * No-op when capacity is unknown. The requesting session counts as used for
 * this model unless already tracked under it, so its inclusion is
 * deterministic before its `started` event is processed; other sessions
 * still depend on event lag.
 */
export function annotateSlotGuidance(
  event: SlotGuidanceEventLike,
  capacity: CapacityProvider,
  occupancy: SlotOccupancy,
): boolean {
  const capacityValue = capacity.capacityFor(event.model.providerID, event.model.id)
  if (capacityValue === undefined || capacityValue <= 0) return false
  const trackedRef = occupancy.refFor(event.sessionID)
  const alreadyCounted = trackedRef?.providerID === event.model.providerID && trackedRef.id === event.model.id
  const used = occupancy.used(event.model.providerID, event.model.id) + (alreadyCounted ? 0 : 1)
  const note = slotGuidanceNote(Math.max(0, capacityValue - used), capacityValue, used)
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

/** Wire occupancy tracking + the `context` hook; returns cleanup (abort subscription, dispose hook). */
export async function wireSlots(
  ctx: SetupContext,
  capacity: CapacityProvider,
  log: (message: string) => void,
): Promise<() => Promise<void>> {
  const abort = new AbortController()
  const tracker = new SlotTracker((sessionID) => resolveSessionModel(ctx, sessionID), abort.signal)
  // Fail-closed: annotate only while the iterator is running and seeding
  // has settled. `ready` is set once after the seed (success or failure)
  // and clears the moment the iterator ends, normally or not.
  let ready = false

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
    // `subscribe()` is lazy: iteration starts the subscription. Pump
    // immediately and buffer into a FIFO queue, so events emitted while
    // seeding are replayed in order after the snapshot instead of lost.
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
      await seedOccupancy(ctx, tracker.occupancy, abort.signal)
    } catch (err) {
      if (!abort.signal.aborted) log(`slot seed failed: ${errorMessage(err)}`)
    }
    // Seed settled (success or failure): go live only if the pump is
    // still running and teardown has not begun; a seed finishing after
    // cleanup must not re-enable the hook.
    if (!pumpDone && !abort.signal.aborted) ready = true
    while (true) {
      while (buffered.length > 0) tracker.handleEvent(buffered.shift()!)
      if (pumpDone) break
      await new Promise<void>((resolve) => {
        waiter = resolve
      })
    }
  })()

  // If registration rejects, abort the subscription so it cannot leak.
  const registration = await registerHookWithAbort(ctx, abort, "context", (event) => {
    if (!ready) return
    annotateSlotGuidance(event, capacity, tracker.occupancy)
  }).catch((err: unknown) => {
    ready = false
    throw err
  })

  return async () => {
    ready = false
    abort.abort()
    await disposeQuietly(registration)
  }
}
