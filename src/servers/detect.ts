import { ApiError, LlamaApiClient } from "../api/client.ts"
import type { ModelEntry, PropsResponse } from "../api/endpoints.ts"
import { coerceServerPositiveInt } from "../utils/numbers.ts"

/** Server mode detection (pi `detectMode.ts` + health/auth pass). */
/**
 * `llama-swap` (`src`), `router` (`role`), `legacy`/`single` (llama.cpp shape,
 * split by positive `max_model_len` on first model), else `generic` (unmanaged).
 */
export type ServerMode = "llama-swap" | "router" | "legacy" | "single" | "generic"

/** Server reachability/auth state from the probe pass. */
export type ServerHealth = "ok" | "unauthorized" | "unreachable" | "timeout"

export interface ProbeResult {
  mode: ServerMode
  health: ServerHealth
  /** Undefined when `/props` is unavailable (404, HTML, non-JSON) — tolerated. */
  props?: PropsResponse
  /** Empty when the models list could not be fetched. */
  models: ModelEntry[]
  /** `/v1/models` fetch failed: empty `models` means "failed", not "no models". */
  modelsFailed: boolean
  /** `/props` fetch failed: callers retain the previous mode instead of degrading to generic. */
  propsFailed: boolean
}

/** Classify from already-fetched data (pi order): `src: llama-swap` → `role: router` → llama.cpp shape (positive first-model `max_model_len` → legacy, else single) → generic. */
export function detectMode(props: PropsResponse | undefined, models: readonly ModelEntry[]): ServerMode {
  if (props?.src === "llama-swap") return "llama-swap"
  if (props?.role === "router") return "router"
  if (props && ("build_info" in props || "model_path" in props)) {
    // pi parity: only first model consulted; affects context chains only.
    const first = models[0]
    if (first && coerceServerPositiveInt(first.max_model_len) !== undefined) return "legacy"
    return "single"
  }
  return "generic"
}

/**
 * One probe pass (pi auth policy): `/health` first — failure short-circuits,
 * except 404 (no health route) and 503 (no model loaded), where `/v1/models`
 * + `/props` decide (dropping such servers would deadlock autoload). Either
 * content endpoint returning 401/403 marks unauthorized; other `/props`
 * failures are tolerated.
 */
export async function probeServer(client: LlamaApiClient): Promise<ProbeResult> {
  let health: ServerHealth
  let healthDeferred = false
  try {
    await client.health()
    health = "ok"
  } catch (err) {
    if (err instanceof ApiError && err.kind === "http" && (err.status === 404 || err.status === 503)) {
      // 404 (absent route) or 503 (no model loaded): not an outage; let other endpoints decide.
      healthDeferred = true
      health = "ok"
    } else {
      health = healthFromError(err)
      return { mode: "generic", health, models: [], modelsFailed: true, propsFailed: true }
    }
  }

  const [modelsResult, propsResult] = await Promise.allSettled([client.models(), client.props()])

  for (const result of [modelsResult, propsResult]) {
    if (result.status === "rejected" && result.reason instanceof ApiError && result.reason.kind === "unauthorized") {
      return { mode: "generic", health: "unauthorized", models: [], modelsFailed: true, propsFailed: true }
    }
  }

  const models = modelsResult.status === "fulfilled" ? modelsResult.value : []
  // Empty/unusable props answers (incl. `{}` and `error` bodies) are props
  // failures, so mode retention applies — a proxy's empty 200 must not flip a known mode to generic.
  const props = propsResult.status === "fulfilled" ? propsResult.value : undefined
  const modelsFailed = modelsResult.status === "rejected"
  const propsFailed =
    propsResult.status === "rejected" ||
    props === undefined ||
    props.error !== undefined ||
    Object.keys(props).length === 0
  // Deferred health + both content endpoints failed: content is the only signal, so "ok" would misreport a broken server.
  const effectiveHealth = healthDeferred && modelsFailed && propsFailed ? "unreachable" : health
  return {
    mode: detectMode(props, models),
    health: effectiveHealth,
    props,
    models,
    modelsFailed,
    propsFailed,
  }
}

function healthFromError(err: unknown): ServerHealth {
  if (err instanceof ApiError) {
    if (err.kind === "unauthorized") return "unauthorized"
    if (err.kind === "timeout") return "timeout"
  }
  // Pi parity: any other /health failure → "unreachable" (callers keep last-known-good). 404/503 and 2xx empty bodies are handled earlier.
  return "unreachable"
}
