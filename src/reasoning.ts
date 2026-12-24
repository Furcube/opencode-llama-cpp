import type { Model } from "@opencode/schema/model"

// `reasoningEffort` is sent as `reasoning_effort`, the field chat templates consume.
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
