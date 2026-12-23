/** @jsxImportSource @opentui/solid */
import { createSignal } from "solid-js"
import { CliRenderEvents } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { LlamaDiag } from "./rpc.ts"

/** TUI half of `/llama-diag`: renders the RPC report in a dialog (UI-only, model never sees it). */
export default Plugin.define({
  id: "opencode-plugin-llama-cpp.tui",
  setup(context) {
    // Reactive height: resize must re-evaluate fit, not freeze open-time size.
    const [termHeight, setTermHeight] = createSignal(context.renderer.height)
    const onResize = () => setTermHeight(context.renderer.height)
    context.renderer.on(CliRenderEvents.RESIZE, onResize)

    const unsubscribe = context.client.rpc(LlamaDiag).events.on("diag", (event) => {
      // Outer guard: covers only the synchronous work here (malformed-event
      // handling, `dialog.show(...)`/`dialog.set(...)` calls). A throw in
      // the host's `for await` loop would kill the subscription, so later
      // reports would silently never appear. The render callback below is
      // evaluated later by the host, so it has its own guard.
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
            // Deferred render: the host evaluates this callback after the
            // outer guard has returned, so catch and log here.
            console.error(`llama-diag dialog render failed: ${err instanceof Error ? err.message : String(err)}`)
            return <box />
          }
        })
        context.ui.dialog.set({ size: "xlarge", centered: true })
      } catch (err) {
        console.error(`llama-diag dialog failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
    return () => {
      context.renderer.off(CliRenderEvents.RESIZE, onResize)
      unsubscribe()
    }
  },
})
