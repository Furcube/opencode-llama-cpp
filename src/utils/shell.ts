import { execSync } from "node:child_process"

/** Secret values: `!command`, `$VAR`, `${VAR}`, `$$`/`$!` escapes. Only whole-value references resolve; other leading-`$` forms and unresolvable values return `undefined`. */
export function resolveSecret(raw: string, env?: Record<string, string | undefined>): string | undefined {
  if (!raw) return undefined

  if (raw.startsWith("!")) return resolveShellCommand(raw)
  if (raw.startsWith("$$") || raw.startsWith("$!")) return raw.charAt(1) + raw.slice(2)
  if (!raw.startsWith("$")) return raw

  return resolveEnvRef(raw, env)
}

/** Trimmed stdout of a shell command, or `undefined` on failure/empty output. Synchronous, 10 s cap; N secrets can add 10N s to startup. */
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
  // Own-property + string check only: prototype members (`$__proto__`, `$constructor`)
  // must resolve as unresolvable, not crash on a non-string `.trim()`.
  const value = env === undefined ? process.env[varName] : Object.hasOwn(env, varName) ? env[varName] : undefined
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}
