import { Rpc } from "@opencode/plugin/rpc"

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
