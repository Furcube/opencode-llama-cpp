/**
 * Server URL normalization and validation, ported from pi-llama-cpp's
 * `ServerUrl` (src/utils/urls.ts): the single place where URL handling
 * lives, so the settings parser and every validator cannot drift apart.
 */

/** Trims surrounding whitespace and strips trailing slashes. */
export function normalize(raw: string): string {
  return raw.trim().replace(/\/+$/, "")
}

/**
 * The single server-URL normalizer for HTTP use: trim, strip trailing
 * slashes, strip trailing `/v1` (repeatedly — `http://h/v1/v1` behaves like
 * `http://h`), re-strip. Used by the HTTP client's base URL and the
 * provider-registration base URL so the two can never drift.
 */
export function normalizeServerUrl(raw: string): string {
  let url = normalize(raw)
  while (/\/v1$/i.test(url)) url = normalize(url.slice(0, -3))
  return url
}

/** True when the URL is a parseable http(s) URL — the only shape llama-server endpoints use. */
export function isValid(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  try {
    // Catches malformed URLs a scheme-only check would accept (e.g. bare "https://").
    const parsed = new URL(url)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Splits a raw string on `;`, normalizes each part, and drops empty and
 * invalid entries. Invalid URLs are reported through `warn` instead of
 * throwing, mirroring pi-llama-cpp's settings parser.
 */
export function parseUrls(raw: string, warn: (message: string) => void): string[] {
  return raw
    .split(";")
    .map(normalize)
    .filter((url) => {
      if (url.length === 0) return false
      if (!isValid(url)) {
        warn(`Ignoring invalid server URL '${url}' (needs http(s)://)`)
        return false
      }
      return true
    })
}
