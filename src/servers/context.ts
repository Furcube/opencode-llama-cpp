import type { LlamaApiClient } from "../api/client.ts"
import type { ModelEntry } from "../api/endpoints.ts"
import { coerceServerPositiveInt } from "../utils/numbers.ts"
import type { ServerMode } from "./detect.ts"
import {
  findEntry,
  parseArgNumber,
  withOverrideDefault,
  type BehaviorContextWithStatus,
  type ModelStatus,
  type Sourced,
} from "./shared.ts"

/** Coerced context field from a models-list entry (malformed → `undefined`, fall through). Shared by single/legacy/generic/swap chains. */
async function fieldContextSourced(
  client: LlamaApiClient,
  modelId: string,
  pick: (model: ModelEntry) => unknown,
  source: string,
): Promise<Sourced<number> | undefined> {
  try {
    const models = await client.models()
    const model = findEntry(models, modelId)
    const value = model ? coerceServerPositiveInt(pick(model)) : undefined
    return value === undefined ? undefined : { value, source }
  } catch {
    return undefined // degrade: field-then-props callers still run their `/props` fallback
  }
}

/** Runtime context from `/props`: `n_ctx`, then `default_generation_settings.n_ctx`. */
async function propsContextOrNull(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  try {
    const props = await client.propsForModel(modelId)
    const nCtx = coerceServerPositiveInt(props.n_ctx)
    if (nCtx !== undefined) return { value: nCtx, source: "props.n_ctx" }
    const settings = coerceServerPositiveInt(props.default_generation_settings?.n_ctx)
    if (settings !== undefined) return { value: settings, source: "default_generation_settings.n_ctx" }
  } catch {
    // Degrade to undefined.
  }
  return undefined
}

/** Models-list field, then `/props` runtime values (shared by single/legacy chains). */
async function fieldThenProps(
  client: LlamaApiClient,
  modelId: string,
  pick: (model: ModelEntry) => unknown,
  source: string,
): Promise<Sourced<number> | undefined> {
  return (await fieldContextSourced(client, modelId, pick, source)) ?? (await propsContextOrNull(client, modelId))
}

/** Single-mode chain: `meta.n_ctx`, then `/props` runtime values. */
async function singleContext(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  return fieldThenProps(client, modelId, (m) => m.meta?.n_ctx, "meta.n_ctx")
}

/** Legacy chain: `max_model_len` when non-zero, else `/props` `n_ctx`. */
async function legacyContext(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  return fieldThenProps(client, modelId, (m) => m.max_model_len, "max_model_len")
}

/** Generic/swap chain: `meta.n_ctx` from the models list. */
async function listContext(client: LlamaApiClient, modelId: string): Promise<Sourced<number> | undefined> {
  return fieldContextSourced(client, modelId, (m) => m.meta?.n_ctx, "meta.n_ctx")
}

function contextLengthSourced(model: ModelEntry | undefined): Sourced<number> | undefined {
  const value = coerceServerPositiveInt(model?.context_length)
  return value === undefined ? undefined : { value, source: "context_length" }
}

/** Router chain: loaded/sleeping → `meta.n_ctx` → `/props` → `context_length`; other statuses → CLI `--ctx-size`/`--fit-ctx` → `context_length`. The non-resident path never consults `/props`. */
async function routerContext(
  client: LlamaApiClient,
  modelId: string,
  statusPromise: Promise<ModelStatus>,
): Promise<Sourced<number> | undefined> {
  let models: ModelEntry[] = []
  try {
    models = await client.models()
  } catch {
    models = []
  }
  const model = findEntry(models, modelId)
  const currentStatus = await statusPromise
  if (currentStatus === "loaded" || currentStatus === "sleeping") {
    // sleeping is resident: keep live `meta.n_ctx`
    const fromMeta = coerceServerPositiveInt(model?.meta?.n_ctx)
    if (fromMeta !== undefined) return { value: fromMeta, source: "meta.n_ctx" }
    return (await propsContextOrNull(client, modelId)) ?? contextLengthSourced(model)
  }
  const args = model?.status?.args
  if (args) {
    // Space (`--ctx-size 4096`) and equals (`--ctx-size=4096`) forms parse; boolean flags parse as NaN and fall through.
    const ctxSize = parseArgNumber(args, "--ctx-size")
    if (ctxSize !== undefined) return { value: ctxSize, source: "--ctx-size" }
    const fitCtx = parseArgNumber(args, "--fit-ctx")
    if (fitCtx !== undefined) return { value: fitCtx, source: "--fit-ctx" }
  }
  return contextLengthSourced(model)
}

interface ContextStrategy {
  detect: (
    ctx: BehaviorContextWithStatus,
    modelId: string,
    statusPromise?: Promise<ModelStatus>,
  ) => Promise<Sourced<number> | undefined>
}

const listContextStrategy: ContextStrategy = {
  detect: (ctx, modelId) => listContext(ctx.client, modelId),
}

const contextStrategies: Record<ServerMode, ContextStrategy> = {
  // Router-only: status-aware chain; other modes ignore the status promise.
  router: {
    detect: (ctx, modelId, statusPromise) => routerContext(ctx.client, modelId, statusPromise ?? ctx.status(modelId)),
  },
  legacy: {
    detect: (ctx, modelId) => legacyContext(ctx.client, modelId),
  },
  single: {
    detect: (ctx, modelId) => singleContext(ctx.client, modelId),
  },
  // generic and llama-swap share the models-list chain.
  generic: listContextStrategy,
  "llama-swap": listContextStrategy,
}

async function detectContextSize(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  statusPromise?: Promise<ModelStatus>,
): Promise<Sourced<number> | undefined> {
  try {
    return await contextStrategies[ctx.mode].detect(ctx, modelId, statusPromise)
  } catch {
    return undefined
  }
}

export async function contextSizeSourced(
  ctx: BehaviorContextWithStatus,
  modelId: string,
  statusPromise?: Promise<ModelStatus>,
): Promise<Sourced<number>> {
  return withOverrideDefault(
    () => detectContextSize(ctx, modelId, statusPromise),
    () => {
      const override = ctx.overrideOf(modelId)?.contextSize
      return override && override > 0 ? { value: override, source: "override.contextSize" } : undefined
    },
    { value: ctx.fallbackCtx, source: "defaultContextSize" },
  )
}

/** Context window: detection → contextSize override (default) → config fallback. */
export async function contextSize(ctx: BehaviorContextWithStatus, modelId: string): Promise<number> {
  return (await contextSizeSourced(ctx, modelId)).value
}
