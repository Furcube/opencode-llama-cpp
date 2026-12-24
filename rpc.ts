import { Rpc } from "@opencode/plugin/rpc"

/** Server → UI prefill channel (JSON Schema only); UI halves render the progress bar without involving the model. */
export const LlamaPrefill = Rpc.define({
  id: "opencode-plugin-llama-cpp.prefill",
  methods: {},
  events: {
    prefill: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          total: { type: "number" },
          cache: { type: "number" },
          processed: { type: "number" },
          timeMs: { type: "number" },
          done: { type: "boolean" },
          at: { type: "number" },
        },
        required: ["sessionID", "total", "cache", "processed", "timeMs", "done", "at"],
      },
    },
  },
})

/** Server → UI diagnostics channel (JSON Schema only); UI halves render `diag` without involving the model. */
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
