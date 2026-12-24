import type { ServerState } from "./discovery.ts"
import { commonModelFields, formatServerHeader } from "./report.ts"

/**
 * `/llama-diag` report: per-server and per-model fields with detection
 * provenance, so a silent default is visible. Pure read over discovery
 * state — no probing here (background polling / `/llama-refresh` supply it).
 */
/** `value (source)` with `unknown` for a missing source, so a silent default stays visible. */
function sourced(value: string | number, source: string | undefined): string {
  return `${value} (${source ?? "unknown"})`
}

export function buildDiagnosticsReport(states: readonly ServerState[]): string {
  const lines: string[] = []
  for (const state of states) {
    lines.push(
      formatServerHeader(state, [
        `health: ${state.health}`,
        `mode: ${state.mode}`,
        `models: ${state.models.length}`,
        `refreshed: ${state.refreshedAt !== undefined ? new Date(state.refreshedAt).toISOString() : "never"}`,
      ]),
    )
    // Failed pass keeps last-known-good inventory/extras.
    if (state.failing) {
      lines.push(
        `  (last pass failed; inventory below is last-known-good${state.models.length === 0 ? ", none yet" : ""})`,
      )
    }
    for (const def of state.models) {
      const common = commonModelFields(def)
      const extra = state.extra[def.id]
      lines.push(`  ${common.id}`)
      lines.push(`    status: ${extra?.status ?? "unknown"}${state.failing ? " (last-known-good)" : ""}`)
      lines.push(`    context: ${sourced(common.context, extra?.contextSource)}`)
      lines.push(
        `    tools: ${sourced(!extra || extra.toolsSource === "unknown" ? "unknown" : common.tools ? "yes" : "no", extra?.toolsSource)}`,
      )
      lines.push(`    input: ${sourced(common.input, extra?.inputSource)}`)
      const levels = def.variants.map((v) => v.settings?.reasoningEffort).filter((l): l is string => l !== undefined)
      lines.push(
        `    reasoning: ${sourced(extra ? (extra.reasoning ? "yes" : "no") : "unknown", extra?.reasoningSource)}`,
      )
      if (levels.length > 0) {
        lines.push(`      levels: ${sourced(levels.join("/"), extra?.levelsSource)}`)
      }
      lines.push(`    output: ${def.limit.output} (min(${extra?.outputCapSource ?? "unknown"}, context))`)
      lines.push(
        `    slots: ${sourced(extra?.slots !== undefined ? String(extra.slots) : "unknown", extra?.slotsSource)}`,
      )
      if (extra?.nameOverride) lines.push(`    name: "${def.name}" (override.name)`)
    }
  }
  return lines.join("\n")
}
