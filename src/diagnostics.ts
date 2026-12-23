import type { DiscoveryManager } from "./discovery.ts"

/**
 * `/llama-diag` report: per-server health/mode/refresh and per-model fields
 * with detection provenance (so a silent default is visible). Pure read over
 * discovery state — probing happens in the preceding `poll()`; UI-only via RPC.
 */
export function buildDiagnosticsReport(manager: DiscoveryManager): string {
  const lines: string[] = []
  for (const state of manager.state()) {
    lines.push(
      `${state.providerID} (${state.server.url}) — health: ${state.health}, mode: ${state.mode}, models: ${state.models.length}, refreshed: ${state.refreshedAt !== undefined ? new Date(state.refreshedAt).toISOString() : "never"}`,
    )
    // Failed pass keeps last-known-good inventory/extras.
    if (state.failing) {
      lines.push(
        `  (last pass failed; inventory below is last-known-good${state.models.length === 0 ? ", none yet" : ""})`,
      )
    }
    for (const def of state.models) {
      const extra = state.extra[def.id]
      lines.push(`  ${def.id}`)
      lines.push(`    status: ${extra?.status ?? "unknown"}${state.failing ? " (last-known-good)" : ""}`)
      lines.push(`    context: ${def.limit.context} (${extra?.contextSource ?? "unknown"})`)
      lines.push(
        `    tools: ${!extra || extra.toolsSource === "unknown" ? "unknown" : def.capabilities.tools ? "yes" : "no"} (${extra?.toolsSource ?? "unknown"})`,
      )
      lines.push(`    input: ${def.capabilities.input.join("+")} (${extra?.inputSource ?? "unknown"})`)
      const levels = def.variants.map((v) => v.settings?.reasoningEffort).filter((l): l is string => l !== undefined)
      lines.push(
        `    reasoning: ${extra ? (extra.reasoning ? "yes" : "no") : "unknown"} (${extra?.reasoningSource ?? "unknown"})`,
      )
      if (levels.length > 0) {
        lines.push(`      levels: ${levels.join("/")} (${extra?.levelsSource ?? "unknown"})`)
      }
      lines.push(`    output: ${def.limit.output} (min(${extra?.outputCapSource ?? "unknown"}, context))`)
      lines.push(`    slots: ${extra?.slots ?? "unknown"} (${extra?.slotsSource ?? "unknown"})`)
      if (extra?.nameOverride) lines.push(`    name: "${def.name}" (override.name)`)
    }
  }
  return lines.join("\n")
}
