/** E2E setup, runs per test file (worker). REAL mode (LLAMA_E2E_URL set): do nothing. SANITY mode: install the in-process mock — globalSetup cannot stub fetch inside test workers. */
import { installSanityMockServer } from "./mock-server"

if (!process.env.LLAMA_E2E_URL?.trim()) {
  installSanityMockServer()
}
