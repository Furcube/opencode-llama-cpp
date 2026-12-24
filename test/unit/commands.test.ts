import { afterEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { wireCommands } from "../../src/commands.ts"
import { DiscoveryManager } from "../../src/discovery.ts"
import type { PluginDeps } from "../../src/lifecycle.ts"
import { configFor, makeDeps, routerServer } from "./fixtures.ts"
import type { PluginConfig } from "../../src/types.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface CommandDef {
  name: string
  description?: string
  execute: (input: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>
}

interface HostState {
  commands: CommandDef[]
  emitted: { name: string; data: unknown }[]
  rpcDisposed: boolean
  commandDisposed: boolean
}

/** Minimal host Context mock covering the domains wireCommands touches. */
function mockHost(): { ctx: Plugin.Context; state: HostState } {
  const state: HostState = { commands: [], emitted: [], rpcDisposed: false, commandDisposed: false }
  const ctx = {
    rpc: {
      register: async () => ({
        events: {
          emit: async (name: string, data: unknown) => {
            state.emitted.push({ name, data })
          },
        },
        dispose: async () => {
          state.rpcDisposed = true
        },
      }),
    },
    command: {
      transform: async (cb: (editor: { add: (def: CommandDef) => void }) => void) => {
        cb({ add: (def) => state.commands.push(def) })
        return {
          dispose: async () => {
            state.commandDisposed = true
          },
        }
      },
    },
  }
  return { ctx: ctx as unknown as Plugin.Context, state }
}

async function managerFor(config: PluginConfig): Promise<DiscoveryManager> {
  const manager = new DiscoveryManager(config.servers, config)
  await manager.discoverAll()
  return manager
}

describe("wireCommands", () => {
  it("registers llama-refresh and llama-diag", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps: PluginDeps = makeDeps(manager, config)
    const { ctx, state } = mockHost()

    await wireCommands(ctx, deps)

    expect(state.commands.map((c) => c.name)).toEqual(["llama-refresh", "llama-diag"])
  })

  it("llama-refresh runs a full discovery pass", async () => {
    const { calls } = routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps: PluginDeps = makeDeps(manager, config)
    const { ctx, state } = mockHost()
    await wireCommands(ctx, deps)
    calls.length = 0

    await state.commands
      .find((c) => c.name === "llama-refresh")!
      .execute({
        sessionID: "ses_1",
        prompt: { text: "" },
        delivery: "steer",
      })

    expect(calls.some((c) => c.url.endsWith("/v1/models"))).toBe(true)
    expect(state.emitted).toHaveLength(0)
  })

  it("llama-diag emits a provenance-annotated report over RPC", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps: PluginDeps = makeDeps(manager, config)
    const { ctx, state } = mockHost()
    await wireCommands(ctx, deps)

    await state.commands
      .find((c) => c.name === "llama-diag")!
      .execute({
        sessionID: "ses_1",
        prompt: { text: "" },
        delivery: "steer",
      })

    expect(state.emitted).toHaveLength(1)
    expect(state.emitted[0]!.name).toBe("diag")
    const data = state.emitted[0]!.data as { text: string; at: number }
    expect(data.text).toContain("llama-cpp-test")
    expect(data.text).toContain("health: ok")
    expect(data.text).toContain("context:")
    expect(data.text).toContain("status:")
    expect(typeof data.at).toBe("number")
  })

  it("llama-diag reports current state without polling", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const poll = vi.spyOn(manager, "poll")
    const deps: PluginDeps = makeDeps(manager, config)
    const { ctx, state } = mockHost()
    await wireCommands(ctx, deps)

    await state.commands
      .find((c) => c.name === "llama-diag")!
      .execute({ sessionID: "ses_1", prompt: { text: "" }, delivery: "steer" })

    expect(poll).not.toHaveBeenCalled()
    expect(state.emitted).toHaveLength(1)
  })

  it("logs a synchronous emit throw instead of rejecting llama-diag", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const logs: string[] = []
    const deps = makeDeps(manager, config, (m) => logs.push(m))
    const commands: CommandDef[] = []
    const ctx = {
      rpc: {
        register: async () => ({
          events: {
            emit: () => {
              throw new Error("sync emit boom")
            },
          },
          dispose: async () => {},
        }),
      },
      command: {
        transform: async (cb: (editor: { add: (def: CommandDef) => void }) => void) => {
          cb({ add: (def) => commands.push(def) })
          return { dispose: async () => {} }
        },
      },
    } as unknown as Plugin.Context
    await wireCommands(ctx, deps)

    await expect(
      commands
        .find((c) => c.name === "llama-diag")!
        .execute({ sessionID: "ses_1", prompt: { text: "" }, delivery: "steer" }),
    ).resolves.toBeUndefined()
    expect(logs.some((m) => m.includes("diagnostics emit failed") && m.includes("sync emit boom"))).toBe(true)
  })

  it("logs an async emit rejection instead of rejecting llama-diag", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const logs: string[] = []
    const deps = makeDeps(manager, config, (m) => logs.push(m))
    const commands: CommandDef[] = []
    const ctx = {
      rpc: {
        register: async () => ({
          events: {
            emit: async () => {
              throw new Error("async emit boom")
            },
          },
          dispose: async () => {},
        }),
      },
      command: {
        transform: async (cb: (editor: { add: (def: CommandDef) => void }) => void) => {
          cb({ add: (def) => commands.push(def) })
          return { dispose: async () => {} }
        },
      },
    } as unknown as Plugin.Context
    await wireCommands(ctx, deps)

    await expect(
      commands
        .find((c) => c.name === "llama-diag")!
        .execute({ sessionID: "ses_1", prompt: { text: "" }, delivery: "steer" }),
    ).resolves.toBeUndefined()
    expect(logs.some((m) => m.includes("diagnostics emit failed") && m.includes("async emit boom"))).toBe(true)
  })

  it("disposes the RPC registration when command transform fails", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps: PluginDeps = makeDeps(manager, config)
    let rpcDisposed = false
    const ctx = {
      rpc: {
        register: async () => ({
          events: { emit: async () => {} },
          dispose: async () => {
            rpcDisposed = true
          },
        }),
      },
      command: {
        transform: async () => {
          throw new Error("transform boom")
        },
      },
    } as unknown as Plugin.Context

    await expect(wireCommands(ctx, deps)).rejects.toThrow("transform boom")
    expect(rpcDisposed).toBe(true)
  })

  it("disposes the command registration and the RPC registration", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps: PluginDeps = makeDeps(manager, config)
    const { ctx, state } = mockHost()
    const registration = await wireCommands(ctx, deps)

    await registration.dispose()

    expect(state.commandDisposed).toBe(true)
    expect(state.rpcDisposed).toBe(true)
  })

  it("still disposes the RPC registration when command dispose throws synchronously", async () => {
    routerServer()
    const config = configFor()
    const manager = await managerFor(config)
    const deps: PluginDeps = makeDeps(manager, config)
    let rpcDisposed = false
    const ctx = {
      rpc: {
        register: async () => ({
          events: { emit: async () => {} },
          dispose: async () => {
            rpcDisposed = true
          },
        }),
      },
      command: {
        transform: async (cb: (editor: { add: (def: CommandDef) => void }) => void) => {
          cb({ add: () => {} })
          return {
            dispose: () => {
              throw new Error("sync dispose boom")
            },
          }
        },
      },
    } as unknown as Plugin.Context

    const registration = await wireCommands(ctx, deps)
    await expect(registration.dispose()).resolves.toBeUndefined()
    expect(rpcDisposed).toBe(true)
  })
})
