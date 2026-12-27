import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, chmod, stat } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import taskPlugin from "../src/task-plugin.js"
import { benchmarkMetrics, benchmarkAgent } from "../src/benchmark.js"
import { saveRegistry } from "../src/registry.js"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

test("task guard exposes a child's timeout instead of treating empty output as success", async () => {
  const calls = []
  const plugin = await taskPlugin({ directory: "/project", client: { session: { messages: async (options) => {
    calls.push(options)
    return { data: [{ info: { role: "assistant", error: { name: "UnknownError", data: { message: "The operation timed out." } } }, parts: [{ type: "reasoning", text: "Still thinking" }] }] }
  } } } })
  const after = plugin["tool.execute.after"]
  await after({ tool: "read" }, { output: "" })
  await after({ tool: "task" }, { metadata: { background: true }, output: "<task_result></task_result>" })
  await after({ tool: "task" }, { output: "<task_result>Actual findings</task_result>" })
  assert.equal(calls.length, 0)
  await assert.rejects(after({ tool: "task" }, { metadata: { sessionId: "child" }, output: "task_id: child\n<task_result>\n\n</task_result>" }), /Subagent failed.*child.*timed out.*Do not automatically repeat/)
  assert.deepEqual(calls[0], { path: { id: "child" }, query: { directory: "/project", limit: 1 } })
})

test("unavailable child metadata and truly empty replies remain explicit failures", async () => {
  const plugin = await taskPlugin({ client: { session: { messages: async () => { throw new Error("offline") } } } })
  await assert.rejects(plugin["tool.execute.after"]({ tool: "task" }, { metadata: { sessionId: "child" }, output: "<task_result></task_result>" }), /No final answer was produced/)
  await assert.rejects(plugin["tool.execute.after"]({ tool: "task" }, { output: "<task_result></task_result>" }), /returned no final answer/)
})

test("benchmark does not confuse tool narration or a timeout with a completed review", () => {
  const events = [
    { type: "text", part: { messageID: "first", text: "I will read the files now." } },
    { type: "tool_use", part: { tool: "read" } },
    { type: "step_finish", part: { messageID: "first", reason: "tool-calls", tokens: { input: 100, output: 30, cache: { read: 500 } } } },
    { type: "error", error: { name: "UnknownError", data: { message: "The operation timed out." } } },
  ]
  const failed = benchmarkMetrics(events, 180000)
  assert.equal(failed.success, false)
  assert.equal(failed.error, "The operation timed out.")
  assert.equal(failed.text, "")
  assert.equal(failed.toolCalls, 1)
  assert.equal(failed.cachedInputTokens, 500)
  const completed = benchmarkMetrics([...events.slice(0, -1),
    { type: "text", part: { messageID: "final", text: "SQL injection in auth.js:2. Missing ownership check in auth.js:6. Path traversal in files.js:4." } },
    { type: "step_finish", part: { messageID: "final", reason: "stop", tokens: { input: 10, output: 40 } } },
  ], 2000)
  assert.equal(completed.success, true)
  assert.deepEqual(completed.seededChecks, { sqlInjection: true, ownership: true, traversal: true })
  assert.equal(completed.endToEndOutputTokensPerSecond, 35)
  assert.equal(benchmarkMetrics([{ type: "step_finish", part: { reason: "stop" } }], 10).success, false)
})

test("benchmark connectivity failure saves a private report and fails before starting a runtime", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-"))
  removeLast(t, directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.baseURL = "http://benchmark.invalid:11434/v1"
  registry.providers.ollama.models.review = { id: "test-review", tools: true }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, registry)
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
  const child = spawn(process.execPath, [cli, "benchmark", "code-review", "--registry", filename, "--opencode", "/nonexistent/runtime"], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  const [code] = await once(child, "close")
  assert.equal(code, 1)
  const report = JSON.parse(Buffer.concat(output).toString())
  assert.match(report.error, /Cannot reach/)
  assert.equal(report.results.length, 0)
  assert.equal(JSON.parse(await readFile(path.join(report.directory, "report.json"), "utf8")).error, report.error)
})

