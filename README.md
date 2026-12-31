# opencode-plugin-llama-cpp

llama.cpp integration for [OpenCode](https://opencode.ai): model discovery, context/multimodal detection, auto-load, reasoning variants, and model lifecycle management for llama.cpp-family servers (single, legacy `--models-preset`, router, and llama-swap).

A feature port of [pi-llama-cpp](https://github.com/gsanhueza/pi-llama-cpp) to the OpenCode V2 plugin API.

## Features

- **Auto model discovery** — polls each configured server and registers one OpenAI-compatible provider per server (`llama-cpp-<name>`). The inventory stays current by polling; only changes trigger a model-list reload, and the last-known-good state survives server outages.
- **Server mode detection** — detects single / legacy / router / llama-swap / generic from `/props` and degrades gracefully for unrecognized servers (see the table below).
- **Context size detection** — resolves the runtime context window from the values the server reports (`max_model_len`, `n_ctx`, router CLI args, …), with a per-model override and a config fallback. Drives OpenCode's compaction and the automatic output-token cap.
- **Multimodal detection** — reads input modalities (`text`/`image`/`video`/`audio`); OpenCode strips unsupported media per model, so a text-only model never receives images.
- **Tool support detection** — reports per-model tool support from the server's capability flags.
- **Server slots detection** — resolves parallel-slot capacity per model from `/props` `total_slots`, falling back to the router preset's `--parallel` launch arg while a model is unloaded. Unreported capacity stays `unknown` (never assumed zero) and `/llama-diag` reports the value with its source. Occupancy is tracked from session execution events (no endpoint reports used slots), feeding the ephemeral free-slot note injected into subagent-spawn tool descriptions.
- **Reasoning** — exposes reasoning effort levels as model variants (sent as `reasoning_effort`), narrowed to the levels the server reports; non-reasoning models get thinking disabled. When the server reports no reasoning capability, llama.cpp-family servers default to advertising reasoning (pi-parity guess) while generic (unknown-shape) servers default to not advertising it; a reported capability or an override always wins over the default.
- **Auto-load** — loads a model when it is selected and waits for the load before a request dispatches; failures are logged and the request proceeds. Deduplicated, bounded waits, and mode-gated (generic/swap-peer models are never auto-loaded).
- **Prefill progress bar** — asks llama.cpp-family servers for `prompt_progress` and shows a live bar in the TUI prompt footer (and above the composer in the GUI) while a prompt is processed, with percent, remaining time, and tok/s. Concurrent streams on the same model (e.g. the agent loop plus a title generation) each get their own bar, labelled by request kind (`main`/`title`/`compact`/`generate`). Cached tokens are excluded; short prefills stay hidden until they exceed `prefillSignificantTokens` uncached tokens or run longer than 300 ms (title streams bypass the token gate — their prompts are short by construction). Generic servers and llama-swap peers never get the request field.
- **`llama_models` tool** — agent-driven list/load/unload with live status.
- **Commands** — `/llama-refresh` re-probes every server and refreshes the model inventory on demand; `/llama-diag` immediately shows a diagnostics report built purely from the current discovery state (health, mode, per-model fields with the source each value came from — endpoint, override, or fallback) in a UI dialog, without polling or involving the model.
- **Flexible configuration** — per-server URLs, API keys, custom headers (with `$ENV`, `${ENV}`, `!command`, `$$`/`$!` secret resolution), per-model and per-server overrides, filter/sort, polling intervals, and timeouts.

## Installation

Plugin is not published, pull using git or download zip snapshot.

Add plugin in opencode.json:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-plugin-llama-cpp",
      "options": {
        "servers": [{ "name": "llama.cpp", "url": "http://127.0.0.1:8080" }]
      }
    }
  ]
}
```

### Server modes

| Mode       | Detected via                                 | Lifecycle                          | Status source                   |
| ---------- | -------------------------------------------- | ---------------------------------- | ------------------------------- |
| single     | `/props` llama.cpp shape, no `max_model_len` | load only                          | `/props?model=…&autoload=false` |
| legacy     | `/props` llama.cpp shape + `max_model_len`   | load only                          | same                            |
| router     | `/props` `role: "router"`                    | load + unload                      | same                            |
| llama-swap | `/props` `src: "llama-swap"`                 | load/unload local, peers unmanaged | `/running` + `/v1/models`       |
| generic    | anything else                                | none (read-only)                   | unmanaged                       |

`/health` is probed first, but a `404` (endpoint absent) or `503` (no model loaded — llama.cpp's idle answer) only means the endpoint can't answer yet — discovery continues via `/v1/models` + `/props`, so a working server is never dropped for a missing or idle health route. Any other `/health` failure (including a `500`) short-circuits that pass; `401/403` marks the server unauthorized, timeouts and network failures mark it unreachable/timeout, and the last-known-good inventory is kept either way.

## Configuration

A complete example — every option, with the server block first:

```jsonc
// opencode.json
{
  "plugins": [
    {
      "package": "opencode-plugin-llama-cpp",
      "options": {
        // One entry per llama.cpp server → one "llama-cpp-<name>" provider each.
        "servers": [
          {
            "url": "http://127.0.0.1:8080", // required; may hold several URLs separated by ";"
            "name": "local", // optional; provider becomes "llama-cpp-local"
            "apiKey": "$LLAMA_API_KEY", // optional; $ENV / ${ENV} / !command / escapes
            "headers": { "X-Api-Key": "$KEY" }, // optional; sent with every request to this server
            "overrides": { "*": { "tools": false } }, // optional per-server model overrides
          },
        ],
        "autoloadOnSelect": true, // load a model when picked in the model selector
        "autoloadOnMessage": true, // ensure the model is loaded before dispatching a request
        "subagentSlotGuidance": true, // tell the model how many llama.cpp slots are free before spawning subagents
        "prefillProgress": true, // show a prefill progress bar in the TUI/GUI
        "prefillSignificantTokens": 1024, // uncached-token threshold for showing the bar at once; 0 disables the token gate
        "sortBy": "asc", // model sort order ("asc" | "desc")
        "filter": [], // substring filter; empty = all models
        "pollIntervalMs": 30000, // discovery poll interval
        "loadPollIntervalMs": 500, // load-progress poll interval
        "loadPollTimeoutMs": 60000, // max wait for a model load
        "requestTimeoutMs": 15000, // per-request HTTP timeout
        "defaultContextSize": 128000, // fallback context window when the server reports none
        "maxOutputTokens": 32768, // default max output tokens per request
        "overrides": {
          // global per-model overrides (prefix matching; see below)
          "*": { "tools": false },
        },
      },
    },
  ],
}
```

Parameter reference:

| Option                     | Default  | Description                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `servers[]`                | —        | `{ url, name?, apiKey?, headers?, overrides? }`; `url` may hold several URLs separated by `;`                                                                                                                                                                                                                                          |
| `autoloadOnSelect`         | `true`   | Load a model when picked in the model selector                                                                                                                                                                                                                                                                                         |
| `autoloadOnMessage`        | `true`   | Ensure the model is loaded before dispatching a request                                                                                                                                                                                                                                                                                |
| `subagentSlotGuidance`     | `true`   | Append a per-request, ephemeral note to the `subagent`/`execute` tool descriptions telling the model how many llama.cpp slots (`/props` `total_slots`, or the router preset `--parallel`) are free for the current model, based on all active sessions (roots and subagents). Only when a capacity is reported; set `false` to disable |
| `prefillProgress`          | `true`   | Ask llama.cpp-family servers for `prompt_progress` and show a prefill progress bar in the TUI prompt footer / GUI composer. Set `false` to disable all prefill logic: no `return_progress` request field, no response-stream tracking, and no UI bar — safe for servers/APIs that do not expose progress                               |
| `prefillSignificantTokens` | `1024`   | Uncached-token threshold for showing the bar at once; below it, the bar appears only after 300 ms. `0` disables the token gate                                                                                                                                                                                                         |
| `sortBy`                   | `"asc"`  | Model sort order                                                                                                                                                                                                                                                                                                                       |
| `filter[]`                 | `[]`     | Substring filter; empty means all models                                                                                                                                                                                                                                                                                               |
| `pollIntervalMs`           | `30000`  | Discovery poll interval                                                                                                                                                                                                                                                                                                                |
| `loadPollIntervalMs`       | `500`    | Load-progress poll interval                                                                                                                                                                                                                                                                                                            |
| `loadPollTimeoutMs`        | `60000`  | Max wait for a model load                                                                                                                                                                                                                                                                                                              |
| `requestTimeoutMs`         | `15000`  | Per-request HTTP timeout                                                                                                                                                                                                                                                                                                               |
| `defaultContextSize`       | `128000` | Fallback context window when the server reports none                                                                                                                                                                                                                                                                                   |
| `maxOutputTokens`          | `32768`  | Default max output tokens per request                                                                                                                                                                                                                                                                                                  |
| `overrides{}`              | —        | Global per-model overrides (see below)                                                                                                                                                                                                                                                                                                 |

**Servers via env**: `OPENCODE_LLAMA_SERVERS` (semicolon-separated URLs, highest priority) or the legacy `LLAMA_SERVER_URL`. These are URL-only; `apiKey`/`headers`/`overrides` require the options path.

**Secrets**: `apiKey` and header values support `$ENV`, `${ENV}`, `!command`, and `$$`/`$!` escapes — but only as the **whole** value (`"$TOKEN"` resolves; `"Bearer $TOKEN"` passes through literally, so put the scheme in the env var). Duplicate URLs are dropped with a warning; an env var set to an empty string counts as unresolvable (never a silent empty secret).

> **Security note**: `!command` secrets run a shell command (10 s timeout) synchronously at plugin setup — many such secrets slow startup proportionally. Use them only for values from your own trusted config; the plugin runs whatever `opencode.json` tells it to.

An explicit `servers` list (even an empty one) is authoritative: the implicit `127.0.0.1:8080` probe only runs when the option is absent entirely, so a misconfigured list never silently probes an unrelated server. A `null` `servers` value (a JSON mistake, not an explicit empty list) warns and falls through to the default probe instead. Every optional field falls back to its default with a logged warning — a typo can never switch the whole integration off.

### Overrides

Overrides apply per model ID with **prefix matching**, set globally (`overrides`) or per server (`servers[].overrides`). Every matching key contributes fields, layered least- to most-specific: the `"*"` wildcard is the least-specific base, prefix keys layer by length, and the more specific key wins **per field**. Layers compose instead of shadowing.

**Overrides are defaults, not overrides of detection.** For `contextSize`, `tools`, `vision`, and `reasoning`, a value detected from the server always wins; the override fills the field only when the server reported nothing. `maxTokens` and `name` are pure user settings and always apply.

```jsonc
{
  "plugins": [
    {
      "package": "opencode-plugin-llama-cpp",
      "options": {
        "overrides": { "embed": { "contextSize": 8192 } },
        "servers": [
          {
            "url": "http://127.0.0.1:8080",
            "name": "local",
            "overrides": {
              "*": { "tools": false }, // default when the server reports no tool support
              "my-model": { "tools": true }, // same default rule; the longer key wins
            },
          },
        ],
      },
    },
  ],
}
```

## Not ported from pi-llama-cpp (by design)

Interactive UI (the `/models` menu, settings, status/health icons, toasts), "Rush" / `thinking_budget_tokens` (pi-TUI-specific budget sampling), and interactive API-key login are not ported — the `llama_models` tool and model picker cover the functional ground, `reasoning_effort` covers effort control, and credentials come from config/env.

## Development & testing

```bash
npm install
npm run validate # typecheck + lint + format + unit tests
npm test # unit suite (mock-only, network-free)
npm run test:e2e # e2e suite (real server, or sanity mock)
npm run verify -- http://localhost:8080 # whole-plugin check against a real server
npm run dist # distributable zip (runtime files only — no node_modules)
```

- **Unit tests** (`test/unit/`) are mock-only: `fetch` is replaced by a thrower in a setup file, so a test that forgets to stub it fails instead of touching a network.
- **E2E tests** (`test/e2e/`) are the only suite allowed to use a real server (see below). They run serially against the shared server.
- The GUI half (`gui-experimental/`) is experimental and untested — it is not covered by the test suites or typecheck, and its runtime behavior may change without notice. The `tui.tsx` / `rpc.ts` halves are likewise untested.

### Test server URL (`LLAMA_E2E_URL`)

The e2e suite takes its target from the `LLAMA_E2E_URL` environment variable and runs in one of two modes:

- **REAL** — `LLAMA_E2E_URL` is set: the suite verifies that server. It always runs its full set — including lifecycle `load`/`unload`/`switch` — so **point it at a test server** (there is deliberately no dangerous-vs-safe URL detection). It prints a feature matrix (detected mode + load/unload support + model count) and reports capability gaps as explicit runtime skips with a reason, never as silent passes.
- **SANITY** — `LLAMA_E2E_URL` is unset: the suite runs against an in-process **mock** router server and prints a loud banner. This verifies the harness + pipeline wiring, **not** a real server — so it never fails for a missing target, but it is not real-server verification either.

```bash
LLAMA_E2E_URL=http://localhost:8080 npm run test:e2e # REAL mode (a test server)
npm run test:e2e # SANITY mode (mock)
```

### Full-plugin verification (`verify-server`)

`scripts/verify-server.ts` exercises the server-facing plugin paths it covers — discovery, the behavior resolvers, the lifecycle (`ensureLoaded` load/unload), and the `llama_models` tool — against a real server and reports each result as **ok / error / skip** plus the exact endpoints it hit. It does not cover commands, diagnostics, TUI/RPC, GUI, `wireLifecycle`/`wireSlots`, or polling. The URL is **required** and it drives lifecycle `load`/`unload`, so point it at a test server:

```bash
npm run verify -- http://localhost:8080
LLAMA_SERVER_URL=http://localhost:8080 npm run verify
```

It exits non-zero if any function errored.

### Packaging (`npm run dist`)

`scripts/dist.ts` builds a distributable zip of the plugin's **runtime files only** — everything in `package.json`'s `files` (`src/`, `tui.tsx`, `rpc.ts`, `gui-experimental/`), plus `package.json` and (when present) `README.md` / `LICENSE.md` — into `dist/opencode-plugin-llama-cpp-<version>.zip`, or an explicit path via `node scripts/dist.ts /path/out.zip`. It runs on Node alone (the zip is written in-process with the `fflate` devDependency — no Bun, no system `zip` binary), with a pinned entry timestamp so the archive is byte-identical across runs and platforms. Development-only files (`node_modules/`, `test/`, `scripts/`, dev configs) are excluded.

The plugin has no runtime dependencies outside the OpenCode host: the server half imports only `effect`, `@opencode/plugin`, and `@opencode/schema` (host-injected) plus node builtins, and the TUI half uses the host TUI's `@opentui/core` + `@opentui/solid` + `solid-js`. So the archive is self-contained: unpack it on the target machine, point `plugins[].package` at the directory (see Install), and no `npm install` is needed.

## License

MIT
