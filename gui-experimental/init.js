// GUI half of `/llama-diag` (dialog) and of prefill progress (composer bar).
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

// Host default radius for `large` dialogs (no theme radius exists); padding derives from it.
const DIALOG_RADIUS = 12

// `.text` first (event caller passes unwrapped `event.data`); `.data.text` is the `Dialog.Open` fallback.
function extractText(input) {
  if (!input || typeof input !== "object") return null
  if (typeof input.text === "string") return input.text
  if (input.data && typeof input.data.text === "string") return input.data.text
  return null
}

// Event payload first (unwrapped `event.data`), then the event itself.
function extractPrefill(input) {
  if (!input || typeof input !== "object") return null
  const data = input.data && typeof input.data === "object" ? input.data : input
  if (typeof data.sessionID !== "string" || typeof data.total !== "number" || typeof data.processed !== "number")
    return null
  return {
    sessionID: data.sessionID,
    total: data.total,
    cache: typeof data.cache === "number" ? data.cache : 0,
    processed: data.processed,
    timeMs: typeof data.timeMs === "number" ? data.timeMs : 0,
    done: data.done === true,
  }
}

function fmt(n) {
  if (n >= 1000) return (n / 1000).toFixed(1) + "k"
  return String(n)
}

function etaText(sec) {
  if (sec < 1) return "gen now"
  if (sec < 60) return `gen in ~${Math.ceil(sec)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `gen in ~${m}m${s ? " " + s + "s" : ""}`
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Store = ctx.GetService("Store")
  console.log("[llama-diag] GUI half loaded")

  // Diag first, independent of prefill: a prefill error must not take
  // `/llama-diag` down. `OnEvent` takes a prefix: the `...diag` below
  // matches the real `...diag.diag` type — do not "fix" it to the full type.
  Server.OnEvent("rpc.opencode-plugin-llama-cpp.diag").Connect((event) => {
    const text = extractText(event && event.data)
    if (text == null) {
      console.warn("[llama-diag] diag event without text payload")
      return
    }
    console.log(`[llama-diag] diag event received (${text.length} bytes)`)
    try {
      Dialog.Open("diag", { text })
      console.log("[llama-diag] dialog opened")
    } catch (err) {
      console.error(`[llama-diag] Dialog.Open failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  ctx.AddDialog({
    id: "diag",
    title: "llama.cpp diagnostics",
    size: "large",
    radius: DIALOG_RADIUS,
    render: (_view, props) => {
      const text = extractText(props)
      if (text == null) return null
      console.log("[llama-diag] rendering dialog")
      // Fixed-height dialog: header + growing scrollable body (host draws no scrollbar; wheel suffices).
      return ui.col({ key: "llama-diag", w: "full", h: "full" }, [
        ui.dialogHeader({ title: "llama.cpp diagnostics", wrapTitle: false }),
        ui.col(
          {
            key: "llama-diag-body",
            w: "full",
            grow: 1,
            minH: 0,
            // Clear the rounded corners (radius + a few points of air).
            px: DIALOG_RADIUS + 4,
            pb: DIALOG_RADIUS + 4,
            gap: 2,
            scrollY: true,
            scrollX: false,
          },
          text.split("\n").map((line, i) => ui.text(line, { key: `line-${i}`, w: "full", wrap: true, mono: true })),
        ),
      ])
    },
  })
  console.log("[llama-diag] dialog registered")

  // `prefillProgress: false` disables all prefill logic here too,
  // matching the server half (no `return_progress`, no stream tap).
  if (ctx.options?.prefillProgress !== false) {
    // Ephemeral per-session prefill state (never persisted, resets on app restart).
    const prefill = Store.Memory("prefill", {})
    // Re-render tick: the stale guard must re-evaluate even when no events arrive (a cancelled stream never emits `done`).
    const tick = Store.Memory("prefill-tick", 0)
    setInterval(() => tick.Set(tick.Get() + 1), 5000)

    Server.OnEvent("rpc.opencode-plugin-llama-cpp.prefill").Connect((event) => {
      const data = extractPrefill(event && event.data)
      if (data == null) {
        console.warn("[llama-prefill] prefill event without valid payload")
        return
      }
      const next = { ...prefill.Get() }
      if (data.done) delete next[data.sessionID]
      else next[data.sessionID] = { ...data, at: Date.now() }
      prefill.Set(next)
    })

    ctx.AddSlot({
      id: "prefill",
      at: "composer.before",
      render: (_view, props) => {
        tick.Get() // subscribe to the re-render tick so the stale guard re-evaluates
        const state = props.sessionId ? prefill.Get()[props.sessionId] : undefined
        // Stale guard (TUI parity): a cancelled stream never emits `done`, so expire entries instead of showing a phantom forever.
        if (!state || state.done || state.processed >= state.total || Date.now() - state.at > 30_000) return null
        const work = Math.max(0, state.total - state.cache)
        const doneTokens = Math.max(0, state.processed - state.cache)
        const fraction = work > 0 ? Math.min(1, doneTokens / work) : 1
        const rate = state.timeMs && doneTokens > 0 ? (doneTokens * 1000) / state.timeMs : 0
        const parts = [`prefill ${Math.round(fraction * 100)}%`, `${fmt(state.processed)}/${fmt(state.total)} tokens`]
        if (rate > 0) {
          parts.push(`${fmt(Math.round(rate))} tok/s`)
          const remaining = Math.max(0, state.total - state.processed)
          if (remaining > 0) parts.push(etaText(remaining / rate))
        }
        return ui.col({ key: "llama-prefill", w: "full", gap: 4 }, [
          ui.text(parts.join(" · "), { key: "llama-prefill-line", w: "full" }),
          ui.progressBar({ key: "llama-prefill-bar", w: "full", value: fraction * 100, max: 100 }),
        ])
      },
    })
  }

})
