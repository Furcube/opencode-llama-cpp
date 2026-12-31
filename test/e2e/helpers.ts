/**
 * E2E helpers — the only place in the test suite allowed to touch a real
 * server. Two modes, by `LLAMA_E2E_URL`: REAL runs against that server;
 * SANITY runs against an in-process mock (installed by setup.ts) and
 * exercises the discovery + lifecycle pipeline with real plugin code, not a
 * real server (plugin-entry wiring is unit-covered in test/unit/index.test.ts).
 * There is deliberately NO dangerous-vs-safe URL detection: REAL always runs
 * its full set, including lifecycle load/unload/switch, against the configured URL.
 */
import { parseConfig } from "../../src/config"
import { DiscoveryManager } from "../../src/discovery"
import { SANITY_URL } from "./mock-server"

/** The configured real-server target, or undefined in sanity mode. */
export const E2E_URL = process.env.LLAMA_E2E_URL?.trim() || undefined

/** True when running against a real server (vs the sanity mock). */
export const E2E_IS_REAL = E2E_URL !== undefined

/** "real" | "sanity" — for banners and log lines. */
export const E2E_MODE: "real" | "sanity" = E2E_IS_REAL ? "real" : "sanity"

/** The target URL: the real server, or the mock's TEST-NET URL in sanity mode. */
export const E2E_TARGET = E2E_URL ?? SANITY_URL

/**
 * One discovery pass against the e2e target, with a friendly, actionable
 * error when a real server is unreachable.
 */
export async function discoverE2e() {
  // Empty env: ambient OPENCODE_LLAMA_SERVERS / LLAMA_SERVER_URL must not
  // override the explicit e2e target (parseConfig's env priority).
  const { config, errors } = parseConfig({ servers: [{ url: E2E_TARGET }] }, {})
  if (errors.length > 0) throw new Error(`e2e config errors: ${errors.join("; ")}`)

  const manager = new DiscoveryManager(config.servers, config, {
    log: (message) => console.log(`e2e: ${message}`),
  })
  const [state] = await manager.discoverAll()
  if (!state) throw new Error("e2e: no server state produced")
  if (state.health === "unreachable" || state.health === "timeout") {
    throw new Error(
      `e2e server unreachable at ${E2E_TARGET} — start the llama.cpp test server or set LLAMA_E2E_URL ` +
        "(or leave it unset to run the sanity mock). The e2e suite runs its full set (including " +
        "lifecycle) against the configured URL; no production-detection is performed by design.",
    )
  }
  return { manager, state }
}
