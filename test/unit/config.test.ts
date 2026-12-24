import { describe, expect, it } from "vitest"
import {
  DEFAULTS,
  DEFAULT_SERVER_URL,
  ENV_SERVERS,
  ENV_SERVERS_LEGACY,
  parseConfig,
  parsePluginOptions,
} from "../../src/config"
import type { PluginConfig } from "../../src/types"

// A name that cannot exist in the ambient environment, for negative cases.
const MISSING_VAR = "OPENCODE_PLUGIN_LLAMA_TEST_MISSING_VAR_XYZ"

const parse = (options: unknown, env: NodeJS.ProcessEnv = {}) => parseConfig(options, env)

const expectDefaults = (config: PluginConfig) => {
  expect(config.autoloadOnSelect).toBe(DEFAULTS.autoloadOnSelect)
  expect(config.autoloadOnMessage).toBe(DEFAULTS.autoloadOnMessage)
  expect(config.subagentSlotGuidance).toBe(DEFAULTS.subagentSlotGuidance)
  expect(config.prefillProgress).toBe(DEFAULTS.prefillProgress)
  expect(config.prefillSignificantTokens).toBe(DEFAULTS.prefillSignificantTokens)
  expect(config.sortBy).toBe(DEFAULTS.sortBy)
  expect(config.filter).toEqual([])
  expect(config.pollIntervalMs).toBe(DEFAULTS.pollIntervalMs)
  expect(config.loadPollIntervalMs).toBe(DEFAULTS.loadPollIntervalMs)
  expect(config.loadPollTimeoutMs).toBe(DEFAULTS.loadPollTimeoutMs)
  expect(config.requestTimeoutMs).toBe(DEFAULTS.requestTimeoutMs)
  expect(config.defaultContextSize).toBe(DEFAULTS.defaultContextSize)
  expect(config.maxOutputTokens).toBe(DEFAULTS.maxOutputTokens)
  expect(config.overrides).toEqual({})
}

describe("parsePluginOptions", () => {
  it("delegates typed input to parseConfig with the same result", () => {
    const typed = parsePluginOptions({ servers: [{ url: "http://typed:1", name: "typed" }], sortBy: "desc" }, {})
    const untyped = parse({ servers: [{ url: "http://typed:1", name: "typed" }], sortBy: "desc" })
    expect(typed).toEqual(untyped)
    expect(typed.config.servers[0]!.name).toBe("typed")
    expect(typed.config.sortBy).toBe("desc")
  })
})

describe("parseConfig — defaults", () => {
  it("falls back to the default probe server with all defaults", () => {
    const { config, errors, warnings } = parse(undefined)
    expect(errors).toEqual([])
    expect(warnings).toEqual([])
    expectDefaults(config)
    expect(config.servers).toHaveLength(1)
    expect(config.servers[0]).toEqual({
      url: DEFAULT_SERVER_URL,
      name: "default",
      headers: {},
      overrides: {},
      explicit: false,
    })
  })

  it("accepts an empty options object", () => {
    const { config, errors } = parse({})
    expect(errors).toEqual([])
    expect(config.servers[0]!.url).toBe(DEFAULT_SERVER_URL)
  })

  it("warns on non-object options and keeps a default config", () => {
    for (const bad of ["nope", 42, null, ["array"]]) {
      const { config, errors, warnings } = parse(bad)
      expect(errors).toEqual([])
      expect(warnings).toContain("plugin options must be an object")
      expect(config.servers[0]!.url).toBe(DEFAULT_SERVER_URL)
    }
  })
})

