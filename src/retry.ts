import { LlamaRetry } from "../rpc.ts"
import { isRecord } from "./api/endpoints.ts"
import { errorMessage } from "./api/client.ts"
import type { DiscoveryManager } from "./discovery.ts"
import type { SetupContext } from "./host.ts"
import { disposeQuietly, registerHookWithAbort } from "./utils/wiring.ts"

/**
 * Retry visibility + Stop enforcement for managed providers. The host owns
 * retry policy (backoff, attempt budget) and the `retry` hook is the only
 * decision-time lever: this wires it to (a) forward the final decision to
 * the UI halves over RPC, so a retry is visible instead of silent, and
 * (b) veto a retry for a session the user already stopped (interrupted with
 * `reason: "user"`) or deleted. A veto only lands when the interrupt event
 * was already pumped; an interrupt during the host's backoff sleep is the
 * host's job (it interrupts the sleep itself), and a Stop during the stream
 * settles without a retry decision.
 *
 * Terminal execution events (`started`/`succeeded`/`failed`/`interrupted`)
 * also clear a shown retry: the host skips the hook entirely on some
 * give-ups (schedule exhaustion, certificate failures), so the UI must not
 * depend on a final `retrying: false` decision to disappear.
 */

export interface RetryDeps {
  manager: Pick<DiscoveryManager, "stateFor">
  log: (message: string) => void
}

function sessionIDOf(event: unknown): string | undefined {
  if (!isRecord(event) || !isRecord(event.data)) return undefined
  return typeof event.data.sessionID === "string" && event.data.sessionID.length > 0 ? event.data.sessionID : undefined
}

function interruptReasonOf(event: unknown): string | undefined {
  if (!isRecord(event) || !isRecord(event.data)) return undefined
  return typeof event.data.reason === "string" ? event.data.reason : undefined
}

/** Wire the retry RPC + `retry` hook + execution-event tracking (Stop veto + UI clears); returns cleanup (abort subscription, dispose hook, dispose RPC). */
export async function wireRetry(ctx: SetupContext, deps: RetryDeps): Promise<() => Promise<void>> {
  const abort = new AbortController()
  const rpc = await ctx.rpc.register(LlamaRetry, {})
  deps.log("llama-retry RPC registered")
  // Sessions the user stopped or deleted: a retry decision for one of these
  // is vetoed. Cleared when a new execution starts for the session (the
  // user resumed with new input). Bounded: a deleted session never returns,
  // so its entry would otherwise linger for the plugin's lifetime.
  const MAX_DEAD = 1024
  const dead = new Set<string>()
  const markDead = (sessionID: string): void => {
    dead.add(sessionID)
    while (dead.size > MAX_DEAD) dead.delete(dead.values().next().value as string)
  }
  // Sessions with a `retrying: true` already forwarded: terminal events clear
  // exactly these, so executions that never retried emit nothing.
  const pending = new Set<string>()
  const emitClear = (sessionID: string): void => {
    if (!pending.delete(sessionID)) return
    try {
      void rpc.events
        .emit("retry", { sessionID, attempt: 0, delayMs: 0, error: "", retrying: false, at: Date.now() })
        .catch(() => {})
    } catch {
      // Synchronous emit throw: drop the update, never break tracking.
    }
  }
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.interrupted",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.deleted",
        ],
        signal: abort.signal,
      })) {
        if (abort.signal.aborted) return
        if (!isRecord(event) || typeof event.type !== "string") continue
        const sessionID = sessionIDOf(event)
        if (!sessionID) continue
        if (event.type === "session.execution.started") {
          dead.delete(sessionID)
          emitClear(sessionID)
        } else if (event.type === "session.execution.interrupted") {
          // Only a user stop vetoes: shutdown/superseded/inactivity end the
          // execution too, but the host distinguishes them and a later
          // decision for a fresh execution must not be suppressed. A missing
          // reason (older host) keeps the old treat-as-stop behaviour.
          const reason = interruptReasonOf(event)
          if (reason === undefined || reason === "user") markDead(sessionID)
          emitClear(sessionID)
        } else if (event.type === "session.deleted") {
          markDead(sessionID)
          emitClear(sessionID)
        } else {
          // succeeded / failed: the execution is over either way.
          emitClear(sessionID)
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) deps.log(`retry interrupt tracking stopped: ${errorMessage(err)}`)
    }
  })()
  try {
    const registration = await registerHookWithAbort(ctx, abort, "retry", (event) => {
      if (abort.signal.aborted) return
      // Only managed providers: other providers' retries are not this plugin's concern.
      if (!deps.manager.stateFor(event.model.providerID)) return
      const delayMs = event.decision.retry ? event.decision.delay : 0
      let retrying = event.decision.retry
      if (retrying && dead.has(event.sessionID)) {
        event.decision = { retry: false }
        retrying = false
        deps.log(`retry vetoed for stopped session ${event.sessionID} (attempt ${event.attempt})`)
      }
      if (retrying) pending.add(event.sessionID)
      else pending.delete(event.sessionID)
      const payload = {
        sessionID: event.sessionID,
        attempt: event.attempt,
        delayMs: retrying ? delayMs : 0,
        error: event.error.message,
        retrying,
        at: Date.now(),
      }
      try {
        void rpc.events.emit("retry", payload).catch(() => {})
      } catch {
        // Synchronous emit throw: drop the update, never break the decision.
      }
    })
    return async () => {
      abort.abort()
      await Promise.allSettled([disposeQuietly(registration), disposeQuietly(rpc)])
    }
  } catch (err) {
    await disposeQuietly(rpc)
    throw err
  }
}
