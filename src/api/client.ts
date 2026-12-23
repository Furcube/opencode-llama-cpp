import { ENDPOINT_PREFIX } from "../constants.ts"
import { normalizeServerUrl } from "../utils/urls.ts"
import {
  asErrorBody,
  asHealth,
  asModelsList,
  asProps,
  asRunning,
  isModelEntry,
  type HealthResponse,
  type ModelEntry,
  type ModelsListResponse,
  type PropsResponse,
  type RunningResponse,
} from "./endpoints.ts"

/**
 * HTTP client (pi's `src/api/client.ts`, plain `fetch`; only `tool.ts` uses Effect).
 * Errors: 401/403 → `unauthorized`; timeout-abort → `timeout`; network → `unreachable`;
 * other non-2xx → `http`; 2xx unparseable/unexpected body → `invalid_response` (JSON paths only).
 */

export type ApiErrorKind = "unauthorized" | "timeout" | "unreachable" | "http" | "invalid_response"

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status?: number
  /** Parsed body for HTTP errors (llama.cpp puts status signals, e.g. `code: 400/503`, inside it). */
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

/** Per-call overrides for lifecycle/raw requests: caller abort + timeout. */
export interface RequestOptions {
  signal?: AbortSignal
  /** Per-call timeout in ms; overrides the client's `timeoutMs` when set. */
  timeoutMs?: number
}

/** Memoized pending fetch: shared promise + rejection flag for the restore-on-failure guard in `memoizeLive`. */
interface MemoEntry<T> {
  promise: Promise<T>
  rejected: boolean
}