test("benchmark runs the seeded cases and a clean control in isolated, plugin-seeded native runtimes with discovered context", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-success-"))
  removeLast(t, directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.models.review = { id: "review", tools: true, outputMode: "server" }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  const before = JSON.stringify(registry)
  const executable = path.join(directory, "runtime")
  await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
if (process.argv[2] === "--version") { console.log("${RUNTIME.version}"); process.exit(0) }
const c = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
if (c.model !== "ollama/review" || c.agent["code-review"].permission["*"] !== "deny" || c.provider.ollama.models.review.limit.context !== 131072 || c.agent.title.disable !== true || !process.env.XDG_DATA_HOME.startsWith(process.cwd()) || process.env.DO_NOT_TRACK !== "1") process.exit(2);
// The isolated config folder already holds the plugin API, so OpenCode installs nothing from npm.
const seeded = path.join(process.env.XDG_CONFIG_HOME, "opencode");
const lock = JSON.parse(fs.readFileSync(path.join(seeded, "package-lock.json"), "utf8"));
const plugin = JSON.parse(fs.readFileSync(path.join(seeded, "node_modules/@opencode-ai/plugin/package.json"), "utf8"));
if (plugin.name !== "benchmark-fixture-plugin" || lock.packages[""].dependencies["@opencode-ai/plugin"] !== "${RUNTIME.version}") process.exit(3);
const clean = process.argv.at(-1).includes("password_hash");
// Files on disk must match the code in the prompt, or a careful reviewer reports the mismatch.
if (clean !== fs.readFileSync("auth.js", "utf8").includes("password_hash")) process.exit(4);
console.log(JSON.stringify({type:"text", part:{messageID:"final",text: clean ? "Unverified: symlinks.\\nVerdict: NO FINDINGS" : "SQL injection; missing ownership; path traversal\\nVerdict: FINDINGS"}}));
console.log(JSON.stringify({type:"step_finish", part:{messageID:"final",reason:"stop",tokens:{input:123,output:12}}}));
`)
  const modules = path.join(directory, "installed", "node_modules")
  await mkdir(path.join(modules, "@opencode-ai/plugin"), { recursive: true })
  // A recognizable stand-in for the installed plugin API at the tested version.
  await writeFile(path.join(modules, "@opencode-ai/plugin/package.json"), JSON.stringify({ name: "benchmark-fixture-plugin", version: RUNTIME.version }))
  await chmod(executable, 0o755)
  const calls = []
  const transport = async (url) => {
    calls.push(new URL(url).pathname)
    return Response.json(new URL(url).pathname === "/api/tags" ? { models: [{ name: "review" }] } : { models: [{ name: "review", context_length: 131072 }] })
  }
  const report = await benchmarkAgent(registry, path.join(directory, "workflow.json"), "code-review", { opencode: executable, pluginCandidates: [path.join(directory, "missing"), modules] }, transport)
  removeLast(t, report.workspace)
  assert.deepEqual(calls, ["/api/tags", "/api/ps"])
  assert.equal(report.results.length, 4)
  assert.deepEqual(report.results.map((result) => result.case), ["inline", "tools", "long", "clean"])
  const seeded = report.results.filter((result) => result.case !== "clean")
  assert.ok(seeded.every((result) => result.success && Object.values(result.seededChecks).every(Boolean) && result.control === undefined), JSON.stringify(report.results))
  // The clean control measures false alarms: the fixed code should get "No findings".
  const control = report.results.find((result) => result.case === "clean")
  assert.equal(control.success, true)
  assert.deepEqual(control.control, { expected: "Verdict: NO FINDINGS", verdict: "no findings", clean: true })
  assert.match(report.pluginSeed, /^seeded from /)
  assert.equal(control.seededChecks, undefined)
  assert.equal(JSON.stringify(registry), before)
  assert.equal((await stat(path.join(report.directory, "report.json"))).mode & 0o777, 0o600)
  assert.match(await readFile(path.join(report.directory, "long-1/events.jsonl"), "utf8"), /step_finish/)
})

test("a benchmark run past its time limit is stopped with every process it started", { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-timeout-"))
  const helpers = path.join(directory, "helpers")
  await mkdir(helpers)
  // Whatever the test leaves running (the runtime's helpers, when they outlive it) is stopped at its end.
  t.after(async () => {
    for (const name of await readdir(helpers)) { try { process.kill(Number(name), "SIGKILL") } catch {} }
    await rm(directory, { recursive: true, force: true })
  })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.models.review = { id: "review", tools: true, outputMode: "server" }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  // A runtime that starts a helper (as it starts language servers and tools), then never finishes.
  const executable = path.join(directory, "runtime")
  await writeFile(executable, `#!/usr/bin/env node
const { spawn } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
if (process.argv[2] === "--version") { console.log("${RUNTIME.version}"); process.exit(0) }
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(path.join(${JSON.stringify(helpers)}, String(helper.pid)), "");
setInterval(() => {}, 1000);
`)
  await chmod(executable, 0o755)
  const transport = async (url) => Response.json(new URL(url).pathname === "/api/tags" ? { models: [{ name: "review" }] } : { models: [{ name: "review", context_length: 131072 }] })
  const report = await benchmarkAgent(registry, path.join(directory, "workflow.json"), "code-review", { opencode: executable, "timeout-seconds": 1, pluginCandidates: [path.join(directory, "missing")] }, transport)
  t.after(() => rm(report.workspace ?? directory, { recursive: true, force: true }))
  const started = await readdir(helpers)
  assert.equal(started.length, report.results.length)
  // A killed process may take a moment to be gone.
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let wait = 0; wait < 50 && started.some((name) => alive(Number(name))); wait++) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(started.filter((name) => alive(Number(name))), [], "no helper outlives its timed-out runtime")
})

test("Ctrl+C stops the benchmark's runtime with every process it started and runs no more cases; its sessions are removed unless kept", { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-interrupt-"))
  const helpers = path.join(directory, "helpers")
  await mkdir(helpers)
  t.after(async () => {
    for (const name of await readdir(helpers)) { try { process.kill(Number(name), "SIGKILL") } catch {} }
    await rm(directory, { recursive: true, force: true })
  })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.models.review = { id: "review", tools: true, outputMode: "server" }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  // A runtime that writes its session database, starts a helper, then never finishes.
  const executable = path.join(directory, "runtime")
  await writeFile(executable, `#!/usr/bin/env node
const { spawn } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
if (process.argv[2] === "--version") { console.log("${RUNTIME.version}"); process.exit(0) }
fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.XDG_DATA_HOME, "opencode.db"), process.argv.at(-1));
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(path.join(${JSON.stringify(helpers)}, String(helper.pid)), "");
setInterval(() => {}, 1000);
`)
  await chmod(executable, 0o755)
  const transport = async (url) => Response.json(new URL(url).pathname === "/api/tags" ? { models: [{ name: "review" }] } : { models: [{ name: "review", context_length: 131072 }] })
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  const benchmark = async (options) => {
    const before = (await readdir(helpers)).length
    const started = benchmarkAgent(registry, path.join(directory, "workflow.json"), "code-review", { opencode: executable, "timeout-seconds": 60, pluginCandidates: [path.join(directory, "missing")], ...options }, transport)
    // Once the first case's runtime runs, the user presses Ctrl+C.
    for (let wait = 0; wait < 200 && (await readdir(helpers)).length === before; wait++) await new Promise((resolve) => setTimeout(resolve, 50))
    process.emit("SIGINT", "SIGINT")
    return started
  }
  const startedAt = Date.now()
  const report = await benchmark({})
  t.after(() => rm(report.workspace, { recursive: true, force: true }))
  assert.ok(Date.now() - startedAt < 30000, "the case ended at once, not at its time limit")
  assert.deepEqual(report.results.map((result) => result.case), ["inline"], "no more cases ran")
  assert.match(report.error, /^Stopped by SIGINT/)
  assert.equal(process.listenerCount("SIGINT"), 0, "its handler is gone")
  const started = await readdir(helpers)
  for (let wait = 0; wait < 50 && started.some((name) => alive(Number(name))); wait++) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(started.filter((name) => alive(Number(name))), [], "no helper outlives its runtime")
  await assert.rejects(stat(report.workspace), { code: "ENOENT" }, "the session database with every prompt is gone")
  assert.match(report.sessions, /^removed/)
  const kept = await benchmark({ keep: true })
  t.after(() => rm(kept.workspace, { recursive: true, force: true }))
  assert.match(await readFile(path.join(kept.workspace, "inline-1", ".runtime-data", "opencode.db"), "utf8"), /Review the supplied code/)
})

test("benchmark preloads an unloaded Ollama model before discovering context, without overriding server defaults", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-load-"))
  removeLast(t, directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.models.review = { id: "review", tools: true, outputMode: "server" }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  const before = JSON.stringify(registry)
  const executable = path.join(directory, "runtime")
  await writeFile(executable, `#!/usr/bin/env node
