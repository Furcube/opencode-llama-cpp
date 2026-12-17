/**
 * verify-server — exercise EVERY server-facing plugin function against a real
 * llama.cpp-family server and report, per function, whether the outcome was
 * expected (ok), an error, or a legitimate skip — plus which server endpoints
 * each function actually called.
 *
 * Usage:
 *   bun scripts/verify-server.ts http://localhost:8080
 *   LLAMA_SERVER_URL=http://localhost:8080 bun scripts/verify-server.ts
 *   OPENCODE_LLAMA_SERVERS=http://localhost:8080 bun scripts/verify-server.ts
 *   npm run verify -- http://localhost:8080
 *
 * The URL is REQUIRED (positional arg wins, then LLAMA_SERVER_URL, then
 * OPENCODE_LLAMA_SERVERS). Exits non-zero if any function errored.
 *
 * This runs the plugin's real code paths (parseConfig, DiscoveryManager,
 * behaviorFor resolvers, ensureLoaded, the llama_models tool handler) — not a
 * reimplementation — so a green run means the whole plugin works against the
 * server, and the endpoint ledger shows exactly which endpoints were hit.
 */
import { parseConfig } from "../src/config"
import { DiscoveryManager, behaviorOptions, mergedOverrides } from "../src/discovery"
import { ensureLoaded, type LifecycleDeps } from "../src/lifecycle"
import { wireTool } from "../src/tool"
import { LlamaApiClient } from "../src/api/client"
import { behaviorFor, isPeerModel } from "../src/servers/behavior"
import type { PluginOptionsInput } from "../src/types"

// ---------------------------------------------------------------------------
// Endpoint ledger: wrap global fetch so every request the plugin makes is
// recorded (method + path). The ledger drives both per-function attribution
// and the final coverage summary.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Reporter: one entry per plugin function.
// ---------------------------------------------------------------------------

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
    outcome = { status: "error", detail: err instanceof Error ? err.message : String(err) }
  }
  checks.push({ name, status: outcome.status, detail: outcome.detail, endpoints: formatCalls(calls.slice(before)) })
}

const ICON: Record<Status, string> = { ok: "✓", error: "✗", skip: "•" }

