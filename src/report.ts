/**
 * Shared formatting for the plain-text reports over discovery state
 * (`tool.ts` `list` and `diagnostics.ts`). Only common atoms live here;
 * each caller assembles its own lines.
 */

/** Header prefix shared by both reports: `providerID (url) — <fields>`. */
export function formatServerHeader(
  state: { providerID: string; server: { url: string } },
  fields: readonly string[],
): string {
  return `${state.providerID} (${state.server.url}) — ${fields.join(", ")}`
}

/** The per-model fields both reports print, read once from a model definition. */
export interface CommonModelFields {
  id: string
  context: number
  tools: boolean
  /** Input modalities joined with `+`. */
  input: string
}

export function commonModelFields(def: {
  id: string
  limit: { context: number }
  capabilities: { tools: boolean; input: readonly string[] }
}): CommonModelFields {
  return {
    id: def.id,
    context: def.limit.context,
    tools: def.capabilities.tools,
    input: def.capabilities.input.join("+"),
  }
}
