import { Plugin } from "@opencode/plugin"
import { parseConfig } from "./config"
import { DiscoveryManager, applyState } from "./discovery"
import { wireLifecycle, type EnsureLoadedResult, type LifecycleDeps } from "./lifecycle"
import { wireTool } from "./tool"

const PREFIX = "[opencode-llama-cpp]"

/**
 * Best-effort teardown: every step runs; rejections are logged, never
 * surfaced — a failed cleanup must not abort teardown or become an unhandled
 * rejection (D3). Shared by the normal cleanup and the wiring-failure
 * rollback so the two cannot drift.
 */
async function teardownAll(steps: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(steps)
  for (const result of results) {
    if (result.status === "rejected") {
      console.warn(`${PREFIX} cleanup step failed: ${String(result.reason)}`)
    }
  }
}

/**
 * opencode-plugin-llama-cpp — llama.cpp integration for OpenCode.
 *
 * Discovers models on configured llama.cpp-family servers, registers one
 * OpenAI-compatible provider per server, keeps the inventory current by
 * polling, auto-loads models on selection and before requests, and exposes
 * the `llama_models` tool for agent-driven lifecycle management.
 */
export default Plugin.define({
  id: "opencode-plugin-llama-cpp",
  async setup(ctx) {
    const { config, errors, warnings } = parseConfig(ctx.options)
    for (const warning of warnings) console.warn(`${PREFIX} ${warning}`)
    if (errors.length > 0) {
      console.error(`${PREFIX} invalid configuration, staying inactive: ${errors.join("; ")}`)
      return
    }
    if (config.servers.length === 0) {
      console.warn(`${PREFIX} no servers configured, staying inactive`)
      return
    }

    const manager = new DiscoveryManager(config.servers, config, {
      log: (message) => console.warn(`${PREFIX} ${message}`),
      onChange: () => {
        // A rejecting reload must not become an unhandled rejection; the next
        // poll pass re-reports any outstanding change.
        ctx.provider.reload().catch((err: unknown) => {
          console.warn(`${PREFIX} provider reload failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
    })

    // The transform editor is synchronous, so the first discovery pass runs
    // before the transform is registered (per the plugin API README). This
    // blocks setup against hanging endpoints: per-model resolution runs
    // concurrently (bounded pool), so the worst case scales with server
    // count and model count / pool size — not model count. Connection-
    // refused fails fast. Deliberate: the host activates with a complete
    // inventory instead of an empty one that fills in later.
    await manager.discoverAll()

    const providerRegistration = await ctx.provider.transform((editor) => {
      for (const state of manager.state()) applyState(editor, state)
    })

    // Hoisted so a mid-wiring failure can tear down what already succeeded
    // (H1): a failed setup must never stay half-active.
    let cleanupLifecycle: (() => Promise<void>) | undefined
    try {
      const deps: LifecycleDeps = {
        manager,
        config,
        log: (message) => console.warn(`${PREFIX} ${message}`),
        inflight: new Map<string, Promise<EnsureLoadedResult>>(),
        loadFailures: new Map<string, { at: number; error: string }>(),
      }
      const cleanup = await wireLifecycle(ctx, deps)
      cleanupLifecycle = cleanup
      const toolRegistration = await wireTool(ctx, deps)

      manager.start(config.pollIntervalMs)

      return async () => {
        manager.stop()
        await teardownAll([cleanup(), providerRegistration.dispose(), toolRegistration.dispose()])
      }
    } catch (err) {
      // Wiring failed partway through: tear down everything that was
      // registered (lifecycle wiring, provider transform) so nothing leaks,
      // then surface the error.
      manager.stop()
      await teardownAll([cleanupLifecycle?.() ?? Promise.resolve(), providerRegistration.dispose()])
      throw err
    }
  },
})
