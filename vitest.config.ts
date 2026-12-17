import { defineConfig } from "vitest/config"

/**
 * UNIT suite config (the default — `vitest run` / `npm test`).
 *
 * Mock-only: the `no-network.ts` setup file replaces global fetch with a
 * thrower, so a unit test that forgets to stub fetch fails instead of
 * reaching a real server. The real-server suite lives in test/e2e/ and runs
 * via `npm run test:e2e` (vitest.e2e.config.ts) — never here.
 */
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts"],
    setupFiles: ["test/unit/no-network.ts"],
  },
})
