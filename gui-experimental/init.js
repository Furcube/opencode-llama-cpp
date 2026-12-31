// GUI half of `/llama-diag` (dialog) and of prefill progress (composer bar).
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

// Host default radius for `large` dialogs (no theme radius exists); padding derives from it.
const DIALOG_RADIUS = 12

/**
 * @typedef {Object} PrefillEntry
 * @property {string} id
 * @property {string} sessionID
 * @property {string} cause
 * @property {number} total
 * @property {number} cache
 * @property {number} processed
 * @property {number} timeMs
 * @property {boolean} done
 * @property {number} at
 */

/**
 * `.text` first (event caller passes unwrapped `event.data`); `.data.text` is the `Dialog.Open` fallback.
 * @param {any} input
 * @returns {string | null}
 */
function extractText(input) {
  if (!input || typeof input !== "object") return null
  if (typeof input.text === "string") return input.text
  if (input.data && typeof input.data.text === "string") return input.data.text
  return null
}

/**
 * Event payload first (unwrapped `event.data`), then the event itself.
 * @param {any} input
 * @returns {Omit<PrefillEntry, "at"> | null}
 */
function extractPrefill(input) {
  if (!input || typeof input !== "object") return null
  const data = input.data && typeof input.data === "object" ? input.data : input
  if (
    typeof data.id !== "string" ||
    typeof data.sessionID !== "string" ||
    typeof data.total !== "number" ||
    typeof data.processed !== "number"
  )
    return null
  return {
    id: data.id,
    sessionID: data.sessionID,
    cause: typeof data.cause === "string" ? data.cause : "primary",
    total: data.total,
    cache: typeof data.cache === "number" ? data.cache : 0,
    processed: data.processed,
    timeMs: typeof data.timeMs === "number" ? data.timeMs : 0,
    done: data.done === true,
  }
}

