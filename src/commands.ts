import { LlamaDiag } from "../rpc.ts"
import { errorMessage } from "./api/client.ts"
import { buildDiagnosticsReport } from "./diagnostics.ts"
import type { LifecycleDeps, SetupContext } from "./lifecycle.ts"
import { teardownAll } from "./utils/teardown.ts"

/**
 * `llama-refresh`: full discovery pass (reload only on change).
 * `llama-diag`: poll first, then emit a provenance report over RPC — never into model context.
 */

/** Disposes both the command transform and the diagnostics RPC registration. */
export interface CommandRegistration {
  dispose(): Promise<void>
}

/** Register the commands; returns a handle disposing both registrations. */
export async function wireCommands(ctx: SetupContext, deps: LifecycleDeps): Promise<CommandRegistration> {
  const rpc = await ctx.rpc.register(LlamaDiag, {})
  deps.log("llama-diag RPC registered")
  let transform: Awaited<ReturnType<SetupContext["command"]["transform"]>>
  try {
    transform = await ctx.command.transform((editor) => {
      editor.add({
        name: "llama-refresh",
        description: "Re-probe llama.cpp servers and refresh the model inventory",
        execute: async () => {
          await deps.manager.poll()
        },
      })
      editor.add({
        name: "llama-diag",
        description: "Show llama.cpp server status and per-model detection provenance",
        execute: async () => {
          // Poll first (waits out an in-flight pass); diag never probes itself.
          await deps.manager.poll()
          const text = buildDiagnosticsReport(deps.manager)
          deps.log(`llama-diag: emitting ${text.length} bytes of diagnostics`)
          try {
            await rpc.events.emit("diag", { text, at: Date.now() }).then(
              () => deps.log("llama-diag: diagnostics emitted"),
              (err: unknown) => deps.log(`diagnostics emit failed: ${errorMessage(err)}`),
            )
          } catch (err) {
            // Synchronous throw from `emit` (before any promise exists): log like a rejection.
            deps.log(`diagnostics emit failed: ${errorMessage(err)}`)
          }
        },
      })
    })
  } catch (err) {
    await rpc.dispose().catch(() => {})
    throw err
  }
  return {
    // No error sink: disposal failures are swallowed (teardown is best-effort).
    dispose: async () => teardownAll([() => transform.dispose(), () => rpc.dispose()]),
  }
}
