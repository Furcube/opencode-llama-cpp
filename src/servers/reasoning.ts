import type { LlamaApiClient } from "../api/client.ts"
import type { ModelEntry } from "../api/endpoints.ts"
import { THINKING_LEVELS } from "../constants.ts"
import { asBool } from "../utils/numbers.ts"
import type { ServerMode } from "./detect.ts"
import { capabilityFlags } from "./flags.ts"
import {
  findEntry,
  propsThenList,
  usesProps,
  withOverrideDefault,
  type DetectionContext,
  type Sourced,
} from "./shared.ts"

/** Sanitize reported levels: non-empty strings, deduped in first-seen order; fall back to THINKING_LEVELS if none survive. */
function reasoningLevelsFrom(raw: unknown, source: string): Sourced<string[]> {
  const seen = new Set<string>()
  const levels: string[] = []
  if (Array.isArray(raw)) {
    for (const level of raw) {
      if (typeof level === "string" && level.length > 0 && !seen.has(level)) {
        seen.add(level)
        levels.push(level)
      }
    }
  }
  return levels.length > 0
    ? { value: levels, source }
    : { value: [...THINKING_LEVELS], source: "THINKING_LEVELS fallback" }
}

interface ReasoningDetectionStrategy {
  detect: (client: LlamaApiClient, modelId: string) => Promise<Sourced<boolean> | undefined>
}

/** List-stage boolean detection: fetch the models list, extract one flag, report its provenance. */
async function detectBooleanFromList(
  client: LlamaApiClient,
  modelId: string,
  extract: (entry: ModelEntry | undefined) => unknown,
  source: string,
): Promise<Sourced<boolean> | undefined> {
  const detected = asBool(extract(findEntry(await client.models(), modelId)))
  return detected === undefined ? undefined : { value: detected, source }
}

async function detectSwapReasoning(client: LlamaApiClient, modelId: string): Promise<Sourced<boolean> | undefined> {
  return detectBooleanFromList(
    client,
    modelId,
    (entry) => entry?.meta?.llamaswap?.supports_reasoning,
    "meta.llamaswap.supports_reasoning",
  )
}

async function detectFlagReasoning(client: LlamaApiClient, modelId: string): Promise<Sourced<boolean> | undefined> {
  return detectBooleanFromList(client, modelId, (entry) => capabilityFlags(entry)?.reasoning, "capabilities.reasoning")
}

const flagReasoningStrategy: ReasoningDetectionStrategy = { detect: detectFlagReasoning }

const reasoningDetectionStrategies: Record<ServerMode, ReasoningDetectionStrategy> = {
  "llama-swap": { detect: detectSwapReasoning },
  // All non-swap modes share the capabilities-flag probe.
  generic: flagReasoningStrategy,
  single: flagReasoningStrategy,
  legacy: flagReasoningStrategy,
  router: flagReasoningStrategy,
}

const llamaCppFamilyReasoningFallback: Sourced<boolean> = { value: true, source: "llama.cpp-family default" }

const reasoningFallbacks: Record<ServerMode, Sourced<boolean>> = {
  generic: { value: false, source: "generic default" },
  single: llamaCppFamilyReasoningFallback,
  legacy: llamaCppFamilyReasoningFallback,
  router: llamaCppFamilyReasoningFallback,
  "llama-swap": llamaCppFamilyReasoningFallback,
}

/** Detected reasoning support with provenance, or undefined when no source reported it. */
async function detectReasoning(ctx: DetectionContext, modelId: string): Promise<Sourced<boolean> | undefined> {
  try {
    return await reasoningDetectionStrategies[ctx.mode].detect(ctx.client, modelId)
  } catch {
    return undefined
  }
}

/** Whether the model reasons: detection → override (default) → true for the llama.cpp family, false for generic. */
export async function supportsReasoning(ctx: DetectionContext, modelId: string): Promise<boolean> {
  return (await supportsReasoningSourced(ctx, modelId)).value
}

export async function supportsReasoningSourced(ctx: DetectionContext, modelId: string): Promise<Sourced<boolean>> {
  return withOverrideDefault(
    () => detectReasoning(ctx, modelId),
    () => {
      const override = ctx.overrideOf(modelId)?.reasoning
      return override !== undefined ? { value: override, source: "override.reasoning" } : undefined
    },
    reasoningFallbacks[ctx.mode],
  )
}

interface ReasoningLevelsStrategy {
  /** The models-list stage; the `/props` stage is shared by all props-family modes (see `usesProps`). */
  list: (model: ModelEntry | undefined) => Sourced<string[]>
}

const flagsReasoningLevelsList = (model: ModelEntry | undefined): Sourced<string[]> =>
  reasoningLevelsFrom(capabilityFlags(model)?.reasoning_efforts, "capabilities.reasoning_efforts")

const flagsReasoningLevelsStrategy: ReasoningLevelsStrategy = { list: flagsReasoningLevelsList }

const reasoningLevelsStrategies: Record<ServerMode, ReasoningLevelsStrategy> = {
  // Most modes use the capabilities-flag list stage; llama-swap uses its metadata.
  single: flagsReasoningLevelsStrategy,
  legacy: flagsReasoningLevelsStrategy,
  router: flagsReasoningLevelsStrategy,
  generic: flagsReasoningLevelsStrategy,
  "llama-swap": {
    list: (model) =>
      reasoningLevelsFrom(model?.meta?.llamaswap?.reasoning_effort_levels, "meta.llamaswap.reasoning_effort_levels"),
  },
}

export async function reasoningLevels(ctx: DetectionContext, modelId: string): Promise<string[]> {
  return (await reasoningLevelsSourced(ctx, modelId)).value
}

export async function reasoningLevelsSourced(
  ctx: DetectionContext,
  modelId: string,
  reasoning?: Sourced<boolean>,
): Promise<Sourced<string[]>> {
  const resolved = reasoning ?? (await supportsReasoningSourced(ctx, modelId)) // non-reasoning → no levels
  if (!resolved.value) return { value: [], source: `not reasoning (${resolved.source})` }
  const strategy = reasoningLevelsStrategies[ctx.mode]
  // `propsThenList` swallows stage errors; the fallback below (and `reasoningLevelsFrom`'s) covers malformed/empty levels.
  return (
    (await propsThenList(ctx.client, modelId, {
      props: usesProps(ctx.mode)
        ? (props) => {
            const caps = props.chat_template_caps
            const effortSupport = asBool(caps?.supports_reasoning_effort)
            if (effortSupport === false) {
              return { value: [], source: "chat_template_caps.supports_reasoning_effort" }
            }
            if (effortSupport === true && caps?.reasoning_effort_levels !== undefined) {
              return reasoningLevelsFrom(caps.reasoning_effort_levels, "chat_template_caps.reasoning_effort_levels")
            }
            return undefined
          }
        : undefined,
      list: (model) => strategy.list(model),
    })) ?? { value: [...THINKING_LEVELS], source: "THINKING_LEVELS fallback" }
  )
}
