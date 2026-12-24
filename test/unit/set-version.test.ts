import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { isSetVersionEntryPoint, setVersion } from "../../scripts/set-version"

const TOML = `id = "opencode-plugin-llama-cpp"
name = "llama.cpp integration"
version = "1.1.1"
contract = "1.22"
description = "test"` // no trailing newline, like the real file

async function makeProject(dirs: string[], lockExtra: Record<string, unknown> = {}): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "set-version-"))
  dirs.push(root)
  await writeFile(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "opencode-plugin-llama-cpp", version: "1.1.1" }, null, 2)}\n`,
  )
  await writeFile(
    path.join(root, "package-lock.json"),
    `${JSON.stringify(
      {
        name: "opencode-plugin-llama-cpp",
        version: "1.1.1",
        lockfileVersion: 3,
        packages: {
          "": { name: "opencode-plugin-llama-cpp", version: "1.1.1" },
          "node_modules/some-dep": { version: "9.9.9", ...lockExtra },
        },
      },
      null,
      2,
    )}\n`,
  )
  await mkdir(path.join(root, "gui-experimental"), { recursive: true })
  await writeFile(path.join(root, "gui-experimental", "plugin.toml"), TOML)
  return root
}

async function readVersion(root: string, file: string): Promise<string> {
  return JSON.parse(await readFile(path.join(root, file), "utf8")).version
}

describe("setVersion", () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it("updates package.json, the lock root entries, and plugin.toml only", async () => {
    const root = await makeProject(dirs)
    await setVersion(root, "1.2.0")
    expect(await readVersion(root, "package.json")).toBe("1.2.0")
    const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"))
    expect(lock.version).toBe("1.2.0")
    expect(lock.packages[""].version).toBe("1.2.0")
    expect(lock.packages["node_modules/some-dep"].version).toBe("9.9.9")
    const toml = await readFile(path.join(root, "gui-experimental", "plugin.toml"), "utf8")
    expect(toml).toBe(TOML.replace('version = "1.1.1"', 'version = "1.2.0"'))
    expect(toml.endsWith("\n")).toBe(false)
  })

  it("accepts prerelease and build metadata", async () => {
    const root = await makeProject(dirs)
    await setVersion(root, "1.2.0-beta.1+build.5")
    expect(await readVersion(root, "package.json")).toBe("1.2.0-beta.1+build.5")
  })

  it("is a no-op when the version already matches", async () => {
    const root = await makeProject(dirs)
    const before = await Promise.all(
      ["package.json", "package-lock.json", path.join("gui-experimental", "plugin.toml")].map((file) =>
        readFile(path.join(root, file), "utf8"),
      ),
    )
    await setVersion(root, "1.1.1")
    const after = await Promise.all(
      ["package.json", "package-lock.json", path.join("gui-experimental", "plugin.toml")].map((file) =>
        readFile(path.join(root, file), "utf8"),
      ),
    )
    expect(after).toEqual(before)
  })

  it("rejects malformed versions", async () => {
    const root = await makeProject(dirs)
    for (const bad of ["", "1.2", "v1.2.0", "1.2.0.1", "1.2.x", " 1.2.0"]) {
      await expect(setVersion(root, bad)).rejects.toThrow("invalid semver")
    }
  })

  it("throws when plugin.toml has no version line", async () => {
    const root = await makeProject(dirs)
    await writeFile(path.join(root, "gui-experimental", "plugin.toml"), 'id = "x"\nname = "y"\n')
    await expect(setVersion(root, "1.2.0")).rejects.toThrow("no version line")
  })

  it("detects the entry point only for the invoked module path", () => {
    const script = path.join(tmpdir(), "set-version.ts")
    expect(isSetVersionEntryPoint(undefined, pathToFileURL(script).href)).toBe(false)
    expect(isSetVersionEntryPoint(script, pathToFileURL(script).href)).toBe(true)
    expect(isSetVersionEntryPoint(path.join(tmpdir(), "other.ts"), pathToFileURL(script).href)).toBe(false)
  })
})

describe("repo version sync", () => {
  it("keeps package.json, package-lock.json, and plugin.toml in sync", async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { version?: unknown }
    const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8")) as {
      version?: unknown
      packages?: Record<string, { version?: unknown }>
    }
    const toml = await readFile(path.join(root, "gui-experimental", "plugin.toml"), "utf8")
    const tomlVersion = /^version\s*=\s*"([^"]*)"$/m.exec(toml)?.[1]
    const lockRootVersion = lock.packages?.[""]?.version
    if (pkg.version !== lock.version || pkg.version !== lockRootVersion || pkg.version !== tomlVersion) {
      throw new Error(
        `version drift: package.json=${String(pkg.version)}, package-lock.json=${String(lock.version)}/${String(lockRootVersion)}, plugin.toml=${String(tomlVersion)}. Run: npm run setversion ${String(pkg.version)}`,
      )
    }
    expect(lock.version).toBe(pkg.version)
    expect(lockRootVersion).toBe(pkg.version)
    expect(tomlVersion).toBe(pkg.version)
  })
})
