import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { removeLast } from "./fixtures/remove-last.js"

const flags = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).scripts.typecheck.split(" && ")[0].split(" ").slice(1, -1)

async function fixture(t, sources) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-syntax-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, "test"))
  await mkdir(path.join(directory, "src"))
  await Promise.all([new URL("./typecheck.js", import.meta.url), new URL("./free-names.js", import.meta.url), new URL("./lint.js", import.meta.url)]
    .map((file) => copyFile(file, path.join(directory, "test", path.basename(file.pathname)))))
  await writeFile(path.join(directory, "test/free-names-allow.json"), "[]")
  await writeFile(path.join(directory, "package.json"), JSON.stringify({ type: "module" }))
  await Promise.all(Object.entries(sources).map(async ([name, content]) => {
    await mkdir(path.dirname(path.join(directory, "src", name)), { recursive: true })
    await writeFile(path.join(directory, "src", name), content)
  }))
  return { directory, run: (env = withBun) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...flags, path.join(directory, "test/typecheck.js")], { cwd: tmpdir(), env, stdio: ["ignore", "pipe", "pipe"] })
    const stdout = []
    const stderr = []
    child.stdout.on("data", (chunk) => stdout.push(chunk))
    child.stderr.on("data", (chunk) => stderr.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }))
  }) }
}

// The Bun the runtime tests use, else typecheck's own lookup (bun on PATH: a fixture has no runtime).
const withBun = { ...process.env, ...process.env.NURELCODE_TEST_OPENCODE && { NURELCODE_RUNTIME: process.env.NURELCODE_TEST_OPENCODE } }

function checkFile(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--check", file], { stdio: ["ignore", "pipe", "pipe"] })
    const stderr = []
    child.stderr.on("data", (chunk) => stderr.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => resolve({ code, stderr: Buffer.concat(stderr).toString() }))
  })
}

test("syntax discovery checks newly added nested modules independently of the caller's directory", async (t) => {
  const f = await fixture(t, {
    "first.js": "export const value = 1",
    "new/deep/second.mjs": "export const value = 2; await Promise.resolve()",
    "new/view.jsx": "export const View = () => <box><text>{1}</text></box>",
    "notes.txt": "not JavaScript",
  })
  const result = await f.run(withBun)
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /Syntax checked 3 source files/)
  assert.equal(result.stderr, "")
})

// The release gate runs only typecheck: a .jsx parse error (a duplicate const once shipped and the
// runtime silently skipped the TUI plugin) must fail it with the file, line and column.
for (const [name, source] of [
  ["duplicate binding", "export function View() {\n  const saved = 1\n  const saved = 2\n  return <box>{saved}</box>\n}"],
  ["unclosed element", "export function View() {\n  return <box><text>open</box>\n}"],
]) test(`a .jsx ${name} fails typecheck with its source position`, async (t) => {
  const f = await fixture(t, { "first.js": "export const value = 1", "nested/view.jsx": "// first line\n" + source, "nested/fine.jsx": "export const Fine = () => <box />" })
  const result = await f.run(withBun)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stderr, /nested\/view\.jsx:[34]:\d+\n/)
  assert.match(result.stderr, /SyntaxError: /)
  assert.doesNotMatch(result.stderr, /fine\.jsx/)
  assert.doesNotMatch(result.stdout, /Syntax checked/)
})

test("without any Bun, .jsx files fail typecheck instead of going unchecked", async (t) => {
  const f = await fixture(t, { "first.js": "export const value = 1", "view.jsx": "export const View = () => <box />" })
  const result = await f.run({ PATH: path.dirname(process.execPath) })
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stderr, /Cannot syntax-check 1 \.jsx source files or look for free names: no Bun found \(tried .*bun\)/)
  assert.doesNotMatch(result.stdout, /Syntax checked/)
})

