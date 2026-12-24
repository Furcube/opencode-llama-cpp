import type { ModelInfoInput } from "./model-builder.ts"
import type { ProviderInfoInput } from "./provider-info.ts"
import type { ServerState } from "./discovery-state.ts"

/**
 * Discovery public surface. The implementation lives in focused modules —
 * `discovery-state` (state + pure derivations), `discovery-probe` (one pass),
 * `discovery-manager` (polling lifecycle) — re-exported here, plus the
 * provider-editor adapter that applies discovery state to the host.
 */

export { behaviorOptions, createEmptyState, mergedOverrides } from "./discovery-state.ts"
export type { ServerState } from "./discovery-state.ts"
export { discoverInto } from "./discovery-probe.ts"
export { DiscoveryManager } from "./discovery-manager.ts"
export type { DiscoveryManagerOptions } from "./discovery-manager.ts"
export { baseURLFor, buildProviderInfo, providerIdFor, slugify } from "./provider-info.ts"
export type { ProviderInfoInput } from "./provider-info.ts"
export { buildModels } from "./model-builder.ts"
export type { ModelExtra, ModelInfoInput } from "./model-builder.ts"

/** Minimal structural view of the plugin provider editor, so the transform body can be shared and unit-tested without importing host internals. */
export interface ProviderEditorLike {
  /** The host returns a `ProviderRecord`; only truthiness is used here. */
  get(providerID: string): unknown
  add(input: { info: ProviderInfoInput; models: readonly ModelInfoInput[] }): void
}

/** Apply state to a provider editor. Empty inventories never add a provider; an existing one with emptied inventory is replaced. */
export function applyState(editor: ProviderEditorLike, state: ServerState): void {
  if (state.models.length === 0 && !editor.get(state.providerID)) return
  editor.add({ info: state.providerInfo, models: state.models })
}
