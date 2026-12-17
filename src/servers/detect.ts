import { ApiError, LlamaApiClient } from "../api/client"
import type { ModelEntry, PropsResponse } from "../api/endpoints"

/**
 * Server mode detection, ported from pi-llama-cpp's `src/utils/detectMode.ts`
 * plus the health/auth pass from its `Server` base class.
 */

/**
 * - `llama-swap` — `/props` with `src: "llama-swap"`; lifecycle via
 *   `/upstream/{id}` and `/api/models/unload/{id}`.
 * - `router` — `/props` with `role: "router"`; full lifecycle via
 *   `POST /models/{load,unload}`.
 * - `legacy` — llama.cpp `/props` shape (`build_info` or `model_path`) with
 *   `max_model_len` on the first model (multi-model `--models-preset` style);
 *   load only, unload is a no-op.
 * - `single` — llama.cpp `/props` shape without `max_model_len`; load only,
 *   unload is a no-op.
 * - `generic` — anything else (foreign OpenAI-compatible servers, proxies):
 *   lifecycle unknown, every model is unmanaged.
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
  /**
   * True when the `/v1/models` fetch failed (transient or persistent).
   * Callers must not treat `models` as authoritative in that case — an empty
   * list here means "fetch failed", not "server serves no models".
   */
  modelsFailed: boolean
  /**
   * True when the `/props` fetch failed. Mode detection degrades to generic
   * without props, so callers should retain the previous mode rather than
   * flip a known server to generic on a transient props failure.
   */
  propsFailed: boolean
}

/**
 * Classify a server from already-fetched endpoint data — no extra round trips.
 * Detection order mirrors pi-llama-cpp exactly:
 * 1. `/props` `src: "llama-swap"` -> llama-swap
 * 2. `/props` `role: "router"` -> router
 * 3. `/props` with a llama.cpp shape (`build_info`, or the pre-`build_info`
 *    legacy shape carrying `model_path`):
 *    - `max_model_len` on the first model -> legacy
 *    - otherwise -> single
 * 4. Anything else (failed props fetch, unrecognized shape) -> generic
 */
export function detectMode(props: PropsResponse | undefined, models: readonly ModelEntry[]): ServerMode {
  if (props?.src === "llama-swap") return "llama-swap"
  if (props?.role === "router") return "router"
  if (props && ("build_info" in props || "model_path" in props)) {
    const first = models[0]
    if (first && "max_model_len" in first) return "legacy"
    return "single"
  }
  return "generic"
}

/**
 * Probe a server in one pass with pi's auth policy:
 * - `/health` first; a failure short-circuits (unauthorized/unreachable/timeout).
 *   Exception: a 404 means the endpoint is absent (some builds/proxies do not
 *   expose `/health`) — probing continues and `/v1/models` + `/props` decide;
 *   a server whose models list works is not dropped for lacking a health route.
 * - `/v1/models` and `/props` are fetched together; a 401/403 on either marks
 *   the server unauthorized (some builds keep `/v1/models` open while guarding
 *   `/props`). A failed `/props` fetch is otherwise tolerated.
 */
export async function probeServer(client: LlamaApiClient): Promise<ProbeResult> {
  let health: ServerHealth
  let healthRouteAbsent = false
  try {
    await client.health()
    health = "ok"
  } catch (err) {
    if (err instanceof ApiError && err.kind === "http" && err.status === 404) {
      // No /health endpoint — not an outage; continue and let the other
      // endpoints speak for the server (health stays "ok" if they work).
      healthRouteAbsent = true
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
  // An empty 2xx body resolves to undefined: the props did not answer
  // usefully. Treat that as a props failure so mode retention applies —
  // a proxy answering 200 + empty body must not flip a known mode to
  // generic (L1).
  const props = propsResult.status === "fulfilled" ? propsResult.value : undefined
  const modelsFailed = modelsResult.status === "rejected"
  const propsFailed = propsResult.status === "rejected" || props === undefined
  // M5: with no health route, the content endpoints are the ONLY signal —
  // when both fail, "ok" would misreport a broken server (the tool listing
  // would show health ok next to an empty/stale inventory). Downgrade so the
  // failure window becomes visible (and recoverable) like any other outage.
  const effectiveHealth = healthRouteAbsent && modelsFailed && propsFailed ? "unreachable" : health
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
  // Pi-parity policy: any other /health failure (including a 500 from an
  // otherwise reachable server) classifies as "unreachable" — the health
  // route is the gate, so anything but a clean 200 blocks registration.
  // A 404 is tolerated earlier in probeServer (endpoint absent).
  return "unreachable"
}
