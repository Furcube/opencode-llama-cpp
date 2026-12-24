import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { SetupContext } from "../host.ts"

/** Register a `session.hook`, aborting on failure so an earlier subscription cannot leak. Callers keep their own flag handling (`disposed`/`ready`). */
export async function registerHookWithAbort<Name extends keyof SessionHooks>(
  ctx: SetupContext,
  abort: AbortController,
  name: Name,
  handler: (input: SessionHooks[Name]) => Promise<void> | void,
): Promise<Awaited<ReturnType<SetupContext["session"]["hook"]>>> {
  try {
    return await ctx.session.hook(name, handler)
  } catch (err) {
    abort.abort()
    throw err
  }
}

/** Dispose a registration, swallowing any rejection: teardown is best-effort. */
export async function disposeQuietly(registration: { dispose: () => Promise<unknown> }): Promise<void> {
  try {
    await registration.dispose()
  } catch {
    // Best-effort: a rejected dispose must not surface.
  }
}