// A merge once left a test calling rm(...) after its import was dropped: it parsed and linked, and
// threw only when its cleanup ran.
test("a name a src/ or test/ file uses but never declares, imports or has as a global fails typecheck, unless an exception with a reason covers it", async (t) => {
  const f = await fixture(t, { "a.js": "import { mkdtemp } from \"node:fs/promises\"\nexport const made = await mkdtemp(\"x\")\n", "view.jsx": "export const View = () => <box>{window.title}</box>" })
  await writeFile(path.join(f.directory, "test/a.test.js"), "import { made } from \"../src/a.js\"\n\nprocess.on(\"exit\", () => rm(made, { recursive: true }))\n")
  const result = await f.run()
  assert.equal(result.code, 1, result.stdout)
  assert.deepEqual(result.stderr.trim().split("\n"), [
    "src/view.jsx:1: window is used but never declared, imported or a global",
    "test/a.test.js:3: rm is used but never declared, imported or a global",
    "2 free names in 6 files (justified exceptions go in test/free-names-allow.json with a reason)",
  ])
  await writeFile(path.join(f.directory, "test/free-names-allow.json"), JSON.stringify([
    { file: "src/view.jsx", name: "window", reason: "runs in a page" }, { file: "test/a.test.js", name: "rm", reason: "" }, { file: "src/a.js", name: "gone", reason: "was used once" },
  ]))
  const excused = await f.run()
  assert.equal(excused.code, 1, excused.stdout)
  assert.match(excused.stderr, /^test\/a\.test\.js:3: rm is used/m, "an exception without a reason excuses nothing")
  assert.doesNotMatch(excused.stderr, /window/)
  assert.match(excused.stderr, /the exception for rm in test\/a\.test\.js needs a reason/)
  assert.match(excused.stderr, /the exception for gone in src\/a\.js matches nothing; remove it/)
})

test("typecheck links imports without executing top-level source", async (t) => {
  const f = await fixture(t, {})
  const marker = path.join(f.directory, "must-not-exist")
  await writeFile(path.join(f.directory, "src/side-effect.js"), `import { writeFileSync } from "node:fs"; import { value } from "./wait.js"; writeFileSync(${JSON.stringify(marker)}, "executed"); throw new Error("Never evaluate " + value)`)
  await writeFile(path.join(f.directory, "src/wait.js"), "export const value = 1; await new Promise(() => {})")
  const result = await f.run()
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /Syntax checked 2 source files, linked the imports of 2 and found no free names/)
  await assert.rejects(readFile(marker), { code: "ENOENT" })
})

// A misspelled import or a removed export parsed fine and failed only when the module loaded.
test("an import of a name a module does not export, or of a file that is not there, fails typecheck naming each", async (t) => {
  const f = await fixture(t, {
    "a.js": 'import { value, mispelled } from "./b.js"\nimport gone from "./c.js"\nimport { readFile, readFileSink } from "node:fs/promises"\nimport "./not-present.js"\nexport { value, readFile, gone, mispelled }',
    "b.js": 'export * from "./d.js"\nexport { value } from "./cycle.js"',
    "c.js": "export const named = 1",
    "d.js": 'import { b } from "./cycle.js"\nexport const deep = b',
    "cycle.js": 'import { deep } from "./d.js"\nexport const value = 1\nexport const b = 2\nexport { deep }',
    "fine.js": 'import { deep, value } from "./b.js"\nimport * as all from "./a.js"\nexport { deep, value, all }',
    "view.jsx": 'import { createSignal } from "solid-js"\nimport { deep, nothing } from "./b.js"\nexport const View = () => <box>{deep}{nothing}{createSignal}</box>',
  })
  const result = await f.run(withBun)
  assert.equal(result.code, 1, result.stdout)
  assert.deepEqual(result.stderr.trim().split("\n"), [
    "src/a.js: imports mispelled from ./b.js, which does not export it",
    "src/a.js: imports the default export from ./c.js, which does not export it",
    "src/a.js: imports readFileSink from node:fs/promises, which does not export it",
    "src/a.js: imports ./not-present.js, which does not exist",
    "src/view.jsx: imports nothing from ./b.js, which does not export it",
    "5 imports of 7 linked modules do not resolve.",
  ])
})

for (const [name, source] of [
  ["nested function", "export function check() { const = 1 }"],
  ["duplicate binding", "const value = 1; const value = 2"],
  ["undefined export", "export { missing }"],
  ["module return", "return 1"],
]) test(`invalid ${name} retains Node's syntax failure and source diagnostics`, async (t) => {
  const f = await fixture(t, { "nested/broken.js": "// first line\n" + source })
  const result = await f.run()
  assert.equal(result.code, 1)
  assert.match(result.stderr, /nested\/broken\.js:2/)
  assert.match(result.stderr, /SyntaxError/)
  assert.doesNotMatch(result.stdout, /Syntax checked/)
})

