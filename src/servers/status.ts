import { ApiError, type LlamaApiClient, type RequestOptions } from "../api/client.ts"
import { asErrorBody, type ErrorBody, type ModelEntry } from "../api/endpoints.ts"
import type { ServerMode } from "./detect.ts"
import { findEntry, isPeerEntry, type BehaviorContext, type ModelStatus } from "./shared.ts"

/** Thrown when a lifecycle wait is cancelled by the caller's abort signal. */
export class CancelledError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CancelledError"
  }
}

/** Throw `CancelledError` when the probe's caller signal has aborted. */
export function throwIfAborted(opts?: RequestOptions): void {
  if (opts?.signal?.aborted) throw new CancelledError("Model status check was cancelled")
}

/** Throw `CancelledError` with `message` when `signal` has aborted. */
export function throwIfAbortedSignal(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) throw new CancelledError(message)
}

/** Whether `unload()` should attempt an unload for this status: resident/sleeping models are released, and `unknown` says nothing about residency, so it proceeds like them. */
export function shouldAttemptUnload(status: ModelStatus): boolean {
  return status === "loaded" || status === "sleeping" || status === "unknown"
}

/** Map a props response (or its error body) to a load status. */
function statusFromProps(props: { is_sleeping?: boolean; error?: ErrorBody }): ModelStatus {
  if (props.is_sleeping === true) return "sleeping"
  const error = props.error
  if (!error) return "loaded"
  const raw = error.code // some builds report it as a string
  const code = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN
  if (code === 503) return "loading"
  // 400 "not loaded" (loosely matched; derivatives rephrase) / bad_request → unloaded; codeless errors carry it in the message.
  if (code === 400 && (/not loaded/i.test(error.message ?? "") || error.type === "bad_request")) return "unloaded"
  if (/not loaded/i.test(error.message ?? "")) return "unloaded"
  return "failed"
}

async function llamaCppStatus(client: LlamaApiClient, modelId: string, opts?: RequestOptions): Promise<ModelStatus> {
  try {
    return statusFromProps(await client.propsForModel(modelId, { live: true, ...opts })) // live: never the discovery memo
  } catch (err) {
    throwIfAborted(opts) // caller abort classifies as timeout; surface as cancellation
    if (err instanceof ApiError) {
      // Transport/unauthorized failures say nothing about state (a 401 body may carry code 400) — "unknown", not "failed".
      if (
        err.kind === "timeout" ||
        err.kind === "unreachable" ||
        err.kind === "invalid_response" ||
        err.kind === "unauthorized"
      ) {
        return "unknown"
      }
      if (err.status === 404) return "unloaded" // builds answer 404 for models they don't serve
      if (err.status === 503) return "loading"
      const body = asErrorBody(err.body) // only a parseable error body justifies a state (incl. "failed")
      if (body) return statusFromProps({ error: body })
    }
    return "unknown"
  }
}

async function swapStatus(client: LlamaApiClient, modelId: string, opts?: RequestOptions): Promise<ModelStatus> {
  // One live /v1/models fetch shared by peer check and fallback (failed fetch retries, success is reused).
  let modelsPromise: Promise<ModelEntry[]> | undefined
  const fetchModelsOnce = (): Promise<ModelEntry[]> => (modelsPromise ??= client.models({ live: true, ...opts }))
  try {
    const models = await fetchModelsOnce()
    if (isPeerEntry(findEntry(models, modelId))) return "unmanaged"
  } catch {
    throwIfAborted(opts)
    modelsPromise = undefined
  }
  // /v1/models reports starting processes as "loaded", so consult /running first.
  try {
    const response = await client.running(opts) // undefined on empty 2xx body
    const entry = response?.running?.find((r) => r.model === modelId)
    if (entry) {
      if (entry.state === "starting") return "loading"
      if (entry.state === "ready") return "loaded"
      if (entry.state === "stopping") return "loading" // still loaded, in transition — keep pollers waiting
    }
  } catch {
    throwIfAborted(opts) // fall through to /v1/models
  }
  try {
    const models = await fetchModelsOnce() // live fallback; reuses peer fetch if it succeeded
    const model = findEntry(models, modelId)
    return model?.status?.value === "loaded" ? "loaded" : "unloaded"
  } catch {
    throwIfAborted(opts)
    return "unknown" // both endpoints failed: a false "unloaded" would fake unload success
  }
}

interface StatusStrategy {
  probe: (client: LlamaApiClient, modelId: string, opts?: RequestOptions) => Promise<ModelStatus>
}

const unmanagedStatus: StatusStrategy = {
  probe: async () => "unmanaged",
}

const llamaCppStatusStrategy: StatusStrategy = {
  probe: llamaCppStatus,
}

const statusStrategies: Record<ServerMode, StatusStrategy> = {
  "llama-swap": { probe: swapStatus },
  generic: unmanagedStatus,
  single: llamaCppStatusStrategy,
  legacy: llamaCppStatusStrategy,
  router: llamaCppStatusStrategy,
}

export function statusFor(
  ctx: Pick<BehaviorContext, "mode" | "client">,
): (modelId: string, opts?: RequestOptions) => Promise<ModelStatus> {
  const strategy = statusStrategies[ctx.mode]
  return (modelId, opts) => strategy.probe(ctx.client, modelId, opts)
}
