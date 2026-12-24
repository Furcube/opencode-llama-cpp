/** @jsxImportSource @opentui/solid */
import { createSignal, Show } from "solid-js"
import { CliRenderEvents } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { LlamaDiag, LlamaPrefill } from "./rpc.ts"

/** A bar with no update for this long belongs to a cancelled call. */
const STALE_MS = 30_000
const STALE_TICK_MS = 5_000
const BAR_WIDTH = 12

type PrefillState = { sessionID: string; total: number; cache: number; processed: number; timeMs: number; at: number }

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
            const maxHeight = Math.max(8, termHeight() - 8)
            const body = lines.map((line) => (
              <text width="100%" wrapMode="word">
                {line}
              </text>
            ))
            // Wrapped-row estimate: xlarge dialog is 116 wide minus padding; raw line count underestimates.
            const wrapWidth = 112
            const rows = lines.reduce((total, line) => total + Math.max(1, Math.ceil(line.length / wrapWidth)), 0)
            return (
              <box flexDirection="column" padding={1}>
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={context.theme.text?.strong}>llama.cpp diagnostics</text>
                  <text fg={context.theme.text?.muted} onMouseUp={() => context.ui.dialog.clear()}>
                    esc
                  </text>
                </box>
                {rows > maxHeight ? (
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
                )}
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

    // Prefill progress: one entry per session, cleared on `done` or by the
    // stale guard. `prefillProgress: false` disables all of it here too,
    // matching the server half (no `return_progress`, no tap).
    let unsubscribePrefill: (() => void) | undefined
    let unregisterSlot: (() => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    if (context.options.prefillProgress !== false) {
      const [progress, setProgress] = createSignal(new Map<string, PrefillState>())
      const [now, setNow] = createSignal(Date.now())
      unsubscribePrefill = context.client.rpc(LlamaPrefill).events.on("prefill", (event) => {
        try {
          const data = event?.data as
            | {
                sessionID?: unknown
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
            typeof data.sessionID !== "string" ||
            typeof data.total !== "number" ||
            typeof data.processed !== "number"
          )
            return
          const next = new Map(progress())
          if (data.done === true) {
            next.delete(data.sessionID)
          } else {
            next.set(data.sessionID, {
              sessionID: data.sessionID,
              total: data.total,
              cache: typeof data.cache === "number" ? data.cache : 0,
              processed: data.processed,
              timeMs: typeof data.timeMs === "number" ? data.timeMs : 0,
              at: Date.now(),
            })
          }
          setProgress(next)
        } catch (err) {
          console.error(`llama-prefill event failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      // Lets a stale bar disappear without a new event.
      timer = setInterval(() => setNow(Date.now()), STALE_TICK_MS)

      unregisterSlot = context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => {
          const state = () => {
            const sessionID = input.sessionID
            if (!sessionID) return undefined
            const current = progress().get(sessionID)
            if (!current || current.processed >= current.total || now() - current.at > STALE_MS) return undefined
            return current
          }
          return (
            <Show when={state()}>
              {(current: () => PrefillState) => (
                <text fg={context.theme.text?.muted} wrapMode="none" flexShrink={0}>
                  {prefillLine(current())}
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
      if (timer !== undefined) clearInterval(timer)
      unregisterSlot?.()
    }
  },
})

/** Counts only this call's work: tokens restored from the prompt cache are left out. */
function prefillLine({ total, cache = 0, processed, timeMs }: PrefillState) {
  const work = total - cache
  const done = Math.max(0, processed - cache)
  const fraction = work > 0 ? Math.min(1, done / work) : 1
  const filled = Math.round(fraction * BAR_WIDTH)
  const bar = "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled)
  const percent = `${Math.round(fraction * 100)}%`.padStart(4)
  // Run average: llama.cpp reports in batches, so the rate between two reports spikes.
  const rate = timeMs && done > 0 ? (done * 1000) / timeMs : 0
  if (rate <= 0) return `PP ${bar} ${percent}`
  return `PP ${bar} ${percent} · ${duration((total - processed) / rate)} · ${Math.round(rate)} tok/s`
}

function duration(seconds: number) {
  if (seconds < 60) return `${Math.round(seconds)}s`
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
}
