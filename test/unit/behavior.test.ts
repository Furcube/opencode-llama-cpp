import { afterEach, describe, expect, it, vi } from "vitest"
import { LlamaApiClient } from "../../src/api/client"
import { behaviorFor, type BehaviorOptions } from "../../src/servers/behavior"
import { listModalitiesSourced } from "../../src/servers/capabilities"
import { isEmbeddingModel } from "../../src/servers/flags"
import type { ModelStatus } from "../../src/servers/shared"
import { CancelledError } from "../../src/servers/status"
import type { ServerMode } from "../../src/servers/detect"
import { THINKING_LEVELS } from "../../src/constants"
import {
  GENERIC_MODELS,
  IK_LEGACY_MODELS,
  PROPS_FAILED,
  PROPS_LOADING,
  PROPS_LOADED,
  PROPS_NOT_LOADED,
  PROPS_NOT_SERVED,
  PROPS_SLEEPING,
  LLAMA_MODELS,
  LLAMA_PROPS,
  ROUTER_MODELS,
  ROUTER_PROPS,
  SINGLE_MODELS,
  SINGLE_PROPS,
  SWAP_MODELS,
  SWAP_PROPS,
  SWAP_RUNNING,
  TEST_BASE_URL,
  networkError,
  routeFetch,
  timeoutError,
  type MockReply,
} from "./fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** A reply, a factory producing one, or a raw response body to wrap. */
type HandlerValue = MockReply | (() => MockReply) | Record<string, unknown>

/**
 * Normalize a handler value to a {@link MockReply}. Raw fixture payloads are
 * wrapped as `{ body }`. A value is only treated as a reply-shaped object
 * when it carries `body`/`text` or a numeric `status` — fixture payloads with
 * a string field named `status` (e.g. health `{ status: "ok" }`) stay raw.
 */
function resolve(value: HandlerValue): MockReply {
  const v = typeof value === "function" ? (value as () => MockReply)() : value
  if (v instanceof Error) return v
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const record = v as Record<string, unknown>
    const replyShaped = "body" in record || "text" in record || typeof record.status === "number"
    if (replyShaped) return v as MockReply
  }
  return { body: v }
}

interface ServerHandlers {
  health?: HandlerValue
  props?: HandlerValue
  modelProps?: (modelId: string) => HandlerValue | undefined
  models?: HandlerValue
  running?: HandlerValue
  /** POST path suffix -> reply (e.g. "/models/load"). */
  post?: Record<string, HandlerValue>
}

function serverRouter(handlers: ServerHandlers) {
  return (url: string, method: string): MockReply | undefined => {
    if (method === "POST") {
      for (const [path, reply] of Object.entries(handlers.post ?? {})) {
        if (url.endsWith(path)) return resolve(reply)
      }
      return { status: 404, body: { error: { message: "no route" } } }
    }
    if (url.includes("/props?model=")) {
      const modelId = decodeURIComponent(new URL(url).searchParams.get("model") ?? "")
      const reply = handlers.modelProps?.(modelId)
      return reply === undefined ? undefined : resolve(reply)
    }
    if (url.endsWith("/props")) return handlers.props === undefined ? undefined : resolve(handlers.props)
    if (url.endsWith("/v1/models")) return handlers.models === undefined ? undefined : resolve(handlers.models)
    if (url.endsWith("/running")) return handlers.running === undefined ? undefined : resolve(handlers.running)
    if (url.endsWith("/health")) return handlers.health === undefined ? undefined : resolve(handlers.health)
    return undefined
  }
}

/** A fetch reply that hangs until the request signal aborts (rejecting with the signal's reason). */
function hangingFetch(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")))
  })
}

/** Virtual clock shared by `setup`'s `sleep`/`now` and a router factory. */
interface Clock {
  now: () => number
  advance: (ms: number) => void
}

/**
 * Build a behavior against a stubbed fetch. Pass `ServerHandlers` for the
 * declarative `serverRouter`, or a router factory for deadline/clock tests
 * whose router must advance virtual time itself: the router is built from
 * the shared `clock`, and `sleep` advances that same clock by the slept
 * amount. Defaults: context 128_000, interval 100, timeout 1000, client
 * timeout 1000; pass `clientTimeoutMs` or `Partial<BehaviorOptions>` to
 * override. Tests needing a hanging/custom `fetch` (real-time abort or
 * timeout floors) cannot use this and hand-roll their own stub.
 */
function setup(
  mode: ServerMode,
  source:
    | ServerHandlers
    | ((clock: Clock) => (url: string, method: string, init: RequestInit) => MockReply | undefined),
  options: Partial<BehaviorOptions> & { clientTimeoutMs?: number } = {},
) {
  let time = 0
  const clock: Clock = {
    now: () => time,
    advance: (ms) => {
      time += ms
    },
  }
  const router = typeof source === "function" ? source(clock) : serverRouter(source)
  const { fetch, calls } = routeFetch(router)
  vi.stubGlobal("fetch", fetch)
  const { clientTimeoutMs = 1000, ...behaviorOptions } = options
  const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: clientTimeoutMs })
  const behavior = behaviorFor(mode, client, {
    defaultContextSize: 128_000,
    loadPollIntervalMs: 100,
    loadPollTimeoutMs: 1000,
    sleep: async (ms) => clock.advance(ms),
    now: clock.now,
    ...behaviorOptions,
  })
  return { behavior, calls, client, clock }
}

// ---------------------------------------------------------------------------
// Status resolution
// ---------------------------------------------------------------------------

describe("status — llama.cpp family (single/legacy/router)", () => {
  const statuses: Array<[string, HandlerValue, ModelStatus]> = [
    ["loaded", PROPS_LOADED, "loaded"],
    ["sleeping", PROPS_SLEEPING, "sleeping"],
    ["loading (body code 503)", PROPS_LOADING, "loading"],
    ["unloaded (body 400 'model is not loaded')", PROPS_NOT_LOADED, "unloaded"],
    ["failed (body code 500)", PROPS_FAILED, "failed"],
  ]

  for (const mode of ["single", "legacy", "router"] as const) {
    it(`${mode}: maps /props?model= responses to statuses`, async () => {
      for (const [, reply, expected] of statuses) {
        const { behavior } = setup(mode, { modelProps: () => reply })
        expect(await behavior.status("test-model-7b")).toBe(expected)
      }
    })
  }

  it("maps HTTP 404 (model not served) to unloaded", async () => {
    const { behavior } = setup("legacy", { modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await behavior.status("ghost-7b")).toBe("unloaded")
  })

  it("maps HTTP 503 to loading", async () => {
    const { behavior } = setup("single", { modelProps: () => ({ status: 503, body: PROPS_LOADING }) })
    expect(await behavior.status("test-model-7b")).toBe("loading")
  })

  it("maps HTTP 400 with 'model is not loaded' body to unloaded (llama.cpp routers)", async () => {
    // Observed live: routers answer HTTP 400 with {error:{code:400,message}}
    // for props of an unloaded model — the body carries the status signal.
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => ({
        status: 400,
        body: { error: { code: 400, message: "model is not loaded", type: "invalid_request_error" } },
      }),
    })
    expect(await behavior.status("router-model-8b")).toBe("unloaded")
  })

  it("maps HTTP 400 with an unrecognized body to failed", async () => {
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => ({ status: 400, body: { error: { message: "something else" } } }),
    })
    expect(await behavior.status("router-model-8b")).toBe("failed")
  })

  it("matches rephrased 'not loaded' messages and bad_request types (derivative builds)", async () => {
    // Derivatives may rephrase the message or use the generic bad_request
    // type; both carry the same unloaded signal.
    const rephrased = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => ({
        status: 400,
        body: { error: { code: 400, message: "The requested model is not loaded!" } },
      }),
    })
    expect(await rephrased.behavior.status("router-model-8b")).toBe("unloaded")

    const badRequest = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => ({ status: 400, body: { error: { code: 400, type: "bad_request" } } }),
    })
    expect(await badRequest.behavior.status("router-model-8b")).toBe("unloaded")
  })

  it("maps 'not loaded' messages without a usable code to unloaded", async () => {
    const codeless = setup("single", {
      modelProps: () => ({ body: { error: { message: "model is not loaded" } } }),
    })
    expect(await codeless.behavior.status("test-model-7b")).toBe("unloaded")

    const nonNumeric = setup("single", {
      modelProps: () => ({ body: { error: { code: "not-a-number", message: "The model is not loaded yet" } } }),
    })
    expect(await nonNumeric.behavior.status("test-model-7b")).toBe("unloaded")

    // A codeless error with an unrelated message still reports failed.
    const other = setup("single", {
      modelProps: () => ({ body: { error: { message: "something else" } } }),
    })
    expect(await other.behavior.status("test-model-7b")).toBe("failed")
  })

  it("maps unexpected failures to failed", async () => {
    const { behavior } = setup("single", { modelProps: () => ({ status: 500, body: { error: { message: "boom" } } }) })
    expect(await behavior.status("test-model-7b")).toBe("failed")
  })

  it("treats non-boolean is_sleeping values as not sleeping", async () => {
    // A derivative sending `1`/`"true"` must not flip the status to
    // "sleeping" on truthiness; only a real boolean counts.
    for (const value of [1, "true"] as const) {
      const { behavior } = setup("single", { modelProps: () => ({ body: { is_sleeping: value } }) })
      expect(await behavior.status("test-model-7b")).toBe("loaded")
    }
  })

  it("parses string error codes from props bodies", async () => {
    // Inline string-code parsing in `statusFromProps` — some builds report
    // error.code as a string rather than a number.
    const loading = setup("single", { modelProps: () => ({ body: { error: { code: "503", message: "loading" } } }) })
    expect(await loading.behavior.status("test-model-7b")).toBe("loading")

    const unloaded = setup("single", {
      modelProps: () => ({ body: { error: { code: "400", message: "model is not loaded" } } }),
    })
    expect(await unloaded.behavior.status("test-model-7b")).toBe("unloaded")

    const garbage = setup("single", { modelProps: () => ({ body: { error: { code: "not-a-number" } } }) })
    expect(await garbage.behavior.status("test-model-7b")).toBe("failed")
  })

  it("maps unauthorized props failures to unknown, even with a code: 400 body", async () => {
    // A 401/403 body carrying `code: 400 "model is not loaded"` must not be
    // misread by the body check as "unloaded" — auth says nothing about
    // load state.
    for (const status of [401, 403]) {
      const { behavior } = setup("router", {
        props: ROUTER_PROPS,
        modelProps: () => ({
          status,
          body: { error: { code: 400, message: "model is not loaded", type: "invalid_request_error" } },
        }),
      })
      expect(await behavior.status("router-model-8b")).toBe("unknown")
    }
  })

  it("maps transport-level props failures to unknown, not failed", async () => {
    // Transport failures say nothing about the model's state: pollers must
    // keep waiting instead of failing fast on a false "failed".
    const unreachable = setup("single", { modelProps: () => networkError() })
    expect(await unreachable.behavior.status("test-model-7b")).toBe("unknown")

    const timedOut = setup("single", { modelProps: () => timeoutError() })
    expect(await timedOut.behavior.status("test-model-7b")).toBe("unknown")

    const invalid = setup("single", { modelProps: () => ({ text: "<html>catch-all</html>" }) })
    expect(await invalid.behavior.status("test-model-7b")).toBe("unknown")

    // An HTTP error with no parseable server error body is also unknown;
    // only a server-reported error body justifies "failed".
    const bodiless = setup("single", { modelProps: () => ({ status: 500, text: "proxy error" }) })
    expect(await bodiless.behavior.status("test-model-7b")).toBe("unknown")
  })
})

