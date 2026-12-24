/** Unit-test network guard: unit tests must stub `fetch` via `vi.stubGlobal` (see `routeFetch` in fixtures.ts). This replaces global fetch with a thrower, so a test that forgets to stub fails instead of reaching a real server. The e2e suite runs without this guard. */
const noNetworkFetch = () => {
  throw new Error(
    "unit tests must not make real network calls — stub fetch via vi.stubGlobal (see routeFetch in test/unit/fixtures.ts)",
  )
}

globalThis.fetch = noNetworkFetch as unknown as typeof fetch