/** True for fetch failures caused by a timeout signal (either abort name). */
function isTimeoutError(err: unknown): boolean {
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
  /** Models-list memo: pending promise shared by concurrent readers; invalidated with props cache, bypassed via `{ live: true }`. */
  private modelsCache: MemoEntry<ModelEntry[]> | undefined
  /** Per-model props memo (pending promise, shared); bypassed via `{ live: true }`. */
  private propsCache = new Map<string, MemoEntry<PropsResponse>>()

  constructor(baseUrl: string, options: ClientOptions) {
    this.baseUrl = normalizeServerUrl(baseUrl)
    this.options = options
  }

  /** `GET /health` — `undefined` on 2xx empty/unparseable body: the response itself is the liveness signal. */
  async health(): Promise<HealthResponse | undefined> {
    try {
      // Liveness only; a parseable non-object body is not a health response.
      return asHealth(await this.getRaw("/health"))
    } catch (err) {
      if (err instanceof ApiError && err.kind === "invalid_response") return undefined
      throw err
    }
  }

  /**
   * `GET /props` (never loads a model). Unlike `propsForModel`, a JSON
   * non-object (or empty) body returns `undefined` instead of throwing, so
   * `probeServer` can mark `propsFailed` and retain mode rather than treat it
   * as a transport failure. A non-JSON 2xx body still throws `invalid_response`
   * from `getRaw`.
   */
  async props(): Promise<PropsResponse | undefined> {
    return asProps(await this.getRaw("/props"))
  }

  /**
   * `GET /props?model=<id>&autoload=false` (probe never loads). Memoized per
   * model; `{ live: true }` bypasses/refreshes. Caller-bound probes
   * (any `signal`/`timeoutMs`) bypass regardless of `live` — same as `models()`.
   */
  async propsForModel(modelId: string, opts?: { live?: boolean } & RequestOptions): Promise<PropsResponse> {
    // Caller-bound: neither serve from nor write to the memo (cached promise may outlive the caller's deadline/abort).
    if (opts?.signal !== undefined || opts?.timeoutMs !== undefined) {
      return this.fetchPropsForModel(modelId, opts)
    }
    return this.memoizeLive(
      () => this.propsCache.get(modelId),
      (entry) => {
        if (entry) this.propsCache.set(modelId, entry)
        else this.propsCache.delete(modelId)
      },
      () => this.fetchPropsForModel(modelId, opts),
      opts?.live,
    )
  }

  private async fetchPropsForModel(modelId: string, opts?: RequestOptions): Promise<PropsResponse> {
    const body = await this.getRaw(`/props?model=${encodeURIComponent(modelId)}&autoload=false`, opts)
    const props = asProps(body)
    if (!props) {
      throw new ApiError("invalid_response", `Malformed /props response for model '${modelId}'`)
    }
    return props
  }

  /**
   * `GET /v1/models`. Cached until invalidated (lifecycle + each discovery pass);
   * `{ live: true }` bypasses/refreshes. Caller-bound probes bypass regardless
   * of `live`, exactly as in `propsForModel()`.
   */
  async models(opts?: { live?: boolean } & RequestOptions): Promise<ModelEntry[]> {
    if (opts?.signal !== undefined || opts?.timeoutMs !== undefined) return this.fetchModels(opts)
    return this.memoizeLive(
      () => this.modelsCache,
      (entry) => {
        this.modelsCache = entry
      },
      () => this.fetchModels(),
      opts?.live,
    )
  }

  /**
   * Shared memo for `propsForModel`/`models` (unbound fetches only). A failed
   * live refresh restores the previous entry instead of deleting it — but not
   * if it already rejected (would poison the cache); identity check after
   * marking this entry rejected, so a stale rejection can't clear a newer entry.
   */
  private memoizeLive<T>(
    get: () => MemoEntry<T> | undefined,
    set: (entry: MemoEntry<T> | undefined) => void,
    fetch: () => Promise<T>,
    live: boolean | undefined,
  ): Promise<T> {
    if (!live) {
      const cached = get()
      if (cached) return cached.promise
    }
    const previous = get()
    const promise = fetch()
    const entry: MemoEntry<T> = { promise, rejected: false }
    set(entry)
    void promise.catch(() => {
      entry.rejected = true
      if (get() !== entry) return
      set(previous && !previous.rejected ? previous : undefined)
    })
    return promise
  }

  private async fetchModels(opts?: RequestOptions): Promise<ModelEntry[]> {
    const body = await this.getRaw(`${ENDPOINT_PREFIX}/models`, opts)
    const list: ModelsListResponse | undefined = asModelsList(body)
    if (!list) {
      throw new ApiError("invalid_response", "Malformed /v1/models response")
    }
    return list.data.filter(isModelEntry)
  }

  /** Drop the cached models list and per-model props so the next fetch refetches. */
  invalidateCaches(): void {
    this.modelsCache = undefined
    this.propsCache.clear()
  }

  /** `GET /running` — llama-swap process states. Undefined for an empty 2xx body. */
  async running(opts?: RequestOptions): Promise<RunningResponse | undefined> {
    return asRunning(await this.getRaw("/running", opts))
  }

  /** `POST /models/load` — llama.cpp router/legacy lifecycle route. */
  async loadModel(modelId: string, opts?: RequestOptions): Promise<void> {
    await this.postRaw("/models/load", { model: modelId }, opts)
  }

  /** `POST /models/unload` — llama.cpp router lifecycle route. */
  async unloadModel(modelId: string, opts?: RequestOptions): Promise<void> {
    await this.postRaw("/models/unload", { model: modelId }, opts)
  }

  /** llama-swap load: blocking `GET /upstream/<id>` (callers bound with load timeout); invalidate caches like the POSTs. */
  async swapLoad(modelId: string, opts?: RequestOptions): Promise<void> {
    await this.getStatusOnly(`/upstream/${encodeURIComponent(modelId)}`, opts)
    this.invalidateCaches()
  }

  /** llama-swap unload: `POST /api/models/unload/<id>` (no body). */
  async swapUnload(modelId: string, opts?: RequestOptions): Promise<void> {
    await this.postRaw(`/api/models/unload/${encodeURIComponent(modelId)}`, undefined, opts)
  }

  // Internals

  private async getRaw(path: string, opts?: RequestOptions): Promise<unknown> {
    return this.request("GET", path, undefined, opts?.timeoutMs, opts?.signal)
  }

  /** Status-only GET: success is the 2xx status, so a non-JSON/empty body is not `invalid_response`. */
  private async getStatusOnly(path: string, opts?: RequestOptions): Promise<void> {
    await this.request("GET", path, undefined, opts?.timeoutMs, opts?.signal, true)
  }

  private async postRaw(path: string, body: unknown, opts?: RequestOptions): Promise<void> {
    await this.request("POST", path, body, opts?.timeoutMs, opts?.signal, true)
    this.invalidateCaches() // any lifecycle change
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutOverride?: number,
    signal?: AbortSignal,
    statusOnly = false,
  ): Promise<unknown> {
    const timeoutMs = timeoutOverride && timeoutOverride > 0 ? timeoutOverride : this.options.timeoutMs
    const url = `${this.baseUrl}${path}`
    // Derived defaults first, then custom headers win case-insensitively.
    const headers: Record<string, string> = {}
    if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`
    if (method === "POST") headers["Content-Type"] = "application/json"
    for (const [name, value] of Object.entries(this.options.headers ?? {})) {
      const clash = Object.keys(headers).find((existing) => existing.toLowerCase() === name.toLowerCase())
      if (clash !== undefined) delete headers[clash]
      headers[name] = value
    }

    // Combine timeout + caller signal (either ends the fetch); aborts classify as `timeout` — lifecycle callers check their own signal to distinguish cancellation.
    const effectiveSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
      : AbortSignal.timeout(timeoutMs)
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined && method !== "GET" ? { body: JSON.stringify(body) } : {}),
        signal: effectiveSignal,
      })
    } catch (err) {
      throw classifyFetchError(err, url, timeoutMs)
    }

    // Body reads share the timeout signal, so a mid-body stall classifies as timeout/unreachable too.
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

      if (statusOnly) {
        await response.text() // drain so a stalled read still classifies as timeout; discard body
        return undefined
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
  } catch (err) {
    if (isTimeoutError(err)) throw err // surface so caller classifies as timeout, not body-less HTTP error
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
