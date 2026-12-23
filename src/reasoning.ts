import type { Model } from "@opencode/schema/model"

// `variants[].settings.reasoningEffort` becomes `reasoning_effort` in the
// request body — the field llama.cpp chat templates consume (pi parity).
/** One effort variant per supported level. */
export function effortVariants(levels: readonly string[]): Model.Variant[] {
  return levels.map((level) => ({
    id: level as Model.VariantID,
    settings: { reasoningEffort: level },
  }))
}

/** Body overlay disabling thinking server-side for non-reasoning models. */
export function nonReasoningBody(): Record<string, unknown> {
  return { chat_template_kwargs: { enable_thinking: false } }
}