test("a CommonJS source keeps Node's CommonJS grammar and remains unevaluated", async (t) => {
  const f = await fixture(t, { "legacy.cjs": 'return; throw new Error("Never evaluate")' })
  const result = await f.run()
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /Syntax checked 1 source files/)
})

test("an empty source directory cannot produce a green syntax gate", async (t) => {
  const f = await fixture(t, {})
  const result = await f.run()
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /No JavaScript source files/)
})

test("nested CommonJS package rejects ESM-only .js syntax", async (t) => {
  const f = await fixture(t, { "legacy/package.json": '{"type":"commonjs"}', "legacy/broken.js": "export const value = 1" })
  const expected = await checkFile(path.join(f.directory, "src/legacy/broken.js"))
  assert.equal(expected.code, 1)
  const result = await f.run()
  assert.equal(result.code, expected.code, "a recursive syntax gate must preserve the nearest package grammar")
  assert.match(result.stderr, /SyntaxError/)
  assert.doesNotMatch(result.stdout, /Syntax checked/)
})

test("nearest module scope and explicit mjs override an outer CommonJS package", async (t) => {
  const f = await fixture(t, {
    "legacy/package.json": '{"type":"commonjs"}',
    "legacy/common.js": 'return; throw new Error("Never evaluate")',
    "legacy/explicit.mjs": "export const value = 1",
    "legacy/inner/package.json": '{"type":"module"}',
    "legacy/inner/module.js": "export const value = 2",
  })
  const result = await f.run()
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /Syntax checked 3 source files/)
})

test("malformed nested package metadata cannot produce a green module parse", async (t) => {
  const f = await fixture(t, { "broken/package.json": "not JSON", "broken/module.js": "export const value = 1" })
  const expected = await checkFile(path.join(f.directory, "src/broken/module.js"))
  assert.notEqual(expected.code, 0)
  const result = await f.run()
  assert.equal(result.code, expected.code)
  assert.match(result.stderr, /package|config/i)
})

test("untyped package scopes defer to the actual Node grammar", async (t) => {
  const f = await fixture(t, { "untyped/package.json": "{}", "untyped/common.js": 'return; throw new Error("Never evaluate")' })
  const expected = await checkFile(path.join(f.directory, "src/untyped/common.js"))
  const result = await f.run()
  assert.equal(result.code, expected.code, result.stderr)
})

test("node_modules boundaries defer to the actual Node grammar", async (t) => {
  const f = await fixture(t, { "node_modules/legacy/module.js": "export const value = 1" })
  const expected = await checkFile(path.join(f.directory, "src/node_modules/legacy/module.js"))
  const result = await f.run()
  assert.equal(result.code, expected.code)
})

test("symlinked source files preserve Node's actual package and realpath grammar", async (t) => {
  const f = await fixture(t, {})
  await mkdir(path.join(f.directory, "legacy"))
  await writeFile(path.join(f.directory, "legacy/package.json"), '{"type":"commonjs"}')
  await writeFile(path.join(f.directory, "legacy/original.js"), "export const value = 1")
  const file = path.join(f.directory, "src/linked.js")
  await symlink(path.join(f.directory, "legacy/original.js"), file)
  const expected = await checkFile(file)
  const result = await f.run()
  assert.equal(result.code, expected.code)
})

test("an aliased source root defers its files to the actual Node grammar", async (t) => {
  const f = await fixture(t, {})
  await rm(path.join(f.directory, "src"), { recursive: true })
  await mkdir(path.join(f.directory, "legacy"))
  await writeFile(path.join(f.directory, "legacy/package.json"), '{"type":"commonjs"}')
  await writeFile(path.join(f.directory, "legacy/module.js"), "export const value = 1")
  await symlink(path.join(f.directory, "legacy"), path.join(f.directory, "src"), "dir")
  const expected = await checkFile(path.join(f.directory, "src/module.js"))
  const result = await f.run()
  assert.equal(result.code, expected.code)
})

test("symlinked source directories are refused instead of silently omitting their files", async (t) => {
  const f = await fixture(t, { "module.js": "export const value = 1" })
  await symlink(path.join(f.directory, "src"), path.join(f.directory, "src/cycle"), "dir")
  const result = await f.run()
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /Cannot enumerate symlinked source directories/)
  assert.doesNotMatch(result.stdout, /Syntax checked/)
})
