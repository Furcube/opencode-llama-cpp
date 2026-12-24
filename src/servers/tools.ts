import { asBool } from "../utils/numbers.ts"
import { capabilityFlags } from "./flags.ts"
import { propsThenList, usesProps, withOverrideDefault, type DetectionContext, type Sourced } from "./shared.ts"

/** Detected tool support with provenance, or undefined when no source reported it. */
async function detectTools(ctx: DetectionContext, modelId: string): Promise<Sourced<boolean> | undefined> {
  return propsThenList(ctx.client, modelId, {
    props: usesProps(ctx.mode)
      ? (props) => {
          const caps = props.chat_template_caps
          const toolCalls = asBool(caps?.supports_tool_calls)
          if (toolCalls !== undefined) {
            return { value: toolCalls, source: "chat_template_caps.supports_tool_calls" }
          }
          // Some builds report the older `supports_tools` flag name.
          const tools = asBool(caps?.supports_tools)
          if (tools !== undefined) {
            return { value: tools, source: "chat_template_caps.supports_tools" }
          }
          return undefined
        }
      : undefined,
    list: (model) => {
      const detected = capabilityFlags(model)?.tools
      return detected === undefined ? undefined : { value: detected, source: "capabilities.tools" }
    },
  })
}

/** Tool support: detection → tools override (default) → `undefined` when neither reported. */
export async function toolsSupported(ctx: DetectionContext, modelId: string): Promise<boolean | undefined> {
  return (await toolsSupportedSourced(ctx, modelId)).value
}

export async function toolsSupportedSourced(
  ctx: DetectionContext,
  modelId: string,
): Promise<Sourced<boolean | undefined>> {
  return withOverrideDefault(
    () => detectTools(ctx, modelId),
    () => {
      const override = ctx.overrideOf(modelId)?.tools
      return override !== undefined ? { value: override, source: "override.tools" } : undefined
    },
    { value: undefined, source: "unknown" },
  )
}
