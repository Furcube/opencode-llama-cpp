/**
 * Unit-test network guard.
 *
 * Unit tests (test/unit/) must ONLY use mocks — they stub `fetch` via
 * `vi.stubGlobal` (see `routeFetch` in fixtures.ts). This setup file replaces
 * the global fetch with a thrower, so any unit test that forgets to stub it
 * fails loudly here instead of reaching a real server. The e2e suite
 * (test/e2e/) is the only place real servers are used; it runs without this
 * guard (separate vitest project).
 */
const noNetworkFetch = () => {
  throw new Error(
    "unit tests must not make real network calls — stub fetch via vi.stubGlobal (see routeFetch in test/unit/fixtures.ts)",
  )
}

globalThis.fetch = noNetworkFetch as unknown as typeof fetch