describe("status — llama-swap", () => {
  it("maps /running states and falls back to /v1/models status", async () => {
    const { behavior } = setup("llama-swap", {
      props: SWAP_PROPS,
      models: SWAP_MODELS,
      running: SWAP_RUNNING,
    })
    expect(await behavior.status("swap-local-8b")).toBe("loaded") // ready
    expect(await behavior.status("swap-starting-8b")).toBe("loading") // starting, not in models list
    // stopping: still loaded, on its way out — reported as "loading"
    // (in transition) so pollers wait for the actual end state.
    expect(await behavior.status("swap-stopping-8b")).toBe("loading")
    expect(await behavior.status("swap-unlisted-8b")).toBe("unloaded") // absent everywhere
  })

  it("marks peer models unmanaged", async () => {
    const { behavior } = setup("llama-swap", { models: SWAP_MODELS, running: SWAP_RUNNING })
    expect(await behavior.status("swap-peer-70b")).toBe("unmanaged")
  })

  it("shares one live /v1/models fetch between the peer check and the fallback", async () => {
    // /running has no entry, so status falls back to /v1/models — the
    // fallback must reuse the peer-check fetch, not fetch a second time.
    const { behavior, calls } = setup("llama-swap", { models: SWAP_MODELS, running: { running: [] } })
    expect(await behavior.status("swap-local-8b")).toBe("loaded")
    expect(calls.filter((c) => c.url.endsWith("/v1/models"))).toHaveLength(1)
  })

  it("reports unknown when both swap status endpoints fail", async () => {
    // A false "unloaded" here would short-circuit unload polls to a bogus
    // success while the server may still hold the model.
    const { behavior } = setup("llama-swap", {
      props: SWAP_PROPS,
      models: networkError(),
      running: networkError(),
    })
    expect(await behavior.status("swap-local-8b")).toBe("unknown")
  })

  it("falls back to /v1/models status when /running is unavailable", async () => {
    const { behavior } = setup("llama-swap", { models: SWAP_MODELS }) // no /running route -> 404
    expect(await behavior.status("swap-local-8b")).toBe("loaded") // status.value === "loaded"
  })

  it("does not report a stale cached loaded status when /running has no entry", async () => {
    // Prime the models memo with a loaded list, then unload externally:
    // /running (fresh) has no entry and the live /v1/models fallback must
    // see the fresh "unloaded", not the discovery-pass memo.
    let loaded = true
    const { behavior, client, calls } = setup("llama-swap", {
      models: () => {
        const models = structuredClone(SWAP_MODELS) as {
          object: string
          data: Array<{ id: string; status?: { value: string } }>
        }
        const local = models.data.find((m) => m.id === "swap-local-8b")
        if (local?.status) local.status.value = loaded ? "loaded" : "unloaded"
        return { body: models }
      },
      running: { running: [] },
    })
    await client.models() // discovery-pass memo: loaded
    loaded = false
    expect(await behavior.status("swap-local-8b")).toBe("unloaded")
    // The status path refetched the list instead of reading the memo.
    expect(calls.filter((c) => c.url.endsWith("/v1/models")).length).toBeGreaterThan(1)
  })
})

describe("status — generic", () => {
  it("reports every model unmanaged", async () => {
    const { behavior } = setup("generic", { models: GENERIC_MODELS })
    expect(await behavior.status("foreign-model")).toBe("unmanaged")
    expect(await behavior.status("anything")).toBe("unmanaged")
  })
})

// ---------------------------------------------------------------------------
// Capabilities (modalities)
// ---------------------------------------------------------------------------

describe("capabilities", () => {
  it("uses /props modalities for the llama.cpp family", async () => {
    const vision = setup("single", { modelProps: () => ({ ...SINGLE_PROPS, modalities: { vision: true } }) })
    expect(await vision.behavior.capabilities("test-model-7b")).toEqual(["text", "image"])

    const textOnly = setup("single", { modelProps: () => SINGLE_PROPS })
    expect(await textOnly.behavior.capabilities("test-model-7b")).toEqual(["text"])

    const video = setup("legacy", {
      modelProps: () => ({ ...LLAMA_PROPS, modalities: { vision: true, video: true, audio: false } }),
    })
    expect(await video.behavior.capabilities("test-model-7b")).toEqual(["text", "image", "video"])
  })

  it("treats non-boolean /props modality flags as not reported", async () => {
    // `1`/`"false"` must not add image/video on truthiness, and must not
    // pin the model text-only: the models list still gets its chance.
    const models = {
      object: "list",
      data: [{ id: "vl-model", object: "model", capabilities: { image: true } }],
    }
    const { behavior } = setup("single", {
      models,
      modelProps: () => ({ ...SINGLE_PROPS, modalities: { vision: 1, video: "false", audio: 0 } }),
    })
    expect(await behavior.capabilities("vl-model")).toEqual(["text", "image"])

    const silent = setup("single", {
      models: { object: "list", data: [{ id: "quiet-model", object: "model" }] },
      modelProps: () => ({ ...SINGLE_PROPS, modalities: { vision: 1 } }),
    })
    expect(await silent.behavior.capabilities("quiet-model")).toEqual(["text"])
  })

  it("falls through when /props reports an empty modalities object", async () => {
    // `modalities: {}` carries no flag, so it must not pin text-only: the
    // models list (and then the vision override) still get their chance.
    const models = {
      object: "list",
      data: [{ id: "vl-model", object: "model", capabilities: { image: true } }],
    }
    const { behavior } = setup("single", {
      models,
      modelProps: () => ({ ...SINGLE_PROPS, modalities: {} }),
    })
    expect(await behavior.capabilities("vl-model")).toEqual(["text", "image"])

    const silent = setup(
      "single",
      {
        models: { object: "list", data: [{ id: "quiet-model", object: "model" }] },
        modelProps: () => ({ ...SINGLE_PROPS, modalities: {} }),
      },
      { overrides: { "quiet-model": { vision: true } } },
    )
    expect(await silent.behavior.capabilities("quiet-model")).toEqual(["text", "image"])

    // An all-false modalities object still counts as detection.
    const textOnly = setup("single", { modelProps: () => SINGLE_PROPS })
    expect(await textOnly.behavior.capabilities("test-model-7b")).toEqual(["text"])
  })

  it("falls back to the models list when /props?model= fails", async () => {
    // llama.cpp flags: image + video
    const { behavior } = setup("legacy", {
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
      models: LLAMA_MODELS,
    })
    expect(await behavior.capabilities("test-model-7b")).toEqual(["text", "image", "video"])
  })

  it("falls back to the models list when props answer WITHOUT modalities", async () => {
    // A 200 response with partial props (no `modalities`) must not pin the
    // model to text-only: the models list still gets its chance.
    const models = {
      object: "list",
      data: [{ id: "vl-model", object: "model", capabilities: { image: true } }],
    }
    const { behavior } = setup("router", {
      models,
      modelProps: () => ({ status: 200, body: { n_ctx: 4096 } }),
    })
    expect(await behavior.capabilities("vl-model")).toEqual(["text", "image"])

    // ...and when the list is silent too, the vision override applies.
    const silent = setup(
      "router",
      {
        models: { object: "list", data: [{ id: "quiet-model", object: "model" }] },
        modelProps: () => ({ status: 200, body: {} }),
      },
      { overrides: { "quiet-model": { vision: true } } },
    )
    expect(await silent.behavior.capabilities("quiet-model")).toEqual(["text", "image"])
  })

  it("reads architecture.input_modalities for swap and generic servers", async () => {
    const swap = setup("llama-swap", { models: SWAP_MODELS })
    expect(await swap.behavior.capabilities("swap-peer-70b")).toEqual(["text", "image"])

    const generic = setup("generic", { models: GENERIC_MODELS })
    expect(await generic.behavior.capabilities("foreign-model")).toEqual(["text", "image"])
  })

  it("reads the ik_llama.cpp capabilities string array", async () => {
    const { behavior } = setup("legacy", { models: IK_LEGACY_MODELS })
    expect(await behavior.capabilities("ik-model-7b")).toEqual(["text", "image"])
  })

  it("lets the vision override apply when a capabilities array lacks multimodal", async () => {
    const models = {
      object: "list",
      data: [{ id: "arr-model", object: "model", capabilities: ["tools"] }],
    }
    const { behavior } = setup("generic", { models }, { overrides: { "arr-model": { vision: true } } })
    expect(await behavior.capabilities("arr-model")).toEqual(["text", "image"])
  })

  it("treats explicit all-false capability flags as text-only detection", async () => {
    // Symmetric with the /props path: an explicit all-false flags object is
    // authoritative — the vision override must NOT add image support the
    // server explicitly denied.
    const models = {
      object: "list",
      data: [{ id: "text-only", object: "model", capabilities: { image: false, video: false, audio: false } }],
    }
    const { behavior } = setup("generic", { models }, { overrides: { "text-only": { vision: true } } })
    expect(await behavior.capabilities("text-only")).toEqual(["text"])

    // A flags object silent on modalities still falls through to the override.
    const silent = {
      object: "list",
      data: [{ id: "silent", object: "model", capabilities: { tools: true } }],
    }
    const silentBehavior = setup("generic", { models: silent }, { overrides: { silent: { vision: true } } })
    expect(await silentBehavior.behavior.capabilities("silent")).toEqual(["text", "image"])
  })

  it("keeps detection over the vision override", async () => {
    const stripped = setup(
      "single",
      { modelProps: () => ({ ...SINGLE_PROPS, modalities: { vision: true } }) },
      { overrides: { "test-model-7b": { vision: false } } },
    )
    expect(await stripped.behavior.capabilities("test-model-7b")).toEqual(["text", "image"])
  })

  it("applies the vision override only when detection reported nothing", async () => {
    const models = { object: "list", data: [{ id: "silent-model", object: "model" }] }
    const forced = setup("generic", { models }, { overrides: { "silent-model": { vision: true } } })
    expect(await forced.behavior.capabilities("silent-model")).toEqual(["text", "image"])

    const stripped = setup("generic", { models }, { overrides: { "silent-model": { vision: false } } })
    expect(await stripped.behavior.capabilities("silent-model")).toEqual(["text"])

    const bare = setup("generic", { models }, {})
    expect(await bare.behavior.capabilities("silent-model")).toEqual(["text"])
  })

  it("degrades to text-only when nothing resolves", async () => {
    const { behavior } = setup("generic", {})
    expect(await behavior.capabilities("missing-model")).toEqual(["text"])
  })
})

