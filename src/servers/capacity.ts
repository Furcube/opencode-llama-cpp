import type { ModelEntry } from "../api/endpoints.ts"
import { coerceServerPositiveInt } from "../utils/numbers.ts"
import type { ServerMode } from "./detect.ts"
import { parseArgNumber, propsThenList, usesProps, type DetectionContext, type Sourced } from "./shared.ts"

interface SlotsStrategy {
  /** Router-only: unloaded presets carry `--parallel` in `/v1/models` `status.args`. */
  list?: (model: ModelEntry | undefined) => Sourced<number | undefined> | undefined
}

/** Router preset `--parallel` from the models-list entry, when reported. */
function parallelFromList(model: ModelEntry | undefined): Sourced<number | undefined> | undefined {
  const parallel = parseArgNumber(model?.status?.args ?? [], "--parallel")
  return parallel !== undefined ? { value: parallel, source: "status.args --parallel" } : undefined
}

const noListStrategy: SlotsStrategy = {}

const slotsStrategies: Record<ServerMode, SlotsStrategy> = {
  router: { list: parallelFromList },
  // Only router has a list stage; the `/props` stage is `usesProps` only (single/legacy/router), others go to unknown.
  single: noListStrategy,
  legacy: noListStrategy,
  generic: noListStrategy,
  "llama-swap": noListStrategy,
}

export async function slotsSourced(ctx: DetectionContext, modelId: string): Promise<Sourced<number | undefined>> {
  const strategy = slotsStrategies[ctx.mode]
  // `/props` `total_slots` → router-only `--parallel` → unknown. Missing
  // `total_slots` (or a `/props` error) falls through: router presets carry `--parallel` while
  // unloaded, where `/props` reports nothing. Unreported = unknown, not zero; no override.
  return (
    (await propsThenList(ctx.client, modelId, {
      props: usesProps(ctx.mode)
        ? (props) => {
            const total = coerceServerPositiveInt(props.total_slots)
            return total !== undefined ? { value: total, source: "props.total_slots" } : undefined
          }
        : undefined,
      list: strategy.list,
    })) ?? { value: undefined, source: "unknown" }
  )
}

/** Parallel-slot capacity: `/props` `total_slots`, else router preset `--parallel`; `undefined` when unreported. */
export async function slots(ctx: DetectionContext, modelId: string): Promise<number | undefined> {
  return (await slotsSourced(ctx, modelId)).value
}
