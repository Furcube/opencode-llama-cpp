// GUI half of `/llama-diag`: RPC report shown in a dialog (UI-only).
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

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  console.log("[llama-diag] GUI half loaded")

  // `OnEvent` takes a prefix: `rpc.opencode-plugin-llama-cpp.diag` matches the real
  // `...diag.diag` type — do not "fix" it to the full type.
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
})
