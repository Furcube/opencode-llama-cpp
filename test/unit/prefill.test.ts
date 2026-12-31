import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"
import type { ServerState } from "../../src/discovery"
import {
  finishOnCancel,
  isGenerationStart,
  MAX_SSE_BUFFER,
  parsePromptProgress,
  PrefillTracker,
  ssePrefillTransform,
  wirePrefill,
  type PrefillEventData,
} from "../../src/prefill"
import { createRecordingSessionHook } from "./fixtures"

const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`

const pp = (total: number, cache: number, processed: number, timeMs: number) => ({
  prompt_progress: { total, cache, processed, time_ms: timeMs },
})

function tracker(
  significantTokens: number,
  emitted: PrefillEventData[],
  clock: { now: number },
  id = "t1",
  cause: PrefillEventData["cause"] = "primary",
) {
  return new PrefillTracker({
    id,
    sessionID: "ses_1",
    cause,
    significantTokens,
    now: () => clock.now,
    emit: (data) => emitted.push(data),
  })
}

describe("parsePromptProgress", () => {
  it("normalizes a prompt_progress block, defaulting missing numbers", () => {
    expect(parsePromptProgress({ prompt_progress: { total: 100, processed: 40 } })).toEqual({
      total: 100,
      cache: 0,
      processed: 40,
      timeMs: 0,
    })
    expect(parsePromptProgress({ prompt_progress: { total: 100, cache: 10, processed: 40, time_ms: 25 } })).toEqual({
      total: 100,
      cache: 10,
      processed: 40,
      timeMs: 25,
    })
  })

  it("rejects payloads without a numeric total", () => {
    expect(parsePromptProgress({})).toBeUndefined()
    expect(parsePromptProgress({ prompt_progress: { cache: 1 } })).toBeUndefined()
    expect(parsePromptProgress({ prompt_progress: "nope" })).toBeUndefined()
    expect(parsePromptProgress(null)).toBeUndefined()
  })
})

describe("isGenerationStart", () => {
  it("detects content, reasoning, tool calls, and finish reasons", () => {
    expect(isGenerationStart({ choices: [{ delta: { content: "hi" } }] })).toBe(true)
    expect(isGenerationStart({ choices: [{ delta: { reasoning_content: "thinking" } }] })).toBe(true)
    expect(isGenerationStart({ choices: [{ delta: { tool_calls: [{ id: "1" }] } }] })).toBe(true)
    expect(isGenerationStart({ choices: [{ finish_reason: "stop", delta: {} }] })).toBe(true)
    expect(isGenerationStart({ choices: [{ delta: { content: "" } }] })).toBe(false)
    expect(isGenerationStart({ choices: [{ delta: { content: [] } }] })).toBe(false)
    expect(isGenerationStart({ choices: [{ delta: { tool_calls: [] } }] })).toBe(false)
    expect(isGenerationStart({ choices: [{ finish_reason: "", delta: {} }] })).toBe(false)
    expect(isGenerationStart({ prompt_progress: { total: 1 } })).toBe(false)
    expect(isGenerationStart(null)).toBe(false)
  })
})

describe("PrefillTracker gate", () => {
  it("emits immediately when uncached work exceeds the threshold", () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(1024, emitted, { now: 1000 })
    t.handleLine(line(pp(5000, 0, 100, 10)))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ sessionID: "ses_1", total: 5000, processed: 100, done: false, at: 1000 })
  })

  it("carries the stream's cause on progress and done emits", () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 1000 }, "t-title", "title")
    t.handleLine(line(pp(100, 0, 50, 10)))
    t.handleEnd()
    expect(emitted.map((e) => e.cause)).toEqual(["title", "title"])
    expect(emitted.map((e) => e.done)).toEqual([false, true])
  })

  it("counts cache out of the threshold (follow-up starting mostly cached)", () => {
    const emitted: PrefillEventData[] = []
    const clock = { now: 1000 }
    const t = tracker(1024, emitted, clock)
    // 5000 total but 4500 cached: only 500 uncached tokens of real work.
    t.handleLine(line(pp(5000, 4500, 4600, 10)))
    expect(emitted).toHaveLength(0)
    clock.now = 1301
    t.handleLine(line(pp(5000, 4500, 4700, 20)))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.processed).toBe(4700)
  })

  it("emits after the 300 ms time gate when below the threshold", () => {
    const emitted: PrefillEventData[] = []
    const clock = { now: 0 }
    const t = tracker(1024, emitted, clock)
    t.handleLine(line(pp(200, 0, 50, 10)))
    clock.now = 300
    t.handleLine(line(pp(200, 0, 100, 20)))
    expect(emitted).toHaveLength(0)
    clock.now = 301
    t.handleLine(line(pp(200, 0, 150, 30)))
    expect(emitted).toHaveLength(1)
  })

  it("emits done at finish when the time gate elapsed with only one progress line", () => {
    const emitted: PrefillEventData[] = []
    const clock = { now: 0 }
    const t = tracker(1024, emitted, clock)
    t.handleLine(line(pp(200, 0, 100, 10)))
    clock.now = 1000
    t.handleLine(line({ choices: [{ delta: { content: "answer" } }] }))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.done).toBe(true)
  })

  it("never emits (not even done) for a short prefill that finishes below the gate", () => {
    const emitted: PrefillEventData[] = []
    const clock = { now: 0 }
    const t = tracker(1024, emitted, clock)
    t.handleLine(line(pp(200, 0, 100, 10)))
    clock.now = 100
    t.handleLine(line({ choices: [{ delta: { content: "answer" } }] }))
    t.handleEnd()
    expect(emitted).toHaveLength(0)
  })

  it("emits done on generation start and ignores later lines", () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(1024, emitted, { now: 1000 })
    t.handleLine(line(pp(5000, 0, 2500, 100)))
    t.handleLine(line({ choices: [{ delta: { content: "answer" } }] }))
    t.handleLine(line(pp(5000, 0, 5000, 200)))
    expect(emitted).toHaveLength(2)
    expect(emitted[1]).toMatchObject({ processed: 2500, done: true })
  })

  it("emits done at stream end when shown", () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(1024, emitted, { now: 1000 })
    t.handleLine(line(pp(5000, 0, 4000, 100)))
    t.handleEnd()
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.done).toBe(true)
  })

  it("throttles progress emits to one per 100 ms", () => {
    const emitted: PrefillEventData[] = []
    const clock = { now: 0 }
    const t = tracker(1024, emitted, clock)
    t.handleLine(line(pp(5000, 0, 100, 10)))
    clock.now = 50
    t.handleLine(line(pp(5000, 0, 200, 20)))
    clock.now = 120
    t.handleLine(line(pp(5000, 0, 300, 30)))
    expect(emitted.map((e) => e.processed)).toEqual([100, 300])
  })

  it("treats threshold 0 as no token gate", () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    t.handleLine(line(pp(10, 0, 5, 1)))
    expect(emitted).toHaveLength(1)
  })

  it("ignores malformed lines", () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    t.handleLine("data: {not json\n")
    t.handleLine(": comment\n")
    expect(emitted).toHaveLength(0)
  })
})

describe("ssePrefillTransform", () => {
  it("forwards bytes unchanged while observing split SSE lines", async () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    const chunks = [
      `data: ${JSON.stringify(pp(100, 0, 50, 10))}`,
      "\n\ndata: ",
      `${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`,
    ]
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    })
    const out = await new Response(source.pipeThrough(ssePrefillTransform(t))).text()
    expect(out).toBe(chunks.join(""))
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.done).toBe(true)
  })

  it("drops an oversized newline-free remainder so later data lines still parse", async () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    const garbage = "x".repeat(MAX_SSE_BUFFER + 1024)
    const tail = `data: ${JSON.stringify(pp(100, 0, 50, 10))}\n`
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(garbage))
        controller.enqueue(new TextEncoder().encode(tail))
        controller.close()
      },
    })
    const out = await new Response(source.pipeThrough(ssePrefillTransform(t))).text()
    expect(out).toBe(garbage + tail) // bytes pass through unchanged
    expect(emitted).toHaveLength(2) // the progress line parsed; done emitted at stream end
    expect(emitted[1]!.done).toBe(true)
  })
})

describe("finishOnCancel", () => {
  it("emits done and cancels the upstream when the consumer cancels mid-stream", async () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    let upstreamCancelled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(line(pp(100, 0, 50, 10))))
        // Stays open: no close, so only cancel can end the stream.
      },
      cancel() {
        upstreamCancelled = true
      },
    })
    const reader = finishOnCancel(source.pipeThrough(ssePrefillTransform(t)), () => t.handleEnd()).getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value!)).toBe(line(pp(100, 0, 50, 10)))
    await reader.cancel("stop")
    expect(upstreamCancelled).toBe(true)
    // One progress emit, then exactly one done from the cancel.
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.done).toBe(true)
  })

  it("forwards bytes and emits done via flush on normal close, without onCancel", async () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    let cancelled = false
    const chunks = [line(pp(100, 0, 100, 10)), line({ choices: [{ delta: { content: "hi" } }] })]
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    })
    const out = await new Response(
      finishOnCancel(source.pipeThrough(ssePrefillTransform(t)), () => {
        cancelled = true
        t.handleEnd()
      }),
    ).text()
    expect(out).toBe(chunks.join(""))
    expect(cancelled).toBe(false)
    expect(emitted.at(-1)!.done).toBe(true)
  })

  it("emits done and propagates the error when the upstream errors mid-stream", async () => {
    const emitted: PrefillEventData[] = []
    const t = tracker(0, emitted, { now: 0 })
    let upstream: ReadableStreamDefaultController<Uint8Array> | undefined
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller
        // Stays open after the chunk: only an error can end the stream.
        controller.enqueue(new TextEncoder().encode(line(pp(100, 0, 50, 10))))
      },
    })
    const reader = finishOnCancel(source.pipeThrough(ssePrefillTransform(t)), () => t.handleEnd()).getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    upstream!.error(new Error("connection reset"))
    await expect(reader.read()).rejects.toThrow("connection reset")
    // One progress emit, then exactly one done from the error path.
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.done).toBe(true)
  })
})

function mockHost() {
  const emitted: { name: string; data: unknown }[] = []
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
    session: { hook: hook.hook },
  }
  return { ctx: ctx as unknown as Plugin.Context, hook, emitted }
}

const manager = {
  stateFor: (id: string): ServerState | undefined => (id === "llama-cpp-test" ? ({} as ServerState) : undefined),
}

function responseEvent(body: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionID: "ses_1",
    agent: "build",
    model: { providerID: "llama-cpp-test", id: "test-model" },
    kind: "primary",
    request: new Request("http://127.0.0.1:8080/v1/chat/completions", { method: "POST" }),
    response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    ...overrides,
  }
}

describe("wirePrefill", () => {
  it("taps managed SSE streams and forwards progress, leaving the body intact", async () => {
    const { ctx, hook, emitted } = mockHost()
    const cleanup = await wirePrefill(ctx, { manager, significantTokens: 0, log: () => {} })
    const handler = hook.hooks.get("http.response") as (event: unknown) => void
    const body = line(pp(100, 0, 50, 10)) + line({ choices: [{ delta: { content: "hi" } }] })
    const event = responseEvent(body)
    handler(event)
    const out = await (event.response as Response).text()
    expect(out).toBe(body)
    expect(emitted.map((e) => e.name)).toEqual(["prefill", "prefill"])
    // One stream, one id for both emits; the generation segment keeps ids
    // unique across hot reloads, so assert shape + sameness, not a literal.
    const firstId = (emitted[0]!.data as PrefillEventData).id
    expect(firstId).toMatch(/^prefill-[a-z0-9]+-1$/)
    expect(emitted[0]!.data).toMatchObject({
      id: firstId,
      sessionID: "ses_1",
      cause: "primary",
      processed: 50,
      done: false,
    })
    expect(emitted[1]!.data).toMatchObject({ id: firstId, done: true })
    await cleanup()
  })

  it("gives concurrent taps on one session distinct ids so the UI never mixes them", async () => {
    const { ctx, hook, emitted } = mockHost()
    const cleanup = await wirePrefill(ctx, { manager, significantTokens: 0, log: () => {} })
    const handler = hook.hooks.get("http.response") as (event: unknown) => void
    const body = line(pp(100, 0, 50, 10)) + line({ choices: [{ delta: { content: "hi" } }] })
    const first = responseEvent(body)
    const second = responseEvent(body)
    handler(first)
    handler(second)
    await Promise.all([(first.response as Response).text(), (second.response as Response).text()])
    const doneIds = emitted.filter((e) => (e.data as PrefillEventData).done).map((e) => (e.data as PrefillEventData).id)
    expect(new Set(doneIds).size).toBe(2) // one `done` per stream, each under its own id
    expect(new Set(emitted.map((e) => (e.data as PrefillEventData).id))).toEqual(new Set(doneIds))
    await cleanup()
  })

  it("taps title/generate kinds with their cause, and skips unmanaged providers and non-SSE responses", async () => {
    const { ctx, hook, emitted } = mockHost()
    await wirePrefill(ctx, { manager, significantTokens: 0, log: () => {} })
    const handler = hook.hooks.get("http.response") as (event: unknown) => void
    const body = line(pp(100, 0, 50, 10)) + line({ choices: [{ delta: { content: "hi" } }] })
    const title = responseEvent(body, { kind: "title" })
    handler(title)
    await (title.response as Response).text()
    const generate = responseEvent(body, { kind: "generate" })
    handler(generate)
    await (generate.response as Response).text()
    const other = responseEvent(body, { model: { providerID: "other", id: "m" } })
    handler(other)
    const json = responseEvent(body, {
      response: new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    })
    handler(json)
    const causes = emitted.map((e) => (e.data as PrefillEventData).cause)
    expect(causes).toContain("title")
    expect(causes).toContain("generate")
    expect(causes).not.toContain("primary")
    expect(emitted).toHaveLength(4) // one progress + one done per tapped stream
    const doneCauses = emitted
      .filter((e) => (e.data as PrefillEventData).done)
      .map((e) => (e.data as PrefillEventData).cause)
    expect(doneCauses).toEqual(expect.arrayContaining(["title", "generate"]))
    expect(json.response).toBeInstanceOf(Response)
  })

  it("bypasses the token gate for title streams but not for primary streams", async () => {
    const { ctx, hook, emitted } = mockHost()
    await wirePrefill(ctx, { manager, significantTokens: 1024, log: () => {} })
    const handler = hook.hooks.get("http.response") as (event: unknown) => void
    // 100 uncached tokens: below the 1024 threshold for primary, but title
    // prompts are short by construction, so title streams track anyway.
    const body = line(pp(100, 0, 50, 10)) + line({ choices: [{ delta: { content: "hi" } }] })
    const primary = responseEvent(body)
    handler(primary)
    await (primary.response as Response).text()
    const title = responseEvent(body, { kind: "title" })
    handler(title)
    await (title.response as Response).text()
    expect(emitted.map((e) => (e.data as PrefillEventData).cause)).toEqual(["title", "title"])
  })

  it("keeps interleaved primary and title streams under distinct ids and causes", async () => {
    const { ctx, hook, emitted } = mockHost()
    await wirePrefill(ctx, { manager, significantTokens: 0, log: () => {} })
    const handler = hook.hooks.get("http.response") as (event: unknown) => void
    const body = line(pp(100, 0, 50, 10)) + line({ choices: [{ delta: { content: "hi" } }] })
    const main = responseEvent(body)
    const title = responseEvent(body, { kind: "title" })
    const compact = responseEvent(body, { kind: "compaction" })
    handler(main)
    handler(title)
    handler(compact)
    await Promise.all([
      (main.response as Response).text(),
      (title.response as Response).text(),
      (compact.response as Response).text(),
    ])
    const byId = new Map<string, PrefillEventData["cause"]>()
    for (const e of emitted) {
      const data = e.data as PrefillEventData
      expect(byId.get(data.id) ?? data.cause).toBe(data.cause) // one cause per id, never mixed
      byId.set(data.id, data.cause)
    }
    expect([...byId.values()].toSorted()).toEqual(["compaction", "primary", "title"])
    expect(emitted).toHaveLength(6) // progress + done per stream
  })

  it("gives separate wirings (hot reload) distinct id generations", async () => {
    const body = line(pp(100, 0, 50, 10)) + line({ choices: [{ delta: { content: "hi" } }] })
    const first = mockHost()
    await wirePrefill(first.ctx, { manager, significantTokens: 0, log: () => {} })
    const firstEvent = responseEvent(body)
    ;(first.hook.hooks.get("http.response") as (event: unknown) => void)(firstEvent)
    await (firstEvent.response as Response).text()
    const second = mockHost()
    await wirePrefill(second.ctx, { manager, significantTokens: 0, log: () => {} })
    const secondEvent = responseEvent(body)
    ;(second.hook.hooks.get("http.response") as (event: unknown) => void)(secondEvent)
    await (secondEvent.response as Response).text()
    const firstId = (first.emitted[0]!.data as PrefillEventData).id
    const secondId = (second.emitted[0]!.data as PrefillEventData).id
    expect(firstId).not.toBe(secondId)
    expect(firstId.split("-")[1]).not.toBe(secondId.split("-")[1])
  })
})
