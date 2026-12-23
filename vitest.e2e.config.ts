import { defineConfig } from "vitest/config"

/**
 * E2E suite config — the ONLY suite allowed to use a real server.
 *
 * The target comes from `LLAMA_E2E_URL`; when it is not set, the suite
 * runs against the in-process SANITY mock (with a printed banner via
 * globalSetup) instead of failing or being skipped.
 * There is deliberately no dangerous-vs-safe URL detection: when set, the
 * suite always runs its full set — including lifecycle load/unload — against
 * the configured URL. Point it at a test server.
 */
export default defineConfig({
  test: {
    include: ["test/e2e/**/*.test.ts"],
    globalSetup: ["test/e2e/global-setup.ts"],
    // Per-worker: installs the in-process mock router server in SANITY mode
    // (LLAMA_E2E_URL unset). globalSetup cannot stub fetch inside workers.
    setupFiles: ["test/e2e/setup.ts"],
    // The suite shares ONE mutable server (real or mock): run the files
    // serially so discovery probes never race lifecycle load/unload ops.
    fileParallelism: false,
    // Real servers: discovery passes and load/unload polls can be slow.
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
})
