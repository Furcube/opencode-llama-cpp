import { afterEach, describe, expect, it, vi } from "vitest"
import { ApiError, errorMessage, LlamaApiClient } from "../../src/api/client"
import { asHealth, asModelsList, asProps, asRunning } from "../../src/api/endpoints"
import { LLAMA_MODELS, LLAMA_PROPS, TEST_BASE_URL, networkError, routeFetch, timeoutError } from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("LlamaApiClient requests", () => {
  it("builds endpoint URLs from a base without /v1", async () => {
    const { fetch, calls } = routeFetch((url) =>
      url.endsWith("/health")
        ? { body: { status: "ok" } }
        : url.endsWith("/v1/models")
          ? { body: LLAMA_MODELS }
          : undefined,
    )
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.health()
    await client.models()
    expect(calls.map((c) => c.url)).toEqual([`${TEST_BASE_URL}/health`, `${TEST_BASE_URL}/v1/models`])
  })

  it("builds the same URLs from a base configured with /v1", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_MODELS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(`${TEST_BASE_URL}/v1`, { timeoutMs: 1000 })
    await client.models()
    expect(calls[0]!.url).toBe(`${TEST_BASE_URL}/v1/models`)
  })

  it("sends the API key as a bearer token and custom headers win", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: { status: "ok" } }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, {
      apiKey: "sk-test",
      headers: { "X-Proxy": "gateway", Authorization: "Bearer overridden" },
      timeoutMs: 1000,
    })
    await client.health()
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers.Authorization).toBe("Bearer overridden")
    expect(headers["X-Proxy"]).toBe("gateway")
  })

  it("adds the default bearer header when no custom Authorization exists", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: { status: "ok" } }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { apiKey: "sk-test", timeoutMs: 1000 })
    await client.health()
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test")
  })

  it("encodes the model id and disables autoload in propsForModel", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_PROPS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.propsForModel("model with spaces")
    expect(calls[0]!.url).toBe(`${TEST_BASE_URL}/props?model=model%20with%20spaces&autoload=false`)
  })

  it("sends JSON bodies with content-type on POSTs", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: {} }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.loadModel("test-model-7b")
    expect(calls[0]!.method).toBe("POST")
    expect(calls[0]!.url).toBe(`${TEST_BASE_URL}/models/load`)
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json")
    expect(calls[0]!.init.body).toBe(JSON.stringify({ model: "test-model-7b" }))
  })

  it("treats a 2xx plain-text body as success for lifecycle calls", async () => {
    const { fetch } = routeFetch(() => ({ text: "ok" }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await expect(client.loadModel("test-model-7b")).resolves.toBeUndefined()
    await expect(client.unloadModel("test-model-7b")).resolves.toBeUndefined()
    await expect(client.swapLoad("swap-local-8b")).resolves.toBeUndefined()
    await expect(client.swapUnload("swap-local-8b")).resolves.toBeUndefined()
  })

  it("still classifies non-2xx lifecycle responses as http errors", async () => {
    const { fetch } = routeFetch(() => ({ status: 500, text: "boom" }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const err = await client.loadModel("test-model-7b").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).kind).toBe("http")
    expect((err as ApiError).status).toBe(500)
  })

  it("uses the per-call timeout override when given", async () => {
    const { fetch } = routeFetch(() => ({ body: {} }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    // The override only affects the abort signal; assert it does not break the call.
    await client.swapLoad("swap-local-8b", { timeoutMs: 60_000 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("memoizes propsForModel per model and shares in-flight fetches", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_PROPS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    // Concurrent readers share one fetch (discovery resolves several
    // capabilities per model per pass).
    const [a, b, c] = await Promise.all([
      client.propsForModel("model-a"),
      client.propsForModel("model-a"),
      client.propsForModel("model-a"),
    ])
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(1)
    expect(a).toBe(b)
    expect(b).toBe(c)
    // A different model fetches independently.
    await client.propsForModel("model-b")
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
  })

  it("bypasses the props memo with { live: true } and refreshes it", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_PROPS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.propsForModel("model-a")
    await client.propsForModel("model-a", { live: true })
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
    // The live fetch refreshed the memo: a plain call is served from cache.
    await client.propsForModel("model-a")
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
  })

  it("drops failed props fetches from the memo", async () => {
    let fail = true
    const { fetch, calls } = routeFetch((url) => {
      if (url.includes("/props")) {
        return fail ? { status: 500, body: { error: "boom" } } : { body: LLAMA_PROPS }
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await expect(client.propsForModel("model-a")).rejects.toThrow()
    // The failed fetch must not poison the cache: the retry goes to the wire.
    fail = false
    const props = await client.propsForModel("model-a")
    expect(props).toEqual(LLAMA_PROPS)
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
  })

  it("returns undefined for non-object health/running bodies", async () => {
    vi.stubGlobal("fetch", routeFetch(() => ({ body: "just-a-string" })).fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await expect(client.health()).resolves.toBeUndefined()
    await expect(client.running()).resolves.toBeUndefined()
  })

  it("does not resurrect a rejected props entry after two failing live probes", async () => {
    const { fetch, calls } = routeFetch((url) =>
      url.includes("/props") ? { status: 500, body: { error: "boom" } } : undefined,
    )
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const results = await Promise.allSettled([
      client.propsForModel("model-a", { live: true }),
      client.propsForModel("model-a", { live: true }),
    ])
    expect(results.every((r) => r.status === "rejected")).toBe(true)
    // A rejected previous entry must not be restored into the cache: the
    // next call goes to the wire again instead of returning a dead promise.
    await expect(client.propsForModel("model-a")).rejects.toThrow()
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(3)
  })

  it("lets a lowercase custom authorization header override the bearer (L6)", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: {} }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, {
      timeoutMs: 1000,
      apiKey: "sk-default",
      headers: { authorization: "Bearer sk-custom" },
    })
    await client.health()
    const headers = calls[0]!.init.headers as Record<string, string>
    // The custom header replaced the derived Authorization case-insensitively;
    // no duplicate authorization keys are sent.
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === "authorization")).toEqual(["authorization"])
    expect(headers["authorization"]).toBe("Bearer sk-custom")
  })

  it("classifies body-read timeouts as timeout, not a raw DOMException (B1)", async () => {
    // A server that sends headers then stalls mid-body must classify as
    // timeout — the body read runs under the same abort signal.
    const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError")
    const stalled = {
      ok: true,
      status: 200,
      text: () => Promise.reject(timeoutErr),
      json: () => Promise.reject(timeoutErr),
    } as unknown as Response
    vi.stubGlobal("fetch", async () => stalled)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const err = await client.props().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).kind).toBe("timeout")
  })

  it("keeps the HTTP classification when an error response's body fails to read (B1)", async () => {
    // On the error path the status is already known: readBody is
    // best-effort, so a body-read failure does not change the classification.
    const broken = {
      ok: false,
      status: 500,
      text: () => Promise.reject(new Error("connection reset while reading")),
      json: () => Promise.reject(new Error("connection reset while reading")),
    } as unknown as Response
    vi.stubGlobal("fetch", async () => broken)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const err = await client.props().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).kind).toBe("http")
    expect((err as ApiError).status).toBe(500)
  })

  it("shares one in-flight fetch across concurrent models() calls", async () => {
    // R-8: models() memoizes the pending promise like propsForModel.
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_MODELS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const [a, b] = await Promise.all([client.models(), client.models()])
    expect(calls.filter((call) => call.url.endsWith("/v1/models"))).toHaveLength(1)
    expect(a).toEqual(b)
  })

  it("bypasses the models memo for caller-bound probes", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_MODELS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.models()
    await client.models()
    expect(calls.filter((c) => c.url.endsWith("/v1/models"))).toHaveLength(1)
    // A deadline-bound probe must refetch, not reuse a promise that may
    // outlive the caller's budget.
    await client.models({ timeoutMs: 1000 })
    expect(calls.filter((c) => c.url.endsWith("/v1/models"))).toHaveLength(2)
  })

  it("bypasses the models memo with { live: true } and refreshes it", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_MODELS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.models()
    await client.models()
    expect(calls.filter((c) => c.url.endsWith("/v1/models"))).toHaveLength(1)
    // A live fetch must refetch, not reuse the discovery-pass memo.
    await client.models({ live: true })
    expect(calls.filter((c) => c.url.endsWith("/v1/models"))).toHaveLength(2)
    // The live fetch refreshed the memo: a plain call is served from cache.
    await client.models()
    expect(calls.filter((c) => c.url.endsWith("/v1/models"))).toHaveLength(2)
  })

  it("does not cache caller-bound propsForModel probes", async () => {
    const { fetch, calls } = routeFetch(() => ({ body: LLAMA_PROPS }))
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    // A deadline-bound probe fetches, but its promise must not be written
    // into the memo: an unbound caller must not inherit its deadline.
    await client.propsForModel("model-a", { timeoutMs: 1000 })
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(1)
    await client.propsForModel("model-a")
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
    // The unbound fetch is memoized as usual.
    await client.propsForModel("model-a")
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
  })

  it("does not let a caller-bound propsForModel failure evict a cached entry", async () => {
    let fail = false
    const { fetch, calls } = routeFetch((url) => {
      if (url.includes("/props")) {
        return fail ? { status: 500, body: { error: "boom" } } : { body: LLAMA_PROPS }
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.propsForModel("model-a")
    fail = true
    await expect(client.propsForModel("model-a", { timeoutMs: 1000 })).rejects.toThrow()
    // The cached entry survives: the next unbound call is served from memo.
    await expect(client.propsForModel("model-a")).resolves.toEqual(LLAMA_PROPS)
    expect(calls.filter((call) => call.url.includes("/props"))).toHaveLength(2)
  })

  it("invalidates caches after a successful swapLoad (a lifecycle GET)", async () => {
    const { fetch, calls } = routeFetch((url) => {
      if (url.includes("/upstream/")) return { body: { status: "loaded" } }
      if (url.endsWith("/v1/models")) return { body: LLAMA_MODELS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    await client.models()
    expect(calls.filter((call) => call.url.endsWith("/v1/models"))).toHaveLength(1)
    await client.swapLoad("swap-local-8b")
    await client.models()
    // The llama-swap load is a GET, but it is still a lifecycle call: the
    // cached models list must not survive it.
    expect(calls.filter((call) => call.url.endsWith("/v1/models"))).toHaveLength(2)
  })
})

describe("LlamaApiClient error classification", () => {
  const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

  it("classifies 401 and 403 as unauthorized", async () => {
    for (const status of [401, 403]) {
      vi.stubGlobal("fetch", routeFetch(() => ({ status, body: { error: { message: "bad key" } } })).fetch)
      const err = await client.health().catch((e) => e)
      expect(err).toBeInstanceOf(ApiError)
      expect(err.kind).toBe("unauthorized")
      expect(err.status).toBe(status)
      expect(err.message).toContain("bad key")
    }
  })

  it("classifies other non-2xx as http errors with status", async () => {
    vi.stubGlobal("fetch", routeFetch(() => ({ status: 404, body: { error: { message: "no route" } } })).fetch)
    const err = await client.health().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.kind).toBe("http")
    expect(err.status).toBe(404)
    expect(err.message).toContain("no route")
  })

  it("classifies network failures as unreachable", async () => {
    vi.stubGlobal("fetch", routeFetch(() => networkError()).fetch)
    const err = await client.health().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.kind).toBe("unreachable")
  })

  it("classifies aborted timeouts as timeout", async () => {
    vi.stubGlobal("fetch", routeFetch(() => timeoutError()).fetch)
    const err = await client.health().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.kind).toBe("timeout")
  })

  it("classifies non-JSON 2xx bodies as invalid_response", async () => {
    vi.stubGlobal("fetch", routeFetch(() => ({ text: "<html>catch-all</html>" })).fetch)
    const err = await client.props().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.kind).toBe("invalid_response")
  })

  it("rejects malformed models lists", async () => {
    vi.stubGlobal("fetch", routeFetch(() => ({ body: { object: "list" } })).fetch)
    const err = await client.models().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.kind).toBe("invalid_response")
  })

  it("classifies valid-JSON non-object bodies as invalid_response", async () => {
    // Coverage gap: asModelsList receiving a parsed NON-object (a JSON
    // string body) — distinct from a non-JSON body. (The bare /props route
    // deliberately does not validate; only per-model /props does.)
    vi.stubGlobal("fetch", routeFetch(() => ({ body: "just-a-string" })).fetch)
    const modelsErr = await client.models().catch((e) => e)
    expect(modelsErr).toBeInstanceOf(ApiError)
    expect(modelsErr.kind).toBe("invalid_response")
  })

  it("throws invalid_response for a non-object per-model /props body", async () => {
    // Coverage gap: fetchPropsForModel's malformed-body branch.
    vi.stubGlobal("fetch", routeFetch((url) => (url.includes("/props?model=") ? { body: "nope" } : undefined)).fetch)
    const err = await client.propsForModel("m").catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.kind).toBe("invalid_response")
    expect(err.message).toContain("Malformed /props response")
  })
})

