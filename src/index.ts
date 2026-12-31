import { Plugin } from "@opencode/plugin"
import { parsePluginOptions } from "./config.ts"
import { wireCommands, type CommandRegistration } from "./commands.ts"
import { DiscoveryManager, applyState } from "./discovery.ts"
import type { SetupContext } from "./host.ts"
import { LoadCoordinator, wireLifecycle, type PluginDeps } from "./lifecycle.ts"
import type { PluginOptionsInput } from "./types.ts"
import { wireTool, type ToolRegistration } from "./tool.ts"
import { wireSlots } from "./slots.ts"
import { wirePrefill } from "./prefill.ts"
import { wireRetry } from "./retry.ts"
import { teardownAll } from "./utils/teardown.ts"

const PREFIX = "[opencode-llama-cpp]"

/** Provider transform registration handle. */
type ProviderRegistration = Awaited<ReturnType<SetupContext["provider"]["transform"]>>

/** Shared plugin logger: prefix every warning with the plugin tag. */
const warn = (message: string) => console.warn(`${PREFIX} ${message}`)

/** Log a teardown step failure (shared teardown logs, never surfaces). */
const logTeardownFailure = (reason: unknown) => console.warn(`${PREFIX} cleanup step failed: ${String(reason)}`)

/** Tear down every registration that was wired, running the steps concurrently. */
async function teardownRegistrations(registrations: {
  cleanupLifecycle: (() => Promise<void>) | undefined
  cleanupSlots: (() => Promise<void>) | undefined
  cleanupPrefill: (() => Promise<void>) | undefined
  cleanupRetry: (() => Promise<void>) | undefined
  providerRegistration: ProviderRegistration | undefined
  toolRegistration: ToolRegistration | undefined
  commandRegistration: CommandRegistration | undefined
}): Promise<void> {
  await teardownAll(
    [
      () => registrations.cleanupLifecycle?.() ?? Promise.resolve(),
      () => registrations.cleanupSlots?.() ?? Promise.resolve(),
      () => registrations.cleanupPrefill?.() ?? Promise.resolve(),
      () => registrations.cleanupRetry?.() ?? Promise.resolve(),
      () => registrations.providerRegistration?.dispose() ?? Promise.resolve(),
      () => registrations.toolRegistration?.dispose() ?? Promise.resolve(),
      () => registrations.commandRegistration?.dispose() ?? Promise.resolve(),
    ],
    logTeardownFailure,
  )
}

/** llama.cpp for OpenCode: discover models, register one provider per server, poll, auto-load, expose `llama_models`, register the `llama-refresh`/`llama-diag` commands, and (when enabled) subagent slot guidance and prefill progress. */
export default Plugin.define({
  id: "opencode-plugin-llama-cpp",
  async setup(ctx) {
    // Host options are untyped; cast at this boundary only — `parseConfig`
    // validates untrusted input at runtime.
    const { config, errors, warnings } = parsePluginOptions(ctx.options as PluginOptionsInput)
    for (const warning of warnings) warn(warning)
    if (errors.length > 0) {
      console.error(`${PREFIX} invalid configuration, staying inactive: ${errors.join("; ")}`)
      return
    }
    if (config.servers.length === 0) {
      console.warn(`${PREFIX} no servers configured, staying inactive`)
      return
    }

    const manager = new DiscoveryManager(config.servers, config, {
      log: warn,
      // poll() keeps a rejected reload pending for the next pass (see poll()).
      onChange: () => ctx.provider.reload(),
    })

    // Mutable registrations, updated per wiring step, so a mid-wiring
    // failure tears down exactly what succeeded — never half-active.
    const registrations: Parameters<typeof teardownRegistrations>[0] = {
      cleanupLifecycle: undefined,
      cleanupSlots: undefined,
      cleanupPrefill: undefined,
      cleanupRetry: undefined,
      providerRegistration: undefined,
      toolRegistration: undefined,
      commandRegistration: undefined,
    }
    try {
      // Register discovery-independent wiring first: commands/RPC must not
      // wait on a dead server's request timeout.
      const deps: PluginDeps = {
        manager,
        autoloadOnSelect: config.autoloadOnSelect,
        autoloadOnMessage: config.autoloadOnMessage,
        log: warn,
        coordinator: new LoadCoordinator(manager),
      }
      registrations.cleanupLifecycle = await wireLifecycle(ctx, deps)
      if (config.subagentSlotGuidance) {
        // Capacity adapter over discovery extras: missing provider/model or
        // unreported slots (`undefined`) stay unannotated (fail-closed).
        registrations.cleanupSlots = await wireSlots(
          ctx,
          {
            capacityFor: (providerID, modelID) => manager.stateFor(providerID)?.extra[modelID]?.slots,
          },
          warn,
        )
      }
      if (config.prefillProgress) {
        registrations.cleanupPrefill = await wirePrefill(ctx, {
          manager,
          significantTokens: config.prefillSignificantTokens,
          log: warn,
        })
      }
      registrations.cleanupRetry = await wireRetry(ctx, { manager, log: warn })
      registrations.toolRegistration = await wireTool(ctx, deps)
      registrations.commandRegistration = await wireCommands(ctx, deps)

      // Provider transform registers empty; first passes propagate via
      // `onChange` as they settle, so setup never waits on a dead server.
      registrations.providerRegistration = await ctx.provider.transform((editor) => {
        for (const state of manager.state()) applyState(editor, state)
      })

      manager.start(config.pollIntervalMs)

      return async () => {
        manager.stop()
        await teardownRegistrations(registrations)
      }
    } catch (err) {
      // Wiring failed partway: tear down everything registered, then surface the error.
      manager.stop()
      await teardownRegistrations(registrations)
      throw err
    }
  },
})