describe("listModalitiesSourced", () => {
  it("handles all observed shapes", () => {
    expect(listModalitiesSourced(undefined)).toBeUndefined()
    expect(listModalitiesSourced({ id: "x" })).toBeUndefined()
    expect(listModalitiesSourced({ id: "x", capabilities: { chat: true } })).toBeUndefined()
    // An array without "multimodal" reports nothing: fall through to the
    // vision override instead of pinning text-only detection.
    expect(listModalitiesSourced({ id: "x", capabilities: ["tools"] })).toBeUndefined()
    expect(listModalitiesSourced({ id: "x", capabilities: ["multimodal"] })?.value).toEqual(["text", "image"])
    expect(listModalitiesSourced({ id: "x", capabilities: { image: true } })?.value).toEqual(["text", "image"])
    expect(listModalitiesSourced({ id: "x", capabilities: { video: true } })?.value).toEqual(["text", "video"])
    expect(listModalitiesSourced({ id: "x", capabilities: { audio: true } })?.value).toEqual(["text", "audio"])
    expect(
      listModalitiesSourced({ id: "x", architecture: { input_modalities: ["text", "image", "audio"] } })?.value,
    ).toEqual(["text", "image", "audio"])
    expect(listModalitiesSourced({ id: "x", architecture: { input_modalities: [] } })).toBeUndefined()
  })

  it("treats non-boolean capability flags as not reported", () => {
    expect(listModalitiesSourced({ id: "x", capabilities: { image: 1, video: "true" } as never })).toBeUndefined()
    expect(listModalitiesSourced({ id: "x", capabilities: { image: true, video: 1 } as never })?.value).toEqual([
      "text",
      "image",
    ])
  })

  it("preserves architecture order when text is present but not first", () => {
    expect(listModalitiesSourced({ id: "x", architecture: { input_modalities: ["image", "text"] } })?.value).toEqual([
      "image",
      "text",
    ])
  })

  it("consults architecture.input_modalities before the multimodal fallback", () => {
    expect(
      listModalitiesSourced({
        id: "x",
        capabilities: ["multimodal"],
        architecture: { input_modalities: ["text", "video"] },
      })?.value,
    ).toEqual(["text", "video"])
    // No architecture report: the image-only fallback still applies.
    expect(listModalitiesSourced({ id: "x", capabilities: ["multimodal"] })?.value).toEqual(["text", "image"])
  })

  it("prepends text when architecture.input_modalities omits it", () => {
    // Mirrors the /props path: a text-less capability set must not be
    // produced from a server reporting only e.g. ["image"].
    expect(listModalitiesSourced({ id: "x", architecture: { input_modalities: ["image"] } })?.value).toEqual([
      "text",
      "image",
    ])
    expect(listModalitiesSourced({ id: "x", architecture: { input_modalities: ["image", "video"] } })?.value).toEqual([
      "text",
      "image",
      "video",
    ])
    expect(listModalitiesSourced({ id: "x", architecture: { input_modalities: ["image", "image"] } })?.value).toEqual([
      "text",
      "image",
    ])
  })
})

// ---------------------------------------------------------------------------
// Context size
// ---------------------------------------------------------------------------

