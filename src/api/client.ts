import { ENDPOINT_PREFIX } from "../constants"
import { normalizeServerUrl } from "../utils/urls"
import {
  asErrorBody,
  asModelsList,
  asProps,
  isModelEntry,
  type HealthResponse,
  type ModelEntry,
  type ModelsListResponse,
  type PropsResponse,
  type RunningResponse,
} from "./endpoints"

/**
 * HTTP client for llama.cpp-family servers, ported from pi-llama-cpp's
 * `src/api/client.ts` to plain `fetch` (the plugin has no Effect dependency).
 *
 * Error policy (mirrors pi's health/auth pass):
 * - 401/403 -> `unauthorized`
 * - aborted by `AbortSignal.timeout` -> `timeout`
 * - network-level failure -> `unreachable`
 * - any other non-2xx -> `http` (with status and server error message)
 * - 2xx with an unparseable/unexpected body -> `invalid_response`
 */

export type ApiErrorKind = "unauthorized" | "timeout" | "unreachable" | "http" | "invalid_response"

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status?: number
  /** Parsed response body for HTTP errors, when available — llama.cpp builds
   * carry the status signal (`code: 400 "model is not loaded"`, `503`) inside
   * the error body of non-2xx responses. */
  readonly body?: unknown

  constructor(kind: ApiErrorKind, message: string, status?: number, body?: unknown) {
    super(message)
    this.name = "ApiError"
    this.kind = kind
    this.status = status
    this.body = body
  }
}

export interface ClientOptions {
  /** Bearer token sent as `Authorization` when set. */
  apiKey?: string
  /** Extra headers sent with every request; they win over the auth header. */
  headers?: Record<string, string>
  /** Per-request timeout in ms. */
  timeoutMs: number
}

/** True for fetch failures caused by a timeout signal (either abort name). */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
}

/** Map a fetch-level failure (request or body read) to the error taxonomy. */
function classifyFetchError(err: unknown, url: string, timeoutMs: number): ApiError {
  if (isTimeoutError(err)) {
    return new ApiError("timeout", `Request to ${url} timed out after ${timeoutMs} ms`)
  }
  return new ApiError("unreachable", `Cannot reach ${url}: ${errorMessage(err)}`)
}

export class LlamaApiClient {
  /** Normalized base URL: trimmed, no trailing slash, no trailing `/v1`. */
  readonly baseUrl: string
  private readonly options: ClientOptions
  /**
   * Models list memoization — stores the pending promise so concurrent
   * readers share one fetch (mirrors propsCache). Invalidated together with
   * the props cache.
   */
  private modelsCache: Promise<ModelEntry[]> | undefined
  /**
   * Per-model props memoization, keyed by model id and storing the pending
   * promise (so concurrent readers share one fetch). Discovery resolves
   * several capabilities per model per pass; without this each resolver
   * would fetch `/props?model=` independently. Invalidated together with
   * the models list; the status path bypasses it via `{ live: true }`.
   */
  private propsCache = new Map<string, Promise<PropsResponse>>()

  constructor(baseUrl: string, options: ClientOptions) {
    this.baseUrl = normalizeServerUrl(baseUrl)
    this.options = options
  }

  /**
   * `GET /health` — undefined when the server answered 2xx with an empty or
   * unparseable body: the response itself is the liveness signal (L3); the
   * models/props passes still decide registration.
   */
  async health(): Promise<HealthResponse | undefined> {
    try {
      return await this.get("/health")
    } catch (err) {
      if (err instanceof ApiError && err.kind === "invalid_response") return undefined
      throw err
    }
  }

  /** `GET /props` — server properties. Never triggers a model load by itself. */
  async props(): Promise<PropsResponse | undefined> {
    return this.get("/props")
  }

  /**
   * `GET /props?model=<id>&autoload=false` — properties of one model.
   * `autoload=false` keeps the probe from loading an unloaded model.
   *
   * Results are memoized per model (shared in-flight promises included) so a
   * discovery pass fetches each model's props once; pass `{ live: true }` to
   * bypass the cache — the status path must always report current state.
   */
  async propsForModel(modelId: string, opts?: { live?: boolean }): Promise<PropsResponse> {
    if (!opts?.live) {
      const cached = this.propsCache.get(modelId)
      if (cached) return cached
    }
    // A live probe must not evict the previously cached entry if it fails
    // (the refresh-on-success behavior stays; only failures restore the old
    // slot instead of deleting it).
    const previous = this.propsCache.get(modelId)
    const pending = this.fetchPropsForModel(modelId)
    this.propsCache.set(modelId, pending)
    void pending.catch(() => {
      if (this.propsCache.get(modelId) !== pending) return
      if (previous) this.propsCache.set(modelId, previous)
      else this.propsCache.delete(modelId)
    })
    return pending
  }

  private async fetchPropsForModel(modelId: string): Promise<PropsResponse> {
    const body = await this.get(`/props?model=${encodeURIComponent(modelId)}&autoload=false`)
    const props = asProps(body)
    if (!props) {
      throw new ApiError("invalid_response", `Malformed /props response for model '${modelId}'`)
    }
    return props
  }

