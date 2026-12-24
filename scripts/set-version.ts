/** Set the plugin version everywhere it lives: `npm run setversion <version>`. `package.json` is the source of truth; the lock root entries and `gui-experimental/plugin.toml` are rewritten from it. Importing this module must not write anything. */
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

/** Set `version` in `package.json`, the lock root entries, and `gui-experimental/plugin.toml` under `root`. Throws on a malformed version or a missing target file/field. */
export async function setVersion(root: string, version: string): Promise<void> {
  if (!SEMVER.test(version)) throw new Error(`invalid semver: ${JSON.stringify(version)} (expected X.Y.Z)`)

  const manifestPath = path.join(root, "package.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: unknown }
  manifest.version = version
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  const lockPath = path.join(root, "package-lock.json")
  const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
    version?: unknown
    packages?: Record<string, { version?: unknown }>
  }
  lock.version = version
  const rootEntry = lock.packages?.[""]
  if (!rootEntry) throw new Error('package-lock.json has no root package entry (packages[""])')
  rootEntry.version = version
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`)

  const tomlPath = path.join(root, "gui-experimental", "plugin.toml")
  const toml = await readFile(tomlPath, "utf8")
  if (!/^version\s*=\s*"[^"]*"\s*$/m.test(toml)) throw new Error("gui-experimental/plugin.toml has no version line")
  await writeFile(tomlPath, toml.replace(/^version\s*=\s*"[^"]*"\s*$/m, `version = "${version}"`))
}

async function main(): Promise<void> {
  const [version, ...extra] = process.argv.slice(2)
  if (version === undefined || extra.length > 0) throw new Error("usage: npm run setversion <version>")
  await setVersion(ROOT, version)
  console.log(`version set to ${version}`)
}

/** True when this module was invoked directly (`node scripts/set-version.ts`), not imported. Case-insensitive: Windows paths vary in case. */
export function isSetVersionEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  return Boolean(argv1) && fileURLToPath(moduleUrl).toLowerCase() === path.resolve(argv1!).toLowerCase()
}

// Entry-point guard: importing (e.g. tests for `setVersion()`) must not write.
if (isSetVersionEntryPoint(process.argv[1], import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