describe("contextSize", () => {
  it("single: meta.n_ctx from the models list", async () => {
    const { behavior } = setup("single", { models: SINGLE_MODELS, modelProps: () => SINGLE_PROPS })
    expect(await behavior.contextSize("test-model-7b")).toBe(16384)
  })

  it("single: falls back to /props runtime values when meta.n_ctx is absent", async () => {
    const models = { object: "list", data: [{ id: "test-model-7b", object: "model" }] }
    const { behavior } = setup("single", {
      models,
      modelProps: () => ({ ...SINGLE_PROPS, n_ctx: 8192 }),
    })
    expect(await behavior.contextSize("test-model-7b")).toBe(8192)

    const settings = setup("single", {
      models,
      modelProps: () => ({ ...SINGLE_PROPS, default_generation_settings: { n_ctx: 4096 } }),
    })
    expect(await settings.behavior.contextSize("test-model-7b")).toBe(4096)
  })

  it("falls back to /props when the models list fetch fails", async () => {
    // A failing /v1/models must not abort the single/legacy chain: the
    // /props fallback still runs (as in routerContext's catch).
    const single = setup("single", {
      models: networkError(),
      modelProps: () => ({ ...SINGLE_PROPS, n_ctx: 8192 }),
    })
    expect(await single.behavior.contextSize("test-model-7b")).toBe(8192)

    const legacy = setup("legacy", {
      models: networkError(),
      modelProps: () => ({ ...LLAMA_PROPS, n_ctx: 4096 }),
    })
    expect(await legacy.behavior.contextSize("test-model-7b")).toBe(4096)
  })

  it("legacy: prefers non-zero max_model_len, else /props n_ctx", async () => {
    const { behavior } = setup("legacy", {
      models: LLAMA_MODELS,
      modelProps: () => ({ ...LLAMA_PROPS, n_ctx: 999999 }),
    })
    expect(await behavior.contextSize("test-model-7b")).toBe(65536) // max_model_len wins

    const zeroLen = setup("legacy", {
      models: { object: "list", data: [{ id: "ik-model-7b", max_model_len: 0 }] },
      modelProps: () => ({ ...LLAMA_PROPS, n_ctx: 12345 }),
    })
    expect(await zeroLen.behavior.contextSize("ik-model-7b")).toBe(12345)
  })

  it("router: meta.n_ctx when loaded, CLI args when unloaded", async () => {
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      models: ROUTER_MODELS,
      modelProps: (id) => (id === "router-loaded-8b" ? PROPS_LOADED : { status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await behavior.contextSize("router-loaded-8b")).toBe(24576) // loaded -> meta.n_ctx
    expect(await behavior.contextSize("router-model-8b")).toBe(16384) // unloaded -> --ctx-size
  })

  it("router: meta.n_ctx when sleeping, not the CLI args", async () => {
    // A sleeping model is resident: it must take the loaded branch (meta.n_ctx)
    // instead of falling through to the --ctx-size in its CLI args.
    const models = {
      object: "list",
      data: [
        {
          id: "router-sleeping-8b",
          meta: { n_ctx: 32768 },
          status: { value: "sleeping", args: ["--model", "/m.gguf", "--ctx-size", "8192"] },
        },
      ],
    }
    const { behavior } = setup("router", { models, modelProps: () => PROPS_SLEEPING })
    expect(await behavior.contextSize("router-sleeping-8b")).toBe(32768)
  })

  it("router: falls back to /props and context_length when meta.n_ctx is absent", async () => {
    // Live router builds report meta.n_ctx only for loaded models; when it is
    // missing, /props runtime values and the context_length field take over.
    const models = {
      object: "list",
      data: [
        { id: "loaded-no-meta", status: { value: "loaded" }, context_length: 8192 },
        { id: "unloaded-no-args", status: { value: "unloaded" }, context_length: 4096 },
      ],
    }
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      models,
      modelProps: (id) =>
        id === "loaded-no-meta"
          ? { ...LLAMA_PROPS, default_generation_settings: { n_ctx: 2048 } }
          : { status: 400, body: { error: { code: 400, message: "model is not loaded" } } },
    })
    expect(await behavior.contextSize("loaded-no-meta")).toBe(2048) // props wins over context_length
    expect(await behavior.contextSize("unloaded-no-args")).toBe(4096) // context_length fallback
  })

  it("router: parses the --ctx-size= equals form", async () => {
    const models = {
      object: "list",
      data: [{ id: "eq-model", status: { value: "unloaded", args: ["--model", "/m.gguf", "--ctx-size=4096"] } }],
    }
    const { behavior } = setup("router", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await behavior.contextSize("eq-model")).toBe(4096)
  })

  it("router: scans past a boolean-valued first occurrence of a numeric flag", async () => {
    // The first `--parallel` is followed by another flag (boolean form), so
    // the later `--parallel 4` must win; `--ctx-size` resolves normally.
    const models = {
      object: "list",
      data: [
        {
          id: "dup-model",
          status: { value: "unloaded", args: ["--parallel", "--ctx-size", "4096", "--parallel", "4"] },
        },
        {
          id: "eq-fallback-model",
          status: { value: "unloaded", args: ["--parallel", "--parallel=3"] },
        },
      ],
    }
    const { behavior } = setup("router", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await behavior.contextSize("dup-model")).toBe(4096)
    expect(await behavior.slots("dup-model")).toBe(4)
    // No space-form occurrence yields a number, so the `=`-form scan applies.
    expect(await behavior.slots("eq-fallback-model")).toBe(3)
  })

  it("router: rejects non-positive --ctx-size values", async () => {
    // --ctx-size -1 / 0 must not propagate as limit.context <= 0: every
    // other context source guards > 0, and the fallback chain takes over.
    const models = {
      object: "list",
      data: [
        { id: "neg-model", status: { value: "unloaded", args: ["--ctx-size", "-1"] } },
        { id: "zero-model", status: { value: "unloaded", args: ["--ctx-size=0"] } },
      ],
    }
    const { behavior } = setup("router", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await behavior.contextSize("neg-model")).toBe(128_000)
    expect(await behavior.contextSize("zero-model")).toBe(128_000)
  })

  it("router: degrades to the fallback when the models-list fetch fails", async () => {
    // routerContext's models=[] catch — a failing /v1/models
    // must not break context detection (status still answers via /props).
    const { behavior } = setup("router", {
      models: networkError(),
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await behavior.contextSize("router-model-8b")).toBe(128_000)
  })

  it("coerces malformed server-reported numbers", async () => {
    // Legal JSON can carry strings/floats/non-positives in numeric fields;
    // none may reach limit.context as a non-integer (host schema is Int).
    const models = {
      object: "list",
      data: [
        { id: "str-meta", object: "model", meta: { n_ctx: "8192" } },
        { id: "float-meta", object: "model", meta: { n_ctx: 8192.7 } },
        { id: "neg-meta", object: "model", meta: { n_ctx: -5 } },
        { id: "float-len", object: "model", max_model_len: 4096.9 },
      ],
    }
    const single = setup("single", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    // String rejected -> props 404 -> fallback default.
    expect(await single.behavior.contextSize("str-meta")).toBe(128_000)
    // Float truncates to an integer.
    expect(await single.behavior.contextSize("float-meta")).toBe(8192)
    expect(await single.behavior.contextSize("neg-meta")).toBe(128_000)

    const legacy = setup("legacy", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await legacy.behavior.contextSize("float-len")).toBe(4096)

    // A string n_ctx in /props is rejected the same way.
    const strProps = setup("single", {
      models: { object: "list", data: [] },
      modelProps: () => ({ body: { n_ctx: "4096" } }),
    })
    expect(await strProps.behavior.contextSize("whatever")).toBe(128_000)
  })

  it("router: parses --fit-ctx value form (defensive) and degrades on the boolean form", async () => {
    // Upstream llama.cpp's --fit-ctx is a boolean flag (never observed with a
    // value in real router args); the value form is handled defensively, and
    // the boolean form degrades through the fallback chain via NaN.
    const models = {
      object: "list",
      data: [
        { id: "fit-model", status: { value: "unloaded", args: ["--fit-ctx", "32000"] } },
        { id: "flag-model", status: { value: "unloaded", args: ["--fit-ctx", "--swa-full"] } },
        { id: "plain-model", status: { value: "unloaded", args: ["--model", "/m.gguf"] } },
      ],
    }
    const { behavior } = setup("router", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await behavior.contextSize("fit-model")).toBe(32000)
    expect(await behavior.contextSize("flag-model")).toBe(128_000)
    expect(await behavior.contextSize("plain-model")).toBe(128_000)
  })

  it("swap and generic: meta.n_ctx from the models list", async () => {
    const swap = setup("llama-swap", { models: SWAP_MODELS })
    expect(await swap.behavior.contextSize("swap-local-8b")).toBe(32768)
    expect(await swap.behavior.contextSize("swap-peer-70b")).toBe(128_000) // peer has no meta.n_ctx

    const generic = setup("generic", { models: GENERIC_MODELS })
    expect(await generic.behavior.contextSize("foreign-model")).toBe(128_000)
  })

  it("honors the contextSize override and defaultContextSize option", async () => {
    const overridden = setup(
      "generic",
      { models: GENERIC_MODELS },
      { overrides: { "foreign-model": { contextSize: 4096 } } },
    )
    expect(await overridden.behavior.contextSize("foreign-model")).toBe(4096)

    const customFallback = setup("generic", { models: GENERIC_MODELS }, { defaultContextSize: 8192 })
    expect(await customFallback.behavior.contextSize("foreign-model")).toBe(8192)
  })

  it("never rejects — degrades to the fallback", async () => {
    const { behavior } = setup("single", {})
    expect(await behavior.contextSize("missing")).toBe(128_000)
  })
})

// ---------------------------------------------------------------------------
// Reasoning & tools
// ---------------------------------------------------------------------------

describe("reasoningLevels", () => {
  it("narrows to chat_template_caps levels when declared", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_reasoning_effort: true, reasoning_effort_levels: ["low", "high"] },
      }),
    })
    expect(await behavior.reasoningLevels("test-model-7b")).toEqual(["low", "high"])
  })

  it("offers every level when the server cannot narrow", async () => {
    const { behavior } = setup("single", { modelProps: () => SINGLE_PROPS, models: SINGLE_MODELS })
    expect(await behavior.reasoningLevels("test-model-7b")).toEqual([...THINKING_LEVELS])
  })

  it("treats a non-boolean supports_reasoning_effort as not reported", async () => {
    // `1` must not narrow levels via chat_template_caps; the models list
    // still gets its chance.
    const models = {
      object: "list",
      data: [
        {
          id: "test-model-7b",
          capabilities: { reasoning: true, reasoning_efforts: ["medium"] },
        },
      ],
    }
    const { behavior } = setup("single", {
      models,
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_reasoning_effort: 1, reasoning_effort_levels: ["low"] },
      }),
    })
    expect(await behavior.reasoningLevels("test-model-7b")).toEqual(["medium"])
  })

  it("offers no levels when chat_template_caps declares no effort support", async () => {
    // An explicit `supports_reasoning_effort: false` must not fall through
    // to capabilities.reasoning_efforts or the THINKING_LEVELS fallback.
    const models = {
      object: "list",
      data: [
        {
          id: "test-model-7b",
          capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] },
        },
      ],
    }
    const { behavior } = setup("single", {
      models,
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_reasoning_effort: false, reasoning_effort_levels: ["low", "high"] },
      }),
    })
    expect(await behavior.reasoningLevels("test-model-7b")).toEqual([])
  })

  it("reads capabilities.reasoning_efforts from the models list", async () => {
    const models = {
      object: "list",
      data: [
        {
          id: "efforts-model",
          object: "model",
          capabilities: { reasoning: true, reasoning_efforts: ["medium", "high"] },
        },
      ],
    }
    const { behavior } = setup("legacy", { models })
    expect(await behavior.reasoningLevels("efforts-model")).toEqual(["medium", "high"])
  })

  it("reads llama-swap metadata without triggering loads", async () => {
    const { behavior, calls } = setup("llama-swap", { models: SWAP_MODELS })
    expect(await behavior.reasoningLevels("swap-local-8b")).toEqual(["low", "medium", "high"])
    expect(calls.every((c) => !c.url.includes("/props"))).toBe(true)
  })

  it("degrades to every level on failure", async () => {
    const { behavior } = setup("llama-swap", {})
    expect(await behavior.reasoningLevels("missing")).toEqual([...THINKING_LEVELS])
  })

  it("sanitizes malformed chat_template_caps levels (non-strings, empties, duplicates)", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: {
          supports_reasoning_effort: true,
          reasoning_effort_levels: ["low", "", 42, null, "low", "high", undefined],
        },
      }),
    })
    expect(await behavior.reasoningLevels("test-model-7b")).toEqual(["low", "high"])
  })

  it("falls back to THINKING_LEVELS when chat_template_caps levels are all malformed", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_reasoning_effort: true, reasoning_effort_levels: ["", 42, null] },
      }),
    })
    expect(await behavior.reasoningLevels("test-model-7b")).toEqual([...THINKING_LEVELS])
  })

  it("sanitizes capabilities.reasoning_efforts and de-duplicates", async () => {
    const models = {
      object: "list",
      data: [
        {
          id: "efforts-model",
          object: "model",
          capabilities: { reasoning: true, reasoning_efforts: ["high", "high", "", 7, "low"] },
        },
        {
          id: "all-malformed",
          object: "model",
          capabilities: { reasoning: true, reasoning_efforts: ["", null, 3] },
        },
      ],
    }
    const { behavior } = setup("legacy", { models })
    expect(await behavior.reasoningLevels("efforts-model")).toEqual(["high", "low"])
    expect(await behavior.reasoningLevels("all-malformed")).toEqual([...THINKING_LEVELS])
  })

  it("sanitizes llama-swap metadata levels and falls back on an empty list", async () => {
    const models = {
      object: "list",
      data: [
        {
          id: "dup-model",
          meta: {
            llamaswap: { type: "local", supports_reasoning: true, reasoning_effort_levels: ["low", "low", "", 9] },
          },
        },
        {
          id: "empty-model",
          meta: { llamaswap: { type: "local", supports_reasoning: true, reasoning_effort_levels: [] } },
        },
      ],
    }
    const { behavior } = setup("llama-swap", { models })
    expect(await behavior.reasoningLevels("dup-model")).toEqual(["low"])
    expect(await behavior.reasoningLevels("empty-model")).toEqual([...THINKING_LEVELS])
  })
})

