import { Rpc } from "@opencode/plugin/rpc"

/**
 * Server → UI prefill channel (JSON Schema only); UI halves render the progress bar without involving the model.
 * `at` carries the server-side emit time; consumers staleness-guard on their receipt time instead — clock skew on
 * a remote llama.cpp server must not expire a live bar early.
 */
export const LlamaPrefill = Rpc.define({
  id: "opencode-plugin-llama-cpp.prefill",
  methods: {},
  events: {
    prefill: {
      schema: {
        type: "object",
        properties: {
          id: { type: "string" },
          sessionID: { type: "string" },
          // Host request kind. Deliberately not an enum: a future host may add
          // kinds, and the UI halves tolerate unknown values — rejecting them
          // here would silently drop that stream's bar.
          cause: { type: "string" },
          total: { type: "number" },
          cache: { type: "number" },
          processed: { type: "number" },
          timeMs: { type: "number" },
          done: { type: "boolean" },
          at: { type: "number" },
        },
        required: ["id", "sessionID", "cause", "total", "cache", "processed", "timeMs", "done", "at"],
      },
    },
  },
})

/**
 * Server → UI retry channel (JSON Schema only); UI halves render a "retrying in Xs" line without involving the model.
 * Emitted from the host `retry` hook for managed providers only, at decision time: `retrying` is the final
 * decision after the plugin's veto, `delayMs` the backoff the host will sleep, `at` the server-side emit time
 * (consumers count the countdown from their receipt time, like `LlamaPrefill`).
 */
export const LlamaRetry = Rpc.define({
  id: "opencode-plugin-llama-cpp.retry",
  methods: {},
  events: {
    retry: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          attempt: { type: "number" },
          delayMs: { type: "number" },
          error: { type: "string" },
          retrying: { type: "boolean" },
          at: { type: "number" },
        },
        required: ["sessionID", "attempt", "delayMs", "error", "retrying", "at"],
      },
    },
  },
})

/**
 * Server → UI diagnostics channel (JSON Schema only); UI halves render `diag` without involving the model.
 * `at` carries the server-side emit time; consumers timestamp their own receipt (see LlamaPrefill).
 */
export const LlamaDiag = Rpc.define({
  id: "opencode-plugin-llama-cpp.diag",
  methods: {},
  events: {
    diag: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string" },
          at: { type: "number" },
        },
        required: ["text", "at"],
      },
    },
  },
})
