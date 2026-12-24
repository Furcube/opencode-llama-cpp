/** Callbacks for an {@link EventPump}. Both optional. */
export interface EventPumpHandlers {
  /** A source failure (the iterator threw). The stream ending after an error is still an end. */
  onError?: (err: unknown) => void
  /** Fires at the moment the source ends — normally or after an error — so a consumer can gate on it even while a drain is still flushing the tail. */
  onEnd?: () => void
}

/**
 * Buffers a live async iterable into a FIFO queue so a consumer can drain it in
 * order while the source runs in the background.
 *
 * Construction starts pumping immediately: events that arrive while the consumer
 * is still setting up are queued and replayed in order, never lost. `drain()`
 * invokes `onEvent` for every buffered event and then waits for more until the
 * source ends. The waiter hand-off is race-free: a drain iteration is
 * synchronous up to its `await`, so a push can only land between iterations and
 * is always either already queued or observed by the next wakeup.
 */
export class EventPump {
  private readonly queue: unknown[] = []
  private waiter: (() => void) | undefined
  private ended = false

  constructor(source: AsyncIterable<unknown>, handlers: EventPumpHandlers = {}) {
    void this.pump(source, handlers)
  }

  private async pump(source: AsyncIterable<unknown>, handlers: EventPumpHandlers): Promise<void> {
    try {
      for await (const event of source) {
        this.queue.push(event)
        this.wake()
      }
    } catch (err) {
      handlers.onError?.(err)
    } finally {
      this.ended = true
      handlers.onEnd?.()
      this.wake()
    }
  }

  private wake(): void {
    const resolve = this.waiter
    this.waiter = undefined
    resolve?.()
  }

  /** True once the source has ended (normally or after an error). */
  get isEnded(): boolean {
    return this.ended
  }

  /** Invoke `onEvent` for every buffered event in order, then wait for more until the source ends. Resolves once the queue is empty and the source has ended. */
  async drain(onEvent: (event: unknown) => void): Promise<void> {
    for (;;) {
      while (this.queue.length > 0) onEvent(this.queue.shift()!)
      if (this.ended) return
      await new Promise<void>((resolve) => {
        this.waiter = resolve
      })
    }
  }
}
