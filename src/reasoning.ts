import type { Model } from "@opencode/schema/model"

/**
 * Reasoning presentation for discovered models.
 *
 * OpenCode renders a model's `variants` as its reasoning controls; a variant's
 * `settings.reasoningEffort` flows through as a native request option and the
 * OpenAI Chat route sends it as `reasoning_effort` in the body — the same
 * field llama.cpp's chat templates consume (pi-llama-cpp parity).
 */

/** Build one effort variant per supported level (e.g. "low", "high"). */
export function effortVariants(levels: readonly string[]): Model.Variant[] {
  return levels.map((level) => ({
    id: level as Model.VariantID,
    settings: { reasoningEffort: level },
  }))
}

/**
 * Body overlay for models that do not reason: llama.cpp chat template kwargs
 * disable thinking server-side. Merged into every request for the model.
 */
export function nonReasoningBody(): Record<string, unknown> {
  return { chat_template_kwargs: { enable_thinking: false } }
}
