import type { Provider } from "@opencode/schema/provider"
import { ENDPOINT_PREFIX } from "./constants.ts"
import type { ServerConfig } from "./types.ts"
import { normalizeServerUrl } from "./utils/urls.ts"

/** Host does not decode branded IDs at runtime; cast plain strings at construction (exactly `ID.make()` values). */
type ProviderID = Provider.ID
const asProviderID = (value: string) => value as ProviderID

export type ProviderInfoInput = Provider.Info

/** Lower-case a server name into a provider-ID-safe slug. */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug.length > 0 ? slug : "server"
}

/** Provider ID for a server: `llama-cpp-<slug>`. */
export function providerIdFor(name: string): string {
  return `llama-cpp-${slugify(name)}`
}

/** OpenAI-compatible base URL for a server (always carries `/v1`). */
export function baseURLFor(url: string): string {
  // Shared normalizer so provider/client base URLs never drift (`http://h//v1` → `http://h/v1`).
  return `${normalizeServerUrl(url)}${ENDPOINT_PREFIX}`
}

/** Build the provider record for a server. */
export function buildProviderInfo(server: ServerConfig, providerID: string): ProviderInfoInput {
  const headers = Object.keys(server.headers).length > 0 ? { ...server.headers } : undefined
  return {
    id: asProviderID(providerID),
    name: `llama.cpp (${server.name})`,
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: baseURLFor(server.url),
      apiKey: server.apiKey ?? "",
      provider: providerID,
    },
    ...(headers ? { headers } : {}),
  }
}
