import type { LlamaApiClient } from "./api/client.ts"
import type { ModelExtra, ModelInfoInput } from "./model-builder.ts"
import { buildProviderInfo, type ProviderInfoInput } from "./provider-info.ts"
import { behaviorFor, type BehaviorOptions, type CoreBehavior } from "./servers/behavior.ts"
import type { ServerHealth, ServerMode } from "./servers/detect.ts"
import type { ModelOverride, PluginConfig, ServerConfig } from "./types.ts"

/** Discovery state and the pure derivations over it: the state shape, its factory, the inventory hash, override merging, and behavior construction. Side-effect free; the probe pass and the manager build on these. */

/** Mutable discovery state for one server. */
export interface ServerState {
  readonly server: ServerConfig
  readonly providerID: string
  health: ServerHealth
  mode: ServerMode
  /** Last-known-good model definitions. */
  models: ModelInfoInput[]
  /** Plugin-side extras for `models`, keyed by model id. */
  extra: Record<string, ModelExtra>
  /** When the last successful discovery pass refreshed this server. */
  refreshedAt: number | undefined
  providerInfo: ProviderInfoInput
  hash: string
  /** True between a failure and the next success (drives log-once). */
  failing: boolean
}

/** Fresh empty state for one server (used by `DiscoveryManager` and tests). */
export function createEmptyState(server: ServerConfig, providerID: string): ServerState {
  return {
    server,
    providerID,
    health: "unreachable",
    mode: "generic",
    models: [],
    extra: {},
    refreshedAt: undefined,
    providerInfo: buildProviderInfo(server, providerID),
    hash: "",
    failing: false,
  }
}

/** Behavior options derived from plugin config and the effective override map. */
export function behaviorOptions(config: PluginConfig, overrides?: Record<string, ModelOverride>): BehaviorOptions {
  return {
    overrides: overrides ?? config.overrides,
    defaultContextSize: config.defaultContextSize,
    loadPollIntervalMs: config.loadPollIntervalMs,
    loadPollTimeoutMs: config.loadPollTimeoutMs,
  }
}

/** Global overrides layered field-by-field under the server's own (server wins per field, unset fields keep global). Prefix matching happens later. */
export function mergedOverrides(config: PluginConfig, server: ServerConfig): Record<string, ModelOverride> {
  if (Object.keys(server.overrides).length === 0) return config.overrides
  const merged: Record<string, ModelOverride> = { ...config.overrides }
  for (const [key, serverOverride] of Object.entries(server.overrides)) {
    merged[key] = { ...merged[key], ...serverOverride }
  }
  return merged
}

/** Behavior for one server state, built from the given mode and merged overrides. */
export function behaviorForState(
  state: ServerState,
  config: PluginConfig,
  client: LlamaApiClient,
  mode: ServerMode = state.mode,
): CoreBehavior {
  return behaviorFor(mode, client, behaviorOptions(config, mergedOverrides(config, state.server)))
}

/** Inventory hash: only reload-relevant fields (excludes health and `time.released`, which some servers stamp per request). */
export function hashOf(mode: ServerMode, models: readonly ModelInfoInput[]): string {
  return JSON.stringify([
    mode,
    models.map((m) => ({
      id: m.id,
      providerID: m.providerID,
      name: m.name,
      capabilities: m.capabilities,
      limit: m.limit,
      variants: m.variants,
      body: m.body,
      status: m.status,
      enabled: m.enabled,
    })),
  ])
}
