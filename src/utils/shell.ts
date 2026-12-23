import { execSync } from "node:child_process"

/**
 * Secret values: `!command`, `$VAR`, `${VAR}`, `$$`/`$!` escapes (pi parity).
 * Only WHOLE-value references resolve. Only non-`$`-prefixed values pass
 * through literally — a leading-`$` partial such as `$VAR-suffix` (or any
 * other non-whole-value `$` form) returns `undefined`. Unresolvable
 * (missing/empty env, failed/empty command) → `undefined`.
 */
export function resolveSecret(raw: string, env?: Record<string, string | undefined>): string | undefined {
  if (!raw) return undefined

  if (raw.startsWith("!")) return resolveShellCommand(raw)
  if (raw.startsWith("$$") || raw.startsWith("$!")) return raw.charAt(1) + raw.slice(2)
  if (!raw.startsWith("$")) return raw

  return resolveEnvRef(raw, env)
}

/** Trimmed stdout of a shell command, or `undefined` on failure/empty output. Synchronous (10 s cap, pi parity); N secrets can add 10N s to startup. */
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

/** Resolves `$VAR` or `${VAR}` against the injected `env`, or `process.env` when no map is injected. */
function resolveEnvRef(key: string, env?: Record<string, string | undefined>): string | undefined {
  const match = key.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/) ?? key.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/)
  const varName = match?.[1]
  if (!varName) return undefined
  // Injected map is authoritative (even `{}`); only an omitted map uses process.env.
  const value = env === undefined ? process.env[varName] : env[varName]
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined
}