const c = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
if (c.provider.ollama.models.review.limit.context !== 65536) process.exit(2);
console.log(JSON.stringify({type:"text",part:{messageID:"final",text:"SQL injection; ownership; path traversal"}}));
console.log(JSON.stringify({type:"step_finish",part:{messageID:"final",reason:"stop",tokens:{input:10,output:20}}}));
`)
  await chmod(executable, 0o755)
  const calls = []
  const runner = { loaded: false }
  const transport = async (url, options) => {
    const route = new URL(url).pathname
    calls.push({ route, body: options.body && JSON.parse(options.body) })
    if (route === "/api/tags") return Response.json({ models: [{ name: "review" }] })
    if (route === "/api/chat") {
      runner.loaded = true
      return Response.json({ model: "review", done: true, done_reason: "load" })
    }
    return Response.json({ models: runner.loaded ? [{ name: "review", context_length: 65536 }] : [] })
  }
  const report = await benchmarkAgent(registry, path.join(directory, "workflow.json"), "code-review", { opencode: executable }, transport)
  removeLast(t, report.workspace)
  assert.equal(report.error, undefined)
  assert.deepEqual(calls.map((call) => call.route), ["/api/tags", "/api/ps", "/api/chat", "/api/ps"])
  assert.deepEqual(calls[2].body, { model: "review", messages: [], stream: false, keep_alive: "960s" })
  assert.equal(report.context[0].context, 65536)
  assert.equal(report.context[0].source, "Ollama /api/ps")
  assert.equal(report.context[0].error, undefined)
  assert.match(report.warmup.source, /empty messages/)
  assert.ok(report.results.every((result) => result.success))
  assert.equal(JSON.stringify(registry), before)
})

test("preload failures and missing runtime context are reported without launching a benchmark", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-load-failure-"))
  removeLast(t, directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.models.review = { id: "review", tools: true }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  for (const loadFails of [true, false]) {
    const transport = async (url) => {
      const route = new URL(url).pathname
      if (route === "/api/tags") return Response.json({ models: [{ name: "review" }] })
      if (route === "/api/chat") return Response.json(loadFails ? { error: "Not enough memory" } : { done: true })
      return Response.json({ models: [{ name: "review" }] })
    }
    const report = await benchmarkAgent(registry, path.join(directory, "workflow.json"), "code-review", { opencode: "/nonexistent/runtime" }, transport)
    assert.match(report.error, loadFails ? /Cannot preload.*Not enough memory/ : /Cannot verify context after loading/)
    assert.equal(report.results.length, 0)
    assert.equal(report.workspace, undefined)
    assert.equal(JSON.parse(await readFile(path.join(report.directory, "report.json"), "utf8")).error, report.error)
  }
})

test("the clean control is scored only by the final verdict line; anything else is unscored", () => {
  const answer = (text) => benchmarkMetrics([
    { type: "text", part: { messageID: "final", text } },
    { type: "step_finish", part: { messageID: "final", reason: "stop", tokens: { input: 10, output: 40 } } },
  ], 1000, true).control
  assert.deepEqual(answer("Reviewed both files.\nUnverified: symlinks under /srv/uploads.\nVerdict: NO FINDINGS"), { expected: "Verdict: NO FINDINGS", verdict: "no findings", clean: true })
  assert.deepEqual(answer("Path traversal in files.js:5.\nVerdict: FINDINGS"), { expected: "Verdict: NO FINDINGS", verdict: "findings", clean: false })
  // A phrase elsewhere in the answer, a mixed answer or a missing verdict cannot be scored.
  for (const text of ["No findings on auth.js. Critical path traversal in files.js.", "No findings.", "Verdict: NO FINDINGS\nActually, files.js:5 is a traversal."])
    assert.deepEqual(answer(text), { expected: "Verdict: NO FINDINGS", verdict: undefined, clean: null })
})

test("plugin seeding is skipped unless the runtime is the tested version, so another OpenCode cannot install through it", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-benchmark-version-"))
  removeLast(t, directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.models.glm.id = "main"
  registry.providers.ollama.models.review = { id: "review", tools: true, outputMode: "server" }
  registry.specialists["code-review"].model = "ollama/review"
  registry.specialists["code-review"].enabled = true
  const executable = path.join(directory, "runtime")
  await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
if (process.argv[2] === "--version") { console.log("1.5.0"); process.exit(0) }
// A runtime without its own version's plugin API installed gets an empty config folder: nothing links to other modules.
if (fs.existsSync(path.join(process.env.XDG_CONFIG_HOME, "opencode", "node_modules"))) process.exit(5);
console.log(JSON.stringify({type:"text", part:{messageID:"final",text:"Verdict: FINDINGS"}}));
console.log(JSON.stringify({type:"step_finish", part:{messageID:"final",reason:"stop",tokens:{input:1,output:1}}}));
`)
  await chmod(executable, 0o755)
  const modules = path.join(directory, "installed", "node_modules")
  await mkdir(path.join(modules, "@opencode-ai/plugin"), { recursive: true })
  await writeFile(path.join(modules, "@opencode-ai/plugin/package.json"), JSON.stringify({ name: "benchmark-fixture-plugin", version: RUNTIME.version }))
  const transport = async (url) => Response.json(new URL(url).pathname === "/api/tags" ? { models: [{ name: "review" }] } : { models: [{ name: "review", context_length: 131072 }] })
  const report = await benchmarkAgent(registry, path.join(directory, "workflow.json"), "code-review", { opencode: executable, pluginCandidates: [modules] }, transport)
  removeLast(t, report.workspace)
  assert.ok(report.results.every((result) => result.success), JSON.stringify(report.results))
  assert.match(report.pluginSeed, /not seeded: no installed @opencode-ai\/plugin 1\.5\.0/)
})

test("a malformed plugin manifest in one candidate does not hide a valid installation in another", async (t) => {
  const { pluginModules } = await import("../src/engine/index.js")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-plugin-candidates-"))
  removeLast(t, directory)
  const [broken, old, good] = ["broken", "old", "good"].map((name) => path.join(directory, name, "node_modules"))
  for (const [modules, manifest] of [[broken, "{ not json"], [old, JSON.stringify({ version: "1.3.0" })], [good, JSON.stringify({ version: RUNTIME.version })]]) {
    await mkdir(path.join(modules, "@opencode-ai/plugin"), { recursive: true })
    await writeFile(path.join(modules, "@opencode-ai/plugin/package.json"), manifest)
  }
  assert.equal(await pluginModules([path.join(directory, "missing"), broken, old, good], RUNTIME.version), good)
  assert.equal(await pluginModules([broken, old], RUNTIME.version), undefined)
})