describe("supportsReasoning", () => {
  it("reads llama-swap metadata and capability flags", async () => {
    const swap = setup("llama-swap", { models: SWAP_MODELS })
    expect(await swap.behavior.supportsReasoning("swap-local-8b")).toBe(true)
    expect(await swap.behavior.supportsReasoning("swap-peer-70b")).toBe(false)

    const llama = setup("legacy", { models: LLAMA_MODELS })
    expect(await llama.behavior.supportsReasoning("test-model-7b")).toBe(true)

    const noReason = setup("generic", {
      models: { object: "list", data: [{ id: "plain", capabilities: { reasoning: false } }] },
    })
    expect(await noReason.behavior.supportsReasoning("plain")).toBe(false)
  })

  it("treats non-boolean capability flags as not reported for reasoning and tools", async () => {
    // `1`/`"false"` in the flag object must not flip reasoning/tools.
    const { behavior } = setup("generic", {
      models: { object: "list", data: [{ id: "plain", capabilities: { reasoning: 1, tools: "false" } }] },
    })
    expect(await behavior.supportsReasoning("plain")).toBe(false) // generic default, not `1`
    expect(await behavior.toolsSupported("plain")).toBeUndefined() // not `"false"` (truthy string)

    const llamaSwap = setup("llama-swap", {
      models: {
        object: "list",
        data: [{ id: "swap-m", meta: { llamaswap: { type: "local", supports_reasoning: 0 } } }],
      },
    })
    // Non-boolean meta flag is not reported: the family default applies.
    expect(await llamaSwap.behavior.supportsReasoning("swap-m")).toBe(true)
  })

  it("defaults per mode when unknown: true for the llama.cpp family, false for generic", async () => {
    const family = setup("router", { models: GENERIC_MODELS })
    expect(await family.behavior.supportsReasoning("foreign-model")).toBe(true)

    // Generic (unknown-shape) servers report nothing about reasoning; the
    // plugin must not advertise variants there.
    const generic = setup("generic", { models: GENERIC_MODELS })
    expect(await generic.behavior.supportsReasoning("foreign-model")).toBe(false)
  })
})

