import { errorMessage, type LlamaApiClient } from "./api/client.ts"
import { buildModels } from "./model-builder.ts"
import { probeServer, type ServerMode } from "./servers/detect.ts"
import type { PluginConfig } from "./types.ts"
import { behaviorForState, hashOf, mergedOverrides, type ServerState } from "./discovery-state.ts"

/** One discovery pass for a server, in place. True when inventory/mode changed. Never throws: failures keep last-known-good, logged once per outage. */
export async function discoverInto(
  state: ServerState,
  config: PluginConfig,
  client: LlamaApiClient,
  log: (message: string) => void,
): Promise<boolean> {
  // Every pass refetches; a failed fetch keeps last-known-good (see `modelsFailed`).
  client.invalidateCaches()
  // Log-once-per-outage, explicit servers only (default probe stays quiet).
  const markFailing = (reason: string) => {
    if (state.failing) return
    state.failing = true
    if (state.server.explicit) {
      const kept = state.models.length > 0 ? " — keeping last-known-good models" : ""
      log(`server ${state.providerID} ${reason}${kept}`)
    }
  }
  try {
    const probe = await probeServer(client)
    state.health = probe.health
    if (probe.health !== "ok") {
      markFailing(`unhealthy (${probe.health})`) // keep last-known-good inventory/mode
      return false
    }
    if (probe.modelsFailed) {
      markFailing("model list fetch failed") // empty list means "fetch failed", not "no models"
      return false
    }
    // Trust detection only when /props answered; keep effective mode local until the build succeeds (a transient generic flip would disable lifecycle and orphan a new mode on the old inventory).
    const effectiveMode: ServerMode = !probe.propsFailed ? probe.mode : state.mode
    const wasFailing = state.failing
    state.failing = false
    const overrides = mergedOverrides(config, state.server)
    const behavior = behaviorForState(state, config, client, effectiveMode)
    const { models, extra } = await buildModels(state.providerID, probe.models, behavior, config, overrides, log)
    state.mode = effectiveMode
    // Record extras/refresh even when the inventory is unchanged (hash check below).
    state.extra = extra
    state.refreshedAt = Date.now()
    const reportRecovery = () => {
      // Same gating as failures: recovery never appears without a preceding failure.
      if (wasFailing && state.server.explicit) log(`server ${state.providerID} recovered`)
    }
    const next = hashOf(state.mode, models)
    if (next === state.hash) {
      reportRecovery()
      return false
    }
    state.models = models
    state.hash = next
    reportRecovery()
    return true
  } catch (err) {
    markFailing(`discovery failed: ${errorMessage(err)}`) // same explicit-only gating
    return false
  }
}
