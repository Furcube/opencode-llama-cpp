import { Plugin } from "@opencode/plugin"
import { parseConfig } from "./config.ts"
import { wireCommands, type CommandRegistration } from "./commands.ts"
import { DiscoveryManager, applyState } from "./discovery.ts"
import { wireLifecycle, type EnsureLoadedResult, type LifecycleDeps } from "./lifecycle.ts"
import { wireTool, type ToolRegistration } from "./tool.ts"
import { wireSlots } from "./slots.ts"
import { teardownAll } from "./utils/teardown.ts"

const PREFIX = "[opencode-llama-cpp]"

/** Provider transform registration handle. */
type ProviderRegistration = Awaited<ReturnType<Plugin.Context["provider"]["transform"]>>

/** Shared plugin logger: prefix every warning with the plugin tag. */
const warn = (message: string) => console.warn(`${PREFIX} ${message}`)

/** Log a teardown step failure (shared teardown logs, never surfaces). */
const logTeardownFailure = (reason: unknown) => console.warn(`${PREFIX} cleanup step failed: ${String(reason)}`)

/** Tear down every registration that was wired, running the steps concurrently. */
async function teardownRegistrations(registrations: {
  cleanupLifecycle: (() => Promise<void>) | undefined
  cleanupSlots: (() => Promise<void>) | undefined
  providerRegistration: ProviderRegistration | undefined
  toolRegistration: ToolRegistration | undefined
  commandRegistration: CommandRegistration | undefined
}): Promise<void> {
  await teardownAll(
    [
      () => registrations.cleanupLifecycle?.() ?? Promise.resolve(),
      () => registrations.cleanupSlots?.() ?? Promise.resolve(),
      () => registrations.providerRegistration?.dispose() ?? Promise.resolve(),
      () => registrations.toolRegistration?.dispose() ?? Promise.resolve(),
      () => registrations.commandRegistration?.dispose() ?? Promise.resolve(),
    ],
    logTeardownFailure,
  )
}

/** llama.cpp for OpenCode: discover models, register one provider per server, poll, auto-load, expose `llama_models`, register the `llama-refresh`/`llama-diag` commands, and (when enabled) subagent slot guidance. */
export default Plugin.define({
  id: "opencode-plugin-llama-cpp",
  async setup(ctx) {
    const { config, errors, warnings } = parseConfig(ctx.options)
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

    // First pass before registering (transform editor is synchronous).
    // Deliberate: blocks setup for a complete inventory, not an empty one.
    await manager.discoverAll()

    // Hoisted so mid-wiring failure can tear down what succeeded — never half-active.
    let providerRegistration: ProviderRegistration | undefined
    let cleanupLifecycle: (() => Promise<void>) | undefined
    let cleanupSlots: (() => Promise<void>) | undefined
    let toolRegistration: ToolRegistration | undefined
    let commandRegistration: CommandRegistration | undefined
    try {
      providerRegistration = await ctx.provider.transform((editor) => {
        for (const state of manager.state()) applyState(editor, state)
      })
      const deps: LifecycleDeps = {
        manager,
        autoloadOnSelect: config.autoloadOnSelect,
        autoloadOnMessage: config.autoloadOnMessage,
        log: warn,
        inflight: new Map<string, Promise<EnsureLoadedResult>>(),
        loadFailures: new Map<string, { at: number; error: string }>(),
      }
      const cleanup = await wireLifecycle(ctx, deps)
      cleanupLifecycle = cleanup
      if (config.subagentSlotGuidance) {
        cleanupSlots = await wireSlots(ctx, manager, warn)
      }
      toolRegistration = await wireTool(ctx, deps)
      commandRegistration = await wireCommands(ctx, deps)

      manager.start(config.pollIntervalMs)

      return async () => {
        manager.stop()
        await teardownRegistrations({
          cleanupLifecycle: cleanup,
          cleanupSlots,
          providerRegistration,
          toolRegistration,
          commandRegistration,
        })
      }
    } catch (err) {
      // Wiring failed partway: tear down everything registered, then surface the error.
      manager.stop()
      await teardownRegistrations({
        cleanupLifecycle,
        cleanupSlots,
        providerRegistration,
        toolRegistration,
        commandRegistration,
      })
      throw err
    }
  },
})
