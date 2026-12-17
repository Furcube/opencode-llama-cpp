import { Schema } from "effect"
import type { Plugin } from "@opencode/plugin"
import type { LifecycleDeps } from "./lifecycle"
import { ensureLoaded, isManaged } from "./lifecycle"
import { CancelledError } from "./servers/behavior"

/**
 * The `llama_models` tool: lets the agent list discovered models and drive
 * their lifecycle (load/unload). Replaces pi-llama-cpp's interactive
 * `/models` menu for agent-driven use; results are plain text so any model
 * can read them.
 */

type SetupContext = Plugin.Context

/** Transform registration handle (not re-exported at the package root). */
export type ToolRegistration = Awaited<ReturnType<SetupContext["tool"]["transform"]>>

export const TOOL_NAME = "llama_models"

/** Max concurrent live-status probes per `list` call (kinder to busy servers). */
const STATUS_PROBE_CONCURRENCY = 8

/** Register the tool; returns the transform registration for disposal. */
export async function wireTool(ctx: SetupContext, deps: LifecycleDeps): Promise<ToolRegistration> {
  return ctx.tool.transform((tools) => {
    tools.add({
      name: TOOL_NAME,
      description:
        "List models on connected llama.cpp servers and manage their lifecycle. " +
        'Actions: "list" (all models with live load status), "load" and "unload" (require a model ' +
        'reference like "provider-id/model-id" or a bare model id — a bare id must not contain "/"; ' +
        'use the full provider-qualified form for model ids that do). Use "list" first to discover ' +
        "references. Loading a model can take tens of seconds.",
      input: Schema.Struct({
        action: Schema.Literals(["list", "load", "unload"]),
        model: Schema.optional(Schema.String).annotate({
          description: 'Model reference for "load"/"unload": "provider-id/model-id" or a bare model id.',
        }),
      }),
      output: Schema.Struct({ text: Schema.String }),
      execute: async (input, context) => {
        // Reading context.signal opts into cooperative stop: a user interrupt
        // aborts the signal and a long load stops waiting instead of running
        // out the full timeout.
        const text = await executeAction(deps, input.action, input.model, context.signal)
        return { output: { text }, content: text }
      },
    })
  })
}

async function executeAction(
  deps: LifecycleDeps,
  action: "list" | "load" | "unload",
  model: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (action === "list") return listModels(deps, signal)
  if (!model || model.trim().length === 0) {
    return `The "${action}" action requires a model reference. Use action "list" to see available models.`
  }
  const target = resolveTarget(deps, model.trim())
  if (!target) {
    return `Model '${model}' was not found on any connected llama.cpp server. Use action "list" to see available models.`
  }
  const behavior = deps.manager.behaviorFor(target.providerID)
  if (!behavior) return `Provider ${target.providerID} is not managed by the plugin.`

  if (action === "load") {
    // Explicit action: always attempt (bypass the automatic-retry cooldown).
    const result = await ensureLoaded(deps, target.providerID, target.modelID, signal, { retry: true })
    if (result.loaded) return `Model ${target.modelID} is loaded on ${target.providerID}.`
    if (result.cancelled) {
      // M4: distinguish the two cancel cases — an already-aborted signal
      // started NOTHING, while a mid-wait abort leaves the shared load
      // running for all other waiters.
      if (result.started === false) {
        return `Loading ${target.modelID} was cancelled before it started — nothing is running.`
      }
      return `Loading ${target.modelID} was cancelled — the load continues in the background; use action "list" to check its status.`
    }
    if (result.error) return `Failed to load ${target.modelID}: ${result.error}`
    return `Model ${target.modelID} was not loaded: ${result.skipped}`
  }

  // unload
  if (!behavior.supportsUnload) {
    return `Server mode '${behavior.mode}' (${target.providerID}) does not support unloading models.`
  }
  // Report honestly what happened: unload short-circuits for models it did
  // not touch, so check the state first instead of claiming success.
  let current: string
  try {
    current = await behavior.status(target.modelID)
  } catch {
    current = "unknown"
  }
  if (current === "unloaded" || current === "unmanaged") {
    return `Model ${target.modelID} was already ${current === "unmanaged" ? "unmanaged" : "unloaded"} on ${target.providerID}; nothing to do.`
  }
  if (current === "failed") {
    return `Model ${target.modelID} is in a failed state on ${target.providerID} and was not unloaded. Use action "load" to retry.`
  }
  if (current === "loading") {
    // The status collapses "starting" and "stopping" into "loading"; the
    // message must not assume which transition is in flight.
    return `Model ${target.modelID} is still transitioning (loading or unloading) on ${target.providerID}; it was not unloaded. Wait for the transition to finish, then retry.`
  }
  try {
    await behavior.unload(target.modelID, signal)
    return `Model ${target.modelID} was unloaded from ${target.providerID}.`
  } catch (err) {
    if (err instanceof CancelledError) {
      // A user-initiated cancel is not a failure (M4).
      return `Unloading ${target.modelID} was cancelled.`
    }
    return `Failed to unload ${target.modelID}: ${err instanceof Error ? err.message : String(err)}`
  }
}

