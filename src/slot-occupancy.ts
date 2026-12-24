import type { ModelRefLike } from "./types.ts"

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
