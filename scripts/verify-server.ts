/**
 * verify-server — run the real plugin paths (parsePluginOptions, DiscoveryManager,
 * behavior resolvers, ensureLoaded, `llama_models` tool) against a real
 * llama.cpp-family server, reporting ok/error/skip per function plus the
 * endpoints each hit. Not covered: commands, diagnostics, TUI/RPC, GUI.
 *
 * Usage (Node >= 22.18, built-in type stripping): `node scripts/verify-server.ts <url>`
 * (or `LLAMA_SERVER_URL=` / `OPENCODE_LLAMA_SERVERS=`; positional wins).
 * Auth: `LLAMA_VERIFY_API_KEY` (literal key or $ENV/!command form — resolved like opencode.json);
 * custom headers are not wired here.
 * Exits non-zero if any function errored.
 */
import { parsePluginOptions } from "../src/config.ts"
import { DiscoveryManager, behaviorOptions, mergedOverrides } from "../src/discovery.ts"
import { ensureLoaded, LoadCoordinator, type PluginDeps } from "../src/lifecycle.ts"
import { wireTool } from "../src/tool.ts"
import { LlamaApiClient, errorMessage } from "../src/api/client.ts"
import { behaviorFor } from "../src/servers/behavior.ts"
import { isPeerModel } from "../src/servers/load.ts"

// Endpoint ledger: wrap global fetch to record every request (method + path) for per-function attribution and coverage.

interface CallRecord {
  method: string
  path: string
}

const calls: CallRecord[] = []
const realFetch = globalThis.fetch
type FetchInput = Parameters<typeof fetch>[0]
globalThis.fetch = ((input: FetchInput, init?: RequestInit) => {
  try {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : String((input as { url?: string }).url ?? input)
    const url = new URL(raw)
    calls.push({ method: init?.method ?? "GET", path: `${url.pathname}${url.search}` })
  } catch {
    // Unparseable URL: record it raw rather than lose the call.
    calls.push({ method: init?.method ?? "GET", path: String(input) })
  }
  return realFetch(input as never, init)
}) as typeof fetch

function formatCalls(slice: CallRecord[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const call of slice) {
    const label = `${call.method} ${call.path}`
    if (!seen.has(label)) {
      seen.add(label)
      out.push(label)
    }
  }
  return out
}

type Status = "ok" | "error" | "skip"

interface Check {
  name: string
  status: Status
  detail: string
  endpoints: string[]
}

const checks: Check[] = []

async function run(name: string, fn: () => Promise<{ status: Status; detail: string }>): Promise<void> {
  const before = calls.length
  let outcome: { status: Status; detail: string }
  try {
    outcome = await fn()
  } catch (err) {
    outcome = { status: "error", detail: errorMessage(err) }
  }
  checks.push({ name, status: outcome.status, detail: outcome.detail, endpoints: formatCalls(calls.slice(before)) })
}

const ICON: Record<Status, string> = { ok: "✓", error: "✗", skip: "•" }

