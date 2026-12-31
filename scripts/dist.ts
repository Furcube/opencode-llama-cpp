/** Build a zip of runtime files only: `node scripts/dist.ts [out.zip]`. Includes `src/`, `tui.tsx`, `rpc.ts`, `gui-experimental/`, `package.json`, and docs when present. Built in-process with fflate on Node >= 22.18 (no Bun/`zip` binary). */
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { zipSync, type Zippable } from "fflate"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Entries: manifest `files` (as npm pack) + `package.json` + docs; all but docs are required.
// `exports` targets are validated against `files` (covered and present) so a zip can never ship a broken entry point.
interface Manifest {
  name?: string
  version?: string
  files?: string[]
  exports?: Record<string, string | Record<string, unknown>>
}

const DOCS = ["README.md", "LICENSE.md"] as const

/** Flatten an exports map to relative target paths (string values and nested condition objects alike). */
function exportTargets(exports: Manifest["exports"]): string[] {
  if (!exports) return []
  const targets: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      if (node.startsWith("./")) targets.push(node.slice(2))
      return
    }
    if (node !== null && typeof node === "object") {
      for (const value of Object.values(node as Record<string, unknown>)) walk(value)
    }
  }
  walk(exports)
  return [...new Set(targets)]
}

/** True when a `files` entry covers an export target: the exact file or a containing directory. */
function coveredByFiles(target: string, files: readonly string[]): boolean {
  return files.some((entry) => {
    const normalized = entry.replace(/\/+$/, "")
    return target === normalized || target.startsWith(`${normalized}/`)
  })
}

export async function exists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** Build a fflate tree for one entry (sorted children, stable order); skip `tsconfig.json`, dotfiles, and `exclude` (the output file, so reruns never pack themselves). Cycle-guarded via realpaths. */
export async function collect(
  target: string,
  exclude?: string,
  seen: Set<string> = new Set(),
): Promise<Zippable | Uint8Array> {
  const info = await stat(target)
  if (!info.isDirectory()) return new Uint8Array(await readFile(target))
  const real = await realpath(target).catch(() => target)
  if (seen.has(real)) throw new Error(`symlink cycle while collecting ${target}`)
  seen.add(real)
  try {
    const tree: Zippable = {}
    for (const child of (await readdir(target)).toSorted()) {
      if (child === "tsconfig.json" || child.startsWith(".")) continue
      const childPath = path.join(target, child)
      if (exclude && path.resolve(childPath).toLowerCase() === path.resolve(exclude).toLowerCase()) continue
      tree[child] = await collect(childPath, exclude, seen)
    }
    return tree
  } finally {
    seen.delete(real)
  }
}

export interface DistOptions {
  /** Project root containing `package.json` (default: the repo root next to this script). */
  root?: string
  /** Output path as passed on the command line; resolved against the current working directory when given, otherwise `dist/<name>[-<version>].zip` under `root`. */
  outArg?: string
}

export interface DistResult {
  outPath: string
  /** Entries actually packed, in manifest order (docs only when present). */
  included: string[]
  /** Top-level folder name inside the zip (the manifest `name`, or the fallback). */
  name: string
  /** Manifest `version`, when present (also used in the default output filename). */
  version?: string
}

/** Pack the archive. `main()` is a thin CLI wrapper over this; tests call it with a fixture `root`/`outArg`. */
export async function runDist(options: DistOptions = {}): Promise<DistResult> {
  const rootDir = options.root ?? ROOT
  const manifest = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8")) as Manifest
  const name = manifest.name ?? "opencode-plugin-llama-cpp"
  const version = typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : undefined
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("package.json `files` is missing or empty; refusing to pack an incomplete archive")
  }
  const ENTRIES = [...new Set([...manifest.files, "package.json", ...DOCS])]
  const REQUIRED = new Set([...manifest.files, "package.json"])

  const missing: string[] = []
  for (const entry of ENTRIES) {
    if (REQUIRED.has(entry) && !(await exists(path.join(rootDir, entry)))) missing.push(entry)
  }
  if (missing.length > 0) throw new Error(`missing required file(s): ${missing.join(", ")}`)

  // Every `exports` target must survive packaging: covered by `files` and present on disk.
  const exportList = exportTargets(manifest.exports)
  const uncovered = exportList.filter((target) => !coveredByFiles(target, manifest.files ?? []))
  if (uncovered.length > 0) {
    throw new Error(`package.json \`exports\` target(s) not covered by \`files\`: ${uncovered.join(", ")}`)
  }
  for (const target of exportList) {
    if (!(await exists(path.join(rootDir, target)))) throw new Error(`missing exports target file: ${target}`)
  }

  const outPath = options.outArg
    ? path.resolve(options.outArg)
    : path.join(rootDir, "dist", version ? `${name}-${version}.zip` : `${name}.zip`)

  const root: Zippable = {}
  const included: string[] = []
  for (const entry of ENTRIES) {
    if (!(await exists(path.join(rootDir, entry)))) continue
    root[entry] = await collect(path.join(rootDir, entry), outPath)
    included.push(entry)
  }

  await mkdir(path.dirname(outPath), { recursive: true })
  // Pinned local midnight: fflate reads mtime via getHours(), so this yields the same DOS date everywhere.
  await writeFile(outPath, zipSync({ [name]: root }, { mtime: new Date(1980, 0, 1, 0, 0, 0) }))

  const info = await stat(outPath)
  console.log(`packed ${included.length} entries -> ${outPath}`)
  console.log(`  size : ${info.size} bytes`)
  for (const entry of included) console.log(`  +    ${entry}`)
  return { outPath, included, name, version }
}

async function main(): Promise<void> {
  await runDist({ root: ROOT, outArg: process.argv[2] })
}

/** True when this module was invoked directly (`node scripts/dist.ts`), not imported. Case-insensitive: Windows paths vary in case. */
export function isDistEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  return Boolean(argv1) && fileURLToPath(moduleUrl).toLowerCase() === path.resolve(argv1!).toLowerCase()
}

// Entry-point guard: importing (e.g. tests for `collect()`) must not pack.
if (isDistEntryPoint(process.argv[1], import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