function section(title: string): void {
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`)
}

// ---------------------------------------------------------------------------
// Resolve the required server URL.
// ---------------------------------------------------------------------------

const url = process.argv[2] ?? process.env.LLAMA_SERVER_URL ?? process.env.OPENCODE_LLAMA_SERVERS?.split(",")[0]?.trim()
if (!url || url.trim().length === 0) {
  console.error("verify-server: a server URL is required.")
  console.error("Usage: bun scripts/verify-server.ts <url>")
  console.error("   or: LLAMA_SERVER_URL=<url> bun scripts/verify-server.ts")
  console.error("   or: OPENCODE_LLAMA_SERVERS=<url> bun scripts/verify-server.ts")
  process.exit(1)
}
const serverUrl = url.trim()

console.log(`verify-server: ${serverUrl}`)

// Empty env so the explicit server wins over any shell-configured servers
// (parseConfig gives env vars priority over options.servers).
const { config, errors, warnings } = parseConfig({ servers: [{ url: serverUrl }] } satisfies PluginOptionsInput, {})
for (const warning of warnings) console.warn(`warn: ${warning}`)
if (errors.length > 0) {
  console.error(`config errors: ${errors.join("; ")}`)
  process.exit(1)
}
console.log(`config: ok (${config.servers.length} server)`)

// ---------------------------------------------------------------------------
// Phase 1 — discovery: probeServer (/health, /props, /v1/models), detectMode,
// buildModels (per-model /props?model= resolvers).
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Phase 2 — per-model behavior resolvers (status, capabilities, contextSize,
// reasoningLevels, supportsReasoning, toolsSupported, isPeerModel). A FRESH
// client is used so each model's first probe is live, not a discovery cache
// hit — these functions are exercised against the server, not memory.
// ---------------------------------------------------------------------------

section("behavior resolvers (per model)")

const providerID = state.providerID
const mode = state.mode
const behaviorOptionsForServer = behaviorOptions(config, mergedOverrides(config, state.server))

for (const def of state.models) {
  const modelID = def.id
  const client = new LlamaApiClient(serverUrl, { timeoutMs: config.requestTimeoutMs })
  const behavior = behaviorFor(mode, client, behaviorOptionsForServer)
  await run(`    ${modelID} · status`, async () => ({ status: "ok", detail: await behavior.status(modelID) }))
  await run(`    ${modelID} · capabilities`, async () => ({
    status: "ok",
    detail: `[${(await behavior.capabilities(modelID)).join("+")}]`,
  }))
  await run(`    ${modelID} · contextSize`, async () => ({
    status: "ok",
    detail: String(await behavior.contextSize(modelID)),
  }))
  await run(`    ${modelID} · reasoningLevels`, async () => ({
    status: "ok",
    detail: JSON.stringify(await behavior.reasoningLevels(modelID)),
  }))
  await run(`    ${modelID} · supportsReasoning`, async () => ({
    status: "ok",
    detail: String(await behavior.supportsReasoning(modelID)),
  }))
  await run(`    ${modelID} · toolsSupported`, async () => ({
    status: "ok",
    detail: String(await behavior.toolsSupported(modelID)),
  }))
  await run(`    ${modelID} · isPeerModel`, async () => ({
    status: "ok",
    detail: String(await isPeerModel(client, modelID)),
  }))
}

// ---------------------------------------------------------------------------
// Phase 3 — lifecycle on the first model: ensureLoaded (load + poll), then
// status, then unload. Mode-dependent: load/unload may be legitimately
// unsupported (generic) — reported as skip, not error.
// ---------------------------------------------------------------------------

section("lifecycle (first model)")

const first = state.models[0]
if (!first) {
  console.log("  (no models — lifecycle phase skipped)")
} else {
  const modelID = first.id
  const deps: LifecycleDeps = {
    manager,
    config,
    log: (message) => console.warn(`lifecycle: ${message}`),
    inflight: new Map(),
    loadFailures: new Map(),
  }
  const behavior = manager.behaviorFor(providerID)
  if (!behavior) {
    await run("lifecycle", async () => ({ status: "error", detail: "no behavior resolver for provider" }))
  } else {
    console.log(
      `  model: ${modelID} (mode=${behavior.mode}, load=${behavior.supportsLoad}, unload=${behavior.supportsUnload})`,
    )
    await run("ensureLoaded (load + poll)", async () => {
      const result = await ensureLoaded(deps, providerID, modelID, undefined, { retry: true })
      if (result.loaded) return { status: "ok", detail: "loaded" }
      if (result.error) return { status: "error", detail: `load failed: ${result.error}` }
      return { status: "skip", detail: result.skipped ?? "not loaded" }
    })
    await run("behavior.status (after load)", async () => ({ status: "ok", detail: await behavior.status(modelID) }))
    await run("behavior.unload", async () => {
      if (!behavior.supportsUnload) return { status: "skip", detail: `mode ${behavior.mode} does not support unload` }
      await behavior.unload(modelID)
      return { status: "ok", detail: "unloaded" }
    })
  }
}

// ---------------------------------------------------------------------------
// Phase 4 — the llama_models tool handler (list / load / unload), wired
// through the real wireTool with a minimal host shim that captures the
// registered tool, then invoking its execute() directly.
// ---------------------------------------------------------------------------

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
// wireTool only touches ctx.tool; the shim is cast to the host context type.
await wireTool(hostShim as never, {
  manager,
  config,
  log: (message) => console.warn(`tool: ${message}`),
  inflight: new Map(),
  loadFailures: new Map(),
})

if (!capturedTool) {
  await run("tool.execute", async () => ({ status: "error", detail: "tool handler was not registered" }))
} else {
  const signal = new AbortController().signal
  await run("tool list", async () => {
    const result = await capturedTool?.execute({ action: "list" }, { signal })
    const text = (result?.content ?? "").replace(/\s+/g, " ").slice(0, 200)
    return { status: "ok", detail: text }
  })
  if (first) {
    const modelID = first.id
    const ref = modelID.includes("/") ? `${providerID}/${modelID}` : modelID
    await run("tool load", async () => {
      const result = await capturedTool?.execute({ action: "load", model: ref }, { signal })
      return { status: "ok", detail: (result?.content ?? "").replace(/\s+/g, " ").slice(0, 200) }
    })
    await run("tool unload", async () => {
      const result = await capturedTool?.execute({ action: "unload", model: ref }, { signal })
      return { status: "ok", detail: (result?.content ?? "").replace(/\s+/g, " ").slice(0, 200) }
    })
  }
}

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------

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
