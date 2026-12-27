import { test } from "node:test"
import assert from "node:assert/strict"
import { codeOnly, deadExports, endedStates, execLimits, floatingPromises, lint, regexpEscapes, spawnErrors, syncSpawns, thenParse, unexcused, wordCounts } from "./lint.js"

// Each rule of test/lint.js (npm run typecheck runs it) on a few lines of its own: what it refuses,
// and the shapes it leaves alone.
const lines = (problems, text) => problems.map((problem) => text.slice(0, problem.at).split("\n").length)

test("code is read without its comments, strings, templates and regular expressions, their places kept", () => {
  const text = "const a = \"x(\" // y(\nconst b = `t${f(1)}u(` + /z\\(/g.source\n/* c( */ d()"
  const masked = codeOnly(text)
  assert.equal(masked.length, text.length)
  assert.deepEqual(masked.split("\n").map((line) => line.replace(/\s+/g, " ").trim()), ["const a = \" \"", "const b = ` ${f(1)} ` + / /g.source", "d()"])
})

test("code is read in its places after an emoji, and a regular expression is read after a template's ${ and a spread", () => {
  const text = "const a = \"😀\"; b(\"c\")\nconst d = `${/e\"f/.test(g)}`\nconst h = [.../i'j/.exec(k)]"
  const masked = codeOnly(text)
  assert.equal(masked.indexOf("b("), text.indexOf("b("), "a character outside the basic plane does not move what follows")
  assert.deepEqual(masked.split("\n").map((line) => line.replace(/\s+/g, " ").trim()), ["const a = \" \"; b(\" \")", "const d = `${/ /.test(g)}`", "const h = [.../ /.exec(k)]"])
})

test("spawn-error: a child with no error listener in its function", () => {
  const head = "import { spawn } from \"node:child_process\"\n"
  const bad = `${head}function a() {\n  const child = spawn("x", [])\n  child.unref()\n}\nfunction b() {\n  spawn("y", []).unref()\n}\n`
  assert.deepEqual(lines(spawnErrors(bad), bad), [3, 7])
  const good = `${head}async function a() {\n  const child = spawn("x", [])\n  if (1) {\n    child.once("error", () => {})\n  }\n  await once(child, "exit")\n}\nconst b = () => spawn("y").on("error", () => {})\n`
  assert.deepEqual(spawnErrors(good), [])
  assert.deepEqual(spawnErrors("const spawn = (a) => a\nspawn(1)\n"), [], "a function of the file's own by that name")
})

test("exec-limits: an execFile without both a timeout and an output limit", () => {
  const text = "import { execFile } from \"node:child_process\"\nexecFile(\"a\", [], { timeout: 5 }, done)\nexecFile(\"b\", [], { timeout: 5, maxBuffer: 9 }, done)\n"
  assert.deepEqual(lines(execLimits(text), text), [2])
})

test("plugin-sync-spawn: a synchronous spawn in a plugin module or what it imports", () => {
  const sources = new Map([
    ["src/x-plugin.js", "import { helper } from \"./helper.js\"\nexport default function plugin() {}\n"],
    ["src/helper.js", "import { spawnSync } from \"node:child_process\"\nexport const helper = () => spawnSync(\"git\", [\"--version\"], { timeout: 1 })\n"],
    ["src/cli-only.js", "import { execFileSync } from \"node:child_process\"\nexport const tool = () => execFileSync(\"ls\")\n"],
    ["test/uses.test.js", "helper(); tool()\n"],
  ])
  assert.deepEqual(lint(sources).filter((problem) => problem.rule === "plugin-sync-spawn").map((problem) => `${problem.file}:${problem.line}`), ["src/helper.js:2"])
  assert.deepEqual(syncSpawns("const spawnSync = () => 1\nspawnSync()\n"), [], "not node's")
})

