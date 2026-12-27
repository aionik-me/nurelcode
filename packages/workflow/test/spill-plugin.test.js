import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { soloRegistry } from "./fixtures/model-visible.js"
import spillPlugin from "../src/spill-plugin.js"
import { transcript } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-spill-")))
  removeLast(t, directory)
  return directory
}

// A test log: numbered lines, so the kept ends are recognizable.
const log = (lines) => Array.from({ length: lines }, (_, index) => `line ${index + 1}: ok 1 - the hangar loads and the propeller spins`).join("\n")

test("a long command output keeps its first and last 6,000 characters, goes whole to .nurel/spill and is named in one line", async (t) => {
  const directory = await workspace(t)
  const plugin = await spillPlugin({ directory }, { workspace: directory })
  const whole = log(800)
  const output = { title: "npm test", output: whole, metadata: { exit: 1, truncated: false } }
  await plugin["tool.execute.after"]({ tool: "bash", sessionID: "ses_main", callID: "call_1", args: { command: "npm test" } }, output)
  assert.ok(whole.length > 37500 && whole.length < transcript.resultCap.bytes, `a ${whole.length}-character output the runtime keeps whole`)
  assert.ok(output.output.startsWith(whole.slice(0, 6000)) && output.output.includes(`${whole.slice(-6000)}\n\n[NurelCode kept`))
  assert.match(output.output, new RegExp(`\\[… ${whole.length - 12000} characters left out here …\\]`))
  assert.ok(output.output.endsWith(`[NurelCode kept the first and last 6000 of this result's ${whole.length} characters; the whole result is in .nurel/spill/call_1.txt: read it with offset and limit, or grep it.]`))
  assert.equal(await readFile(path.join(directory, ".nurel/spill/call_1.txt"), "utf8"), whole)
  assert.equal((await stat(path.join(directory, ".nurel/spill/call_1.txt"))).mode & 0o777, 0o600)
  assert.ok(output.output.length < 12400)
})

test("a short result, one the runtime already cut, a workflow tool's and another Instance's are left as they are; old spills go after a week", async (t) => {
  const directory = await workspace(t)
  const plugin = await spillPlugin({ directory }, { workspace: directory })
  const long = log(800)
  const cases = [
    ["bash", { output: log(10), metadata: {} }],
    ["bash", { output: long, metadata: { truncated: true, outputPath: "/data/tool-output/tool_1" } }],
    ["read", { output: long, metadata: { truncated: true } }],
    ["workflow_council_result", { output: long, metadata: {} }],
    ["write", { output: long, metadata: {} }],
  ]
  for (const [index, [tool, output]] of cases.entries()) {
    const before = output.output
    await plugin["tool.execute.after"]({ tool, sessionID: "ses_main", callID: `call_${index}`, args: {} }, output)
    assert.equal(output.output, before, `${tool} ${index} stays whole`)
  }
  await assert.rejects(readdir(path.join(directory, ".nurel/spill")), { code: "ENOENT" })
  const task = path.join(directory, ".nurel/worktrees/task-a")
  await mkdir(task, { recursive: true })
  assert.deepEqual(await spillPlugin({ directory: task }, { workspace: directory }), {}, "a coder's worktree keeps no NurelCode state")
  // Each kind the runtime's tools return is spilled the same way; a week-old spill is cleared by the next.
  const grep = { output: long, metadata: { matches: 90, truncated: false } }
  await plugin["tool.execute.after"]({ tool: "grep", sessionID: "ses_main", callID: "call_grep", args: {} }, grep)
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  await utimes(path.join(directory, ".nurel/spill/call_grep.txt"), old, old)
  await plugin["tool.execute.after"]({ tool: "glob", sessionID: "ses_main", callID: "call_glob", args: {} }, { output: long, metadata: {} })
  assert.deepEqual(await readdir(path.join(directory, ".nurel/spill")), ["call_glob.txt"])
  assert.match(grep.output, /the whole result is in \.nurel\/spill\/call_grep\.txt/)
})

test("main's launch loads the spill plugin", async (t) => {
  const directory = await workspace(t)
  const file = path.join(directory, "workflow.json")
  await writeFile(file, JSON.stringify(soloRegistry()))
  const config = buildConfig(soloRegistry(), file, directory, {})
  assert.deepEqual(config.plugin.filter(([url]) => url.endsWith("/spill-plugin.js")).map(([, options]) => options), [{ workspace: directory }])
})
