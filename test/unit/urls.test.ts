import { describe, expect, it } from "vitest"
import { isValid, normalize, normalizeServerUrl, parseUrls } from "../../src/utils/urls"

describe("normalize", () => {
  it("trims surrounding whitespace", () => {
    expect(normalize("  http://127.0.0.1:8080  ")).toBe("http://127.0.0.1:8080")
  })

  it("strips trailing slashes", () => {
    expect(normalize("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080")
    expect(normalize("http://127.0.0.1:8080/v1///")).toBe("http://127.0.0.1:8080/v1")
  })

  it("keeps interior slashes", () => {
    expect(normalize("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1")
  })

  it("returns empty string for empty input", () => {
    expect(normalize("   ")).toBe("")
  })
})

describe("isValid", () => {
  it("accepts http and https schemes", () => {
    expect(isValid("http://127.0.0.1:8080")).toBe(true)
    expect(isValid("https://llama.example.com")).toBe(true)
    expect(isValid("HTTP://127.0.0.1:8080")).toBe(true)
  })

  it("rejects other schemes and bare hosts", () => {
    expect(isValid("ftp://127.0.0.1")).toBe(false)
    expect(isValid("file:///tmp/model")).toBe(false)
    expect(isValid("127.0.0.1:8080")).toBe(false)
    expect(isValid("localhost:8080")).toBe(false)
    expect(isValid("")).toBe(false)
  })

  it("rejects malformed http(s) URLs a scheme-only check would accept", () => {
    expect(isValid("https://")).toBe(false)
    expect(isValid("http://")).toBe(false)
    expect(isValid("https://:8080")).toBe(false)
  })
})

describe("normalizeServerUrl", () => {
  it("trims and strips trailing slashes", () => {
    // Moved from client.test.ts when the normalizeBaseUrl alias was removed
    // (the client uses this normalizer directly — R-7 lockstep).
    expect(normalizeServerUrl("  http://127.0.0.1:8080/ ")).toBe("http://127.0.0.1:8080")
    expect(normalizeServerUrl("http://127.0.0.1:8080///")).toBe("http://127.0.0.1:8080")
  })

  it("strips trailing /v1 case-insensitively (L6)", () => {
    expect(normalizeServerUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080")
    expect(normalizeServerUrl("http://127.0.0.1:8080/V1/")).toBe("http://127.0.0.1:8080")
    expect(normalizeServerUrl("http://127.0.0.1:8080/proxy/v1")).toBe("http://127.0.0.1:8080/proxy")
    // Other path prefixes are kept untouched.
    expect(normalizeServerUrl("http://127.0.0.1:8080/proxy")).toBe("http://127.0.0.1:8080/proxy")
  })

  it("strips repeated trailing /v1 (issue 8)", () => {
    expect(normalizeServerUrl("http://h/v1/v1")).toBe("http://h")
    expect(normalizeServerUrl("http://h/v1")).toBe("http://h")
    expect(normalizeServerUrl("http://h/v1///")).toBe("http://h")
    expect(normalizeServerUrl("http://h")).toBe("http://h")
    expect(normalizeServerUrl("http://h/proxy/v1")).toBe("http://h/proxy")
  })

  it("strips trailing slashes left behind by /v1 removal", () => {
    expect(normalizeServerUrl("http://h//v1")).toBe("http://h")
    expect(normalizeServerUrl("http://h/api//v1")).toBe("http://h/api")
    expect(normalizeServerUrl("http://h//V1")).toBe("http://h")
    expect(normalizeServerUrl("http://h/api///v1")).toBe("http://h/api")
  })

  it("lowercases scheme and host even when the pathname is unchanged", () => {
    expect(normalizeServerUrl("HTTP://EXAMPLE.COM")).toBe("http://example.com")
    expect(normalizeServerUrl("HTTP://EXAMPLE.COM/proxy")).toBe("http://example.com/proxy")
    expect(normalizeServerUrl("https://EXAMPLE.COM:8080/proxy")).toBe("https://example.com:8080/proxy")
    // Path case is preserved; only scheme/host are normalized.
    expect(normalizeServerUrl("HTTP://EXAMPLE.COM/Proxy")).toBe("http://example.com/Proxy")
    expect(normalizeServerUrl("HTTP://EXAMPLE.COM/V1")).toBe("http://example.com")
  })

  it("drops query and fragment (defense in depth for direct callers)", () => {
    expect(normalizeServerUrl("http://h/?x=1")).toBe("http://h")
    expect(normalizeServerUrl("http://h/#frag")).toBe("http://h")
    expect(normalizeServerUrl("http://h/proxy?x=1#frag")).toBe("http://h/proxy")
    // Credentials still round-trip when a query/fragment is dropped.
    expect(normalizeServerUrl("http://user:pass@h:8080/?x=1")).toBe("http://user:pass@h:8080")
  })

  it("does not strip a bare hostname named v1", () => {
    expect(normalizeServerUrl("http://v1")).toBe("http://v1")
    expect(normalizeServerUrl("http://v1/")).toBe("http://v1")
    expect(normalizeServerUrl("http://v1:8080")).toBe("http://v1:8080")
    expect(normalizeServerUrl("http://v1/v1")).toBe("http://v1")
  })
})

describe("parseUrls", () => {
  const warnings: string[] = []
  const warn = (message: string) => warnings.push(message)

  it("splits on semicolons and normalizes each part", () => {
    const result = parseUrls("http://a:1/;  http://b:2  ;http://c:3/v1/", warn)
    expect(result).toEqual(["http://a:1", "http://b:2", "http://c:3/v1"])
  })

  it("drops empty entries silently", () => {
    expect(parseUrls("http://a:1;;", warn)).toEqual(["http://a:1"])
    expect(parseUrls("   ", warn)).toEqual([])
  })

  it("warns and drops invalid URLs", () => {
    const local: string[] = []
    const result = parseUrls("http://a:1;not-a-url;ftp://b:2", (m) => local.push(m))
    expect(result).toEqual(["http://a:1"])
    expect(local).toHaveLength(2)
    expect(local[0]).toContain("not-a-url")
    expect(local[0]).toContain("http(s)://")
    expect(local[1]).toContain("ftp://b:2")
  })

  it("returns nothing but warnings for all-invalid input", () => {
    const local: string[] = []
    expect(parseUrls("garbage", (m) => local.push(m))).toEqual([])
    expect(local).toHaveLength(1)
  })
})
