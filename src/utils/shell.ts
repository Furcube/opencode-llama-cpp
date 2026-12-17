import { execSync } from "node:child_process"

/**
 * Resolves secret-style values: `!command`, `$VAR`, `${VAR}`, and the
 * `$$`/`$!` escapes. Ported from pi-llama-cpp's `ShellResolver`
 * (src/utils/shellResolver.ts) as a pure function.
 *
 * Only WHOLE-value references are resolved (pi-llama-cpp parity): `"$TOKEN"`
 * resolves, but `"Bearer $TOKEN"` passes through literally — embed the scheme
 * in the resolved value or the env var itself instead of interpolating.
 *
 * Returns `undefined` when a value cannot be resolved (missing or empty env
 * var, failed or empty command output); callers decide what to do with that.
 */
export function resolveSecret(raw: string, env?: Record<string, string | undefined>): string | undefined {
  if (!raw) return undefined

  // `!command` — run it and use trimmed stdout.
  if (raw.startsWith("!")) return resolveShellCommand(raw)

  // `$$` -> literal `$`, `$!` -> literal `!`, followed by the rest of the string.
  if (raw.startsWith("$$") || raw.startsWith("$!")) return raw.charAt(1) + raw.slice(2)

  // Plain values pass through untouched.
  if (!raw.startsWith("$")) return raw

  return resolveEnvRef(raw, env)
}

/**
 * Executes a shell command and returns its trimmed stdout; undefined on failure or empty output.
 *
 * Runs SYNCHRONOUSLY (execSync, 10 s cap) during plugin setup — N `!command`
 * secrets can add up to 10N seconds of startup time. Kept at pi-llama-cpp's
 * timeout for parity; commands come from the user's own config.
 */
function resolveShellCommand(command: string): string | undefined {
  try {
    return (
      execSync(command.slice(1), {
        encoding: "utf-8",
        timeout: 10_000,
      }).trim() || undefined
    )
  } catch {
    return undefined
  }
}

/** Resolves `$VAR` or `${VAR}` against `env` first, then `process.env`. */
function resolveEnvRef(key: string, env?: Record<string, string | undefined>): string | undefined {
  const match = key.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/) ?? key.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/)
  const varName = match?.[1]
  if (!varName) return undefined
  // A key PRESENT in the injected map is authoritative — even when empty (an
  // empty value means "unresolvable", never a silent empty secret). Only a
  // MISSING key falls through to process.env.
  const value = env && varName in env ? env[varName] : process.env[varName]
  return value !== undefined && value.trim().length > 0 ? value : undefined
}
