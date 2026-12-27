import { test } from "node:test"
import assert from "node:assert/strict"
import { freeNames } from "./free-names.js"

// The free-name check of npm run typecheck (test/free-names.js), on files of its own, read by the
// runtime's Bun as typecheck reads the tree.
const executable = process.env.NURELCODE_TEST_OPENCODE

test("a call of rm left behind without its import is a free name, with the line it is on", { skip: !executable, timeout: 60000 }, async () => {
  const text = "import { mkdtemp } from \"node:fs/promises\"\n\ntest(\"x\", async (t) => {\n  const folder = await mkdtemp(\"/tmp/x-\")\n  t.after(() => rm(folder, { recursive: true }))\n})\n"
  assert.deepEqual(await freeNames(new Map([["test/a.test.js", text]]), executable), [
    { file: "test/a.test.js", name: "test", line: 3 },
    { file: "test/a.test.js", name: "rm", line: 5 },
  ])
})

test("names declared in any scope, imported, exported or global are not free; properties, keys, members and labels are not names", { skip: !executable, timeout: 60000 }, async () => {
  const module = [
    "import { rm } from \"node:fs/promises\"",
    "import path from \"node:path\"",
    "export { readFile } from \"node:fs/promises\"",
    "export {",
    "  join, basename,",
    "} from \"node:path\"",
    "const local = 1",
    "export const shared = () => helper(local)",
    "export function named({ a, b: [c] }, ...rest) { return named(a, c, rest) + shared() + Kept.make() }",
    "function helper(value = local) { try { return rm(path.join(String(value))) } catch (error) { return error.message } }",
    "class Kept { static make() { return new Kept() } field = helper(); #hidden = 2; get size() { return this.#hidden } }",
    "export { Kept }",
    "outer: for (const item of [1]) { if (item) continue outer; break outer }",
    "const object = { key: 1, method() { return 2 }, local, [local]: 3 }",
    "switch (local) { case 1: object.key ? setTimeout(() => {}, 1) : console.log(\"😀\", `${/a\"b/.test(\"c\")}`, [.../d'e/.exec(\"f\")]) }",
    "if (typeof Bun === \"undefined\" && typeof nothingHere !== \"function\") process.exit(Number(globalThis.x))",
  ].join("\n")
  const view = "import { createSignal } from \"solid-js\"\nexport function View(props) {\n  const [count] = createSignal(0)\n  return <box>{props.label}<text>{count()}</text><Inner /></box>\n}\nfunction Inner() { return <></> }\n"
  const common = "const fs = require(\"node:fs\")\nmodule.exports = { root: __dirname, fs }\n"
  assert.deepEqual(await freeNames(new Map([["src/a.js", module], ["src/ui/b.jsx", view], ["test/fixtures/c.cjs", common]]), executable), [])
})

test("a free name is found wherever a value is read: a field, a template, a default, a key, a spread, a shorthand", { skip: !executable, timeout: 60000 }, async () => {
  const text = [
    "class A { field = one() }",
    "const b = `${two}`",
    "function c(d = three) { return d }",
    "const e = { [four]: 1, ...five, six }",
    "export const g = (h) => h ? seven : eight",
    "switch (c()) { case nine: break }",
  ].join("\n")
  assert.deepEqual((await freeNames(new Map([["src/a.js", text]]), executable)).map((found) => [found.name, found.line]),
    [["one", 1], ["two", 2], ["three", 3], ["four", 4], ["five", 4], ["six", 4], ["seven", 5], ["eight", 5], ["nine", 6]])
})

test("a file Bun cannot read is reported, not passed", { skip: !executable, timeout: 60000 }, async () => {
  const [found] = await freeNames(new Map([["src/a.js", "const = 1\n"]]), executable)
  assert.equal(found.file, "src/a.js")
  assert.match(found.error, /\S/)
})
