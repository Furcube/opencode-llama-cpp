import { afterEach, describe, expect, it, vi } from "vitest"
import { LlamaApiClient } from "../../src/api/client"
import { behaviorFor, listModalities, type BehaviorOptions, type ModelStatus } from "../../src/servers/behavior"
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

function setup(mode: ServerMode, handlers: ServerHandlers, options: Partial<BehaviorOptions> = {}) {
  const { fetch, calls } = routeFetch(serverRouter(handlers))
  vi.stubGlobal("fetch", fetch)
  const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
  let time = 0
  const behavior = behaviorFor(mode, client, {
    defaultContextSize: 128_000,
    loadPollIntervalMs: 100,
    loadPollTimeoutMs: 1000,
    sleep: async (ms) => {
      time += ms
    },
    now: () => time,
    ...options,
  })
  return { behavior, calls, client }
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

  it("maps unexpected failures to failed", async () => {
    const { behavior } = setup("single", { modelProps: () => ({ status: 500, body: { error: { message: "boom" } } }) })
    expect(await behavior.status("test-model-7b")).toBe("failed")
  })

  it("parses string error codes from props bodies", async () => {
    // Coverage gap: errorCode's string branch — some builds report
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

  it("maps network-level props failures to failed", async () => {
    // Coverage gap: llamaCppStatus's non-HTTP fallback — a network error
    // (classified ApiError without a 404/503 status or body) is "failed".
    const { behavior } = setup("single", { modelProps: () => networkError() })
    expect(await behavior.status("test-model-7b")).toBe("failed")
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

  it("reports unknown when both swap status endpoints fail (D4)", async () => {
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

  it("falls back to the models list when /props?model= fails", async () => {
    // llama.cpp flags: image + video
    const { behavior } = setup("legacy", {
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
      models: LLAMA_MODELS,
    })
    expect(await behavior.capabilities("test-model-7b")).toEqual(["text", "image", "video"])
  })

  it("falls back to the models list when props answer WITHOUT modalities (M1)", async () => {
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

  it("treats explicit all-false capability flags as text-only detection (issue 5)", async () => {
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
    // props report vision; the override must NOT strip it.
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

describe("listModalities", () => {
  it("handles all observed shapes", () => {
    expect(listModalities(undefined)).toBeUndefined()
    expect(listModalities({ id: "x" })).toBeUndefined()
    expect(listModalities({ id: "x", capabilities: { chat: true } })).toBeUndefined()
    expect(listModalities({ id: "x", capabilities: ["tools"] })).toEqual(["text"])
    expect(listModalities({ id: "x", capabilities: ["multimodal"] })).toEqual(["text", "image"])
    expect(listModalities({ id: "x", capabilities: { image: true } })).toEqual(["text", "image"])
    expect(listModalities({ id: "x", capabilities: { video: true } })).toEqual(["text", "video"])
    expect(listModalities({ id: "x", capabilities: { audio: true } })).toEqual(["text", "audio"])
    expect(listModalities({ id: "x", architecture: { input_modalities: ["text", "image", "audio"] } })).toEqual([
      "text",
      "image",
      "audio",
    ])
    expect(listModalities({ id: "x", architecture: { input_modalities: [] } })).toBeUndefined()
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

  it("router: parses the --ctx-size= equals form (L2)", async () => {
    const models = {
      object: "list",
      data: [{ id: "eq-model", status: { value: "unloaded", args: ["--model", "/m.gguf", "--ctx-size=4096"] } }],
    }
    const { behavior } = setup("router", { models, modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }) })
    expect(await behavior.contextSize("eq-model")).toBe(4096)
  })

  it("router: rejects non-positive --ctx-size values (issue 1)", async () => {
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
    // Coverage gap: routerContext's models=[] catch — a failing /v1/models
    // must not break context detection (status still answers via /props).
    const { behavior } = setup("router", {
      models: networkError(),
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    expect(await behavior.contextSize("router-model-8b")).toBe(128_000)
  })

  it("coerces malformed server-reported numbers (M2)", async () => {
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

  it("degrades to undefined when both sources fail", async () => {
    // Coverage gap: detectTools' outer catch — a failing models list (and no
    // props source) yields undefined (unknown tool support), not a throw.
    const { behavior } = setup("generic", { models: networkError() })
    expect(await behavior.toolsSupported("foreign-model")).toBeUndefined()
  })

  it("reads the older supports_tools flag when supports_tool_calls is absent (M1)", async () => {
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
    // Detection (caps.reasoning = true) wins over the override.
    const detected = setup(
      "generic",
      { models: LLAMA_MODELS },
      { overrides: { "test-model-7b": { reasoning: false } } },
    )
    expect(await detected.behavior.supportsReasoning("test-model-7b")).toBe(true)

    // No detection -> override applies, and levels become empty.
    const models = { object: "list", data: [{ id: "silent-model", object: "model" }] }
    const overridden = setup("generic", { models }, { overrides: { "silent-model": { reasoning: false } } })
    expect(await overridden.behavior.supportsReasoning("silent-model")).toBe(false)
    expect(await overridden.behavior.reasoningLevels("silent-model")).toEqual([])

    // No detection, no override -> the mode default: family true, generic false.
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
    await behavior.load("test-model-7b")
    expect(calls.some((c) => c.method === "POST")).toBe(false)
  })

  it("single: unload is a no-op (server-process lifecycle)", async () => {
    const { behavior, calls } = setup("single", { modelProps: () => PROPS_LOADED })
    expect(behavior.supportsUnload).toBe(false)
    await behavior.unload("test-model-7b")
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

  it("router: skips unload for models that are not loaded", async () => {
    const { behavior, calls } = setup("router", {
      props: ROUTER_PROPS,
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
    })
    await behavior.unload("router-model-8b")
    expect(calls.some((c) => c.method === "POST")).toBe(false)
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

  it("wraps POST failures", async () => {
    const { behavior } = setup("single", {
      modelProps: () => ({ status: 404, body: PROPS_NOT_SERVED }),
      post: { "/models/load": { status: 500, body: { error: { message: "no route" } } } },
    })
    await expect(behavior.load("test-model-7b")).rejects.toThrow(/Model loading failed/)
  })

  it("unload rides through a transient 'failed' status (teardown artifact)", async () => {
    // Real routers transiently answer HTTP 500 ("proxy error: Could not
    // establish connection") while the model process is being torn down.
    // pollStatus must keep polling for the unload target instead of failing
    // fast — the model is simply not reachable mid-teardown. (A load still
    // fails fast on "failed" — see "throws when loading fails" above.)
    let postDone = false
    let transientSeen = false
    const { fetch } = routeFetch((url, method) => {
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
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("router", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 1000,
      sleep: async () => {},
      now: () => 0,
    })
    await behavior.unload("router-model-8b")
    // The transient 500 was actually hit and ridden through.
    expect(transientSeen).toBe(true)
  })
})

describe("lifecycle — llama-swap", () => {
  it("load GETs /upstream/{id} bounded by the load timeout, then polls", async () => {
    let ready = false
    const { fetch, calls } = routeFetch((url, method) => {
      if (url.includes("/upstream/")) {
        ready = true
        return { body: {} }
      }
      if (method === "GET" && url.endsWith("/running")) {
        return { body: { running: ready ? [{ model: "swap-local-8b", state: "ready" }] : [] } }
      }
      if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("llama-swap", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 1000,
      sleep: async () => {},
      now: () => 0,
    })
    await behavior.load("swap-local-8b")
    expect(ready).toBe(true)
    expect(calls.some((c) => c.url.includes("/upstream/swap-local-8b"))).toBe(true)
  })

  it("bounds the worst-case load wait to ONE load budget (M9)", async () => {
    // The blocking upstream GET consumes most of the load budget (550 of
    // 600 ms here, simulated on the virtual clock). With a shared deadline
    // the status poll must end with that budget (plus at most one poll
    // overshoot) — a fresh full window would land at ~1150 ms (~2x).
    let time = 0
    const { fetch } = routeFetch((url) => {
      if (url.includes("/upstream/")) {
        time += 550 // the blocking wait "consumes" most of the budget
        return { body: {} }
      }
      if (url.endsWith("/running")) return { body: { running: [{ model: "swap-local-8b", state: "starting" }] } }
      if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("llama-swap", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 100,
      loadPollTimeoutMs: 600,
      sleep: async (ms) => {
        time += ms
      },
      now: () => time,
    })
    let thrownAt = -1
    let message = ""
    try {
      await behavior.load("swap-local-8b")
    } catch (err) {
      thrownAt = time
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain("timed out")
    // Shared deadline: budget (600) + at most one poll interval (100).
    expect(thrownAt).toBeLessThanOrEqual(700)
  })

  it("unload POSTs /api/models/unload/{id} and polls until the list reflects it", async () => {
    let loaded = true
    const { fetch } = routeFetch((url, method) => {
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
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("llama-swap", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 1000,
      sleep: async () => {},
      now: () => 0,
    })
    await behavior.unload("swap-local-8b")
    expect(loaded).toBe(false)
  })

  it("reports swap unload failures honestly", async () => {
    // Coverage gap: the swap unload POST failure path — a 500 must surface
    // as "Model unload failed", not a silent success.
    const { fetch } = routeFetch((url, method) => {
      if (method === "POST" && url.includes("/api/models/unload/")) {
        return { status: 500, body: { error: { message: "boom" } } }
      }
      if (url.endsWith("/running")) return { body: { running: [{ model: "swap-local-8b", state: "ready" }] } }
      if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("llama-swap", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 1000,
    })
    await expect(behavior.unload("swap-local-8b")).rejects.toThrow(/Model unload failed/)
  })

  it("reports swap load POST failures honestly", async () => {
    // Coverage gap: the non-timeout swapLoad failure branch.
    const { fetch } = routeFetch((url, method) => {
      if (method === "GET" && url.includes("/upstream/")) {
        return { status: 500, body: { error: { message: "boom" } } }
      }
      if (url.endsWith("/v1/models")) return { body: SWAP_MODELS }
      return undefined
    })
    vi.stubGlobal("fetch", fetch)
    const client = new LlamaApiClient(TEST_BASE_URL, { timeoutMs: 1000 })
    const behavior = behaviorFor("llama-swap", client, {
      defaultContextSize: 128_000,
      loadPollIntervalMs: 10,
      loadPollTimeoutMs: 1000,
    })
    await expect(behavior.load("swap-local-8b")).rejects.toThrow(/Model loading failed/)
  })

  it("reports swap load timeouts honestly", async () => {
    // Coverage gap: the timeout branch of the swapLoad catch. (This test
    // exposed a real bug: the branch checked isTimeoutError — which only
    // recognizes RAW fetch errors — while the client always hands out
    // classified ApiErrors, so timeouts were misreported as "failed". The
    // fix checks ApiError.kind === "timeout".)
    // The blocking upstream GET must respect its timeout and surface
    // "timed out".
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/upstream/")) {
        // Hang until the request timeout aborts the signal.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")))
        })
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
    await behavior.load("swap-peer-70b")
    await behavior.unload("swap-peer-70b")
    expect(calls.some((c) => c.method === "POST" || c.url.includes("/upstream/"))).toBe(false)
  })
})

describe("lifecycle — generic", () => {
  it("load and unload are no-ops", async () => {
    const { behavior, calls } = setup("generic", { models: GENERIC_MODELS })
    expect(behavior.supportsLoad).toBe(false)
    expect(behavior.supportsUnload).toBe(false)
    await behavior.load("foreign-model")
    await behavior.unload("foreign-model")
    expect(calls).toHaveLength(0)
  })
})
