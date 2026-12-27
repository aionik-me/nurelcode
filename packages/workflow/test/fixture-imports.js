import { execFile } from "node:child_process"
import { readFile, readdir, stat } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"
import { promisify } from "node:util"
import { SourceTextModule } from "node:vm"

// Every file a test, fixture or terminal probe names by a relative path must exist, even where the
// ordinary suite never loads it: a runtime-only test skipped without the pinned runtime, a provider
// only the runtime imports, a Python runner only a release check starts. Nothing is loaded or run.
// JavaScript: static imports, dynamic imports and URLs resolved against import.meta.url; Python: paths
// built from __file__ and imports outside the standard library (fixture-references.py). Bare
// dependencies belong to the native runtime tests.
const roots = process.argv.length > 2 ? process.argv.slice(2)
  : [fileURLToPath(new URL("./", import.meta.url)), fileURLToPath(new URL("../src/runtime-probe/", import.meta.url))]
const files = (await Promise.all(roots.map((root) => readdir(root, { recursive: true, withFileTypes: true })))).flat()
  .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort()
const scripts = files.filter((file) => /\.(?:[cm]?js|jsx)$/.test(file))
const runners = files.filter((file) => file.endsWith(".py"))
if (!scripts.length) throw new Error(`No JavaScript fixtures found in ${roots.join(", ")}`)
const references = (await Promise.all(scripts.map(async (file) => {
  const source = await readFile(file, "utf8")
  const relative = (name) => name.startsWith("./") || name.startsWith("../")
  const pattern = (expression) => [...source.matchAll(expression)].map((match) => match[1]).filter(relative)
  // Only ES modules parse as one; CommonJS and JSX name their imports in forms a regex reads.
  const imports = /\.(?:js|mjs)$/.test(file) ? new SourceTextModule(source, { identifier: file }).dependencySpecifiers.filter(relative)
    : pattern(file.endsWith(".cjs") ? /\brequire\(\s*["']([^"']+)["']\s*\)/g : /(?:^|[\s;])(?:import|export)\s(?:[^'"`;]*?\sfrom\s*)?["']([^"']+)["']/gm)
  return Promise.all([
    ...imports.map((name) => exists(file, name, "fixture import", true)),
    ...pattern(/\bimport\(\s*["']([^"']+)["']\s*\)/g).map((name) => exists(file, name, "dynamic import", true)),
    ...pattern(/\bnew URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g).map((name) => exists(file, name, "file reference", false)),
  ])
}))).flat()
const named = runners.length ? (await promisify(execFile)("python3", ["-I", fileURLToPath(new URL("./fixture-references.py", import.meta.url)), ...runners], { maxBuffer: 16 * 1024 * 1024 }))
  .stdout.trim().split("\n").map((line) => JSON.parse(line)) : []
const built = await Promise.all(named.flatMap((runner) => runner.paths.map(async (target) => {
  if (!await stat(target).then(() => true, () => false)) throw new Error(`${runner.file}: missing file reference ${path.relative(path.dirname(runner.file), target)}`)
  return target
})))
const foreign = named.find((runner) => runner.imports.length)
if (foreign) throw new Error(`${foreign.file}: imports ${foreign.imports.join(", ")}, neither in Python's standard library nor beside it`)
console.log(`Checked ${scripts.length} JavaScript files (${references.length} relative references) and ${runners.length} Python runners (${built.length} references)`)

async function exists(file, name, kind, module) {
  const target = fileURLToPath(new URL(name, pathToFileURL(file)))
  // The checkout's .nurel folder holds what this machine installed (the private runtime), never a fixture.
  if (target.startsWith(fileURLToPath(new URL("../../../.nurel/", import.meta.url)))) return target
  // A module import names a file; a URL may name a folder (a fixture tree, the checkout).
  if (!await stat(target).then((info) => info.isFile() || !module && info.isDirectory(), () => false)) throw new Error(`${file}: missing ${kind} ${name}`)
  return target
}