describe("parseConfig — servers from options", () => {
  it("normalizes URLs (including trailing /v1) and keeps the explicit flag", () => {
    const { config, errors } = parse({ servers: [{ url: "  http://127.0.0.1:8080/v1/// " }] })
    expect(errors).toEqual([])
    // Stored URLs use the client's normalizer, so `/v1` stripping cannot drift.
    expect(config.servers).toEqual([
      { url: "http://127.0.0.1:8080", name: "server-1", headers: {}, overrides: {}, explicit: true },
    ])
  })

  it("de-duplicates /v1 variants of the same server", () => {
    // http://h and http://h/v1 are one server (the client strips /v1).
    const { config, warnings } = parse({
      servers: [{ url: "http://127.0.0.1:8080" }, { url: "http://127.0.0.1:8080/v1" }],
    })
    expect(config.servers).toHaveLength(1)
    expect(config.servers[0]!.url).toBe("http://127.0.0.1:8080")
    expect(warnings.some((w) => w.includes("duplicate"))).toBe(true)
  })

  it("de-duplicates /v1 variants in env URLs too", () => {
    const { config, warnings } = parse(undefined, { [ENV_SERVERS]: "http://127.0.0.1:8080;http://127.0.0.1:8080/v1" })
    expect(config.servers).toHaveLength(1)
    expect(warnings.some((w) => w.includes("duplicate"))).toBe(true)
  })

  it("de-duplicates //v1 variants of the same server", () => {
    const { config, warnings } = parse({
      servers: [{ url: "http://127.0.0.1:8080" }, { url: "http://127.0.0.1:8080//v1" }],
    })
    expect(config.servers).toHaveLength(1)
    expect(config.servers[0]!.url).toBe("http://127.0.0.1:8080")
    expect(warnings.some((w) => w.includes("duplicate"))).toBe(true)
  })

  it("treats servers: null as unset with a warning, not fatal", () => {
    // null is a JSON mistake, not an explicit "no servers" ([] is). It warns and falls through to the default probe.
    const { config, errors, warnings } = parse({ servers: null })
    expect(errors).toEqual([])
    expect(config.servers).toHaveLength(1)
    expect(config.servers[0]!.url).toBe(DEFAULT_SERVER_URL)
    expect(warnings.some((w) => w.includes("servers is null"))).toBe(true)
  })

  it("keeps configured names and auto-names unnamed entries", () => {
    const { config } = parse({
      servers: [{ url: "http://a:1", name: "local" }, { url: "http://b:2" }],
    })
    expect(config.servers.map((s) => s.name)).toEqual(["local", "server-2"])
  })

  it("de-duplicates names when one entry expands to several URLs", () => {
    const { config, warnings } = parse({ servers: [{ url: "http://a:1;http://b:2", name: "pair" }] })
    expect(warnings).toEqual([])
    expect(config.servers.map((s) => [s.url, s.name])).toEqual([
      ["http://a:1", "pair"],
      ["http://b:2", "pair-2"],
    ])
  })

  it("splits semicolon-separated URLs within one entry", () => {
    const { config } = parse({ servers: [{ url: "http://a:1;http://b:2" }] })
    expect(config.servers.map((s) => s.url)).toEqual(["http://a:1", "http://b:2"])
  })

  it("drops invalid URLs with warnings and still keeps valid ones", () => {
    const { config, warnings, errors } = parse({ servers: [{ url: "http://a:1;garbage" }] })
    expect(errors).toEqual([])
    expect(config.servers.map((s) => s.url)).toEqual(["http://a:1"])
    expect(warnings.some((w) => w.includes("garbage"))).toBe(true)
  })

  it("keeps explicit servers authoritative: invalid URLs do not trigger the default probe", () => {
    // Explicit configuration wins even when it resolves to nothing; probing 127.0.0.1 would mask the misconfiguration.
    const { config, errors, warnings } = parse({ servers: [{ url: "garbage" }] })
    expect(errors).toEqual([])
    expect(config.servers).toHaveLength(0)
    expect(warnings.length).toBeGreaterThan(0)
  })

  it("treats an explicit empty servers list as 'no servers' (no default probe)", () => {
    const { config, errors } = parse({ servers: [] })
    expect(errors).toEqual([])
    expect(config.servers).toEqual([])
  })

  it("probes the default server only when servers are not configured at all", () => {
    const { config } = parse({})
    expect(config.servers).toHaveLength(1)
    expect(config.servers[0]!.explicit).toBe(false)
  })

  it("drops duplicate URLs with a warning", () => {
    const { config, warnings } = parse({ servers: [{ url: "http://a:1" }, { url: "http://a:1/" }] })
    expect(config.servers).toHaveLength(1)
    expect(warnings.some((w) => w.includes("duplicate"))).toBe(true)
  })

  it("reports malformed server entries", () => {
    const { errors } = parse({ servers: "not-an-array" })
    expect(errors).toContain("options.servers must be an array")

    // Malformed entries are dropped with warnings, not fatal.
    const missingUrl = parse({ servers: [{ url: "http://good:1" }, { name: "x" }] })
    expect(missingUrl.errors).toEqual([])
    expect(missingUrl.config.servers.map((s) => s.url)).toEqual(["http://good:1"])
    expect(missingUrl.warnings.some((w) => w.includes("missing a non-empty string url"))).toBe(true)

    const notObjects = parse({ servers: [{ url: "http://good:1" }, "http://a:1"] })
    expect(notObjects.errors).toEqual([])
    expect(notObjects.config.servers.map((s) => s.url)).toEqual(["http://good:1"])
    expect(notObjects.warnings.some((w) => w.includes("must be an object"))).toBe(true)
  })
})

