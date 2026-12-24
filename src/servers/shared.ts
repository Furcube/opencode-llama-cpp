import type { LlamaApiClient, RequestOptions } from "../api/client.ts"
import type { ModelEntry, PropsResponse } from "../api/endpoints.ts"
import type { ModelOverride } from "../types.ts"
import type { ServerMode } from "./detect.ts"

/** Leaf shared by every `src/servers/*` domain module: types and small helpers with no dependency on `behavior.ts` or any domain module, so domains only import through lower layers. */

/** Input modalities the plugin can declare for a discovered model. */
export type Modality = "text" | "image" | "video" | "audio"

/** Load state; `unknown` = undeterminable — pollers keep waiting instead of short-circuiting on a false "unloaded". */
export type ModelStatus = "loaded" | "loading" | "failed" | "sleeping" | "unloaded" | "unmanaged" | "unknown"

/** A resolved value plus where it came from (endpoint field, override, or fallback). */
export interface Sourced<T> {
  value: T
  source: string
}

/** Shared, mode-independent inputs every domain resolver reads. */
export interface BehaviorContext {
  mode: ServerMode
  client: LlamaApiClient
  sleep: (ms: number) => Promise<void>
  now: () => number
  fallbackCtx: number
  overrideOf: (modelId: string) => ModelOverride | undefined
  loadPollIntervalMs: number
  loadPollTimeoutMs: number
}

/** Inputs pure detection domains read: mode, client, and per-model overrides. */
export type DetectionContext = Pick<BehaviorContext, "mode" | "client" | "overrideOf">

/** {@link BehaviorContext} plus the status probe, for domains that consult it (context, lifecycle). */
export interface BehaviorContextWithStatus extends BehaviorContext {
  status: (modelId: string, opts?: RequestOptions) => Promise<ModelStatus>
}

/** Modes that expose the llama.cpp `/props` family. */
export function usesProps(mode: ServerMode): boolean {
  return mode === "single" || mode === "legacy" || mode === "router"
}

/** Parse a numeric CLI-arg value (space or `=` form): scan all space-form occurrences first (a boolean-valued one yields no number and does not stop the scan), then `=`-form. Values ≤ 0 rejected. */
export function parseArgNumber(args: readonly string[], flag: string): number | undefined {
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== flag) continue
    const next = args[index + 1]
    if (next === undefined) continue
    const parsed = Number.parseInt(next, 10)
    if (!Number.isNaN(parsed) && parsed > 0) return parsed
  }
  const prefix = `${flag}=`
  for (const arg of args) {
    if (arg.startsWith(prefix)) {
      const parsed = Number.parseInt(arg.slice(prefix.length), 10)
      if (!Number.isNaN(parsed) && parsed > 0) return parsed
    }
  }
  return undefined
}

/** The models-list entry for `modelId`, when present. */
export function findEntry(models: readonly ModelEntry[], modelId: string): ModelEntry | undefined {
  return models.find((m) => m.id === modelId)
}

/** True when a models-list entry is a llama-swap peer (remote, unmanaged). */
export function isPeerEntry(model: ModelEntry | undefined): boolean {
  return model?.meta?.llamaswap?.type === "peer"
}

/** Detection → override → fallback. Detection wins when it reports anything; otherwise the override wins when it returns a value. The override runs only when detection reported nothing. */
export async function withOverrideDefault<T>(
  detect: () => Promise<Sourced<T> | undefined>,
  override: () => Sourced<T> | undefined,
  fallback: Sourced<T>,
): Promise<Sourced<T>> {
  const detected = await detect()
  if (detected !== undefined) return detected
  return override() ?? fallback
}

/** `/props` then models list: first non-`undefined` stage wins; stage errors are swallowed, absent stages skipped. `list` receives the found entry, or `undefined`. */
export async function propsThenList<T>(
  client: LlamaApiClient,
  modelId: string,
  stages: {
    props?: (props: PropsResponse) => T | undefined
    list?: (model: ModelEntry | undefined) => T | undefined
  },
): Promise<T | undefined> {
  if (stages.props) {
    try {
      const fromProps = stages.props(await client.propsForModel(modelId))
      if (fromProps !== undefined) return fromProps
    } catch {
      // Fall through to the models list.
    }
  }
  if (stages.list) {
    try {
      return stages.list(findEntry(await client.models(), modelId))
    } catch {
      return undefined
    }
  }
  return undefined
}
