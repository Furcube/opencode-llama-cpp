import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { collect, exists } from "../../scripts/dist"

describe("dist collect (smoke)", () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it("collects files recursively, skipping tsconfig.json and dotfiles", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dist-collect-"))
    dirs.push(dir)
    await writeFile(path.join(dir, "a.txt"), "hello")
    await writeFile(path.join(dir, "tsconfig.json"), "{}")
    await writeFile(path.join(dir, ".hidden"), "secret")
    await mkdir(path.join(dir, "sub"))
    await writeFile(path.join(dir, "sub", "b.txt"), "world")
    await writeFile(path.join(dir, "sub", "tsconfig.json"), "{}")
    await writeFile(path.join(dir, "sub", ".dotfile"), "secret")

    const tree = await collect(dir)
    expect(tree).not.toBeInstanceOf(Uint8Array)
    const root = tree as Record<string, unknown>
    expect(Object.keys(root).toSorted()).toEqual(["a.txt", "sub"])
    expect(new TextDecoder().decode(root["a.txt"] as Uint8Array)).toBe("hello")
    const sub = root["sub"] as Record<string, unknown>
    expect(Object.keys(sub).toSorted()).toEqual(["b.txt"])
    expect(new TextDecoder().decode(sub["b.txt"] as Uint8Array)).toBe("world")
  })

  it("reads a single file as bytes and reports existence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dist-exists-"))
    dirs.push(dir)
    const file = path.join(dir, "only.txt")
    await writeFile(file, "data")
    expect(await exists(file)).toBe(true)
    expect(await exists(path.join(dir, "missing.txt"))).toBe(false)
    const bytes = await collect(file)
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe("data")
  })
})