describe("parseConfig — server URLs from env", () => {
  it("uses OPENCODE_LLAMA_SERVERS over options", () => {
    const { config } = parse(
      { servers: [{ url: "http://options:1" }] },
      {
        [ENV_SERVERS]: "http://env-a:1;http://env-b:2",
      },
    )
    expect(config.servers.map((s) => [s.url, s.name, s.explicit])).toEqual([
      ["http://env-a:1", "env-1", true],
      ["http://env-b:2", "env-2", true],
    ])
  })

  it("falls back to the legacy LLAMA_SERVER_URL var", () => {
    const { config } = parse({}, { [ENV_SERVERS_LEGACY]: "http://legacy:1" })
    expect(config.servers.map((s) => s.url)).toEqual(["http://legacy:1"])
  })

  it("prefers OPENCODE_LLAMA_SERVERS over the legacy var", () => {
    const { config } = parse(
      {},
      {
        [ENV_SERVERS]: "http://new:1",
        [ENV_SERVERS_LEGACY]: "http://legacy:1",
      },
    )
    expect(config.servers.map((s) => s.url)).toEqual(["http://new:1"])
  })

  it("treats empty env values as unset", () => {
    const { config } = parse(
      { servers: [{ url: "http://options:1" }] },
      {
        [ENV_SERVERS]: "  ",
        [ENV_SERVERS_LEGACY]: "",
      },
    )
    expect(config.servers.map((s) => s.url)).toEqual(["http://options:1"])
  })

  it("warns on invalid URLs inside the env var", () => {
    const { config, warnings } = parse({}, { [ENV_SERVERS]: "http://env:1;garbage" })
    expect(config.servers.map((s) => s.url)).toEqual(["http://env:1"])
    expect(warnings.some((w) => w.includes("garbage"))).toBe(true)
  })

  it("deduplicates repeated URLs in the env var", () => {
    const { config, warnings } = parse({}, { [ENV_SERVERS]: "http://dup:1;http://dup:1;http://other:2" })
    expect(config.servers.map((s) => s.url)).toEqual(["http://dup:1", "http://other:2"])
    expect(warnings.some((w) => w.includes("duplicate"))).toBe(true)
  })

  it("treats an env var with only invalid URLs as authoritative (no default-probe fallback)", () => {
    const { config, errors, warnings } = parse({}, { [ENV_SERVERS]: "garbage" })
    expect(errors).toEqual([])
    expect(config.servers).toEqual([])
    expect(warnings.some((w) => w.includes("garbage"))).toBe(true)
  })

  it("consults the legacy var when OPENCODE_LLAMA_SERVERS is whitespace-only", () => {
    const { config } = parse({}, { [ENV_SERVERS]: "   ", [ENV_SERVERS_LEGACY]: "http://legacy:1" })
    expect(config.servers.map((s) => s.url)).toEqual(["http://legacy:1"])
  })
})