/** Short label for a stream's request kind (TUI parity), so concurrent bars on one model stay distinguishable. @param {string} cause */
function causeLabel(cause) {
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

/** @param {number} n */
function fmt(n) {
  if (n >= 1000) return (n / 1000).toFixed(1) + "k"
  return String(n)
}

/** @param {number} sec */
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
    // A setup-time failure here (e.g. Store.Memory missing on an older host) must not error
    // the whole half — the diag wiring above stays alive.
    try {
      // Ephemeral prefill state per session, keyed by the server's stream id
      // inside it (never persisted, survives hot reloads, resets on app restart). A session can
      // have several streams live at once (host retry + a new prompt); a
      // single entry per session made the bar flip between them.
      /** @type {Record<string, Record<string, PrefillEntry>>} */
      const emptyPrefill = {}
      const prefill = Store.Memory("prefill", emptyPrefill)
      // Re-render tick: the stale guard must re-evaluate even when no events arrive (a cancelled stream never emits `done`).
      const tick = Store.Memory("prefill-tick", 0)
      // Drop entries whose stream never emitted `done` (cancelled) so state stays bounded.
      const pruneStale = () => {
        const nowMs = Date.now()
        const current = prefill.Get()
        let changed = false
        const next = { ...current }
        for (const [sessionID, streams] of Object.entries(next)) {
          const kept = Object.fromEntries(Object.entries(streams).filter(([, entry]) => nowMs - entry.at <= 30_000))
          if (Object.keys(kept).length === Object.keys(streams).length) continue
          changed = true
          if (Object.keys(kept).length > 0) next[sessionID] = kept
          else delete next[sessionID]
        }
        if (changed) prefill.Set(next)
      }
      const tickTimer = setInterval(() => {
        tick.Set(tick.Get() + 1)
        pruneStale()
      }, 5000)
      // Disposing fires as the half goes away (quit/reload/disable/window-close); the tick must not outlive it.
      ctx.Disposing.Connect(() => clearInterval(tickTimer))

      Server.OnEvent("rpc.opencode-plugin-llama-cpp.prefill").Connect((event) => {
        const data = extractPrefill(event && event.data)
        if (data == null) {
          console.warn("[llama-prefill] prefill event without valid payload")
          return
        }
        const next = { ...prefill.Get() }
        const streams = { ...next[data.sessionID] }
        if (data.done) delete streams[data.id]
        else streams[data.id] = { ...data, at: Date.now() } // re-setting a key keeps first-seen order
        if (Object.keys(streams).length > 0) next[data.sessionID] = streams
        else delete next[data.sessionID]
        prefill.Set(next)
      })

      ctx.AddSlot({
        id: "prefill",
        at: "composer.before",
        render: (_view, props) => {
          tick.Get() // dep-tracked read: Set bumps the version and re-renders, so the interval re-evaluates stale expiry without events.
          // One row per live stream, labelled by cause: the agent loop and a
          // concurrent title/generate prefill on the same model each get a
          // bar instead of the oldest one masking the rest. Primary first
          // (stable sort keeps first-seen order within a cause).
          const live = props.sessionId
            ? Object.values(prefill.Get()[props.sessionId] ?? {})
                .filter((entry) => !entry.done && entry.processed < entry.total && Date.now() - entry.at <= 30_000)
                .toSorted((a, b) => (a.cause === "primary" ? 0 : 1) - (b.cause === "primary" ? 0 : 1))
            : []
          // Stale guard (TUI parity): a cancelled stream never emits `done`, so expire entries instead of showing a phantom forever.
          if (live.length === 0) return null
          const children = []
          for (const state of live) {
            const work = Math.max(0, state.total - state.cache)
            const doneTokens = Math.max(0, state.processed - state.cache)
            const fraction = work > 0 ? Math.min(1, doneTokens / work) : 1
            const rate = state.timeMs && doneTokens > 0 ? (doneTokens * 1000) / state.timeMs : 0
            const parts = [
              `${causeLabel(state.cause)} prefill ${Math.round(fraction * 100)}%`,
              `${fmt(state.processed)}/${fmt(state.total)} tokens`,
            ]
            if (rate > 0) {
              parts.push(`${fmt(Math.round(rate))} tok/s`)
              const remaining = Math.max(0, state.total - state.processed)
              if (remaining > 0) parts.push(etaText(remaining / rate))
            }
            children.push(
              ui.text(parts.join(" · "), { key: `llama-prefill-line-${state.id}`, w: "full" }),
              ui.progressBar({ key: `llama-prefill-bar-${state.id}`, w: "full", value: fraction * 100, max: 100 }),
            )
          }
          return ui.col({ key: "llama-prefill", w: "full", gap: 4 }, children)
        },
      })
    } catch (err) {
      console.error(`[llama-prefill] GUI half init failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Retry visibility: the server half forwards host `retry` decisions for
  // managed providers. One pending retry per session, shown until the
  // backoff elapses or the execution ends. Independent of `prefillProgress`
  // (retries are not prefill), with its own try/catch so a failure here takes
  // nothing else down.
  try {
    /** @type {Record<string, { attempt: number, delayMs: number, error: string, at: number }>} */
    const emptyRetry = {}
    const retry = Store.Memory("retry", emptyRetry)
    const retryTick = Store.Memory("retry-tick", 0)
    const retryTimer = setInterval(() => retryTick.Set(retryTick.Get() + 1), 1000)
    ctx.Disposing.Connect(() => clearInterval(retryTimer))
    Server.OnEvent("rpc.opencode-plugin-llama-cpp.retry").Connect((event) => {
      const data = event && event.data
      if (
        !data ||
        typeof data.sessionID !== "string" ||
        typeof data.attempt !== "number" ||
        typeof data.delayMs !== "number" ||
        typeof data.error !== "string"
      ) {
        console.warn("[llama-retry] retry event without valid payload")
        return
      }
      const next = { ...retry.Get() }
      if (data.retrying === true) {
        next[data.sessionID] = { attempt: data.attempt, delayMs: data.delayMs, error: data.error, at: Date.now() }
      } else {
        delete next[data.sessionID]
      }
      retry.Set(next)
    })
    ctx.AddSlot({
      id: "retry",
      at: "composer.before",
      render: (_view, props) => {
        retryTick.Get() // dep-tracked read: Set bumps the version and re-renders, so the interval re-evaluates the countdown.
        const state = props.sessionId ? retry.Get()[props.sessionId] : undefined
        if (!state) return null
        const remaining = state.at + state.delayMs - Date.now()
        // A zero-delay retry has no countdown to show; keep the line until the
        // next decision or a terminal event clears it instead of vanishing.
        if (state.delayMs > 0 && remaining <= 0) return null
        return ui.text(
          state.delayMs > 0
            ? `retrying in ${Math.ceil(remaining / 1000)}s · attempt ${state.attempt} · ${state.error}`
            : `retrying · attempt ${state.attempt} · ${state.error}`,
          {
            key: "llama-retry-line",
            w: "full",
          },
        )
      },
    })
  } catch (err) {
    console.error(`[llama-retry] GUI half init failed: ${err instanceof Error ? err.message : String(err)}`)
  }
})