describe("toolsSupported", () => {
  it("reads chat_template_caps for the llama.cpp family", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_tool_calls: true },
      }),
    })
    expect(await behavior.toolsSupported("test-model-7b")).toBe(true)
  })

  it("treats non-boolean chat_template_caps tool flags as not reported", async () => {
    // `1` must not assert tool support; fall through to the models list.
    const { behavior } = setup("single", {
      models: { object: "list", data: [{ id: "test-model-7b", capabilities: { tools: false } }] },
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_tool_calls: 1 },
      }),
    })
    expect(await behavior.toolsSupported("test-model-7b")).toBe(false)

    const stringy = setup("single", {
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_tool_calls: "false" },
      }),
    })
    expect(await stringy.behavior.toolsSupported("test-model-7b")).toBeUndefined()
  })

  it("degrades to undefined when both sources fail", async () => {
    // A failing models list (and no props source) yields undefined, not a throw.
    const { behavior } = setup("generic", { models: networkError() })
    expect(await behavior.toolsSupported("foreign-model")).toBeUndefined()
  })

  it("reads the older supports_tools flag when supports_tool_calls is absent", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({
        ...SINGLE_PROPS,
        chat_template_caps: { supports_tools: true },
      }),
    })
    expect(await behavior.toolsSupported("test-model-7b")).toBe(true)
  })

  it("falls back to capability flags and reports undefined when unknown", async () => {
    const llama = setup("legacy", {
      models: LLAMA_MODELS,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await llama.behavior.toolsSupported("test-model-7b")).toBe(true)

    const generic = setup("generic", { models: GENERIC_MODELS })
    expect(await generic.behavior.toolsSupported("foreign-model")).toBeUndefined()
  })

  it("reads tools from a capabilities string array (ik_llama.cpp)", async () => {
    // The array form must map "tools" to tool support, not fall through to undefined.
    const { behavior } = setup("legacy", { models: IK_LEGACY_MODELS })
    expect(await behavior.toolsSupported("ik-model-7b")).toBe(true)

    const noTools = setup("generic", {
      models: { object: "list", data: [{ id: "plain", capabilities: ["multimodal"] }] },
    })
    expect(await noTools.behavior.toolsSupported("plain")).toBeUndefined()
  })

  it("reads reasoning and embedding from capabilities string arrays", async () => {
    const reasoning = setup("generic", {
      models: { object: "list", data: [{ id: "thinker", capabilities: ["reasoning"] }] },
    })
    expect(await reasoning.behavior.supportsReasoning("thinker")).toBe(true)

    expect(isEmbeddingModel({ id: "embed", capabilities: ["embedding"] })).toBe(true)
    expect(isEmbeddingModel({ id: "chat", capabilities: ["tools"] })).toBe(false)
    expect(isEmbeddingModel({ id: "embed", capabilities: { embedding: 1 } as never })).toBe(false)
  })

  it("degrades on capabilities: null instead of throwing", async () => {
    // `"capabilities": null` must be treated as "not reported", not crash.
    expect(isEmbeddingModel({ id: "null-caps", capabilities: null as never })).toBe(false)
    const { behavior } = setup("generic", {
      models: { object: "list", data: [{ id: "null-caps", capabilities: null }] },
    })
    await expect(behavior.toolsSupported("null-caps")).resolves.toBeUndefined()
    await expect(behavior.supportsReasoning("null-caps")).resolves.toBe(false)
    await expect(behavior.reasoningLevels("null-caps")).resolves.toEqual([])
  })

  it("keeps detection over the tools override", async () => {
    // props report tool support; the override must NOT flip it.
    const { behavior } = setup(
      "single",
      {
        modelProps: () => ({
          ...SINGLE_PROPS,
          chat_template_caps: { supports_tool_calls: true },
        }),
      },
      { overrides: { "test-model-7b": { tools: false } } },
    )
    expect(await behavior.toolsSupported("test-model-7b")).toBe(true)
  })

  it("applies the tools override only when detection reported nothing", async () => {
    const models = { object: "list", data: [{ id: "silent-model", object: "model" }] }
    const forced = setup("generic", { models }, { overrides: { "silent-model": { tools: true } } })
    expect(await forced.behavior.toolsSupported("silent-model")).toBe(true)

    const stripped = setup("generic", { models }, { overrides: { "silent-model": { tools: false } } })
    expect(await stripped.behavior.toolsSupported("silent-model")).toBe(false)

    const bare = setup("generic", { models }, {})
    expect(await bare.behavior.toolsSupported("silent-model")).toBeUndefined()
  })

  it("applies the reasoning override only when detection reported nothing", async () => {
    const detected = setup(
      "generic",
      { models: LLAMA_MODELS },
      { overrides: { "test-model-7b": { reasoning: false } } },
    )
    expect(await detected.behavior.supportsReasoning("test-model-7b")).toBe(true)

    const models = { object: "list", data: [{ id: "silent-model", object: "model" }] }
    const overridden = setup("generic", { models }, { overrides: { "silent-model": { reasoning: false } } })
    expect(await overridden.behavior.supportsReasoning("silent-model")).toBe(false)
    expect(await overridden.behavior.reasoningLevels("silent-model")).toEqual([])

    const bareFamily = setup("router", { models }, {})
    expect(await bareFamily.behavior.supportsReasoning("silent-model")).toBe(true)
    const bareGeneric = setup("generic", { models }, {})
    expect(await bareGeneric.behavior.supportsReasoning("silent-model")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

describe("lifecycle — llama.cpp family", () => {
  it("single: load POSTs /models/load and polls until loaded", async () => {
    let loaded = false
    const { behavior, calls } = setup("single", {
      models: SINGLE_MODELS,
      modelProps: () => (loaded ? PROPS_LOADED : { status: 404, body: PROPS_NOT_SERVED }),
      post: {
        "/models/load": () => {
          loaded = true
          return { body: {} }
        },
      },
    })
    await behavior.load("test-model-7b")
    expect(loaded).toBe(true)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/load"))).toBe(true)
  })

  it("single: skips the POST when the model is already loaded", async () => {
    const { behavior, calls } = setup("single", { modelProps: () => PROPS_LOADED })
    await expect(behavior.load("test-model-7b")).resolves.toEqual({ outcome: "already-loaded" })
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("single: unload is a no-op (server-process lifecycle)", async () => {
    const { behavior, calls } = setup("single", { modelProps: () => PROPS_LOADED })
    expect(behavior.supportsUnload).toBe(false)
    await expect(behavior.unload("test-model-7b")).resolves.toEqual({ outcome: "skipped", reason: "unsupported" })
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("router: unload POSTs /models/unload and polls until unloaded", async () => {
    let loaded = true
    const { behavior, calls } = setup("router", {
      props: ROUTER_PROPS,
      models: ROUTER_MODELS,
      modelProps: () => (loaded ? PROPS_LOADED : { status: 404, body: PROPS_NOT_SERVED }),
      post: {
        "/models/unload": () => {
          loaded = false
          return { body: {} }
        },
      },
    })
    expect(behavior.supportsUnload).toBe(true)
    await behavior.unload("router-model-8b")
    expect(loaded).toBe(false)
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/unload"))).toBe(true)
  })

  it("router: unload accepts a transition to sleeping as terminal", async () => {
    let sleeping = false
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      models: ROUTER_MODELS,
      modelProps: () => (sleeping ? PROPS_SLEEPING : PROPS_LOADED),
      post: {
        "/models/unload": () => {
          sleeping = true
          return { body: {} }
        },
      },
    })
    // Without sleeping-as-terminal this polls until the 1000 ms timeout.
    await expect(behavior.unload("router-model-8b")).resolves.toEqual({ outcome: "unloaded" })
    expect(sleeping).toBe(true)
  })

  it("router: skips unload for models that are not loaded", async () => {
    const { behavior, calls } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    await expect(behavior.unload("router-model-8b")).resolves.toEqual({ outcome: "already-unloaded" })
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("router: proceeds with unload when the pre-check status is unknown", async () => {
    // Transient /props failure (network error) maps to "unknown", which says
    // nothing about residency — the unload POST must still be issued, and
    // polling then sees the model gone.
    let propsCalls = 0
    const { behavior, calls } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => {
        propsCalls += 1
        return propsCalls === 1 ? networkError() : { status: 404, body: PROPS_NOT_SERVED }
      },
      post: { "/models/unload": { body: {} } },
    })
    await expect(behavior.unload("router-model-8b")).resolves.toEqual({ outcome: "unloaded" })
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/unload"))).toBe(true)
    expect(propsCalls).toBeGreaterThanOrEqual(2)
  })

  it("router: succeeds when an unload POST failure re-checks as unloaded (409 race)", async () => {
    // Pre-check: loaded. POST: 409 (a concurrent unload won). Re-check:
    // unloaded — the model is already gone, so this must resolve, not throw.
    let propsCalls = 0
    const { behavior, calls } = setup("router", {
      props: ROUTER_PROPS,
      models: ROUTER_MODELS,
      modelProps: () => {
        propsCalls += 1
        return propsCalls === 1 ? PROPS_LOADED : { status: 404, body: PROPS_NOT_SERVED }
      },
      post: { "/models/unload": { status: 409, body: { error: { message: "already unloading" } } } },
    })
    await expect(behavior.unload("router-model-8b")).resolves.toEqual({ outcome: "unloaded" })
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/models/unload"))).toBe(true)
    expect(propsCalls).toBe(2)
  })

  it("router: throws when an unload POST failure re-checks as still loaded", async () => {
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => PROPS_LOADED,
      post: { "/models/unload": { status: 500, body: { error: { message: "boom" } } } },
    })
    await expect(behavior.unload("router-model-8b")).rejects.toThrow(/Model unload failed/)
  })

  it("router: polls when an unload POST failure re-checks as unknown", async () => {
    // Pre-check: loaded. POST fails. Re-check: transport failure -> unknown
    // (says nothing about residency, so poll rather than report failure).
    // Poll: unloaded.
    let propsCalls = 0
    const { behavior } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => {
        propsCalls += 1
        if (propsCalls === 1) return PROPS_LOADED
        if (propsCalls === 2) return networkError()
        return { status: 404, body: PROPS_NOT_SERVED }
      },
      post: { "/models/unload": { status: 500, body: { error: { message: "boom" } } } },
    })
    await expect(behavior.unload("router-model-8b")).resolves.toEqual({ outcome: "unloaded" })
    expect(propsCalls).toBeGreaterThanOrEqual(3)
  })

  it("throws when loading fails (status failed)", async () => {
    const { behavior } = setup("single", {
      modelProps: () => PROPS_FAILED,
      post: { "/models/load": { body: {} } },
    })
    await expect(behavior.load("test-model-7b")).rejects.toThrow(/loading failed/)
  })

  it("throws when loading times out", async () => {
    const { behavior } = setup("single", {
      modelProps: () => PROPS_LOADING, // stays "loading" forever
      post: { "/models/load": { body: {} } },
    })
    await expect(behavior.load("test-model-7b")).rejects.toThrow(/timed out after 1000 ms/)
  })

  it("bounds the worst-case load wait to ONE load budget (shared deadline)", async () => {
    // The load POST consumes most of the budget (550 of 600 ms on the
    // virtual clock). With a shared deadline the status poll must end with
    // that budget (plus at most one poll overshoot) — a fresh full window
    // after the POST would land at ~1150 ms (~2x).
    let postDone = false
    const { behavior, clock } = setup(
      "single",
      (virtualClock) => (url, method) => {
        if (method === "POST" && url.endsWith("/models/load")) {
          postDone = true
          virtualClock.advance(550)
          return { body: {} }
        }
        if (url.includes("/props?model="))
          return postDone ? { body: PROPS_LOADING } : { status: 404, body: PROPS_NOT_SERVED }
        return undefined
      },
      { loadPollTimeoutMs: 600 },
    )
    let thrownAt = -1
    let message = ""
    try {
      await behavior.load("test-model-7b")
    } catch (err) {
      thrownAt = clock.now()
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain("timed out")
    expect(thrownAt).toBeLessThanOrEqual(700)
  })

  it("gives the first confirmation probe a floor after a load landing near the deadline", async () => {
    // The load POST consumes all but 2 ms of the 1000 ms budget on the
    // virtual clock. The first confirmation probe must still get a real
    // HTTP round-trip chance (>= 250 ms, not the 2 ms remainder): a hanging
    // probe must therefore take ~250 ms of real time before the client
    // aborts it, instead of timing out almost immediately.
    let time = 0
    let propsCalls = 0
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === "POST" && url.endsWith("/models/load")) {
        time += 998
        return Promise.resolve(new Response("{}", { status: 200 }))
      }
      if (url.includes("/props?model=")) {
        propsCalls += 1
        if (propsCalls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify(PROPS_NOT_SERVED), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          )
        }
        return hangingFetch(init)
      }
      return Promise.resolve(new Response("not found", { status: 404 }))
    })
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 5000 })
    const behavior = behaviorFor("single", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 100,
      loadPollTimeoutMs: 1000,
      sleep: async (ms) => {
        time += ms
      },
      now: () => time,
    })
    const started = Date.now()
    await expect(behavior.load("test-model-7b")).rejects.toThrow(/timed out/)
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(200)
    expect(elapsed).toBeLessThan(2000)
    // The first confirmation probe was attempted (not skipped on a spent
    // budget) and a second, remaining-budget probe followed it.
    expect(propsCalls).toBeGreaterThanOrEqual(3)
  })

  it("bounds the worst-case router unload wait to ONE load budget (deadline before pre-check)", async () => {
    // The status pre-check consumes most of the budget (550 of 600 ms on the
    // virtual clock). With the deadline set before the pre-check, the poll
    // must end with that budget — a fresh window after the pre-check would
    // land at ~1150 ms (~2x).
    let preChecked = false
    const { behavior, clock } = setup(
      "router",
      (virtualClock) => (url, method) => {
        if (method === "POST" && url.endsWith("/models/unload")) return { body: {} }
        if (url.includes("/props?model=")) {
          if (!preChecked) {
            preChecked = true
            virtualClock.advance(550)
            return { body: PROPS_LOADED }
          }
          return { body: PROPS_LOADING } // never unloads
        }
        return undefined
      },
      { loadPollTimeoutMs: 600 },
    )
    let thrownAt = -1
    let message = ""
    try {
      await behavior.unload("router-model-8b")
    } catch (err) {
      thrownAt = clock.now()
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain("timed out")
    expect(thrownAt).toBeLessThanOrEqual(700)
  })

  it("accepts a load that lands exactly on the deadline", async () => {
    // The virtual clock advances 100 ms per poll (interval 100, timeout
    // 1000): the 11th status probe lands on the deadline. It must be
    // checked before the timeout fires, not discarded after the sleep.
    let polls = 0
    const { behavior } = setup("single", {
      modelProps: () => {
        polls += 1
        return polls > 10 ? PROPS_LOADED : PROPS_LOADING
      },
      post: { "/models/load": { body: {} } },
    })
    await expect(behavior.load("test-model-7b")).resolves.toEqual({ outcome: "loaded" })
    expect(polls).toBeGreaterThan(10)
  })

  it("wraps POST failures", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
      post: { "/models/load": { status: 500, body: { error: { message: "no route" } } } },
    })
    await expect(behavior.load("test-model-7b")).rejects.toThrow(/Model loading failed/)
  })

  it("polls instead of failing when a concurrent load wins the POST race (409)", async () => {
    // Pre-check: unloaded. POST: 409 "already loading" (another caller won).
    // Re-check: loading. Poll: loaded. Must resolve, not throw.
    let propsCalls = 0
    const { behavior } = setup("single", {
      modelProps: () => {
        propsCalls += 1
        if (propsCalls === 1) return { status: 404, body: PROPS_NOT_SERVED }
        if (propsCalls === 2) return PROPS_LOADING
        return PROPS_LOADED
      },
      post: { "/models/load": { status: 409, body: { error: { message: "already loading" } } } },
    })
    await expect(behavior.load("test-model-7b")).resolves.toEqual({ outcome: "loaded" })
    expect(propsCalls).toBeGreaterThanOrEqual(3)
  })

  it("polls instead of failing when a POST failure is re-checked as unknown", async () => {
    // Pre-check: unloaded. POST: fails. Re-check: transport failure -> "unknown"
    // (says nothing about load state, so it must not surface as terminal).
    // Poll: loaded. Must resolve, not throw "Model loading failed".
    let propsCalls = 0
    const { behavior } = setup("single", {
      modelProps: () => {
        propsCalls += 1
        if (propsCalls === 1) return { status: 404, body: PROPS_NOT_SERVED }
        if (propsCalls === 2) return networkError()
        return PROPS_LOADED
      },
      post: { "/models/load": { status: 500, body: { error: { message: "boom" } } } },
    })
    await expect(behavior.load("test-model-7b")).resolves.toEqual({ outcome: "loaded" })
    expect(propsCalls).toBeGreaterThanOrEqual(3)
  })

  it("honors a caller abort during the blocking load POST", async () => {
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === "POST" && url.endsWith("/models/load")) {
        // Hang until the request's combined signal aborts.
        return hangingFetch(init)
      }
      if (url.includes("/props?model=")) {
        return Promise.resolve(
          new Response(JSON.stringify(PROPS_NOT_SERVED), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        )
      }
      return Promise.resolve(new Response("not found", { status: 404 }))
    })
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("single", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 1000,
      sleep: async () => {},
      now: () => 0,
    })
    const controller = new AbortController()
    const loading = behavior.load("test-model-7b", controller.signal)
    setTimeout(() => controller.abort(), 10)
    await expect(loading).rejects.toBeInstanceOf(CancelledError)
  })

  it("turns a caller abort during a status probe into CancelledError", async () => {
    // The pre-check probe hangs until the request signal aborts. With the
    // caller's signal threaded into status(), the abort ends the load as
    // cancelled instead of waiting out the client timeout as "unknown".
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      if (String(input).includes("/props?model=")) {
        return hangingFetch(init)
      }
      return Promise.resolve(new Response("not found", { status: 404 }))
    })
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 5000 })
    const behavior = behaviorFor("single", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 5000,
      sleep: async () => {},
      now: () => Date.now(),
    })
    const controller = new AbortController()
    const started = Date.now()
    const loading = behavior.load("test-model-7b", controller.signal)
    setTimeout(() => controller.abort(), 10)
    await expect(loading).rejects.toBeInstanceOf(CancelledError)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it("bounds a slow status pre-check by the load deadline, not the request timeout", async () => {
    // Every props probe hangs until its request timeout fires. The load
    // budget (100 ms) must cap the pre-check: without deadline threading
    // the probe would wait the full 5 s client timeout instead.
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      if (String(input).includes("/props?model=")) {
        return hangingFetch(init)
      }
      if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 200 }))
      return Promise.resolve(new Response("not found", { status: 404 }))
    })
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 5000 })
    const behavior = behaviorFor("single", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 100,
      sleep: async () => {},
      now: () => Date.now(),
    })
    const started = Date.now()
    await expect(behavior.load("test-model-7b")).rejects.toThrow(/timed out/)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it("bounds a slow poll probe during unload by the load deadline", async () => {
    let propsCalls = 0
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/props?model=")) {
        propsCalls += 1
        if (propsCalls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify(PROPS_LOADED), { headers: { "content-type": "application/json" } }),
          )
        }
        return hangingFetch(init)
      }
      if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 200 }))
      return Promise.resolve(new Response("not found", { status: 404 }))
    })
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 5000 })
    const behavior = behaviorFor("router", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 100,
      sleep: async () => {},
      now: () => Date.now(),
    })
    const started = Date.now()
    await expect(behavior.unload("router-model-8b")).rejects.toThrow(/timed out/)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it("unload rides through a transient 'failed' status (teardown artifact)", async () => {
    // Real routers transiently answer HTTP 500 ("proxy error: Could not
    // establish connection") while the model process is being torn down.
    // pollStatus must keep polling for the unload target instead of failing
    // fast — the model is simply not reachable mid-teardown. (A load still
    // fails fast on "failed" — see "throws when loading fails" above.)
    let postDone = false
    let transientSeen = false
    const { behavior } = setup(
      "router",
      () => (url, method) => {
        if (method === "POST" && url.endsWith("/models/unload")) {
          postDone = true
          return { body: {} }
        }
        if (url.endsWith("/health")) return { body: { status: "ok" } }
        if (url.endsWith("/props")) return { body: ROUTER_PROPS }
        if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
        if (url.includes("/props?model=")) {
          if (!postDone) return { body: PROPS_LOADED }
          if (!transientSeen) {
            transientSeen = true
            return { status: 500, text: "proxy error: Could not establish connection" }
          }
          return { status: 404, body: PROPS_NOT_SERVED }
        }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await behavior.unload("router-model-8b")
    // The transient 500 was actually hit and ridden through.
    expect(transientSeen).toBe(true)
  })
})