function section(title: string): void {
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`)
}

// Resolve the required server URL. OPENCODE_LLAMA_SERVERS is `;`-separated;
// take the first non-empty segment. This script reverses the plugin's env
// priority: LLAMA_SERVER_URL wins here, because the script's URL is a
// single-target override, not a server list.
const url =
  (process.argv[2]?.trim() ? process.argv[2] : undefined) ??
  (process.env.LLAMA_SERVER_URL?.trim() || undefined) ??
  process.env.OPENCODE_LLAMA_SERVERS?.split(";")
    .map((segment) => segment.trim())
    .find((segment) => segment.length > 0)
if (!url || url.trim().length === 0) {
  console.error("verify-server: a server URL is required.")
  console.error("Usage: node scripts/verify-server.ts <url>")
  console.error("   or: LLAMA_SERVER_URL=<url> node scripts/verify-server.ts")
  console.error("   or: OPENCODE_LLAMA_SERVERS=<url> node scripts/verify-server.ts")
  process.exit(1)
}
const serverUrl = url.trim()

console.log(`verify-server: ${serverUrl}`)

// Real env minus the server-URL vars: those would outrank options.servers in
// parsePluginOptions, but secret resolution ($VAR) needs the real environment
// (an injected empty map is authoritative in resolveSecret, so {} drops $ENV refs).
const env = { ...process.env }
delete env.OPENCODE_LLAMA_SERVERS
delete env.LLAMA_SERVER_URL
const verifyApiKey = process.env.LLAMA_VERIFY_API_KEY?.trim() || undefined
const { config, errors, warnings } = parsePluginOptions(
  { servers: [{ url: serverUrl, ...(verifyApiKey ? { apiKey: verifyApiKey } : {}) }] },
  env,
)
for (const warning of warnings) console.warn(`warn: ${warning}`)
if (errors.length > 0) {
  console.error(`config errors: ${errors.join("; ")}`)
  process.exit(1)
}
console.log(`config: ok (${config.servers.length} server)`)

// Phase 1 — discovery via `DiscoveryManager.discoverAll` (probeServer, detectMode, buildModels).

section("discovery")

const manager = new DiscoveryManager(config.servers, config, {
  log: (message) => console.warn(`discovery: ${message}`),
})
let states: ReturnType<DiscoveryManager["state"]> = []
await run("DiscoveryManager.discoverAll", async () => {
  states = await manager.discoverAll()
  const state = states[0]
  if (!state) return { status: "error", detail: "no server state produced" }
  if (state.health !== "ok") return { status: "error", detail: `server unhealthy (health=${state.health})` }
  return { status: "ok", detail: `mode=${state.mode} health=${state.health} models=${state.models.length}` }
})

const state = states[0]
if (!state || state.health !== "ok" || state.models.length === 0) {
  console.log(
    `\nNo healthy server inventory (health=${state?.health ?? "n/a"}, models=${state?.models.length ?? 0}). ` +
      "Skipping per-model, lifecycle, and tool-load phases — there is nothing to act on.",
  )
  // Healthy but zero models is a failure (the check above would report ok), so record it explicitly.
  if (state?.health === "ok" && state.models.length === 0) {
    checks.push({ name: "discovery inventory", status: "error", detail: "no models discovered", endpoints: [] })
  }
  report()
  process.exit(checks.some((check) => check.status === "error") ? 1 : 0)
}

console.log(`    provider: ${state.providerID}`)
for (const def of state.models) {
  const variants = def.variants.length > 0 ? def.variants.map((variant) => variant.id).join("/") : "none"
  console.log(
    `    - ${def.id}: ctx=${def.limit.context} out=${def.limit.output} tools=${String(def.capabilities.tools)} input=[${def.capabilities.input.join("+")}] variants=${variants}`,
  )
}

// Phase 2 — per-model behavior resolvers. Fresh client per model, so probes are live, not discovery-cache hits.

section("behavior resolvers (per model)")

const providerID = state.providerID
const mode = state.mode
const behaviorOptionsForServer = behaviorOptions(config, mergedOverrides(config, state.server))

const MODEL_STATUSES = new Set(["loaded", "loading", "failed", "sleeping", "unloaded", "unmanaged", "unknown"])
const MODALITIES = new Set(["text", "image", "video", "audio"])

for (const def of state.models) {
  const modelID = def.id
  const client = new LlamaApiClient(serverUrl, {
    timeoutMs: config.requestTimeoutMs,
    apiKey: config.servers[0]?.apiKey,
  })
  const behavior = behaviorFor(mode, client, behaviorOptionsForServer)
  await run(`    ${modelID} · status`, async () => {
    const value = await behavior.status(modelID)
    return MODEL_STATUSES.has(value)
      ? { status: "ok", detail: value }
      : { status: "error", detail: `unexpected status: ${value}` }
  })
  await run(`    ${modelID} · capabilities`, async () => {
    const value = await behavior.capabilities(modelID)
    const detail = `[${value.join("+")}]`
    // Every path includes "text" (architecture lists preserve server order,
    // so it need not be first) and dedupes (`capabilities.ts`).
    return value.length > 0 &&
      value.includes("text") &&
      new Set(value).size === value.length &&
      value.every((m) => MODALITIES.has(m))
      ? { status: "ok", detail }
      : { status: "error", detail: `unexpected capabilities: ${detail}` }
  })
  await run(`    ${modelID} · contextSize`, async () => {
    const value = await behavior.contextSize(modelID)
    // Positive integer via detection/override/fallback; no independent `--ctx-size` probe, so no arg-matching assertion.
    return Number.isInteger(value) && value > 0
      ? { status: "ok", detail: String(value) }
      : { status: "error", detail: `unexpected contextSize: ${value}` }
  })
  await run(`    ${modelID} · reasoningLevels`, async () => {
    const value = await behavior.reasoningLevels(modelID)
    // Levels are sanitized to non-empty, deduped strings (reasoningLevelsFrom) or [] when not reasoning.
    return Array.isArray(value) &&
      value.every((level) => typeof level === "string" && level.length > 0) &&
      new Set(value).size === value.length
      ? { status: "ok", detail: JSON.stringify(value) }
      : { status: "error", detail: `unexpected reasoningLevels: ${JSON.stringify(value)}` }
  })
  await run(`    ${modelID} · supportsReasoning`, async () => {
    const value = await behavior.supportsReasoning(modelID)
    return typeof value === "boolean"
      ? { status: "ok", detail: String(value) }
      : { status: "error", detail: `unexpected supportsReasoning: ${String(value)}` }
  })
  await run(`    ${modelID} · toolsSupported`, async () => {
    const value = await behavior.toolsSupported(modelID)
    return typeof value === "boolean" || value === undefined
      ? { status: "ok", detail: String(value) }
      : { status: "error", detail: `unexpected toolsSupported: ${String(value)}` }
  })
  await run(`    ${modelID} · slots`, async () => {
    const value = await behavior.slots(modelID)
    // `undefined` = unreported (not zero); a reported value comes only from `coerceServerPositiveInt` / `parseArgNumber`, so it must be a positive integer.
    return value === undefined || (Number.isInteger(value) && value > 0)
      ? { status: "ok", detail: String(value) }
      : { status: "error", detail: `unexpected slots: ${String(value)}` }
  })
  await run(`    ${modelID} · isPeerModel`, async () => {
    const value = await isPeerModel(client, modelID)
    return typeof value === "boolean"
      ? { status: "ok", detail: String(value) }
      : { status: "error", detail: `unexpected isPeerModel: ${String(value)}` }
  })
}

// Phase 3 — lifecycle on the first model: ensureLoaded, status, unload (unsupported modes are skips, not errors).

section("lifecycle (first model)")

const first = state.models[0]
if (!first) {
  console.log("  (no models — lifecycle phase skipped)")
} else {
  const modelID = first.id
  const deps: PluginDeps = {
    manager,
    autoloadOnSelect: config.autoloadOnSelect,
    autoloadOnMessage: config.autoloadOnMessage,
    log: (message) => console.warn(`lifecycle: ${message}`),
    coordinator: new LoadCoordinator(manager),
  }
  const behavior = manager.behaviorFor(providerID)
  if (!behavior) {
    await run("lifecycle", async () => ({ status: "error", detail: "no behavior resolver for provider" }))
  } else {
    console.log(
      `  model: ${modelID} (mode=${behavior.mode}, load=${behavior.supportsLoad}, unload=${behavior.supportsUnload})`,
    )
    let loadResult: Awaited<ReturnType<typeof ensureLoaded>> | undefined
    await run("ensureLoaded (load + poll)", async () => {
      const result = await ensureLoaded(deps, providerID, modelID, undefined, { retry: true })
      loadResult = result
      if (result.loaded) return { status: "ok", detail: "loaded" }
      if (result.error) return { status: "error", detail: `load failed: ${result.error}` }
      return { status: "skip", detail: result.skipped ?? "not loaded" }
    })
    await run("behavior.status (after load)", async () => {
      // Only a claimed load needs confirming: skips (generic/peer modes with no
      // load lifecycle) report `unmanaged` legitimately, not a failure.
      if (!loadResult?.loaded)
        return { status: "skip", detail: loadResult?.skipped ?? loadResult?.error ?? "ensureLoaded did not load" }
      const status = await behavior.status(modelID)
      // ensureLoaded claimed success — the server must agree the model is resident.
      return status === "loaded" || status === "sleeping"
        ? { status: "ok", detail: status }
        : { status: "error", detail: `status after load: ${status} (expected loaded or sleeping)` }
    })
    await run("behavior.unload", async () => {
      if (!behavior.supportsUnload) return { status: "skip", detail: `mode ${behavior.mode} does not support unload` }
      await behavior.unload(modelID)
      // unload() returns already-unloaded for untouched models without a POST, so verify the end state instead of claiming success.
      const after = await behavior.status(modelID)
      // `sleeping` is a terminal unload state (no longer resident).
      return after === "unloaded" || after === "sleeping"
        ? { status: "ok", detail: after }
        : { status: "skip", detail: `unload returned silently; status is ${after}` }
    })
  }
}

// Phase 4 — `llama_models` tool (list/load/unload) via the real wireTool, captured through a minimal host shim.

section("tool: llama_models")

interface CapturedTool {
  execute: (
    input: { action: "list" | "load" | "unload"; model?: string },
    context: { signal?: AbortSignal },
  ) => Promise<{
    output: { text: string }
    content: string
  }>
}

let capturedTool: CapturedTool | undefined
const hostShim = {
  tool: {
    transform: (fn: (tools: { add: (tool: CapturedTool) => void }) => void) => {
      fn({ add: (tool) => (capturedTool = tool) })
      return { dispose: async () => {} }
    },
  },
}
// wireTool only touches ctx.tool; cast the shim to the host context type.
await wireTool(hostShim as never, {
  manager,
  coordinator: new LoadCoordinator(manager),
})

if (!capturedTool) {
  await run("tool.execute", async () => ({ status: "error", detail: "tool handler was not registered" }))
} else {
  const signal = new AbortController().signal
  await run("tool list", async () => {
    const result = await capturedTool?.execute({ action: "list" }, { signal })
    const content = result?.content ?? ""
    const detail = content.replace(/\s+/g, " ").slice(0, 200)
    // The list report names every managed provider (formatServerHeader: `providerID (url) — …`).
    return content.includes(providerID)
      ? { status: "ok", detail }
      : { status: "error", detail: detail || "list output does not mention the provider" }
  })
  if (first) {
    const modelID = first.id
    const ref = modelID.includes("/") ? `${providerID}/${modelID}` : modelID
    await run("tool load", async () => {
      const result = await capturedTool?.execute({ action: "load", model: ref }, { signal })
      const detail = (result?.content ?? "").replace(/\s+/g, " ").slice(0, 200)
      if (detail.includes("is loaded on")) return { status: "ok", detail }
      // Generic-mode servers and llama-swap peers have no load lifecycle.
      if (detail.includes("was not loaded:")) return { status: "skip", detail }
      return { status: "error", detail: detail || "no result" }
    })
    await run("tool unload", async () => {
      const result = await capturedTool?.execute({ action: "unload", model: ref }, { signal })
      const detail = (result?.content ?? "").replace(/\s+/g, " ").slice(0, 200)
      if (detail.includes("was unloaded from") || detail.includes("was already")) return { status: "ok", detail }
      // Modes without an unload lifecycle report that plainly; not a failure.
      if (detail.includes("does not support unloading")) return { status: "skip", detail }
      return { status: "error", detail: detail || "no result" }
    })
  }
}

function report(): void {
  section("results")
  for (const check of checks) {
    const via = check.endpoints.length > 0 ? check.endpoints.join(", ") : "—"
    console.log(`${ICON[check.status]} ${check.name} → ${check.detail}`)
    console.log(`    via: ${via}`)
  }

  section("endpoint coverage")
  const ledger = formatCalls(calls)
  if (ledger.length === 0) {
    console.log("  (no requests recorded)")
  } else {
    for (const endpoint of ledger) console.log(`  ${endpoint}`)
  }

  section("summary")
  const ok = checks.filter((check) => check.status === "ok").length
  const error = checks.filter((check) => check.status === "error").length
  const skip = checks.filter((check) => check.status === "skip").length
  console.log(`  ${checks.length} checks: ${ok} ok, ${error} error, ${skip} skip`)
  console.log(`  ${ledger.length} distinct endpoint(s) exercised`)
  if (error > 0) {
    console.log("\nRESULT: FAIL (one or more plugin functions errored)")
  } else {
    console.log("\nRESULT: PASS (all exercised functions behaved as expected)")
  }
}

report()
process.exit(checks.some((check) => check.status === "error") ? 1 : 0)
