import type { SessionRequestKind } from "@opencode/plugin/promise/session"
import { LlamaPrefill } from "../rpc.ts"
import { isRecord } from "./api/endpoints.ts"
import type { DiscoveryManager } from "./discovery.ts"
import type { SetupContext } from "./host.ts"
import { teardownAll } from "./utils/teardown.ts"
import { disposeQuietly, registerHookWithAbort } from "./utils/wiring.ts"

/**
 * Tap managed models' SSE stream in `http.response` and forward
 * `prompt_progress` to the UI halves over RPC; the pass-through
 * `TransformStream` only observes, leaving bytes unchanged. Significance
 * gate: emit only once uncached work exceeds `significantTokens` or the
 * prefill has run longer than `SIGNIFICANT_MS`; `done` follows the first
 * generation chunk or stream end, only when the gate passed.
 */

/** Prefill payload forwarded to the UI halves; `done` marks the end of a shown prefill. `id` identifies one tapped stream: a session can have several live at once (host retry + a new prompt), and the UI keys on it so they never overwrite each other. `cause` is the host request kind that produced the stream (`primary` agent-loop step, `title` side generation, `compaction`, `generate`), so concurrent streams can be labelled instead of merged. */
export interface PrefillEventData {
  id: string
  sessionID: string
  cause: SessionRequestKind
  total: number
  cache: number
  processed: number
  timeMs: number
  done: boolean
  at: number
}

/** One `prompt_progress` reading, normalized (`cache`/`processed`/`timeMs` default to 0). */
export interface PromptProgress {
  total: number
  cache: number
  processed: number
  timeMs: number
}

/** Minimum prefill duration before a below-threshold prefill starts emitting. */
export const SIGNIFICANT_MS = 300
/** Minimum interval between progress emits (RPC is cross-process; ~10/s is plenty for a bar). */
export const EMIT_INTERVAL_MS = 100

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function nonNegativeNumber(value: number | undefined): number | undefined {
  return value !== undefined && value >= 0 ? value : undefined
}

/** Narrow an unknown SSE payload to its `prompt_progress` block; `undefined` when absent/malformed. */
export function parsePromptProgress(value: unknown): PromptProgress | undefined {
  if (!isRecord(value)) return undefined
  const pp = value.prompt_progress
  if (!isRecord(pp)) return undefined
  const total = asNumber(pp.total)
  if (total === undefined || total < 0) return undefined
  return {
    total,
    cache: nonNegativeNumber(asNumber(pp.cache)) ?? 0,
    processed: nonNegativeNumber(asNumber(pp.processed)) ?? 0,
    timeMs: nonNegativeNumber(asNumber(pp.time_ms)) ?? 0,
  }
}

/** True when an SSE chunk carries generation output (content, reasoning, tool call, or a finish reason). */
export function isGenerationStart(value: unknown): boolean {
  if (!isRecord(value)) return false
  const choices = value.choices
  if (!Array.isArray(choices) || choices.length === 0) return false
  const choice = choices[0]
  if (!isRecord(choice)) return false
  if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) return true
  const delta = choice.delta
  if (!isRecord(delta)) return false
  if (typeof delta.content === "string" && delta.content.length > 0) return true
  if (
    (Array.isArray(delta.content) && delta.content.length > 0) ||
    (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
  )
    return true
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) return true
  if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) return true
  return false
}

/** Per-stream gate + throttle + emit state. One instance per tapped response. */
export class PrefillTracker {
  private readonly id: string
  private readonly sessionID: string
  private readonly cause: SessionRequestKind
  private readonly significantTokens: number
  private readonly now: () => number
  private readonly emit: (data: PrefillEventData) => void
  private assessed = false
  private tracking = false
  private finished = false
  private firstAt = 0
  private lastEmitAt: number | undefined
  private last: PromptProgress | undefined

  constructor(options: {
    id: string
    sessionID: string
    cause: SessionRequestKind
    significantTokens: number
    now?: () => number
    emit: (data: PrefillEventData) => void
  }) {
    this.id = options.id
    this.sessionID = options.sessionID
    this.cause = options.cause
    this.significantTokens = options.significantTokens
    this.now = options.now ?? (() => Date.now())
    this.emit = options.emit
  }

  /** Feed one raw SSE `data:` line (including the `data:` prefix); malformed lines are ignored. */
  handleLine(line: string): void {
    if (this.finished) return
    if (!line.startsWith("data:")) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line.slice("data:".length))
    } catch {
      return
    }
    if (isGenerationStart(parsed)) {
      this.finish()
      return
    }
    const progress = parsePromptProgress(parsed)
    if (progress) this.onProgress(progress)
  }

  /** End of stream: emit `done` when a prefill was shown, then ignore everything. */
  handleEnd(): void {
    this.finish()
  }

  /** The time gate: enough wall time since the first progress line to be worth showing. */
  private timeGatePassed(now: number): boolean {
    return this.assessed && now - this.firstAt > SIGNIFICANT_MS
  }

  private onProgress(progress: PromptProgress): void {
    this.last = progress
    const now = this.now()
    if (!this.assessed) {
      this.assessed = true
      this.firstAt = now
      if (Math.max(0, progress.total - progress.cache) > this.significantTokens) this.tracking = true
    } else if (!this.tracking && this.timeGatePassed(now)) {
      this.tracking = true
    }
    if (!this.tracking) return
    if (this.lastEmitAt !== undefined && now - this.lastEmitAt < EMIT_INTERVAL_MS) return
    this.lastEmitAt = now
    this.emit({ id: this.id, sessionID: this.sessionID, cause: this.cause, ...progress, done: false, at: now })
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    // Re-check the time gate at finish: one early line must still emit `done` once SIGNIFICANT_MS has elapsed.
    const now = this.now()
    if (!this.tracking && this.timeGatePassed(now)) this.tracking = true
    if (!this.tracking || !this.last) return
    this.emit({ id: this.id, sessionID: this.sessionID, cause: this.cause, ...this.last, done: true, at: now })
  }
}

