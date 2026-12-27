import { execFile, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { isBuiltin } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { SourceTextModule, SyntheticModule } from "node:vm"
import { freeNames } from "./free-names.js"

const root = fileURLToPath(new URL("../src/", import.meta.url))

// Runs inside Bun: reads each file, parses it as JSX and prints one JSON line of every error with
// its position, or of the file as JavaScript (JSX made calls, imports and exports as they were) for
// the link check. A file that cannot be read reports that instead.
const BUN_SCAN = `
const transpiler = new Bun.Transpiler({ loader: "jsx" })
const reports = await Promise.all(JSON.parse(process.env.NURELCODE_JSX_FILES).map(async (file) => {
  try {
    const text = await Bun.file(file).text()
    transpiler.scan(text)
    return { file, errors: [], code: transpiler.transformSync(text) }
  } catch (error) {
    return { file, errors: (error.errors ?? [error]).map((each) => ({ message: each.message ?? String(each), position: each.position ?? null })) }
  }
}))
console.log(JSON.stringify(reports))
`

const entries = await readdir(root, { recursive: true, withFileTypes: true })
const links = new Set(entries.filter((entry) => entry.isSymbolicLink()).map((entry) => path.join(entry.parentPath, entry.name)))
const directories = (await Promise.all([...links].map((file) => stat(file).then((info) => info.isDirectory() ? file : undefined, () => undefined)))).filter(Boolean)
if (directories.length) throw new Error(`Cannot enumerate symlinked source directories for syntax checking: ${directories.join(", ")}`)
const aliased = await realpath(root).then((directory) => directory !== path.resolve(root), () => true)
const scopes = new Map()
// Each built-in module's export names, read once.
const builtins = new Map()
const sources = entries
  .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && /\.(?:[cm]?js|jsx)$/.test(entry.name))
  .map((entry) => path.join(entry.parentPath, entry.name)).sort()
if (!sources.length) throw new Error(`No JavaScript source files found in ${root}`)
const files = sources.filter((file) => !file.endsWith(".jsx"))
// Node cannot parse JSX; Bun checks the .jsx files alongside Node's checks of the rest.
const views = checkViews(sources.filter((file) => file.endsWith(".jsx")))

// Fast-parse only explicit ES modules, which the link check below then links. Node owns every
// other package/symlink format; nothing is ever evaluated.
const checked = await Promise.all(files.map(async (file) => {
  if (aliased || links.has(file) || file.endsWith(".cjs") || file.endsWith(".js") && !await isModuleScope(path.dirname(file))) return { file, ok: checkWithNode(file) }
  const text = await readFile(file, "utf8")
  try {
    new SourceTextModule(text, { identifier: file })
    return { file, ok: true, text }
  } catch {
    // The fast parser omits source locations. Keep node --check's filename,
    // line and caret diagnostics, and its authoritative failure status.
    return { file, ok: checkWithNode(file) }
  }
}))
const transpiled = await views
if (!checked.every((each) => each.ok) || !transpiled) process.exit(1)
const modules = new Map([...checked.filter((each) => each.text !== undefined).map((each) => [each.file, each.text]), ...transpiled.code])
const problems = await linkProblems(modules)
problems.forEach((problem) => console.error(problem))
if (problems.length) console.error(`${problems.length} import${problems.length === 1 ? "" : "s"} of ${modules.size} linked modules do not resolve.`)
const free = await freeProblems(transpiled.bun)
process.exitCode = problems.length || free ? 1 : 0
if (!process.exitCode) console.log(`Syntax checked ${sources.length} source files, linked the imports of ${modules.size} and found no free names`)

