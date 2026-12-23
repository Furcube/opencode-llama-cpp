/**
 * E2E setup — runs per test file (worker).
 *
 * REAL mode (LLAMA_E2E_URL set): do nothing — the suite uses real fetch.
 * SANITY mode (unset): install the in-process mock router server so the suite
 * exercises the harness + pipeline without a real server. (globalSetup cannot
 * stub fetch inside test workers, which is why the mock lives here; the mode
 * banner is printed once by global-setup.ts.)
 */
import { installSanityMockServer } from "./mock-server"

if (!process.env.LLAMA_E2E_URL?.trim()) {
  installSanityMockServer()
}
