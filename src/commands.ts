import { LlamaDiag } from "../rpc.ts"
import { errorMessage } from "./api/client.ts"
import { buildDiagnosticsReport } from "./diagnostics.ts"
import type { SetupContext } from "./host.ts"
import type { CommandDeps } from "./lifecycle.ts"
import { teardownAll } from "./utils/teardown.ts"
import { disposeQuietly } from "./utils/wiring.ts"

/**
 * `llama-refresh`: full discovery pass (reload only on change).
 * `llama-diag`: report the current discovery state as-is, without polling — never into model context.
 */

/** Disposes both the command transform and the diagnostics RPC registration. */
export interface CommandRegistration {
  dispose(): Promise<void>
}

/** Register the commands; returns a handle disposing both registrations. */
export async function wireCommands(ctx: SetupContext, deps: CommandDeps): Promise<CommandRegistration> {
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
          // Report current state as-is: no refresh, no waiting (use /llama-refresh first for fresh data).
          const text = buildDiagnosticsReport(deps.manager.state())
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
    await disposeQuietly(rpc)
    throw err
  }
  return {
    // No error sink: disposal failures are swallowed (teardown is best-effort).
    dispose: async () => teardownAll([() => transform.dispose(), () => rpc.dispose()]),
  }
}
