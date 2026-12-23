/**
 * Build a zip of runtime files only: `node scripts/dist.ts [out.zip]`.
 * Includes `src/`, `tui.tsx`, `rpc.ts`, `gui-experimental/`, `package.json`
 * (host reads `name`/`exports`) and docs when present. Excludes dev-only
 * files (test/, scripts/, node_modules, configs). No runtime deps outside
 * the host, so the archive needs no `npm install`. Built in-process with
 * fflate on Node >= 22.18 (no Bun/`zip` binary).
 */
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { zipSync, type Zippable } from "fflate"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Entries: manifest `files` (as npm pack) + `package.json` + docs; all but docs are required.
interface Manifest {
  name?: string
  files?: string[]
}

const DOCS = ["README.md", "LICENSE.md"] as const

export async function exists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** Build a fflate tree for one entry (sorted children, stable order); skip `tsconfig.json` files. Determinism comes from the pinned `mtime`. */
export async function collect(target: string): Promise<Zippable | Uint8Array> {
  const info = await stat(target)
  if (!info.isDirectory()) return new Uint8Array(await readFile(target))
  const tree: Zippable = {}
  for (const child of (await readdir(target)).toSorted()) {
    if (child === "tsconfig.json" || child.startsWith(".")) continue
    tree[child] = await collect(path.join(target, child))
  }
  return tree
}

async function main(): Promise<void> {
  const manifest = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")) as Manifest
  const name = manifest.name ?? "opencode-plugin-llama-cpp"
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("package.json `files` is missing or empty; refusing to pack an incomplete archive")
  }
  const ENTRIES = [...manifest.files, "package.json", ...DOCS]
  const REQUIRED = new Set([...manifest.files, "package.json"])

  const missing: string[] = []
  for (const entry of ENTRIES) {
    if (REQUIRED.has(entry) && !(await exists(path.join(ROOT, entry)))) missing.push(entry)
  }
  if (missing.length > 0) throw new Error(`missing required file(s): ${missing.join(", ")}`)

  const outArg = process.argv[2]
  const outPath = outArg ? path.resolve(outArg) : path.join(ROOT, "dist", `${name}.zip`)

  const root: Zippable = {}
  const included: string[] = []
  for (const entry of ENTRIES) {
    if (!(await exists(path.join(ROOT, entry)))) continue
    root[entry] = await collect(path.join(ROOT, entry))
    included.push(entry)
  }

  await mkdir(path.dirname(outPath), { recursive: true })
  // Pinned local midnight: fflate reads mtime via getHours(), so this yields the same DOS date everywhere.
  await writeFile(outPath, zipSync({ [name]: root }, { mtime: new Date(1980, 0, 1, 0, 0, 0) }))

  const info = await stat(outPath)
  console.log(`packed ${included.length} entries -> ${outPath}`)
  console.log(`  size : ${info.size} bytes`)
  for (const entry of included) console.log(`  +    ${entry}`)
}

// Entry-point guard: importing (e.g. tests for `collect()`) must not pack.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