describe("parseConfig — secrets", () => {
  it("resolves $ENV and !command in apiKey and headers", () => {
    const { config, errors } = parse(
      {
        servers: [
          {
            url: "http://a:1",
            apiKey: "$LLAMA_KEY",
            headers: { "X-Static": "plain", "X-Dynamic": "!echo resolved" },
          },
        ],
      },
      { LLAMA_KEY: "sk-secret" },
    )
    expect(errors).toEqual([])
    expect(config.servers[0]!.apiKey).toBe("sk-secret")
    expect(config.servers[0]!.headers).toEqual({ "X-Static": "plain", "X-Dynamic": "resolved" })
  })

  it("drops unresolvable secrets with warnings", () => {
    const { config, warnings } = parse({
      servers: [{ url: "http://a:1", apiKey: `$${MISSING_VAR}`, headers: { "X-Gone": `$${MISSING_VAR}` } }],
    })
    expect(config.servers[0]!.apiKey).toBeUndefined()
    expect(config.servers[0]!.headers).toEqual({})
    expect(warnings.some((w) => w.includes("could not resolve apiKey"))).toBe(true)
    expect(warnings.some((w) => w.includes("could not resolve header 'X-Gone'"))).toBe(true)
  })

  it("resolves secrets once per entry, not per expanded URL", () => {
    const { config, warnings } = parse({
      servers: [{ url: "http://a:1;http://b:2", apiKey: `$${MISSING_VAR}` }],
    })
    expect(config.servers).toHaveLength(2)
    expect(warnings.filter((w) => w.includes("could not resolve apiKey"))).toHaveLength(1)
  })

  it("does not resolve secrets for duplicate URLs dropped by dedup", () => {
    const { config, warnings } = parse({
      servers: [
        { url: "http://a:1", apiKey: `$${MISSING_VAR}` },
        { url: "http://a:1", apiKey: `$${MISSING_VAR}` },
      ],
    })
    expect(config.servers).toHaveLength(1)
    expect(warnings.filter((w) => w.includes("could not resolve apiKey"))).toHaveLength(1)
    expect(warnings.some((w) => w.includes("duplicate"))).toBe(true)
  })

  it("keeps resolvable headers when siblings are dropped", () => {
    const { config } = parse({
      servers: [{ url: "http://a:1", headers: { "X-Ok": "value", "X-Gone": `$${MISSING_VAR}` } }],
    })
    expect(config.servers[0]!.headers).toEqual({ "X-Ok": "value" })
  })

  it("drops invalid header names with warnings and keeps valid ones", () => {
    const { config, warnings } = parse({
      servers: [
        {
          url: "http://a:1",
          headers: { "": "value", "Bad Header": "value", "X-Ok": "value", "X-Also-Ok_1": "value" },
        },
      ],
    })
    expect(config.servers[0]!.headers).toEqual({ "X-Ok": "value", "X-Also-Ok_1": "value" })
    expect(warnings.filter((w) => w.includes("invalid header name"))).toHaveLength(2)
  })

  it("treats empty env secrets as unresolvable", () => {
    const { config, warnings } = parse(
      { servers: [{ url: "http://a:1", apiKey: "$EMPTY_KEY", headers: { "X-Empty": "$EMPTY_KEY" } }] },
      { EMPTY_KEY: "" },
    )
    expect(config.servers[0]!.apiKey).toBeUndefined()
    expect(config.servers[0]!.headers).toEqual({})
    expect(warnings.some((w) => w.includes("could not resolve apiKey"))).toBe(true)
    expect(warnings.some((w) => w.includes("could not resolve header 'X-Empty'"))).toBe(true)
  })

  it("warns on non-string or empty secret values", () => {
    const { config, warnings } = parse({
      servers: [{ url: "http://a:1", apiKey: 42, headers: { "X-Bad": "", "X-Null": null } }],
    })
    expect(config.servers[0]!.apiKey).toBeUndefined()
    expect(config.servers[0]!.headers).toEqual({})
    expect(warnings.filter((w) => w.includes("ignored non-string or empty"))).toHaveLength(3)
  })

  it("drops header values containing control characters", () => {
    const { config, warnings } = parse({
      servers: [{ url: "http://a:1", headers: { "X-Bad": "line1\nline2", "X-Ok": "value" } }],
    })
    expect(config.servers[0]!.headers).toEqual({ "X-Ok": "value" })
    expect(warnings.some((w) => w.includes("header 'X-Bad'") && w.includes("control characters"))).toBe(true)
  })

  it("drops apiKeys containing control characters", () => {
    const { config, warnings } = parse({
      servers: [{ url: "http://a:1", apiKey: "sk-\x01secret" }],
    })
    expect(config.servers[0]!.apiKey).toBeUndefined()
    expect(warnings.some((w) => w.includes("apiKey") && w.includes("control characters"))).toBe(true)
  })
})

