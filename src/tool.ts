import { Schema } from "effect"
import { errorMessage } from "./api/client.ts"
import { MODEL_PROBE_CONCURRENCY } from "./constants.ts"
import type { SetupContext } from "./host.ts"
import { ensureLoaded, isManaged, type ToolDeps } from "./lifecycle.ts"
import { commonModelFields, formatServerHeader } from "./report.ts"
import type { CoreBehavior } from "./servers/behavior.ts"
import { CancelledError } from "./servers/status.ts"
import { mapWithConcurrency } from "./utils/concurrency.ts"

/** `llama_models` tool: list models and drive their lifecycle; plain-text results. */

/** Transform registration handle (not re-exported at the package root). */
export type ToolRegistration = Awaited<ReturnType<SetupContext["tool"]["transform"]>>

export const TOOL_NAME = "llama_models"

/** Register the tool; returns the transform registration for disposal. */
export async function wireTool(ctx: SetupContext, deps: ToolDeps): Promise<ToolRegistration> {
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
        // Passing signal opts into cooperative stop: interrupt ends the wait, not the full timeout.
        const text = await executeAction(deps, input.action, input.model, context.signal)
        return { output: { text }, content: text }
      },
    })
  })
}

/** A resolved model reference: the provider that serves it and the model id within that provider. */
interface ResolvedTarget {
  providerID: string
  modelID: string
}

/** Dispatch: `list` needs no target; `load`/`unload` resolve a target and its behavior, then delegate. */
async function executeAction(
  deps: ToolDeps,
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
  return action === "load" ? loadModel(deps, target, signal) : unloadModel(target, behavior, signal)
}

/** Load path: map an `ensureLoaded` result (loaded / cancelled / error / skipped) to plain text. */
async function loadModel(deps: ToolDeps, target: ResolvedTarget, signal?: AbortSignal): Promise<string> {
  // Explicit action: always attempt (bypass the automatic-retry cooldown).
  const result = await ensureLoaded(deps, target.providerID, target.modelID, signal, { retry: true })
  if (result.loaded) return `Model ${target.modelID} is loaded on ${target.providerID}.`
  if (result.cancelled) {
    // `started === false`: nothing was started; otherwise the shared load still runs for other waiters.
    if (result.started === false) {
      return `Loading ${target.modelID} was cancelled before it started — nothing is running.`
    }
    return `Loading ${target.modelID} was cancelled — the load continues in the background; use action "list" to check its status.`
  }
  if (result.error) return `Failed to load ${target.modelID}: ${result.error}`
  return `Model ${target.modelID} was not loaded: ${result.skipped}`
}

/** Unload path: map the `unload()` outcome to plain text (`unload()` itself does the status pre-checks and polling). */
async function unloadModel(
  target: ResolvedTarget,
  behavior: Pick<CoreBehavior, "mode" | "supportsUnload" | "unload">,
  signal?: AbortSignal,
): Promise<string> {
  if (!behavior.supportsUnload) {
    return `Server mode '${behavior.mode}' (${target.providerID}) does not support unloading models.`
  }
  try {
    const outcome = await behavior.unload(target.modelID, signal)
    if (outcome.outcome === "unloaded") return `Model ${target.modelID} was unloaded from ${target.providerID}.`
    if (outcome.outcome === "already-unloaded")
      return `Model ${target.modelID} was already unloaded on ${target.providerID}; nothing to do.`
    // Skipped: `reason` carries the non-attemptable status (or peer/unsupported).
    if (outcome.reason === "unmanaged" || outcome.reason === "peer")
      return `Model ${target.modelID} was already unmanaged on ${target.providerID}; nothing to do.`
    if (outcome.reason === "failed")
      return `Model ${target.modelID} is in a failed state on ${target.providerID} and was not unloaded. Use action "load" to retry.`
    if (outcome.reason === "loading")
      // "loading" collapses starting/stopping — don't assume which transition is in flight.
      return `Model ${target.modelID} is still transitioning (loading or unloading) on ${target.providerID}; it was not unloaded. Wait for the transition to finish, then retry.`
    if (outcome.reason === "unsupported")
      return `Server mode '${behavior.mode}' (${target.providerID}) does not support unloading models.`
    return `Model ${target.modelID} is ${outcome.reason ?? "unknown"} on ${target.providerID} and was not unloaded.`
  } catch (err) {
    if (err instanceof CancelledError) {
      // A user-initiated cancel is not a failure.
      return `Unloading ${target.modelID} was cancelled.`
    }
    return `Failed to unload ${target.modelID}: ${errorMessage(err)}`
  }
}

async function listModels(deps: ToolDeps, signal?: AbortSignal): Promise<string> {
  const states = deps.manager.state()
  if (states.length === 0) return "No llama.cpp servers are configured."
  const lines: string[] = []
  for (const state of states) {
    if (signal?.aborted) {
      lines.push("(cancelled)")
      break
    }
    lines.push(formatServerHeader(state, [`mode: ${state.mode}`, `health: ${state.health}`]))
    const behavior = deps.manager.behaviorFor(state.providerID)
    // Snapshot: poll() can replace state.models mid-probe, shifting indices vs statuses.
    const models = state.models
    // Bounded-concurrency live probes (skip unhealthy servers; abort stops further probes);
    // `probed` is index-aligned with `models`.
    const probed: (string | undefined)[] =
      state.health === "ok" && behavior
        ? await mapWithConcurrency(models, MODEL_PROBE_CONCURRENCY, async (def) => {
            if (signal?.aborted) return undefined
            try {
              return await behavior.status(def.id, { signal })
            } catch {
              return "unknown"
            }
          })
        : []
    models.forEach((def, index) => {
      const status = state.health === "ok" ? (probed[index] ?? "unknown") : "unknown"
      const common = commonModelFields(def)
      lines.push(
        `  ${common.id} — status: ${status}, context: ${common.context}, ` +
          `tools: ${common.tools ? "yes" : "no"}, input: ${common.input}`,
      )
    })
    if (models.length === 0) lines.push("  (no models discovered)")
  }
  return lines.join("\n")
}

/** Resolve `"provider-id/model-id"` or a bare id (first server wins). Split at the first `/`: provider IDs never contain one, so model IDs may (HF-style). */
function resolveTarget(deps: ToolDeps, ref: string): ResolvedTarget | undefined {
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
