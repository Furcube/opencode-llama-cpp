import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { unzipSync } from "fflate"
import { afterEach, describe, expect, it, vi } from "vitest"
import { collect, exists, isDistEntryPoint, runDist } from "../../scripts/dist"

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

/** Create a fixture project root: `package.json` plus the given files (path -> content). */
async function makeProject(
  dirs: string[],
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "dist-run-"))
  dirs.push(root)
  await writeFile(path.join(root, "package.json"), JSON.stringify(manifest))
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  return root
}

interface CentralEntry {
  name: string
  time: number
  date: number
}

/** Parse the central directory (DOS date/time fields) from a zip's bytes. */
function centralEntries(bytes: Uint8Array): CentralEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error("end of central directory not found")
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const entries: CentralEntry[] = []
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("bad central directory signature")
    const time = view.getUint16(offset + 12, true)
    const date = view.getUint16(offset + 14, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    entries.push({ name, time, date })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {})

describe("runDist", () => {
  const dirs: string[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it("throws when the manifest `files` list is missing or empty", async () => {
    quiet()
    const missing = await makeProject(dirs, { name: "pkg" }, {})
    await expect(runDist({ root: missing, outArg: path.join(missing, "out.zip") })).rejects.toThrow(
      "package.json `files` is missing or empty",
    )
    const empty = await makeProject(dirs, { name: "pkg", files: [] }, {})
    await expect(runDist({ root: empty, outArg: path.join(empty, "out.zip") })).rejects.toThrow(
      "package.json `files` is missing or empty",
    )
  })

  it("throws when a required entry is missing", async () => {
    quiet()
    const root = await makeProject(dirs, { name: "pkg", files: ["src", "tui.tsx"] }, { "src/a.ts": "export {}" })
    await expect(runDist({ root, outArg: path.join(root, "out.zip") })).rejects.toThrow(
      "missing required file(s): tui.tsx",
    )
  })

  it("rejects an exports target not covered by `files`", async () => {
    quiet()
    const root = await makeProject(
      dirs,
      { name: "pkg", files: ["src"], exports: { ".": "./src/index.ts", "./extra": "./extra.ts" } },
      { "src/index.ts": "export {}", "extra.ts": "export {}" },
    )
    await expect(runDist({ root, outArg: path.join(root, "out.zip") })).rejects.toThrow(
      "not covered by `files`: extra.ts",
    )
  })

  it("rejects a missing exports target file even when `files` covers it", async () => {
    quiet()
    const root = await makeProject(
      dirs,
      { name: "pkg", files: ["src"], exports: { ".": "./src/index.ts" } },
      { "src/other.ts": "export {}" },
    )
    await expect(runDist({ root, outArg: path.join(root, "out.zip") })).rejects.toThrow(
      "missing exports target file: src/index.ts",
    )
  })

  it("packs required entries and excludes absent docs", async () => {
    quiet()
    const root = await makeProject(
      dirs,
      { name: "custom-pkg", files: ["src", "tui.tsx"] },
      { "src/a.ts": "export {}", "tui.tsx": "tui" },
    )
    const out = path.join(root, "nested", "out.zip")
    const result = await runDist({ root, outArg: out })
    expect(result.outPath).toBe(out)
    expect(result.included).toEqual(["src", "tui.tsx", "package.json"])
    const unzipped = unzipSync(await readFile(out))
    // fflate also emits directory entries ("custom-pkg/", "custom-pkg/src/").
    expect(
      Object.keys(unzipped)
        .filter((key) => !key.endsWith("/"))
        .toSorted(),
    ).toEqual(["custom-pkg/package.json", "custom-pkg/src/a.ts", "custom-pkg/tui.tsx"])
    expect(new TextDecoder().decode(unzipped["custom-pkg/src/a.ts"]!)).toBe("export {}")
  })

  it("includes docs when present", async () => {
    quiet()
    const root = await makeProject(
      dirs,
      { name: "pkg", files: ["src"] },
      { "src/a.ts": "export {}", "README.md": "# readme", "LICENSE.md": "MIT" },
    )
    const result = await runDist({ root, outArg: path.join(root, "out.zip") })
    expect(result.included).toEqual(["src", "package.json", "README.md", "LICENSE.md"])
    const unzipped = unzipSync(await readFile(result.outPath))
    expect(Object.keys(unzipped)).toContain("pkg/README.md")
    expect(Object.keys(unzipped)).toContain("pkg/LICENSE.md")
  })

  it("uses the fallback name and default dist/<name>.zip location when name and outArg are absent", async () => {
    quiet()
    const root = await makeProject(dirs, { files: ["src"] }, { "src/a.ts": "export {}" })
    const result = await runDist({ root })
    expect(result.name).toBe("opencode-plugin-llama-cpp")
    expect(result.outPath).toBe(path.join(root, "dist", "opencode-plugin-llama-cpp.zip"))
    const unzipped = unzipSync(await readFile(result.outPath))
    expect(Object.keys(unzipped)).toContain("opencode-plugin-llama-cpp/src/a.ts")
  })

  it("adds the manifest version to the default dist filename when version is present", async () => {
    quiet()
    const root = await makeProject(dirs, { name: "pkg", version: "1.1.0", files: ["src"] }, { "src/a.ts": "export {}" })
    const result = await runDist({ root })
    expect(result.version).toBe("1.1.0")
    expect(result.outPath).toBe(path.join(root, "dist", "pkg-1.1.0.zip"))
    // An explicit outArg is used verbatim, without the version suffix.
    const explicit = await runDist({ root, outArg: path.join(root, "out.zip") })
    expect(explicit.outPath).toBe(path.join(root, "out.zip"))
  })

  it("pins every entry's DOS mtime to 1980-01-01 00:00:00", async () => {
    quiet()
    const root = await makeProject(
      dirs,
      { name: "pkg", files: ["src"] },
      { "src/a.ts": "export {}", "src/sub/b.ts": "export {}", "README.md": "# readme" },
    )
    const result = await runDist({ root, outArg: path.join(root, "out.zip") })
    const entries = centralEntries(await readFile(result.outPath))
    expect(entries.length).toBeGreaterThan(0)
    // DOS date: ((1980 - 1980) << 9) | (1 << 5) | 1 = 33; time 0.
    for (const entry of entries) {
      expect(entry.date, entry.name).toBe(33)
      expect(entry.time, entry.name).toBe(0)
    }
    expect(entries.map((entry) => entry.name)).toContain("pkg/src/sub/b.ts")
  })

  it("detects the entry point only for the invoked module path", () => {
    const script = path.join(tmpdir(), "dist.ts")
    expect(isDistEntryPoint(undefined, pathToFileURL(script).href)).toBe(false)
    expect(isDistEntryPoint(script, pathToFileURL(script).href)).toBe(true)
    expect(isDistEntryPoint(path.join(tmpdir(), "other.ts"), pathToFileURL(script).href)).toBe(false)
  })

  it("packs via the CLI entry point (main) when run as a subprocess", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dist-main-"))
    dirs.push(dir)
    const out = path.join(dir, "out.zip")
    const scriptPath = fileURLToPath(new URL("../../scripts/dist.ts", import.meta.url))
    const result = spawnSync(process.execPath, [scriptPath, out], { encoding: "utf8" })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect((await stat(out)).size).toBeGreaterThan(0)
  }, 30_000)
})