describe("parseConfig — scalar options", () => {
  it("disables subagent slot guidance when configured", () => {
    const { config, errors, warnings } = parse({ subagentSlotGuidance: false })
    expect(errors).toEqual([])
    expect(warnings).toEqual([])
    expect(config.subagentSlotGuidance).toBe(false)
  })

  it("warns and keeps the default when subagentSlotGuidance is not a boolean", () => {
    const { config, warnings } = parse({ subagentSlotGuidance: "yes" })
    expect(warnings).toContain("options.subagentSlotGuidance must be a boolean")
    expect(config.subagentSlotGuidance).toBe(DEFAULTS.subagentSlotGuidance)
  })

  it("applies prefill settings, including a 0 threshold that disables the token gate", () => {
    const { config, errors, warnings } = parse({ prefillProgress: false, prefillSignificantTokens: 0 })
    expect(errors).toEqual([])
    expect(warnings).toEqual([])
    expect(config.prefillProgress).toBe(false)
    expect(config.prefillSignificantTokens).toBe(0)
  })


  it("warns and keeps the default when prefillSignificantTokens is negative or fractional", () => {
    for (const bad of [-1, 1.5, "1024"]) {
      const { config, warnings } = parse({ prefillSignificantTokens: bad })
      expect(warnings).toContain("options.prefillSignificantTokens must be a non-negative integer")
      expect(config.prefillSignificantTokens).toBe(DEFAULTS.prefillSignificantTokens)
    }
  })

  it("applies configured values", () => {
    const { config, errors } = parse({
      autoloadOnSelect: false,
      autoloadOnMessage: false,
      sortBy: "desc",
      filter: [" qwen ", "llama"],
      pollIntervalMs: 5000,
      loadPollIntervalMs: 250,
      loadPollTimeoutMs: 30000,
      requestTimeoutMs: 8000,
      defaultContextSize: 32768,
      maxOutputTokens: 4096,
    })
    expect(errors).toEqual([])
    expect(config.autoloadOnSelect).toBe(false)
    expect(config.autoloadOnMessage).toBe(false)
    expect(config.sortBy).toBe("desc")
    expect(config.filter).toEqual(["qwen", "llama"])
    expect(config.pollIntervalMs).toBe(5000)
    expect(config.loadPollIntervalMs).toBe(250)
    expect(config.loadPollTimeoutMs).toBe(30000)
    expect(config.requestTimeoutMs).toBe(8000)
    expect(config.defaultContextSize).toBe(32768)
    expect(config.maxOutputTokens).toBe(4096)
  })

  it("warns on invalid scalar values and falls back to defaults", () => {
    const { config, errors, warnings } = parse({
      autoloadOnSelect: "yes",
      sortBy: "up",
      filter: "all",
      pollIntervalMs: "fast",
      loadPollIntervalMs: 0,
      loadPollTimeoutMs: 1.5,
      requestTimeoutMs: -1,
      defaultContextSize: Number.NaN,
      maxOutputTokens: Infinity,
    })
    expect(errors).toEqual([])
    expect(warnings).toHaveLength(9)
    expectDefaults(config)
  })

  it("clamps below-minimum polling intervals with a warning", () => {
    // A near-zero interval would hammer servers with full probe passes.
    const { config, errors, warnings } = parse({ pollIntervalMs: 1, loadPollIntervalMs: 5 })
    expect(errors).toEqual([])
    expect(config.pollIntervalMs).toBe(1000)
    expect(config.loadPollIntervalMs).toBe(100)
    expect(warnings.some((w) => w.includes("pollIntervalMs=1 is below the sane minimum"))).toBe(true)
    expect(warnings.some((w) => w.includes("loadPollIntervalMs=5 is below the sane minimum"))).toBe(true)
  })

  it("leaves at-or-above-minimum polling intervals untouched", () => {
    const { config, warnings } = parse({ pollIntervalMs: 1000, loadPollIntervalMs: 100 })
    expect(config.pollIntervalMs).toBe(1000)
    expect(config.loadPollIntervalMs).toBe(100)
    expect(warnings).toEqual([])
  })

  it("clamps below-minimum load/request timeouts with a warning", () => {
    const { config, errors, warnings } = parse({ loadPollTimeoutMs: 10, requestTimeoutMs: 5 })
    expect(errors).toEqual([])
    expect(config.loadPollTimeoutMs).toBe(1000)
    expect(config.requestTimeoutMs).toBe(100)
    expect(warnings.some((w) => w.includes("loadPollTimeoutMs=10 is below the sane minimum"))).toBe(true)
    expect(warnings.some((w) => w.includes("requestTimeoutMs=5 is below the sane minimum"))).toBe(true)
  })

  it("leaves at-or-above-minimum timeouts untouched", () => {
    const { config, warnings } = parse({ loadPollTimeoutMs: 1000, requestTimeoutMs: 100 })
    expect(config.loadPollTimeoutMs).toBe(1000)
    expect(config.requestTimeoutMs).toBe(100)
    expect(warnings).toEqual([])
  })

  it("clamps interval/timeout values above 2^31 - 1 with a warning", () => {
    const { config, warnings } = parse({ pollIntervalMs: 2_147_483_648, requestTimeoutMs: 9_999_999_999 })
    expect(config.pollIntervalMs).toBe(2_147_483_647)
    expect(config.requestTimeoutMs).toBe(2_147_483_647)
    expect(warnings.some((w) => w.includes("pollIntervalMs=2147483648") && w.includes("maximum"))).toBe(true)
    expect(warnings.some((w) => w.includes("requestTimeoutMs=9999999999") && w.includes("maximum"))).toBe(true)
  })

  it("leaves values at the timer maximum untouched", () => {
    const { config, warnings } = parse({ pollIntervalMs: 2_147_483_647 })
    expect(config.pollIntervalMs).toBe(2_147_483_647)
    expect(warnings).toEqual([])
  })
})