// Free names (test/free-names.js) in the src/ and test/ files, as the Bun that read the views scopes
// them, less the exceptions test/free-names-allow.json justifies; prints each and returns their count.
// An exception that no longer matches anything counts too, so the list never outlives its code.
async function freeProblems(bun) {
  const files = (await Promise.all(["src", "test"].map((folder) => readdir(path.join(root, "..", folder), { recursive: true, withFileTypes: true })))).flat()
    .filter((entry) => entry.isFile() && /\.(?:[cm]?js|jsx)$/.test(entry.name) && !entry.parentPath.includes("node_modules"))
    .map((entry) => path.relative(path.join(root, ".."), path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
  const found = await freeNames(new Map(await Promise.all(files.map(async (file) => [file, await readFile(path.join(root, "..", file), "utf8")]))), bun)
  const allow = JSON.parse(await readFile(new URL("./free-names-allow.json", import.meta.url), "utf8"))
  const covers = (entry, each) => entry.reason?.trim() && entry.file === each.file && entry.name === each.name
  const left = found.filter((each) => !allow.some((entry) => covers(entry, each)))
  const unused = allow.filter((entry) => !entry.reason?.trim() || !found.some((each) => covers(entry, each)))
  left.forEach((each) => console.error(each.error ? `${each.file}: cannot look for free names: ${each.error}` : `${each.file}:${each.line}: ${each.name} is used but never declared, imported or a global`))
  unused.forEach((entry) => console.error(`test/free-names-allow.json: the exception for ${entry.name} in ${entry.file} ${entry.reason?.trim() ? "matches nothing; remove it" : "needs a reason"}`))
  if (left.length) console.error(`${left.length} free name${left.length === 1 ? "" : "s"} in ${files.length} files (justified exceptions go in test/free-names-allow.json with a reason)`)
  return left.length + unused.length
}

// Links the static imports and exports of `modules` (file -> its JavaScript) as Node links them,
// evaluating none, and says what does not resolve: a name a module imports that its dependency does
// not export, or a file that is not there. Each module is linked alone, against stand-ins exporting
// what its dependencies export (V8 names one missing import at a time: it is noted and given to the
// stand-in, until the module links). Export lists come from modules linked earlier, dependencies
// first, and are settled over passes for cycles and `export *`. Packages (solid-js, @opentui/solid:
// the runtime's) are not checked; built-in modules are, against their real exports.
async function linkProblems(modules) {
  const specifiers = new Map([...modules].map(([file, text]) => [file, new SourceTextModule(text, { identifier: file }).dependencySpecifiers]))
  const order = dependenciesFirst([...modules.keys()], (file) => specifiers.get(file).map((specifier) => resolved(specifier, file, modules)).filter((target) => target.kind === "module").map((target) => target.file))
  const results = await settle(modules, order, new Map(), 0)
  return [...results].flatMap(([file, result]) => {
    const label = path.relative(path.dirname(root), file)
    if (result.error) return [`${label}: ${result.error.message}`]
    return specifiers.get(file).flatMap((specifier) => {
      const target = resolved(specifier, file, modules)
      if (target.kind === "absent") return [`${label}: imports ${specifier}, which does not exist`]
      const names = [...result.missing.get(specifier) ?? []]
      const exported = target.kind === "module" ? results.get(target.file).exports : target.kind === "builtin" ? builtins.get(specifier) : names
      return names.filter((name) => !exported.includes(name)).map((name) => `${label}: imports ${name === "default" ? "the default export" : name} from ${specifier}, which does not export it`)
    })
  })
}

// Links every module in `order` until no export list changes (a few passes at most).
async function settle(modules, order, results, pass) {
  const before = JSON.stringify([...results].map(([file, result]) => [file, result.exports]))
  for (const file of order) results.set(file, await linkAlone(file, modules, results, new Map()))
  if (pass >= 5 || JSON.stringify([...results].map(([file, result]) => [file, result.exports])) === before) return results
  return settle(modules, order, results, pass + 1)
}

// `file` linked against stand-ins: { exports, missing (specifier -> names its stand-in lacked), error }.
async function linkAlone(file, modules, results, missing) {
  const module = new SourceTextModule(modules.get(file), { identifier: file })
  const error = await module.link(async (specifier) => {
    const target = resolved(specifier, file, modules)
    if (target.kind === "builtin" && !builtins.has(specifier)) builtins.set(specifier, Object.keys(await import(specifier)))
    const known = target.kind === "module" ? results.get(target.file)?.exports ?? [] : target.kind === "builtin" ? builtins.get(specifier) : []
    return new SyntheticModule([...new Set([...known, ...missing.get(specifier) ?? []])], () => {}, { identifier: specifier })
  }).then(() => undefined, (error) => error)
  const lacking = error?.message.match(/^The requested module '(.+)' does not provide an export named '(.+)'$/)
  if (lacking) return linkAlone(file, modules, results, new Map([...missing, [lacking[1], new Set([...missing.get(lacking[1]) ?? [], lacking[2]])]]))
  return { exports: error ? [] : Reflect.ownKeys(module.namespace).filter((key) => typeof key === "string").sort(), missing, error }
}

// What `specifier` names from `file`: { kind: "builtin" }, { kind: "module", file } (a linked
// module), { kind: "absent" }, or "other" (a package, or a file Node loads in another format).
function resolved(specifier, file, modules) {
  if (isBuiltin(specifier)) return { kind: "builtin" }
  if (!/^\.{0,2}\//.test(specifier)) return { kind: "other" }
  const target = fileURLToPath(new URL(specifier, pathToFileURL(file)))
  return modules.has(target) ? { kind: "module", file: target } : { kind: existsSync(target) ? "other" : "absent" }
}

// `files` with each one's dependencies (`edges`) before it where no cycle runs through them.
function dependenciesFirst(files, edges) {
  const order = new Set()
  const visit = (file, path) => {
    if (order.has(file) || path.has(file)) return
    edges(file).forEach((next) => visit(next, new Set([...path, file])))
    order.add(file)
  }
  files.forEach((file) => visit(file, new Set()))
  return [...order]
}

// Parse every .jsx file once with Bun's transpiler (scan parses without bundling or resolving
// imports), resolving to { code: each one's JavaScript, bun: the Bun that read them (the free-name
// check's too) }, or undefined when one does not parse. The Bun is the runtime's own (BUN_BE_BUN=1), the parser that loads the TUI plugin:
// NURELCODE_RUNTIME, this checkout's private runtime, the main checkout's for a worktree; then
// bun on PATH. Without any Bun the check fails: a .jsx file, or a free name, is never silently left unchecked.
async function checkViews(views) {
  const candidates = [process.env.NURELCODE_RUNTIME, runtimeIn(path.join(root, "../../..")), await mainCheckout().then(runtimeIn), "bun"].filter(Boolean)
  const result = await firstBun(candidates, views)
  if (!result) {
    console.error(`Cannot syntax-check ${views.length} .jsx source files or look for free names: no Bun found (tried ${candidates.join(", ")}). Run ./setup.sh to install the private runtime, or install Bun.`)
    return undefined
  }
  const reports = JSON.parse(result.stdout.trim().split("\n").at(-1) || "null")
  if (!Array.isArray(reports)) {
    console.error(`${result.bun} did not run as Bun to syntax-check .jsx source files: ${result.error?.message ?? ""}\n${result.stderr}`)
    return undefined
  }
  reports.flatMap((report) => report.errors.map((error) => [report.file, error])).forEach(([file, error]) => console.error(diagnostic(file, error)))
  return reports.every((report) => !report.errors.length) ? { code: new Map(reports.map((report) => [report.file, report.code])), bun: result.bun } : undefined
}

// Runs the scan with the first candidate that exists; undefined when none does.
function firstBun(candidates, views) {
  if (!candidates.length) return Promise.resolve(undefined)
  return new Promise((resolve) => execFile(candidates[0], ["-e", BUN_SCAN], { env: { ...process.env, BUN_BE_BUN: "1", NURELCODE_JSX_FILES: JSON.stringify(views) }, timeout: 60000, maxBuffer: 64 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ bun: candidates[0], error, stdout: stdout ?? "", stderr: stderr ?? "" })))
    .then((result) => ["ENOENT", "EACCES"].includes(result.error?.code) ? firstBun(candidates.slice(1), views) : result)
}

// node --check's layout: file:line:column, the line, a caret under the error, then the message.
function diagnostic(file, error) {
  const at = error.position
  if (!at) return `${file}\n\nSyntaxError: ${error.message}\n`
  return `${file}:${at.line}:${at.column}\n${at.lineText}\n${" ".repeat(Math.max(at.column - 1, 0))}${"^".repeat(Math.max(at.length, 1))}\n\nSyntaxError: ${error.message}\n`
}

function runtimeIn(checkout) {
  return checkout && path.join(checkout, ".nurel", "runtime", "node_modules", ".bin", "opencode")
}

// The main checkout of a worktree, whose private runtime a worktree without its own can use.
function mainCheckout() {
  return new Promise((resolve) => execFile("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root },
    (error, stdout) => resolve(error ? undefined : path.dirname(stdout.trim()))))
}

// Cache the nearest package, including absent manifests, across sibling files.
// Untyped/malformed/unreadable scopes go to Node rather than guessing its grammar.
function isModuleScope(directory) {
  if (scopes.has(directory)) return scopes.get(directory)
  const parent = path.dirname(directory)
  const result = parent === directory || path.basename(directory) === "node_modules" ? Promise.resolve(false)
    : readFile(path.join(directory, "package.json"), "utf8").then((text) => {
      const config = JSON.parse(text)
      return config !== null && Object.hasOwn(config, "type") && config.type === "module"
    }).catch((error) => error.code === "ENOENT" ? isModuleScope(parent) : false)
  scopes.set(directory, result)
  return result
}

function checkWithNode(file) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" })
  if (result.error) console.error(`${file}: ${result.error.message}`)
  return result.status === 0
}
