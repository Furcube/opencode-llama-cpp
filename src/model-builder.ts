import type { Model } from "@opencode/schema/model"
import type { Provider } from "@opencode/schema/provider"
import { errorMessage } from "./api/client.ts"
import type { ModelEntry } from "./api/endpoints.ts"
import { MODEL_PROBE_CONCURRENCY } from "./constants.ts"
import { effortVariants, nonReasoningBody } from "./reasoning.ts"
import type { CoreBehavior, ModelResolution } from "./servers/behavior.ts"
import { isEmbeddingModel } from "./servers/flags.ts"
import { isPeerEntry, type ModelStatus } from "./servers/shared.ts"
import type { ModelOverride, PluginConfig } from "./types.ts"
import { mapWithConcurrency } from "./utils/concurrency.ts"
import { coerceServerPositiveInt } from "./utils/numbers.ts"
import { findOverrideForModel } from "./utils/overrides.ts"

/** Host does not decode branded IDs at runtime; cast plain strings at construction (exactly `ID.make()` values). */
type ModelID = Model.ID
type ProviderID = Provider.ID
const asProviderID = (value: string) => value as ProviderID
const asModelID = (value: string) => value as ModelID

export type ModelInfoInput = Model.Info

/** Plugin-side per-model extras (field provenance, load status, output cap); excluded from the inventory hash so source-only changes don't reload. */
export interface ModelExtra {
  status: ModelStatus
  contextSource: string
  toolsSource: string
  inputSource: string
  reasoning: boolean
  reasoningSource: string
  levelsSource: string
  outputCapSource: "override.maxTokens" | "config.maxOutputTokens"
  nameOverride: boolean
  /** Parallel-slot capacity from `/props` `total_slots`, or the router preset `--parallel`; `undefined` when unreported. */
  slots: number | undefined
  slotsSource: string
}

/** Model `created` values are seconds; guard against ms-reporting servers. Malformed `created` degrades to 0. */
function toReleasedMs(created: number): number {
  const normalized = coerceServerPositiveInt(created)
  if (normalized === undefined) return 0
  return normalized > 1e12 ? normalized : normalized * 1000
}

/** Dedupe synchronously, before async resolution (concurrent check/add would race);
 * first *eligible* entry wins — embedding/filter checks run first. */
function selectEntries(entries: readonly ModelEntry[], config: PluginConfig): ModelEntry[] {
  const filter = config.filter.map((entry) => entry.toLowerCase())
  const seen = new Set<string>()
  const deduped: ModelEntry[] = []
  for (const entry of entries) {
    if (isEmbeddingModel(entry)) continue
    if (filter.length > 0 && !filter.some((needle) => entry.id.toLowerCase().includes(needle))) continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    deduped.push(entry)
  }
  return deduped
}

function toModelInfo(
  res: ModelResolution,
  entry: ModelEntry,
  providerID: string,
  behavior: Pick<CoreBehavior, "mode">,
  config: PluginConfig,
  override: ModelOverride | undefined,
): { model: ModelInfoInput; extra: ModelExtra } {
  const outputCap = override?.maxTokens ?? config.maxOutputTokens
  // Body overlays: non-reasoning, non-generic models get thinking-disabled
  // kwargs (llama-swap peers included); `return_progress` is withheld from
  // generic servers and peers (unknown fields can 400 strict APIs).
  const body: Record<string, unknown> = {}
  if (!res.reasoning.value && behavior.mode !== "generic") Object.assign(body, nonReasoningBody())
  if (config.prefillProgress && behavior.mode !== "generic" && !isPeerEntry(entry)) body.return_progress = true
  return {
    model: {
      id: asModelID(entry.id),
      modelID: asModelID(entry.id),
      providerID: asProviderID(providerID),
      name: override?.name ?? entry.id,
      type: "chat",
      capabilities: {
        tools: res.tools.value ?? false,
        input: res.capabilities.value,
        output: ["text"],
      },
      variants: effortVariants(res.reasoningLevels.value),
      ...(Object.keys(body).length > 0 ? { body } : {}),
      limit: {
        context: res.contextSize.value,
        output: Math.max(1, Math.min(outputCap, res.contextSize.value)),
      },
      cost: [],
      status: "active",
      enabled: true,
      time: { released: entry.created !== undefined ? toReleasedMs(entry.created) : 0 },
      compatibility: { reasoningField: "reasoning_content" },
    },
    extra: {
      status: res.status,
      contextSource: res.contextSize.source,
      toolsSource: res.tools.source,
      inputSource: res.capabilities.source,
      reasoning: res.reasoning.value,
      reasoningSource: res.reasoning.source,
      levelsSource: res.reasoningLevels.source,
      outputCapSource: override?.maxTokens !== undefined ? "override.maxTokens" : "config.maxOutputTokens",
      nameOverride: override?.name !== undefined,
      slots: res.slots.value,
      slotsSource: res.slots.source,
    },
  }
}

/** Build model definitions via per-mode resolvers; skip embeddings, apply filter/sortBy. Resolution is bounded-concurrent (not ~N × request timeout). `log` (when given) surfaces models dropped by a resolver failure instead of dropping them silently. */
export async function buildModels(
  providerID: string,
  entries: readonly ModelEntry[],
  behavior: Pick<CoreBehavior, "mode" | "resolveModel">,
  config: PluginConfig,
  overrides: Record<string, ModelOverride>,
  log?: (message: string) => void,
): Promise<{ models: ModelInfoInput[]; extra: Record<string, ModelExtra> }> {
  const deduped = selectEntries(entries, config)
  const resolved = await mapWithConcurrency(
    deduped,
    MODEL_PROBE_CONCURRENCY,
    async (entry): Promise<{ model: ModelInfoInput; extra: ModelExtra } | undefined> => {
      try {
        // One pass per model (provenance + live status); a failing model is skipped, not fatal to the pass.
        const res = await behavior.resolveModel(entry.id)
        const override = findOverrideForModel(overrides, entry.id)
        return toModelInfo(res, entry, providerID, behavior, config, override)
      } catch (err) {
        // Resolvers degrade by design, so a throw here is unexpected — surface it
        // instead of dropping the model silently.
        log?.(`model '${entry.id}' skipped: resolution failed (${errorMessage(err)})`)
        return undefined
      }
    },
  )
  const kept = resolved.filter((r): r is { model: ModelInfoInput; extra: ModelExtra } => r !== undefined)
  // Explicit locale: model sort order must not depend on the host's locale.
  kept.sort((a, b) =>
    config.sortBy === "desc" ? b.model.id.localeCompare(a.model.id, "en") : a.model.id.localeCompare(b.model.id, "en"),
  )
  const extra: Record<string, ModelExtra> = {}
  for (const r of kept) extra[r.model.id] = r.extra
  return { models: kept.map((r) => r.model), extra }
}