async function listModels(deps: LifecycleDeps, signal?: AbortSignal): Promise<string> {
  const states = deps.manager.state()
  if (states.length === 0) return "No llama.cpp servers are configured."
  const lines: string[] = []
  for (const state of states) {
    if (signal?.aborted) {
      lines.push("(cancelled)")
      break
    }
    lines.push(`${state.providerID} (${state.server.url}) — mode: ${state.mode}, health: ${state.health}`)
    const behavior = deps.manager.behaviorFor(state.providerID)
    // Snapshot the inventory: poll() can replace state.models mid-probe, and
    // re-reading it for display would shift indices against the statuses (D2).
    const models = state.models
    // Status probes run with a bounded concurrency: one live /props probe per
    // model, but never more than STATUS_PROBE_CONCURRENCY in flight. Servers
    // that are not healthy skip probing (probes would only burn timeouts);
    // an aborted call signal stops further probes.
    const statuses: (string | undefined)[] = Array.from({ length: models.length })
    if (state.health === "ok" && behavior) {
      let nextIndex = 0
      await Promise.all(
        Array.from({ length: Math.min(STATUS_PROBE_CONCURRENCY, models.length) }, async () => {
          for (;;) {
            if (signal?.aborted) return
            const index = nextIndex++
            const def = models[index]
            if (!def) return
            try {
              statuses[index] = await behavior.status(def.id)
            } catch {
              // Keep "unknown" for this model.
              statuses[index] = "unknown"
            }
          }
        }),
      )
    }
    models.forEach((def, index) => {
      const status = state.health === "ok" ? (statuses[index] ?? "unknown") : "unknown"
      lines.push(
        `  ${def.id} — status: ${status}, context: ${def.limit.context}, ` +
          `tools: ${def.capabilities.tools ? "yes" : "no"}, input: ${def.capabilities.input.join("+")}`,
      )
    })
    if (models.length === 0) lines.push("  (no models discovered)")
  }
  return lines.join("\n")
}

/**
 * Resolve a model reference to its owning provider. Accepts
 * "provider-id/model-id" or a bare model id matched across servers. The
 * split is at the FIRST slash: provider IDs never contain "/" (slugify), so
 * it is the unambiguous provider boundary — this addresses model ids that
 * contain "/" (HF-style "org/model", llama-swap keys). A bare id that exists
 * on two servers resolves to the first in config order.
 */
function resolveTarget(deps: LifecycleDeps, ref: string): { providerID: string; modelID: string } | undefined {
  const states = deps.manager.state()
  const slash = ref.indexOf("/")
  if (slash > 0) {
    const providerID = ref.slice(0, slash)
    const modelID = ref.slice(slash + 1)
    if (!isManaged(deps, providerID)) return undefined
    const state = deps.manager.stateFor(providerID)
    if (state?.models.some((model) => model.id === modelID)) return { providerID, modelID }
    return undefined
  }
  for (const state of states) {
    if (state.models.some((model) => model.id === ref)) return { providerID: state.providerID, modelID: ref }
  }
  return undefined
}