describe("parseConfig — overrides", () => {
  it("parses per-server overrides", () => {
    const { config, errors } = parse({
      servers: [{ url: "http://a:1", name: "srv", overrides: { "*": { tools: false }, qwen: { contextSize: 4096 } } }],
    })
    expect(errors).toEqual([])
    expect(config.servers[0]!.overrides).toEqual({ "*": { tools: false }, qwen: { contextSize: 4096 } })
  })

  it("warns on override keys that trim to the same model ID", () => {
    const { config, warnings } = parse({ overrides: { " qwen": { maxTokens: 100 }, "qwen ": { maxTokens: 200 } } })
    expect(warnings.some((w) => w.includes("duplicate keys"))).toBe(true)
    expect(config.overrides["qwen"]).toEqual({ maxTokens: 200 })
  })

  it("drops the earlier duplicate when the later entry is malformed (later wins)", () => {
    const { config, warnings } = parse({ overrides: { " qwen": { maxTokens: 100 }, "qwen ": "not-an-object" } })
    expect(warnings.some((w) => w.includes("duplicate keys"))).toBe(true)
    expect(config.overrides["qwen"]).toBeUndefined()
  })

  it("reports invalid per-server override entries", () => {
    const { errors, warnings } = parse({
      servers: [{ url: "http://a:1", overrides: { m: { tools: "yes" } } }],
    })
    expect(errors).toEqual([])
    expect(warnings.some((e) => e.includes("options.servers[].overrides['m'].tools must be a boolean"))).toBe(true)
  })

  it("defaults per-server overrides to empty", () => {
    const { config } = parse({ servers: [{ url: "http://a:1" }] })
    expect(config.servers[0]!.overrides).toEqual({})
  })

  it("parses valid overrides", () => {
    const { config, errors } = parse({
      overrides: {
        "my-model": {
          contextSize: 65536,
          maxTokens: 8192,
          tools: true,
          vision: false,
          reasoning: true,
          name: "My Model",
        },
        "embed-model": { contextSize: 8192 },
      },
    })
    expect(errors).toEqual([])
    expect(config.overrides["my-model"]).toEqual({
      contextSize: 65536,
      maxTokens: 8192,
      tools: true,
      vision: false,
      reasoning: true,
      name: "My Model",
    })
    expect(config.overrides["embed-model"]).toEqual({ contextSize: 8192 })
  })

  it("reports invalid override entries", () => {
    const { config, errors, warnings } = parse({
      overrides: {
        "  ": { contextSize: 1024 },
        "model-a": "not-an-object",
        "model-b": { contextSize: -5, tools: "yes", name: "" },
      },
    })
    expect(errors).toEqual([])
    expect(warnings.some((e) => e.includes("empty model ID"))).toBe(true)
    expect(warnings.some((e) => e.includes("must be an object"))).toBe(true)
    expect(warnings.some((e) => e.includes("contextSize must be a positive integer"))).toBe(true)
    expect(warnings.some((e) => e.includes("tools must be a boolean"))).toBe(true)
    expect(warnings.some((e) => e.includes("name must be a non-empty string"))).toBe(true)
    expect(config.overrides["model-b"]).toEqual({})
  })

  it("warns on a non-object overrides map", () => {
    const { errors, warnings } = parse({ overrides: [] })
    expect(errors).toEqual([])
    expect(warnings.some((e) => e.includes("options.overrides must be an object"))).toBe(true)
  })
})
