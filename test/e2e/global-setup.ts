/**
 * E2E global setup: prints the mode banner once (main process). The sanity
 * mock itself is installed per-worker by setup.ts (globalSetup runs in the
 * main process and cannot stub fetch inside test workers).
 */
export default function e2eGlobalSetup(): void {
  const url = process.env.LLAMA_E2E_URL?.trim()
  if (url) {
    console.warn(`\n[e2e] REAL mode — verifying against ${url} (full suite incl. lifecycle).\n`)
  } else {
    console.warn(
      "\n[e2e] SANITY MODE — LLAMA_E2E_URL is not set, running against an in-process MOCK server.\n" +
        "[e2e] This verifies the e2e harness + pipeline wiring, NOT a real server.\n" +
        "[e2e] For real-server verification: LLAMA_E2E_URL=http://localhost:8080 npm run test:e2e\n",
    )
  }
}
