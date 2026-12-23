/**
 * Test fixtures.
 *
 * Shapes captured from a real llama.cpp-family server
 * and from pi-llama-cpp's documented endpoint contracts, sanitized:
 * TEST-NET-1 hosts (RFC 5737), fake model/build/owner names, fake sizes.
 */
import { vi } from "vitest"
import { parseConfig } from "../../src/config"
import type { DiscoveryManager } from "../../src/discovery"
import type { LifecycleDeps } from "../../src/lifecycle"
import type { PluginConfig } from "../../src/types"

// ---------------------------------------------------------------------------
// Endpoint payloads (sanitized)
// ---------------------------------------------------------------------------

/** `GET /health` on a llama.cpp build. */
export const HEALTH_OK = { status: "ok", models: { "test-model-7b": "resident" } }

/** `GET /props` on the llama.cpp build (mode discriminator: build_info, role "model"). */
export const LLAMA_PROPS = {
  bos_token: "<|begin_of_text|>",
  eos_token: "<|end_of_text|>",
  build_info: "test-build 0.0.0",
  chat_template: "{# sanitized template #}",
  chat_template_caps: {
    supports_tools: true,
    supports_tool_calls: true,
    supports_system_role: true,
    supports_parallel_tool_calls: true,
    supports_preserve_reasoning: true,
    supports_string_content: true,
    supports_typed_content: false,
    supports_object_arguments: true,
  },
  default_generation_settings: { n_ctx: 65536, params: { temperature: 1.0 } },
  endpoint_metrics: true,
  endpoint_props: false,
  endpoint_slots: false,
  is_sleeping: false,
  modalities: { vision: true, video: true, audio: false },
  model_alias: "test-model-7b",
  model_path: "",
  role: "model",
  total_slots: 4,
}

/** `GET /v1/models` on the llama.cpp build (capabilities flag object). */
export const LLAMA_MODELS = {
  object: "list",
  data: [
    {
      id: "test-model-7b",
      object: "model",
      created: 1700000000,
      owned_by: "test-build",
      max_model_len: 65536,
      capabilities: {
        chat: true,
        tools: true,
        reasoning: true,
        grammar: true,
        embedding: false,
        image: true,
        video: true,
        audio: false,
        logprobs: true,
        loras: false,
        decision: null,
        reasoning_efforts: null,
      },
      state: "resident",
      priority: 0,
      pinned: false,
      tp: 1,
      cards: [0],
      vram_bytes_per_card: 8000000000,
      loads: 1,
      unloads: 0,
      load_seconds: 12.5,
    },
  ],
}

/** `GET /props?model=<id>&autoload=false` responses for status mapping. */
export const PROPS_LOADED = { ...LLAMA_PROPS }
export const PROPS_SLEEPING = { ...LLAMA_PROPS, is_sleeping: true }
export const PROPS_LOADING = { error: { message: "model is loading", type: "loading", code: 503 } }
export const PROPS_NOT_LOADED = { error: { message: "model is not loaded", type: "bad_request", code: 400 } }
export const PROPS_FAILED = { error: { message: "backend crashed", type: "internal", code: 500 } }
/** llama.cpp builds answer 404 with this body for models they do not serve. */
export const PROPS_NOT_SERVED = {
  error: {
    message: "no model 'ghost-7b' is served here (serving: test-model-7b)",
    type: "not_found_error",
    code: null,
  },
}

/** `/props` with a discriminating `src` field (llama-swap). */
export const SWAP_PROPS = { src: "llama-swap", total_slots: 0 }

/** llama-swap `/v1/models`: one local model, one remote peer. */
export const SWAP_MODELS = {
  object: "list",
  data: [
    {
      id: "swap-local-8b",
      object: "model",
      created: 1700000000,
      owned_by: "llama-swap",
      meta: {
        n_ctx: 32768,
        llamaswap: {
          type: "local",
          reasoning_effort_levels: ["low", "medium", "high"],
          reasoning_effort_default: "medium",
          supports_reasoning: true,
        },
      },
      status: { value: "loaded" },
    },
    {
      id: "swap-peer-70b",
      object: "model",
      created: 1700000000,
      owned_by: "llama-swap",
      meta: { llamaswap: { type: "peer", supports_reasoning: false } },
      architecture: { input_modalities: ["text", "image"] },
      status: { value: "unloaded" },
    },
  ],
}

/** llama-swap `GET /running`. */
export const SWAP_RUNNING = {
  running: [
    { model: "swap-local-8b", state: "ready" },
    { model: "swap-starting-8b", state: "starting" },
    { model: "swap-stopping-8b", state: "stopping" },
  ],
}