/**
 * Pass-through stream that hands each `data:` line to the tracker while
 * forwarding every byte unchanged, so the downstream parser sees the
 * original stream.
 */
/** Cap for the tap's unterminated line remainder: a newline-free stream must not grow the buffer without bound. Complete `data:` lines are all the tracker consumes, so an oversized remainder is dropped. */
export const MAX_SSE_BUFFER = 256 * 1024

export function ssePrefillTransform(tracker: PrefillTracker): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder()
  let buffered = ""
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      controller.enqueue(bytes)
      buffered += decoder.decode(bytes, { stream: true })
      const lines = buffered.split("\n")
      buffered = lines.pop() ?? ""
      for (const line of lines) if (line.startsWith("data:")) tracker.handleLine(line)
      if (buffered.length > MAX_SSE_BUFFER) buffered = ""
    },
    flush() {
      buffered += decoder.decode()
      if (buffered.startsWith("data:")) tracker.handleLine(buffered)
      tracker.handleEnd()
    },
  })
}

/**
 * Readable-side wrapper that forwards chunks 1:1 and runs `onCancel` when the
 * stream ends abnormally — the consumer cancels (e.g. Stop aborts the request)
 * or the upstream errors (e.g. the connection drops mid-prefill). A
 * `TransformStream` has no cancel hook and `flush` only runs on a normal close,
 * so without this a cancelled or errored stream never emits `done` and the bar
 * lingers until the stale guard.
 */
export function finishOnCancel(stream: ReadableStream<Uint8Array>, onCancel: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader()
  let cancelled = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (cancelled) return
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (err) {
        // The upstream errored (e.g. the connection dropped mid-prefill): finish
        // the tracker like the cancel path so a shown bar is cleared, then surface
        // the error. handleEnd is idempotent, so a racing cancel is harmless.
        if (!cancelled) {
          onCancel()
          controller.error(err)
        }
      }
    },
    async cancel(reason) {
      cancelled = true
      onCancel()
      await reader.cancel(reason).catch(() => {})
    },
  })
}

/** Narrow deps for `wirePrefill`: the discovery manager (managed-provider check), the gate threshold, and the logger. */
export interface PrefillDeps {
  manager: Pick<DiscoveryManager, "stateFor">
  significantTokens: number
  log: (message: string) => void
}

/** Wire the prefill RPC + `http.response` tap; returns cleanup (dispose hook, dispose RPC). */
export async function wirePrefill(ctx: SetupContext, deps: PrefillDeps): Promise<() => Promise<void>> {
  const abort = new AbortController()
  const rpc = await ctx.rpc.register(LlamaPrefill, {})
  deps.log("llama-prefill RPC registered")
  // One id per tapped response: the UI keys prefills by it, so concurrent
  // streams for one session (retry + new prompt) stay separate entries.
  // A per-wiring generation segment: the GUI half's Store.Memory survives
  // hot reloads, so a bare counter restarting at 1 could reuse a live
  // stream's id and let its `done` clear the new stream.
  const generation = `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0")}`
  let streamSeq = 0
  try {
    const registration = await registerHookWithAbort(ctx, abort, "http.response", (event) => {
      if (abort.signal.aborted) return
      // Every kind is tapped (title/generate included): concurrent side calls
      // share the model with the agent loop, and `cause` lets the UI label
      // each stream instead of hiding the stray one. All kinds stream over
      // SSE (`generate` collects a stream too), so the content-type check
      // below is the only filter for non-stream responses.
      if (!deps.manager.stateFor(event.model.providerID)) return
      const response = event.response
      if (response.status !== 200 || !response.body) return
      if (!response.headers.get("content-type")?.includes("text/event-stream")) return
      const tracker = new PrefillTracker({
        id: `prefill-${generation}-${++streamSeq}`,
        sessionID: event.sessionID,
        cause: event.kind,
        // Title prompts are short by construction (first message only), so
        // the configured token gate would suppress most title bars; bypass
        // it for title streams (the 300 ms time gate still applies).
        significantTokens: event.kind === "title" ? 0 : deps.significantTokens,
        emit: (data) => {
          try {
            void rpc.events.emit("prefill", { ...data }).catch(() => {})
          } catch {
            // Synchronous emit throw: drop the update, never break the response.
          }
        },
      })
      event.response = new Response(
        finishOnCancel(response.body.pipeThrough(ssePrefillTransform(tracker)), () => tracker.handleEnd()),
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        },
      )
    })
    return async () => {
      abort.abort()
      await teardownAll([() => disposeQuietly(registration), () => disposeQuietly(rpc)])
    }
  } catch (err) {
    await disposeQuietly(rpc)
    throw err
  }
}
