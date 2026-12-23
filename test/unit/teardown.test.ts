import { describe, expect, it, vi } from "vitest"
import { teardownAll } from "../../src/utils/teardown"

describe("teardownAll", () => {
  it("runs every step even when one rejects", async () => {
    const ran: string[] = []
    await teardownAll([
      async () => {
        ran.push("first")
        throw new Error("boom")
      },
      async () => {
        ran.push("second")
      },
    ])
    expect(ran).toEqual(["first", "second"])
  })

  it("defers a synchronous throw so later steps still run", async () => {
    const ran: string[] = []
    await teardownAll([
      () => {
        ran.push("sync")
        throw new Error("sync boom")
      },
      async () => {
        ran.push("after")
      },
    ])
    expect(ran).toEqual(["sync", "after"])
  })

  it("reports rejections via onError and swallows them without one", async () => {
    const onError = vi.fn()
    await teardownAll([async () => Promise.reject(new Error("reported"))], onError)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.any(Error))

    await expect(teardownAll([async () => Promise.reject(new Error("silent"))])).resolves.toBeUndefined()
  })
})