  /**
   * `GET /v1/models` — the model list. Cached until invalidated: lifecycle
   * calls invalidate automatically, and each discovery pass invalidates
   * explicitly so polling never serves a stale inventory.
   */
  async models(): Promise<ModelEntry[]> {
    if (this.modelsCache) return this.modelsCache
    const pending = this.fetchModels()
    this.modelsCache = pending
    // A failed fetch must not poison the cache: drop the entry on rejection.
    void pending.catch(() => {
      if (this.modelsCache === pending) this.modelsCache = undefined
    })
    return pending
  }

  private async fetchModels(): Promise<ModelEntry[]> {
    const body = await this.getRaw(`${ENDPOINT_PREFIX}/models`)
    const list: ModelsListResponse | undefined = asModelsList(body)
    if (!list) {
      throw new ApiError("invalid_response", "Malformed /v1/models response")
    }
    return list.data.filter(isModelEntry)
  }

  /** Drop the cached models list and props so the next fetch refetches. */
  invalidateModelsCache(): void {
    this.invalidateCaches()
  }

  private invalidateCaches(): void {
    this.modelsCache = undefined
    this.propsCache.clear()
  }

  /** `GET /running` — llama-swap process states. Undefined for an empty 2xx body. */
  async running(): Promise<RunningResponse | undefined> {
    return this.get("/running")
  }

  /** `POST /models/load` — llama.cpp router/legacy lifecycle route. */
  async loadModel(modelId: string): Promise<void> {
    await this.postRaw("/models/load", { model: modelId })
  }

  /** `POST /models/unload` — llama.cpp router lifecycle route. */
  async unloadModel(modelId: string): Promise<void> {
    await this.postRaw("/models/unload", { model: modelId })
  }

  /**
   * llama-swap load: `GET /upstream/<id>`. The call blocks until llama-swap
   * finishes loading, so callers bound it with the load timeout. It is a GET,
   * but still a lifecycle call — invalidate caches on success like the POSTs.
   */
  async swapLoad(modelId: string, timeoutMs?: number): Promise<void> {
    await this.getRaw(`/upstream/${encodeURIComponent(modelId)}`, timeoutMs)
    this.invalidateCaches()
  }

  /** llama-swap unload: `POST /api/models/unload/<id>` (no body). */
  async swapUnload(modelId: string): Promise<void> {
    await this.postRaw(`/api/models/unload/${encodeURIComponent(modelId)}`, undefined)
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  private async get<T>(path: string): Promise<T> {
    return (await this.getRaw(path)) as T
  }

  private async getRaw(path: string, timeoutMs?: number): Promise<unknown> {
    return this.request("GET", path, undefined, timeoutMs)
  }

  private async postRaw(path: string, body: unknown): Promise<void> {
    await this.request("POST", path, body)
    // Any lifecycle change invalidates the cached model list and props.
    this.invalidateCaches()
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutOverride?: number,
  ): Promise<unknown> {
    const timeoutMs = timeoutOverride && timeoutOverride > 0 ? timeoutOverride : this.options.timeoutMs
    const url = `${this.baseUrl}${path}`
    // Derived defaults first, then custom headers win — case-insensitively,
    // so a custom "authorization" replaces the derived Bearer header (L6).
    const headers: Record<string, string> = {}
    if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`
    if (method === "POST") headers["Content-Type"] = "application/json"
    for (const [name, value] of Object.entries(this.options.headers ?? {})) {
      const clash = Object.keys(headers).find((existing) => existing.toLowerCase() === name.toLowerCase())
      if (clash !== undefined) delete headers[clash]
      headers[name] = value
    }

    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined && method !== "GET" ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw classifyFetchError(err, url, timeoutMs)
    }

    // Body reads run under the same timeout signal — a server that sends
    // headers then stalls mid-body must classify as timeout/unreachable too
    // (B1), not leak a raw DOMException past the ApiError taxonomy.
    try {
      if (response.status === 401 || response.status === 403) {
        const payload = await readBody(response)
        const detail = errorDetail(payload)
        throw new ApiError(
          "unauthorized",
          `Server rejected credentials (HTTP ${response.status})${detail}`,
          response.status,
          payload,
        )
      }
      if (!response.ok) {
        const payload = await readBody(response)
        const detail = errorDetail(payload)
        throw new ApiError("http", `HTTP ${response.status} for ${path}${detail}`, response.status, payload)
      }

      const text = await response.text()
      if (text.length === 0) return undefined
      try {
        return JSON.parse(text)
      } catch {
        throw new ApiError("invalid_response", `Response for ${path} is not JSON`)
      }
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw classifyFetchError(err, url, timeoutMs)
    }
  }
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

function errorDetail(body: unknown): string {
  const error = asErrorBody(body)
  return error?.message ? `: ${error.message}` : ""
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
