/** @jsxImportSource @opentui/solid */
import { createSignal, For, Show } from "solid-js"
import { CliRenderEvents, TextAttributes } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { LlamaDiag, LlamaPrefill, LlamaRetry } from "./rpc.ts"

/** A bar with no update for this long belongs to a cancelled call. */
const STALE_MS = 30_000
const STALE_TICK_MS = 5_000
const BAR_WIDTH = 12

type PrefillState = {
  id: string
  sessionID: string
  cause: string
  total: number
  cache: number
  processed: number
  timeMs: number
  at: number
}

type RetryState = { sessionID: string; attempt: number; delayMs: number; error: string; at: number }

/** TUI half of `/llama-diag` (dialog) and of prefill progress (prompt footer status bar). */
export default Plugin.define({
  id: "opencode-plugin-llama-cpp.tui",
  setup(context) {
    // Reactive height: resize must re-evaluate fit, not freeze open-time size.
    const [termHeight, setTermHeight] = createSignal(context.renderer.height)
    const onResize = () => setTermHeight(context.renderer.height)
    context.renderer.on(CliRenderEvents.RESIZE, onResize)

    const unsubscribe = context.client.rpc(LlamaDiag).events.on("diag", (event) => {
      // Outer guard covers only synchronous work: a throw in the host's
      // `for await` loop would kill the subscription. The render callback
      // runs later, so it has its own guard.
      try {
        // Event data is `unknown` (schema guarantees `{ text, at }`); don't throw on malformed events.
        const text = (event?.data as { text?: unknown } | null | undefined)?.text
        if (typeof text !== "string") return
        const lines = text.split("\n")
        context.ui.dialog.show(() => {
          try {
            return (
              <box flexDirection="column" padding={1}>
                <box flexDirection="row" justifyContent="space-between">
                  {/* Host parity: the dialog title uses `text.base` + bold — there is no `text.strong` token. */}
                  <text attributes={TextAttributes.BOLD} fg={context.theme.text?.base}>
                    llama.cpp diagnostics
                  </text>
                  <text fg={context.theme.text?.muted} onMouseUp={() => context.ui.dialog.clear()}>
                    esc
                  </text>
                </box>
                {/* Keyed on the terminal height: the host renders this callback once per open, so the fit
                    decision has to live in a binding that tracks termHeight. Resize then re-evaluates the
                    scroll threshold and the scrollbox limit instead of freezing the open-time size. */}
                <Show keyed when={termHeight()}>
                  {(height: number) => {
                    const maxHeight = Math.max(8, height - 8)
                    const body = lines.map((line) => (
                      <text width="100%" wrapMode="word">
                        {line}
                      </text>
                    ))
                    // Wrapped-row estimate: xlarge dialog is 116 wide; the content box's padding={1} leaves 114
                    // inner columns. Raw line count underestimates.
                    const wrapWidth = 114
                    const rows = lines.reduce(
                      (total, line) => total + Math.max(1, Math.ceil(line.length / wrapWidth)),
                      0,
                    )
                    return rows > maxHeight ? (
                      <scrollbox
                        maxHeight={maxHeight}
                        scrollX={false}
                        verticalScrollbarOptions={{ visible: true }}
                        horizontalScrollbarOptions={{ visible: false }}
                      >
                        {body}
                      </scrollbox>
                    ) : (
                      body
                    )
                  }}
                </Show>
              </box>
            )
          } catch (err) {
            // Deferred render: the host evaluates this callback after the outer guard has returned.
            console.error(`llama-diag dialog render failed: ${err instanceof Error ? err.message : String(err)}`)
            return <box />
          }
        })
        context.ui.dialog.set({ size: "xlarge", centered: true })
      } catch (err) {
        console.error(`llama-diag dialog failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })

    // Prefill progress: one entry per tapped stream, keyed by the server's
    // stream `id` inside the session — a session can have several live at
    // once (host retry + a new prompt), and a single entry per session made
    // the bar flip between them. Cleared per stream on `done` or by the
    // stale guard. `prefillProgress: false` disables all of it here too,
    // matching the server half (no `return_progress`, no tap).
    let unsubscribePrefill: (() => void) | undefined
    let unregisterSlot: (() => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    if (context.options.prefillProgress !== false) {
      const [progress, setProgress] = createSignal(new Map<string, Map<string, PrefillState>>())
      const [now, setNow] = createSignal(Date.now())
      unsubscribePrefill = context.client.rpc(LlamaPrefill).events.on("prefill", (event) => {
        try {
          const data = event?.data as
            | {
                id?: unknown
                sessionID?: unknown
                cause?: unknown
                total?: unknown
                cache?: unknown
                processed?: unknown
                timeMs?: unknown
                done?: unknown
              }
            | null
            | undefined
          if (
            !data ||
            typeof data.id !== "string" ||
            typeof data.sessionID !== "string" ||
            typeof data.total !== "number" ||
            typeof data.processed !== "number"
          )
            return
          const next = new Map(progress())
          const streams = new Map(next.get(data.sessionID))
          if (data.done === true) {
            streams.delete(data.id)
          } else {
            // Re-setting an existing key keeps its first-seen position, so
            // the rendered (oldest) stream does not change as updates arrive.
            streams.set(data.id, {
              id: data.id,
              sessionID: data.sessionID,
              cause: typeof data.cause === "string" ? data.cause : "primary",
              total: data.total,
              cache: typeof data.cache === "number" ? data.cache : 0,
              processed: data.processed,
              timeMs: typeof data.timeMs === "number" ? data.timeMs : 0,
              at: Date.now(),
            })
          }
          if (streams.size > 0) next.set(data.sessionID, streams)
          else next.delete(data.sessionID)
          setProgress(next)
        } catch (err) {
          console.error(`llama-prefill event failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      // Lets a stale bar disappear without a new event, and drops entries
      // whose stream never emitted `done` (cancelled) so state stays bounded.
      timer = setInterval(() => {
        const nowMs = Date.now()
        setNow(nowMs)
        const current = progress()
        let changed = false
        const next = new Map(current)
        for (const [sessionID, streams] of next) {
          const kept = new Map([...streams].filter(([, entry]) => nowMs - entry.at <= STALE_MS))
          if (kept.size === streams.size) continue
          changed = true
          if (kept.size > 0) next.set(sessionID, kept)
          else next.delete(sessionID)
        }
        if (changed) setProgress(next)
      }, STALE_TICK_MS)

      unregisterSlot = context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => {
          // One row per live stream, labelled by cause: the agent loop and a
          // concurrent title/generate prefill on the same model each get a
          // bar instead of the oldest one masking the rest. The footer has no
          // fixed height, so a second row grows it by one line while both run.
          // Primary first (stable sort keeps first-seen order within a cause).
          const live = (): PrefillState[] => {
            const sessionID = input.sessionID
            if (!sessionID) return []
            return [...(progress().get(sessionID)?.values() ?? [])]
              .filter((current) => current.processed < current.total && now() - current.at <= STALE_MS)
              .toSorted((a, b) => (a.cause === "primary" ? 0 : 1) - (b.cause === "primary" ? 0 : 1))
          }
          return (
            <Show when={live().length > 0}>
              <box flexDirection="column">
                <For each={live()}>
                  {(current: PrefillState) => (
                    <text fg={context.theme.text?.muted} wrapMode="none" flexShrink={0}>
                      {prefillLine(current)}
                    </text>
                  )}
                </For>
              </box>
            </Show>
          )
        },
      })
    }

    // Retry visibility: the server half forwards host `retry` decisions for
    // managed providers. One pending retry per session; shown until the
    // backoff elapses or the execution ends (the next attempt's
    // prefill/dispatch replaces it).
    let unsubscribeRetry: (() => void) | undefined
    let unregisterRetrySlot: (() => void) | undefined
    let retryTimer: ReturnType<typeof setInterval> | undefined
    {
      const [retry, setRetry] = createSignal(new Map<string, RetryState>())
      const [retryNow, setRetryNow] = createSignal(Date.now())
      unsubscribeRetry = context.client.rpc(LlamaRetry).events.on("retry", (event) => {
        try {
          const data = event?.data as
            | { sessionID?: unknown; attempt?: unknown; delayMs?: unknown; error?: unknown; retrying?: unknown }
            | null
            | undefined
          if (
            !data ||
            typeof data.sessionID !== "string" ||
            typeof data.attempt !== "number" ||
            typeof data.delayMs !== "number" ||
            typeof data.error !== "string"
          )
            return
          const next = new Map(retry())
          if (data.retrying === true) {
            next.set(data.sessionID, {
              sessionID: data.sessionID,
              attempt: data.attempt,
              delayMs: data.delayMs,
              error: data.error,
              at: Date.now(),
            })
          } else {
            next.delete(data.sessionID)
          }
          setRetry(next)
        } catch (err) {
          console.error(`llama-retry event failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      retryTimer = setInterval(() => setRetryNow(Date.now()), 1000)
      unregisterRetrySlot = context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => {
          const state = () => {
            const sessionID = input.sessionID
            if (!sessionID) return undefined
            const current = retry().get(sessionID)
            if (!current) return undefined
            const remaining = current.at + current.delayMs - retryNow()
            // A zero-delay retry has no countdown to show; keep the line until
            // the next decision or a terminal event clears it instead of vanishing.
            if (current.delayMs > 0 && remaining <= 0) return undefined
            return { ...current, remainingMs: Math.max(0, remaining) }
          }
          return (
            <Show when={state()}>
              {(current: () => RetryState & { remainingMs: number }) => (
                <text fg={context.theme.text?.muted} wrapMode="none" flexShrink={0}>
                  {current().delayMs > 0
                    ? `retrying in ${Math.ceil(current().remainingMs / 1000)}s · attempt ${current().attempt} · ${current().error}`
                    : `retrying · attempt ${current().attempt} · ${current().error}`}
                </text>
              )}
            </Show>
          )
        },
      })
    }

    return () => {
      context.renderer.off(CliRenderEvents.RESIZE, onResize)
      unsubscribe()
      unsubscribePrefill?.()
      unsubscribeRetry?.()
      if (timer !== undefined) clearInterval(timer)
      if (retryTimer !== undefined) clearInterval(retryTimer)
      unregisterSlot?.()
      unregisterRetrySlot?.()
    }
  },
})

/** Short label for a stream's request kind, so concurrent bars on one model stay distinguishable. */
function causeLabel(cause: string): string {
  switch (cause) {
    case "primary":
      return "main"
    case "compaction":
      return "compact"
    case "title":
      return "title"
    case "generate":
      return "generate"
    default:
      return cause
  }
}

/** Counts only this call's work: tokens restored from the prompt cache are left out. */
function prefillLine({ cause, total, cache = 0, processed, timeMs }: PrefillState) {
  const label = causeLabel(cause)
  const work = total - cache
  const done = Math.max(0, processed - cache)
  const fraction = work > 0 ? Math.min(1, done / work) : 1
  const filled = Math.round(fraction * BAR_WIDTH)
  const bar = "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled)
  const percent = `${Math.round(fraction * 100)}%`.padStart(4)
  // Run average: llama.cpp reports in batches, so the rate between two reports spikes.
  const rate = timeMs && done > 0 ? (done * 1000) / timeMs : 0
  if (rate <= 0) return `PP ${label} ${bar} ${percent}`
  // GUI parity: no ETA once the remaining work is done; rates ≥1000 render compact ("1.2k").
  const remaining = total - processed
  const eta = remaining > 0 ? ` · ${duration(remaining / rate)}` : ""
  return `PP ${label} ${bar} ${percent}${eta} · ${compactRate(Math.round(rate))} tok/s`
}

/** Matches the GUI half's `fmt` (gui-experimental/init.js): ≥1000 renders as e.g. "1.2k". */
function compactRate(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function duration(seconds: number) {
  if (seconds < 60) return `${Math.round(seconds)}s`
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
}