/** `/props` with `role: "router"` (llama.cpp router mode). */
export const ROUTER_PROPS = { build_info: "test-build 0.0.0", role: "router", total_slots: 2 }

/** Router `/v1/models`: unloaded model carries its CLI args in `status.args`. */
export const ROUTER_MODELS = {
  object: "list",
  data: [
    {
      id: "router-model-8b",
      object: "model",
      created: 1700000000,
      owned_by: "llama-server",
      max_model_len: 0,
      status: { value: "unloaded", args: ["--model", "/models/test.gguf", "--ctx-size", "16384"] },
    },
    {
      id: "router-loaded-8b",
      object: "model",
      created: 1700000000,
      owned_by: "llama-server",
      meta: { n_ctx: 24576 },
      status: { value: "loaded" },
    },
  ],
}

/** Single-mode `/props`: llama.cpp shape, no router role. */
export const SINGLE_PROPS = {
  build_info: "test-build 0.0.0",
  model_path: "/models/test-model-7b.gguf",
  modalities: { vision: false, video: false, audio: false },
  is_sleeping: false,
}

/** Single-mode `/v1/models`: no `max_model_len`, context via `meta.n_ctx`. */
export const SINGLE_MODELS = {
  object: "list",
  data: [
    {
      id: "test-model-7b",
      object: "model",
      created: 1700000000,
      owned_by: "llama-server",
      meta: { n_ctx: 16384 },
    },
  ],
}

/** Foreign OpenAI-compatible server: no llama.cpp props at all. */
export const GENERIC_MODELS = {
  object: "list",
  data: [
    {
      id: "foreign-model",
      object: "model",
      created: 1700000000,
      owned_by: "someone",
      architecture: { input_modalities: ["text", "image"] },
    },
  ],
}

/** ik_llama.cpp legacy style: `max_model_len` plus a capabilities string array. */
export const IK_LEGACY_MODELS = {
  object: "list",
  data: [
    {
      id: "ik-model-7b",
      object: "model",
      created: 1700000000,
      owned_by: "ik_llama.cpp",
      max_model_len: 8192,
      capabilities: ["multimodal", "tools"],
    },
  ],
}

// ---------------------------------------------------------------------------
// Fetch mocking helpers
// ---------------------------------------------------------------------------

export type MockReply = { status?: number; body?: unknown; text?: string } | Error

export interface MockCall {
  url: string
  method: string
  init: RequestInit
}

/**
 * Build a `fetch` mock routed by `(url, method)`. Unrouted requests 404.
 * Returned `calls` records every request for assertions.
 */
export function routeFetch(router: (url: string, method: string, init: RequestInit) => MockReply | undefined) {
  const calls: MockCall[] = []
  const fetchMock = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const url = String(input)
    const method = init.method ?? "GET"
    calls.push({ url, method, init })
    const reply = router(url, method, init)
    if (reply === undefined) return new Response("not found", { status: 404 })
    if (reply instanceof Error) throw reply
    if (reply.text !== undefined) return new Response(reply.text, { status: reply.status ?? 200 })
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    })
  })
  return { fetch: fetchMock as unknown as typeof fetch, calls }
}

/** Network-level failure reply (ECONNREFUSED-style). */
export function networkError(message = "fetch failed"): Error {
  const err = new TypeError(message)
  err.name = "TypeError"
  return err
}

/** Timeout-style rejection (AbortSignal.timeout surfaces as TimeoutError/AbortError). */
export function timeoutError(): Error {
  const err = new Error("The operation was aborted due to timeout")
  err.name = "TimeoutError"
  return err
}

/** TEST-NET-1 base URL for tests (RFC 5737 — guaranteed unroutable). */
export const TEST_BASE_URL = "http://192.0.2.10:18080"

/**
 * Static router-server routes shared by the router mocks in this file and
 * the e2e sanity mock: `/health`, bare `/props`, and `/v1/models`. Each
 * mock keeps its own load/unload state model and per-model `/props`
 * handling local; only these state-free replies are shared. Returns
 * `undefined` for any other route so the caller falls through.
 */
export function routerStaticRoutes(url: string, method: string): MockReply | undefined {
  if (method !== "GET") return undefined
  if (url.endsWith("/health")) return { body: { status: "ok" } }
  if (url.endsWith("/props")) return { body: ROUTER_PROPS }
  if (url.endsWith("/v1/models")) return { body: ROUTER_MODELS }
  return undefined
}

