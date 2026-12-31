import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { createRecordingSessionHook, eventMatchesTypes } from "./fixtures"
import type { ServerState } from "../../src/discovery"
import { wireRetry } from "../../src/retry"

const manager = {
  stateFor: (id: string): ServerState | undefined => (id === "llama-cpp-test" ? ({} as ServerState) : undefined),
}

function mockHost() {
  const emitted: { name: string; data: unknown }[] = []
  const events: Array<{ type: string; data?: unknown }> = []
  const hook = createRecordingSessionHook()
  const ctx = {
    rpc: {
      register: async () => ({
        events: {
          emit: async (name: string, data: unknown) => {
            emitted.push({ name, data })
          },
        },
        dispose: async () => {},
      }),
    },
    event: {
      subscribe: (options?: { signal?: AbortSignal; types?: string[] }) => ({
        [Symbol.asyncIterator]: () => {
          let index = 0
          return {
            next: async () => {
              for (;;) {
                if (index < events.length) {
                  const event = events[index++]
                  if (event === undefined) continue
                  if (!eventMatchesTypes(event, options?.types)) continue
                  return { done: false as const, value: event }
                }
                if (options?.signal?.aborted) return { done: true as const, value: undefined }
                await new Promise((resolve) => setTimeout(resolve, 5))
              }
            },
          }
        },
      }),
    },
    session: { hook: hook.hook },
  }
  return {
    ctx: ctx as unknown as Plugin.Context,
    hook,
    emitted,
    push: (event: { type: string; data?: unknown }) => events.push(event),
  }
}

const retryEvent = (overrides: Record<string, unknown> = {}) => ({
  sessionID: "ses_1",
  agent: "build",
  model: { providerID: "llama-cpp-test", id: "test-model" },
  error: { type: "provider", message: "connection refused" },
  attempt: 2,
  decision: { retry: true, delay: 2000 },
  ...overrides,
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe("wireRetry", () => {
  it("forwards a retry decision for a managed provider, leaving the decision untouched", async () => {
    const { ctx, hook, emitted } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    const event = retryEvent()
    handler(event)
    expect(event.decision).toEqual({ retry: true, delay: 2000 })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      name: "retry",
      data: { sessionID: "ses_1", attempt: 2, delayMs: 2000, error: "connection refused", retrying: true },
    })
    await cleanup()
  })

  it("ignores retries for unmanaged providers", async () => {
    const { ctx, hook, emitted } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    const event = retryEvent({ model: { providerID: "other", id: "m" } })
    handler(event)
    expect(event.decision).toEqual({ retry: true, delay: 2000 })
    expect(emitted).toHaveLength(0)
    await cleanup()
  })

  it("vetoes a retry for a session the user stopped", async () => {
    const { ctx, hook, emitted, push } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    push({ type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "user" } })
    await settle()
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    const event = retryEvent()
    handler(event)
    expect(event.decision).toEqual({ retry: false })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.data).toMatchObject({ sessionID: "ses_1", retrying: false, delayMs: 0 })
    await cleanup()
  })

  it("allows retries again once a new execution starts for the session", async () => {
    const { ctx, hook, emitted, push } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    push({ type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "user" } })
    await settle()
    push({ type: "session.execution.started", data: { sessionID: "ses_1" } })
    await settle()
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    const event = retryEvent()
    handler(event)
    expect(event.decision).toEqual({ retry: true, delay: 2000 })
    expect(emitted[0]!.data).toMatchObject({ retrying: true })
    await cleanup()
  })

  it("does not veto a retry after a non-user interrupt (shutdown/superseded)", async () => {
    const { ctx, hook, emitted, push } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    push({ type: "session.execution.interrupted", data: { sessionID: "ses_1", reason: "shutdown" } })
    await settle()
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    const event = retryEvent()
    handler(event)
    expect(event.decision).toEqual({ retry: true, delay: 2000 })
    expect(emitted[0]!.data).toMatchObject({ retrying: true })
    await cleanup()
  })

  it("clears a shown retry when the execution ends (host may skip the final decision)", async () => {
    const { ctx, hook, emitted, push } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    handler(retryEvent())
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.data).toMatchObject({ retrying: true })
    // Give-up by exhaustion never reaches the hook; the terminal event clears.
    push({ type: "session.execution.failed", data: { sessionID: "ses_1" } })
    await settle()
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.data).toMatchObject({ sessionID: "ses_1", retrying: false, delayMs: 0 })
    await cleanup()
  })

  it("does not emit a clear for executions that never retried", async () => {
    const { ctx, emitted, push } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    push({ type: "session.execution.failed", data: { sessionID: "ses_1" } })
    push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
    await settle()
    expect(emitted).toHaveLength(0)
    await cleanup()
  })

  it("clears the UI state when the host gives up (decision already false)", async () => {
    const { ctx, hook, emitted } = mockHost()
    const cleanup = await wireRetry(ctx, { manager, log: () => {} })
    const handler = hook.hooks.get("retry") as (event: unknown) => void
    handler(retryEvent({ decision: { retry: false } }))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.data).toMatchObject({ retrying: false, delayMs: 0 })
    await cleanup()
  })
})
