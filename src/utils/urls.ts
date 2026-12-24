/** Single place for server-URL handling, so parser/validators cannot drift. */

/** Trims surrounding whitespace and strips trailing slashes. */
export function normalize(raw: string): string {
  return raw.trim().replace(/\/+$/, "")
}

/**
 * Single normalizer for client/provider base URLs: trim, strip trailing
 * slashes, then repeated trailing `/v1` segments (case-insensitive, with
 * slashes left behind). Unparseable input falls through after trim/slash-strip.
 */
export function normalizeServerUrl(raw: string): string {
  const url = normalize(raw)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  // Trailing `/v1` pathname segments only (a bare host named `v1` has none);
  // strip slashes and `/v1` alternately until stable, so `/v1//v1` fully dedups.
  let pathname = parsed.pathname
  for (;;) {
    const next = pathname.replace(/\/+$/, "").replace(/\/v1$/i, "")
    if (next === pathname) break
    pathname = next
  }
  // Reconstruct from the parsed URL: `new URL` lowercases scheme/host, so
  // case variants dedup to one provider. Query/fragment dropped; auth kept.
  const auth =
    parsed.username !== "" || parsed.password !== ""
      ? `${parsed.username}${parsed.password !== "" ? `:${parsed.password}` : ""}@`
      : ""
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

/** Split on `;`, normalize, drop empty/invalid (warned, not thrown). */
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