test("then-parse: a parse in then's first handler with a second handler beside it", () => {
  const text = "a.then(JSON.parse, () => undefined)\nb.then((t) => JSON.parse(t).x, () => 0)\nc.then(JSON.parse).catch(() => 1)\nd.then((t) => JSON.parse(t), (e) => 2).catch(() => 3)\ne.then(f, () => 4)\n"
  assert.deepEqual(lines(thenParse(text), text), [1, 2])
})

test("regexp-escape: a RegExp template interpolating anything but a constant or escaped text", () => {
  const text = [
    "new RegExp(`^${name}$`)", "new RegExp(`^${escapeRegExp(name)}$`)", "new RegExp(`${KEY}|${RUNTIME.binary}`)",
    "new RegExp(`(?:${words.map(escapeRegExp).join(\"|\")})`)", "new RegExp(\"^\" + SHOT + \"$\")", "new RegExp(\"^\" + shot + \"$\")",
    "new RegExp(String.raw`${KEY}\\d`)", "new RegExp(String.raw`${key}\\d`)", "new RegExp(PATTERN.source, \"g\")",
  ].join("\n")
  assert.deepEqual(lines(regexpEscapes(text), text), [1, 6, 8])
})

test("floating-promise: an async call nobody awaits, returns or catches", () => {
  const text = [
    "async function load() {}",
    "load()",
    "void load()",
    "await load()",
    "const x = load()",
    "load().catch(() => {})",
    "load().then(a, b)",
    "setTimeout(() => { void load() }, 5)",
    "setInterval(load, 5)",
    "Promise.all([", "  load(),", "])",
    "p.then((value) => load(value))",
  ].join("\n")
  assert.deepEqual(lines(floatingPromises(text), text), [2, 3, 8, 9])
  assert.deepEqual(lines(floatingPromises("import { far } from \"./far.js\"\nfar()\n", new Set(["far"])), "import { far } from \"./far.js\"\nfar()\n"), [2], "an async function another module exports")
})

test("ended-states: a literal list of the five ended task states", () => {
  const text = [
    "const A = new Set([\"merged\", \"cancelled\", \"timed-out\", \"rejected\", \"failed\"])",
    "if ([\"failed\", \"merged\", \"rejected\", \"cancelled\", \"timed-out\"].includes(s)) {}",
    "const B = new Set([\"queued\", \"merged\", \"cancelled\", \"timed-out\", \"rejected\", \"failed\"])",
    "const C = [\"running\", \"waiting-review\", \"testing\", \"merged\", \"tests-failed\", \"cancelled\", \"timed-out\", \"rejected\", \"failed\"]",
    "const D = [\"cancelled\", \"timed-out\", \"rejected\", \"failed\"]",
  ].join("\n")
  assert.deepEqual(lines(endedStates(text), text), [1, 2, 3])
})

test("dead-export: an export used nowhere, not even in its own module or a test", () => {
  const sources = new Map([["src/a.js", "export const USED = 1\nexport const SELF = 2\nexport function lonely() {}\nconsole.log(SELF)\n"], ["test/a.test.js", "USED\n"]])
  const text = sources.get("src/a.js")
  assert.deepEqual(lines(deadExports(text, wordCounts(sources)), text), [3])
})

test("an exception covers the problems its rule, file and text name, and one that covers nothing is reported", () => {
  const problems = [{ rule: "then-parse", file: "src/a.js", line: 3, text: "x.then(JSON.parse, () => 1)" }, { rule: "then-parse", file: "src/b.js", line: 1, text: "y.then(JSON.parse, () => 1)" }]
  const allow = [{ rule: "then-parse", file: "src/a.js", text: "x.then(JSON.parse", reason: "deliberate" }, { rule: "then-parse", file: "src/c.js", text: "z", reason: "gone" },
    { rule: "then-parse", file: "src/b.js", text: "y.then", reason: " " }]
  const result = unexcused(problems, allow)
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.unused.map((entry) => entry.file), ["src/c.js"])
  assert.deepEqual(result.missing.map((entry) => entry.file), ["src/b.js"], "an exception needs its reason")
})
