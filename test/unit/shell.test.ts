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

  it("trims whitespace around resolved env values", () => {
    expect(resolveSecret("$MY_KEY", { MY_KEY: "  value\n" })).toBe("value")
    expect(resolveSecret("${MY_KEY}", { MY_KEY: "\tvalue " })).toBe("value")
  })

  it("prefers the provided env map over process.env", () => {
    // HOME exists in process.env; the map must win.
    expect(resolveSecret("$HOME", { HOME: "/map/home" })).toBe("/map/home")
  })

  it("treats an empty value in the injected map as authoritative", () => {
    const key = "TEST_EMPTY_AUTHORITY"
    const previous = process.env[key]
    process.env[key] = "from-process"
    try {
      // The key present in the map (even empty/whitespace) wins — no
      // process.env fallback for a present key.
      expect(resolveSecret(`$${key}`, { [key]: "" })).toBeUndefined()
      expect(resolveSecret(`$${key}`, { [key]: "  " })).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  it("does not leak process.env when an explicitly empty env map is injected", () => {
    const key = "TEST_INJECTED_EMPTY_ENV"
    const previous = process.env[key]
    process.env[key] = "from-process"
    try {
      // An injected {} is an isolated env: a missing key must not fall
      // through to the real process env.
      expect(resolveSecret(`$${key}`, {})).toBeUndefined()
      expect(resolveSecret(`\${${key}}`, {})).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  it("falls back to process.env when no map is injected", () => {
    // A var set by the test itself: HOME is not guaranteed on Windows.
    const key = "TEST_PROCESS_ENV_FALLBACK"
    process.env[key] = "from-process"
    try {
      expect(resolveSecret(`$${key}`)).toBe("from-process")
    } finally {
      delete process.env[key]
    }
  })

  it("returns undefined for missing variables", () => {
    expect(resolveSecret(`$${MISSING_VAR}`, {})).toBeUndefined()
    expect(resolveSecret(`\${${MISSING_VAR}}`, {})).toBeUndefined()
  })

  it("returns undefined for Object.prototype member names instead of crashing", () => {
    expect(resolveSecret("$__proto__", {})).toBeUndefined()
    expect(resolveSecret("$constructor", {})).toBeUndefined()
    expect(resolveSecret("$toString", {})).toBeUndefined()
    expect(resolveSecret("${__proto__}", {})).toBeUndefined()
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
    // Single-quote stripping is POSIX-shell behavior; cmd.exe (Windows)
    // prints the quotes literally, so this assertion is POSIX-only.
    if (process.platform !== "win32") expect(resolveSecret("!echo '  spaced  '")).toBe("spaced")
  })

  it("returns undefined when the command fails", () => {
    // `exit 3` works in both shells; `false` is a POSIX builtin only.
    expect(resolveSecret("!exit 3")).toBeUndefined()
    if (process.platform !== "win32") expect(resolveSecret("!false")).toBeUndefined()
  })

  it("returns undefined when the command prints nothing", () => {
    // `true` is a POSIX builtin only; on Windows use a silent cmd builtin.
    if (process.platform === "win32") expect(resolveSecret("!rem")).toBeUndefined()
    else expect(resolveSecret("!true")).toBeUndefined()
    if (process.platform !== "win32") expect(resolveSecret("!echo '   '")).toBeUndefined()
  })
})
