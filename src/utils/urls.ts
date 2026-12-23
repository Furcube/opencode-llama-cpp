/** Single place for server-URL handling (pi `ServerUrl`), so parser/validators cannot drift. */

/** Trims surrounding whitespace and strips trailing slashes. */
export function normalize(raw: string): string {
  return raw.trim().replace(/\/+$/, "")
}

/**
 * Single normalizer for client and provider base URLs: trim, strip trailing
 * slashes, then repeated trailing `/v1` segments (matched case-insensitively,
 * and slashes left behind). Unparseable input falls through unchanged apart
 * from the trim/trailing-slash normalization above.
 */
export function normalizeServerUrl(raw: string): string {
  const url = normalize(raw)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  // Only trailing `/v1` pathname segments (a bare host named `v1` has none).
  let pathname = parsed.pathname
  while (/\/v1$/i.test(pathname)) pathname = pathname.slice(0, -3)
  pathname = pathname.replace(/\/+$/, "") // slashes left by `/v1` removal
  // Always reconstruct from the parsed URL: `new URL` lowercases scheme/host,
  // so case variants dedup to one provider. Query/fragment are dropped
  // (unreachable via validated config); auth preserved for direct callers.
  const auth = parsed.username !== "" ? `${parsed.username}${parsed.password !== "" ? `:${parsed.password}` : ""}@` : ""
  return `${parsed.protocol}//${auth}${parsed.host}${pathname}`
}

/** Parseable http(s) base URL only; query/fragment/credentials rejected (client appends paths to the base). */
export function isValid(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  try {
    const parsed = new URL(url) // also rejects bare `https://`
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === ""
    )
  } catch {
    return false
  }
}

/** Split on `;`, normalize, drop empty/invalid (warned, not thrown — pi parity). */
export function parseUrls(raw: string, warn: (message: string) => void): string[] {
  return raw
    .split(";")
    .map(normalize)
    .filter((url) => {
      if (url.length === 0) return false
      if (!isValid(url)) {
        warn(
          `Ignoring invalid server URL '${url}' (must be a bare http(s):// URL with no credentials, query, or fragment)`,
        )
        return false
      }
      return true
    })
}