describe("lifecycle — llama-swap", () => {
  it("load GETs /upstream/{id} bounded by the load timeout, then polls", async () => {
    let ready = false
    const { behavior, calls } = setup(
      "llama-swap",
      () => (url, method) => {
        if (url.includes("/upstream/")) {
          ready = true
          return { body: {} }
        }
        if (method === "GET" && url.endsWith("/running")) {
          return { body: { running: ready ? [{ model: "swap-local-8b", state: "ready" }] : [] } }
        }
        if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await behavior.load("swap-local-8b")
    expect(ready).toBe(true)
    expect(calls.some((c) => c.url.includes("/upstream/swap-local-8b"))).toBe(true)
  })

  it("bounds the worst-case load wait to ONE load budget", async () => {
    // The blocking upstream GET consumes most of the load budget (550 of
    // 600 ms here, simulated on the virtual clock). With a shared deadline
    // the status poll must end with that budget (plus at most one poll
    // overshoot) — a fresh full window would land at ~1150 ms (~2x).
    const { behavior, clock } = setup(
      "llama-swap",
      (virtualClock) => (url) => {
        if (url.includes("/upstream/")) {
          virtualClock.advance(550) // the blocking wait "consumes" most of the budget
          return { body: {} }
        }
        if (url.endsWith("/running")) return { body: { running: [{ model: "swap-local-8b", state: "starting" }] } }
        if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
        return undefined
      },
      { loadPollTimeoutMs: 600 },
    )
    let thrownAt = -1
    let message = ""
    try {
      await behavior.load("swap-local-8b")
    } catch (err) {
      thrownAt = clock.now()
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain("timed out")
    // Shared deadline: budget (600) + at most one poll interval (100).
    expect(thrownAt).toBeLessThanOrEqual(700)
  })

  it("bounds the worst-case swap unload wait to ONE load budget (deadline before pre-checks)", async () => {
    // The peer/status pre-checks consume most of the budget (550 of 600 ms
    // on the virtual clock, on the first /v1/models fetch). With the
    // deadline set before the pre-checks, the poll must end with that
    // budget — a fresh window after them would land at ~1150 ms (~2x).
    let modelsServed = false
    const { behavior, clock } = setup(
      "llama-swap",
      (virtualClock) => (url, method) => {
        if (method === "POST" && url.includes("/api/models/unload/")) return { body: {} }
        if (url.endsWith("/v1/models")) {
          if (!modelsServed) {
            modelsServed = true
            virtualClock.advance(550)
          }
          return { body: SWAP_MODELS }
        }
        if (url.endsWith("/running")) return { body: { running: [{ model: "swap-local-8b", state: "ready" }] } }
        return undefined
      },
      { loadPollTimeoutMs: 600 },
    )
    let thrownAt = -1
    let message = ""
    try {
      await behavior.unload("swap-local-8b")
    } catch (err) {
      thrownAt = clock.now()
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain("timed out")
    expect(thrownAt).toBeLessThanOrEqual(700)
  })

  it("unload POSTs /api/models/unload/{id} and polls until the list reflects it", async () => {
    let loaded = true
    const { behavior } = setup(
      "llama-swap",
      () => (url, method) => {
        if (method === "POST" && url.includes("/api/models/unload/")) {
          loaded = false
          return { body: {} }
        }
        if (url.endsWith("/running")) {
          return { body: { running: loaded ? [{ model: "swap-local-8b", state: "ready" }] : [] } }
        }
        if (url.endsWith("/v1/models")) {
          // llama-swap stops reporting the model as loaded once it is gone.
          const models = structuredClone(SWAP_MODELS) as {
            object: string
            data: Array<{ id: string; status?: { value: string } }>
          }
          const local = models.data.find((m) => m.id === "swap-local-8b")
          if (local?.status) local.status.value = loaded ? "loaded" : "unloaded"
          return { body: models }
        }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await behavior.unload("swap-local-8b")
    expect(loaded).toBe(false)
  })

  it("skips swap unload when the model is already unloaded", async () => {
    const models = structuredClone(SWAP_MODELS) as {
      object: string
      data: Array<{ id: string; status?: { value: string } }>
    }
    const local = models.data.find((m) => m.id === "swap-local-8b")
    if (local?.status) local.status.value = "unloaded"
    const { behavior, calls } = setup(
      "llama-swap",
      () => (url, method) => {
        if (method === "POST" && url.includes("/api/models/unload/")) return { body: {} }
        if (url.endsWith("/running")) return { body: { running: [] } }
        if (url.endsWith("/v1/models")) return { body: models }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await behavior.unload("swap-local-8b")
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("proceeds with swap unload when the status is unknown", async () => {
    // The pre-check returns only for unloaded/unmanaged: when both status
    // endpoints fail (unknown), the POST is still attempted.
    let modelsCalls = 0
    let unloaded = false
    const { behavior, calls } = setup(
      "llama-swap",
      () => (url, method) => {
        if (method === "POST" && url.includes("/api/models/unload/")) {
          unloaded = true
          return { body: {} }
        }
        if (url.endsWith("/running")) return unloaded ? { body: { running: [] } } : networkError()
        if (url.endsWith("/v1/models")) {
          modelsCalls += 1
          // First three calls (unload's peer check, then the status
          // pre-check's peer + models probes) fail; the poll after the POST
          // sees the model gone.
          if (modelsCalls <= 3) return networkError()
          const models = structuredClone(SWAP_MODELS) as {
            object: string
            data: Array<{ id: string; status?: { value: string } }>
          }
          const local = models.data.find((m) => m.id === "swap-local-8b")
          if (local?.status) local.status.value = "unloaded"
          return { body: models }
        }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await behavior.unload("swap-local-8b")
    expect(unloaded).toBe(true)
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/api/models/unload/"))).toBe(true)
  })

  it("reports swap unload failures honestly", async () => {
    // The swap unload POST failure path — a 500 must surface
    // as "Model unload failed", not a silent success.
    const { behavior } = setup(
      "llama-swap",
      () => (url, method) => {
        if (method === "POST" && url.includes("/api/models/unload/")) {
          return { status: 500, body: { error: { message: "boom" } } }
        }
        if (url.endsWith("/running")) return { body: { running: [{ model: "swap-local-8b", state: "ready" }] } }
        if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await expect(behavior.unload("swap-local-8b")).rejects.toThrow(/Model unload failed/)
  })

  it("skips swap unload for a model that is still loading", async () => {
    // Mirrors the router guard: transitional states get no unload POST.
    const { behavior, calls } = setup("llama-swap", {
      models: SWAP_MODELS,
      running: { running: [{ model: "swap-local-8b", state: "starting" }] },
      post: { "/api/models/unload/swap-local-8b": { body: {} } },
    })
    await behavior.unload("swap-local-8b")
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("succeeds when a swap unload POST failure re-checks as unloaded (409 race)", async () => {
    // Pre-check: ready (loaded). POST: 409 (a concurrent unload won) and the
    // model is already gone. Re-check: unloaded — resolve, not throw.
    let unloaded = false
    const { behavior, calls } = setup(
      "llama-swap",
      () => (url, method) => {
        if (method === "POST" && url.includes("/api/models/unload/")) {
          unloaded = true
          return { status: 409, body: { error: { message: "already unloading" } } }
        }
        if (url.endsWith("/running")) {
          return { body: { running: unloaded ? [] : [{ model: "swap-local-8b", state: "ready" }] } }
        }
        if (url.endsWith("/v1/models")) {
          const models = structuredClone(SWAP_MODELS) as {
            object: string
            data: Array<{ id: string; status?: { value: string } }>
          }
          const local = models.data.find((m) => m.id === "swap-local-8b")
          if (local?.status) local.status.value = unloaded ? "unloaded" : "loaded"
          return { body: models }
        }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await expect(behavior.unload("swap-local-8b")).resolves.toEqual({ outcome: "unloaded" })
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/api/models/unload/"))).toBe(true)
  })

  it("reports swap load POST failures honestly", async () => {
    // The non-timeout swapLoad failure branch.
    const { behavior } = setup(
      "llama-swap",
      () => (url, method) => {
        if (method === "GET" && url.includes("/upstream/")) {
          return { status: 500, body: { error: { message: "boom" } } }
        }
        if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
        return undefined
      },
      { loadPollIntervalMs: 10 },
    )
    await expect(behavior.load("swap-local-8b")).rejects.toThrow(/Model loading failed/)
  })

  it("reports swap load timeouts honestly", async () => {
    // The timeout branch of the swapLoad catch in `load.ts`.
    // The blocking upstream GET must respect its timeout and surface
    // "timed out".
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/upstream/")) {
        // Hang until the request timeout aborts the signal.
        return hangingFetch(init)
      }
      if (url.endsWith("/v1/models")) {
        return Promise.resolve(
          new Response(JSON.stringify(SWAP_MODELS), { headers: { "content-type": "application/json" } }),
        )
      }
      return Promise.resolve(new Response("not found", { status: 404 }))
    })
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("llama-swap", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 50, // real-time budget for the blocking GET
    })
    await expect(behavior.load("swap-local-8b")).rejects.toThrow(/timed out/)
  })

  it("skips lifecycle for peer models", async () => {
    const { behavior, calls } = setup("llama-swap", { models: SWAP_MODELS })
    await expect(behavior.load("swap-peer-70b")).resolves.toEqual({ outcome: "skipped", reason: "peer" })
    await expect(behavior.unload("swap-peer-70b")).resolves.toEqual({ outcome: "skipped", reason: "peer" })
    expect(calls.some((c) => c.method === "POST" || c.url.includes("/upstream/"))).toBe(false)
  })
})

describe("diagnostics — provenance", () => {
  it("reports detection sources for a llama.cpp single server", async () => {
    const { behavior } = setup("single", {
      models: SINGLE_MODELS,
      modelProps: () => SINGLE_PROPS,
    })
    const diag = await behavior.resolveModel("test-model-7b")
    expect(diag.contextSize).toEqual({ value: 16384, source: "meta.n_ctx" })
    expect(diag.capabilities).toEqual({ value: ["text"], source: "props.modalities" })
    expect(diag.tools).toEqual({ value: undefined, source: "unknown" })
    expect(diag.reasoning).toEqual({ value: true, source: "llama.cpp-family default" })
    expect(diag.reasoningLevels.source).toBe("THINKING_LEVELS fallback")
  })

  it("reports the --ctx-size source for an unloaded router model", async () => {
    const { behavior } = setup("router", {
      models: ROUTER_MODELS,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    const diag = await behavior.resolveModel("router-model-8b")
    expect(diag.status).toBe("unloaded")
    expect(diag.contextSize).toEqual({ value: 16384, source: "--ctx-size" })
  })

  it("reports override and default fallbacks when detection reports nothing", async () => {
    const { behavior } = setup(
      "generic",
      { models: GENERIC_MODELS },
      {
        overrides: {
          "foreign-model": { contextSize: 8192, tools: false, vision: true, reasoning: true },
        },
      },
    )
    const diag = await behavior.resolveModel("foreign-model")
    expect(diag.contextSize).toEqual({ value: 8192, source: "override.contextSize" })
    expect(diag.tools).toEqual({ value: false, source: "override.tools" })
    expect(diag.reasoning).toEqual({ value: true, source: "override.reasoning" })
    expect(diag.capabilities).toEqual({ value: ["text", "image"], source: "architecture.input_modalities" })
  })

  it("reports defaultContextSize when no source reports a context", async () => {
    const { behavior } = setup("generic", { models: GENERIC_MODELS })
    const diag = await behavior.resolveModel("foreign-model")
    expect(diag.contextSize).toEqual({ value: 128_000, source: "defaultContextSize" })
    expect(diag.reasoning).toEqual({ value: false, source: "generic default" })
  })
})

describe("slots — parallel capacity", () => {
  it("reports total_slots from per-model /props", async () => {
    const { behavior } = setup("legacy", {
      models: LLAMA_MODELS,
      modelProps: () => LLAMA_PROPS,
    })
    expect(await behavior.slots("test-model-7b")).toBe(4)
    expect((await behavior.resolveModel("test-model-7b")).slots).toEqual({
      value: 4,
      source: "props.total_slots",
    })
  })

  it("is unknown when /props reports no total_slots", async () => {
    const { behavior } = setup("single", {
      models: SINGLE_MODELS,
      modelProps: () => SINGLE_PROPS,
    })
    expect((await behavior.resolveModel("test-model-7b")).slots).toEqual({ value: undefined, source: "unknown" })
  })

  it("is unknown (not zero) when the model is not loaded", async () => {
    const { behavior } = setup("router", {
      models: ROUTER_MODELS,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await behavior.slots("router-model-8b")).toBeUndefined()
  })

  it("falls back to the router preset --parallel while unloaded", async () => {
    const models = {
      object: "list",
      data: [
        {
          id: "router-model-8b",
          status: { value: "unloaded", args: ["--model", "/models/test.gguf", "--parallel", "3"] },
        },
      ],
    }
    const { behavior } = setup("router", {
      models,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await behavior.slots("router-model-8b")).toBe(3)
    expect((await behavior.resolveModel("router-model-8b")).slots).toEqual({
      value: 3,
      source: "status.args --parallel",
    })
  })

  it("falls back to the router preset --parallel when /props answers without total_slots", async () => {
    const models = {
      object: "list",
      data: [{ id: "router-model-8b", status: { value: "loaded", args: ["--parallel", "3"] } }],
    }
    const { behavior } = setup("router", {
      models,
      modelProps: () => ({ build_info: "test-build" }),
    })
    expect(await behavior.slots("router-model-8b")).toBe(3)
    expect((await behavior.resolveModel("router-model-8b")).slots).toEqual({
      value: 3,
      source: "status.args --parallel",
    })
  })

  it("parses the --parallel= form from router preset args", async () => {
    const models = {
      object: "list",
      data: [{ id: "router-model-8b", status: { value: "unloaded", args: ["--parallel=2"] } }],
    }
    const { behavior } = setup("router", {
      models,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await behavior.slots("router-model-8b")).toBe(2)
  })

  it("prefers loaded /props total_slots over preset --parallel", async () => {
    const models = {
      object: "list",
      data: [{ id: "router-model-8b", status: { value: "loaded", args: ["--parallel", "2"] } }],
    }
    const { behavior } = setup("router", {
      models,
      modelProps: () => LLAMA_PROPS,
    })
    expect((await behavior.resolveModel("router-model-8b")).slots).toEqual({
      value: 4,
      source: "props.total_slots",
    })
  })

  it("never consults /props for llama-swap", async () => {
    const { behavior, calls } = setup("llama-swap", { models: SWAP_MODELS, props: SWAP_PROPS })
    expect(await behavior.slots("swap-local-8b")).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it("generic mode makes no /props call for slots() or resolveModel()", async () => {
    const { behavior, calls } = setup("generic", { models: GENERIC_MODELS })
    expect(await behavior.slots("foreign-model")).toBeUndefined()
    expect(calls).toHaveLength(0)
    const resolution = await behavior.resolveModel("foreign-model")
    expect(resolution.slots).toEqual({ value: undefined, source: "unknown" })
    expect(calls.some((c) => c.url.includes("/props"))).toBe(false)
  })
})

describe("lifecycle — generic", () => {
  it("load and unload are no-ops", async () => {
    const { behavior, calls } = setup("generic", { models: GENERIC_MODELS })
    expect(behavior.supportsLoad).toBe(false)
    expect(behavior.supportsUnload).toBe(false)
    await expect(behavior.load("foreign-model")).resolves.toEqual({ outcome: "skipped", reason: "unsupported" })
    await expect(behavior.unload("foreign-model")).resolves.toEqual({ outcome: "skipped", reason: "unsupported" })
    expect(calls).toHaveLength(0)
  })

  it("throws CancelledError when load/unload is called with an already-aborted signal", async () => {
    const { behavior, calls } = setup("generic", { models: GENERIC_MODELS })
    const controller = new AbortController()
    controller.abort()
    await expect(behavior.load("foreign-model", controller.signal)).rejects.toBeInstanceOf(CancelledError)
    await expect(behavior.unload("foreign-model", controller.signal)).rejects.toBeInstanceOf(CancelledError)
    expect(calls).toHaveLength(0)
  })
})
