import { describe, expect, it } from "vitest"
import { resolveSecret } from "../../src/utils/shell"

// A name that cannot exist in the ambient environment, for negative cases.
const MISSING_VAR = "OPENCODE_PLUGIN_LLAMA_TEST_MISSING_VAR_XYZ"

describe("resolveSecret", () => {
  it("passes plain values through untouched", () => {
    expect(resolveSecret("sk-12345")).toBe("sk-12345")
    expect(resolveSecret("plain header value")).toBe("plain header value")
  })

  it("returns undefined for empty input", () => {
    expect(resolveSecret("")).toBeUndefined()
  })

  it("resolves $VAR from the provided env map", () => {
    expect(resolveSecret("$MY_KEY", { MY_KEY: "from-map" })).toBe("from-map")
  })

  it("resolves ${VAR} syntax", () => {
    expect(resolveSecret("${MY_KEY}", { MY_KEY: "from-map" })).toBe("from-map")
  })

  it("prefers the provided env map over process.env", () => {
    // HOME exists in process.env; the map must win.
    expect(resolveSecret("$HOME", { HOME: "/map/home" })).toBe("/map/home")
  })

  it("treats an empty value in the injected map as authoritative (issue 3)", () => {
    const key = "TEST_EMPTY_AUTHORITY"
    const previous = process.env[key]
    process.env[key] = "from-process"
    try {
      // The key present in the map (even empty/whitespace) wins — no
      // process.env fallback for a present key.
      expect(resolveSecret(`$${key}`, { [key]: "" })).toBeUndefined()
      expect(resolveSecret(`$${key}`, { [key]: "  " })).toBeUndefined()
      // A missing key falls through to process.env.
      expect(resolveSecret(`$${key}`, {})).toBe("from-process")
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  it("falls back to process.env when the map lacks the variable", () => {
    expect(resolveSecret("$HOME")).toBeDefined()
  })

  it("returns undefined for missing variables", () => {
    expect(resolveSecret(`$${MISSING_VAR}`, {})).toBeUndefined()
    expect(resolveSecret(`\${${MISSING_VAR}}`, {})).toBeUndefined()
  })

  it("returns undefined for malformed references", () => {
    expect(resolveSecret("$", {})).toBeUndefined()
    expect(resolveSecret("$1BAD", {})).toBeUndefined()
    expect(resolveSecret("$BAD NAME", {})).toBeUndefined()
    expect(resolveSecret("${}")).toBeUndefined()
  })

  it("resolves escapes: $$ -> literal $, $! -> literal !", () => {
    expect(resolveSecret("$$LITERAL")).toBe("$LITERAL")
    expect(resolveSecret("$!BANG")).toBe("!BANG")
    expect(resolveSecret("$$")).toBe("$")
  })

  it("resolves !command to trimmed stdout", () => {
    expect(resolveSecret("!echo hello")).toBe("hello")
    expect(resolveSecret("!echo '  spaced  '")).toBe("spaced")
  })

  it("returns undefined when the command fails", () => {
    expect(resolveSecret("!exit 3")).toBeUndefined()
    expect(resolveSecret("!false")).toBeUndefined()
  })

  it("returns undefined when the command prints nothing", () => {
    expect(resolveSecret("!true")).toBeUndefined()
    expect(resolveSecret("!echo '   '")).toBeUndefined()
  })
})