describe("asModelsList / asProps", () => {
  it("rejects non-object bodies and non-array data", () => {
    // Coverage gap: the narrowing guards' false branches.
    expect(asModelsList("str")).toBeUndefined()
    expect(asModelsList(null)).toBeUndefined()
    expect(asModelsList([])).toBeUndefined()
    expect(asModelsList({ data: "not-an-array" })).toBeUndefined()
  })

  it("accepts object bodies", () => {
    expect(asModelsList({ data: [] })).toEqual({ data: [] })
    expect(asProps({ n_ctx: 4096 })).toEqual({ n_ctx: 4096 })
    expect(asProps("html")).toBeUndefined()
    expect(asProps(42)).toBeUndefined()
    expect(asProps(null)).toBeUndefined()
  })

  it("rejects non-object health/running bodies", () => {
    expect(asHealth({ status: "ok" })).toEqual({ status: "ok" })
    expect(asHealth("ok")).toBeUndefined()
    expect(asHealth([])).toBeUndefined()
    expect(asHealth(undefined)).toBeUndefined()
    expect(asRunning({ running: [] })).toEqual({ running: [] })
    expect(asRunning("nope")).toBeUndefined()
    expect(asRunning(42)).toBeUndefined()
  })
})

describe("LlamaApiClient models cache", () => {
  it("caches /v1/models until a lifecycle POST invalidates it", async () => {
    let modelsCalls = 0
    const { fetch } = routeFetch((url, method) => {
      if (url.endsWith("/v1/models")) {
        modelsCalls++
        return { body: LLAMA_MODELS }
      }
      if (method === "POST") return { body: {} }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

    await client.models()
    await client.models()
    expect(modelsCalls).toBe(1)

    await client.loadModel("test-model-7b")
    await client.models()
    expect(modelsCalls).toBe(2)
  })

  it("does not let a stale failed fetch clear a newer cache entry", async () => {
    // Coverage gap: the models-cache rejection guard — a failed fetch
    // invalidated mid-flight must not clear a (newer) cache slot.
    let modelsCalls = 0
    const { fetch } = routeFetch((url) => {
      if (url.endsWith("/v1/models")) {
        modelsCalls++
        if (modelsCalls === 1) return networkError()
        return { body: LLAMA_MODELS }
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

    const first = client.models().catch((e) => e) // pending1 — fails
    client.invalidateCaches() // invalidate while pending1 is in flight
    const firstErr = await first
    expect(firstErr).toBeInstanceOf(ApiError) // the original failure still surfaces

    // The next fetch repopulates (the stale rejection cleared nothing newer).
    const models = await client.models()
    expect(models).toHaveLength(1)
    expect(modelsCalls).toBe(2)
  })

  it("keeps the previous good entry when a live refresh fails", async () => {
    let fail = false
    const { fetch, calls } = routeFetch((url) => {
      if (url.endsWith("/v1/models")) {
        return fail ? { status: 500, body: { error: "boom" } } : { body: LLAMA_MODELS }
      }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })

    await client.models()
    fail = true
    await expect(client.models({ live: true })).rejects.toThrow()
    // The failed live probe must not evict the previous entry: the next
    // unbound call is served from the memo, not refetched.
    const models = await client.models()
    expect(models).toHaveLength(1)
    expect(calls.filter((call) => call.url.endsWith("/v1/models"))).toHaveLength(2)
  })
})

describe("errorMessage", () => {
  it("extracts the message from Errors and stringifies anything else", () => {
    // Coverage gap: the non-Error branch of the ternary.
    expect(errorMessage(new Error("boom"))).toBe("boom")
    expect(errorMessage("plain string")).toBe("plain string")
    expect(errorMessage(42)).toBe("42")
  })
})