/** The single model whose load state `routerServer`/`slowLoadRouter` track (their `/props` handlers only ever report it loaded). */
const SERVED_ROUTER_MODEL = "router-model-8b"

/** Extract the model id from a lifecycle POST body (`{ model }`); `undefined` when missing/unparseable. */
function modelFromInit(init: RequestInit): string | undefined {
  if (typeof init.body !== "string") return undefined
  try {
    const parsed = JSON.parse(init.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

/**
 * Stateful router server mock shared by the tool, lifecycle, commands, and
 * diagnostics tests. POST /models/load flips `state.loaded` — but ONLY on
 * success (`postLoad: false` simulates a failing POST and leaves the model
 * unloaded) and ONLY when the body's model id is the served
 * `router-model-8b` (a missing/unknown id returns 404 without flipping);
 * POST /models/unload likewise clears it only for the served model. Per-
 * model /props reflect the state. Stubs global fetch; returns the request
 * log and the shared state.
 */
export function routerServer(state: { loaded: boolean; postLoad?: boolean } = { loaded: false }) {
  const { fetch, calls } = routeFetch((url, method, init) => {
    if (method === "POST" && url.endsWith("/models/load")) {
      if (state.postLoad === false) return { status: 500, body: { error: { message: "no route" } } }
      if (modelFromInit(init) !== SERVED_ROUTER_MODEL) {
        return { status: 404, body: { error: { message: "unknown model" } } }
      }
      state.loaded = true
      return { body: { success: true } }
    }
    if (method === "POST" && url.endsWith("/models/unload")) {
      if (modelFromInit(init) !== SERVED_ROUTER_MODEL) {
        return { status: 404, body: { error: { message: "unknown model" } } }
      }
      state.loaded = false
      return { body: { success: true } }
    }
    const staticReply = routerStaticRoutes(url, method)
    if (staticReply) return staticReply
    if (url.includes("/props?model=")) {
      const id = decodeURIComponent(new URL(url).searchParams.get("model") ?? "")
      return state.loaded && id === SERVED_ROUTER_MODEL
        ? { body: PROPS_LOADED }
        : { status: 404, body: PROPS_NOT_SERVED }
    }
    return undefined
  })
  vi.stubGlobal("fetch", fetch)
  return { calls, state }
}

/**
 * LifecycleDeps with the standard per-test maps. The test suite's many
 * call sites share this single construction point (production and
 * `verify-server.ts` build their own deps).
 */
export function makeDeps(
  manager: DiscoveryManager,
  config: PluginConfig,
  log?: (message: string) => void,
): LifecycleDeps {
  return {
    manager,
    autoloadOnSelect: config.autoloadOnSelect,
    autoloadOnMessage: config.autoloadOnMessage,
    log: log ?? (() => {}),
    inflight: new Map(),
    loadFailures: new Map(),
  }
}

/** Standard test config: one explicit server at TEST_BASE_URL, plus options. */
export const configFor = (options: Record<string, unknown> = {}): PluginConfig =>
  parseConfig({ servers: [{ url: TEST_BASE_URL, name: "test" }], ...options }, {}).config

/**
 * Stateful router mock with a deterministic SLOW load: per-model /props
 * answer 404 until the load POST lands, then 503 (loading) for the first
 * `slowPolls` polls, then PROPS_LOADED. Only a load POST for the served
 * `router-model-8b` counts (a missing/unknown id returns 404 and leaves
 * the load unstarted). Stubs global fetch; returns the request log and a
 * `getPolls` accessor (tests that assert the poll count).
 */
export function slowLoadRouter(opts: { slowPolls: number }) {
  let polls = 0
  let postDone = false
  const { fetch, calls } = routeFetch((url, method, init) => {
    if (method === "POST" && url.endsWith("/models/load")) {
      if (modelFromInit(init) !== SERVED_ROUTER_MODEL) {
        return { status: 404, body: { error: { message: "unknown model" } } }
      }
      postDone = true
      return { body: { success: true } }
    }
    const staticReply = routerStaticRoutes(url, method)
    if (staticReply) return staticReply
    if (url.includes("/props?model=")) {
      if (!postDone) return { status: 404, body: PROPS_NOT_SERVED }
      polls += 1
      return polls >= opts.slowPolls ? { body: PROPS_LOADED } : { status: 503, body: PROPS_LOADING }
    }
    return undefined
  })
  vi.stubGlobal("fetch", fetch)
  return { calls, getPolls: () => polls }
}
