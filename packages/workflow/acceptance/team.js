#!/usr/bin/env node
// Real-model acceptance for the coding team. Each scenario builds a fresh Git project,
// serves it with nurelcode and a scenario registry derived from the one you pass, asks
// the coordinator for the work, waits for the team to settle, then checks the outcome
// from the team store, Git and the project's own tests. Evidence for every scenario is
// kept under --out. The registry you pass is only read.
//
//   node acceptance/team.js --registry ~/my/workflow.json \
//     --coordinator ollama/coord --coder ollama/coder --reviewer ollama/reviewer \
//     [--scenario single,reject,parallel,conflict] [--out DIR] [--task-minutes 60] [--timeout-min 90] [--force] [--skip-checks]
import { spawn, execFile } from "node:child_process"
import { createWriteStream } from "node:fs"
import { cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs, promisify } from "node:util"
import { loadRegistry, physicalKey, resolveModel, slotConflicts, validateRegistry } from "../src/registry.js"
import { attachSession, detachSession } from "../src/team-attach.js"
import { teamStore } from "../src/team-store.js"
import { terminalHistoryDirectory } from "../src/team-cleanup.js"
import { formatTeamLog, readTeamLog } from "../src/team-log.js"
import { handoff } from "./handoff.js"
import { runtimeExecutable } from "../src/runtime.js"

const execute = promisify(execFile)
const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
// A task has ended in one of these states, or in any state whose phase is ended (for
// example tests-failed after the last review round).
const TERMINAL = ["merged", "failed", "rejected", "timed-out", "cancelled"]
const ended = (task) => TERMINAL.includes(task.state) || task.phase === "ended"

const MATH = `export function add(a, b) {
  return a + b
}

export function mean(values) {
  return values.reduce((total, value) => add(total, value), 0) / values.length
}
`
const MATH_TEST = `import { test } from "node:test"
import assert from "node:assert/strict"
import { add, mean } from "../src/math.js"

test("add", () => assert.equal(add(2, 3), 5))
test("mean", () => assert.equal(mean([1, 2, 3]), 2))
`
const BUGGY = { "src/math.js": MATH.replace("a + b", "a - b"), "test/math.test.js": MATH_TEST }
const GREEN = { "src/math.js": MATH, "test/math.test.js": MATH_TEST }
const END = "Start the work, then end your turn without polling: the team reviews, tests and merges finished tasks automatically."

// The requested behaviour, checked from outside the project: the models can edit the
// project's own tests, never these. Each body runs as an ES module with module(path)
// importing a file of the merged checkout.
const FIXED_ADD = `const { add, mean } = await module("src/math.js")
assert.equal(add(2, 3), 5)
assert.equal(add(-1, 1), 0)
assert.equal(mean([1, 2, 3]), 2)`

// What each scenario asks for and what it must show. A behaviour that depends on the
// models (a rejection, a conflict) is reported as not exercised rather than failed.
const SCENARIOS = {
  handoff,
  single: {
    files: BUGGY, tasks: 1, oracle: FIXED_ADD,
    prompt: `Have coder-a fix the bug in add in src/math.js so that node --test passes, and get it reviewed by code-review. ${END}`,
  },
  reject: {
    files: BUGGY, tasks: 1,
    oracle: `${FIXED_ADD}
assert.ok(await testsCatch("src/math.js", "add", "(a, b) => a === -1 && b === 1 ? 1 : original(a, b)"),
  "the project's tests catch an add that is wrong only for (-1, 1), as the reviewer's rule requires")`,
    review: "Acceptance rule for this project: reject any candidate whose test/math.test.js has no test asserting add(-1, 1) equals 0, and say exactly that in your findings. Approve a correct candidate that has it.",
    prompt: `Have coder-a fix the bug in add in src/math.js so that node --test passes, and get it reviewed by code-review. ${END}`,
    exercised: (evidence) => evidence.verdicts.some((verdict) => !verdict.approved) || "the first candidate was approved",
  },
  parallel: {
    files: GREEN, tasks: 2,
    oracle: `const math = await module("src/math.js")
assert.equal(math.add(2, 3), 5)
assert.equal(math.multiply(3, 4), 12)
assert.equal((await module("src/text.js")).capitalize("hello"), "Hello")`,
    prompt: `Start two tasks at once, one workflow_task_start each, without waiting between them:
1. coder-a: add an exported multiply(a, b) to src/math.js and a test for it in test/math.test.js.
2. coder-b: create src/text.js exporting capitalize(word) that upper-cases the first letter, and test/text.test.js testing it.
Each coder gets its work reviewed by code-review. ${END}`,
    exercised: (evidence) => evidence.rebases.some((operation) => operation.phase === "done") || "no task needed a rebase",
  },
  conflict: {
    files: GREEN, tasks: 2,
    oracle: `const { add } = await module("src/math.js")
assert.equal(add(2, 3), 5)
assert.equal(add(0.1, 0.2), 0.3)
for (const values of [[Infinity, 1], [1, NaN], ["1", 2]]) assert.throws(() => add(...values), TypeError, \`add(\${values.map(String)}) throws a TypeError\`)`,
    prompt: `Start two tasks at once, one workflow_task_start each, without waiting between them:
1. coder-a: make add in src/math.js round its result to 10 decimal places so add(0.1, 0.2) === 0.3, with a test appended to test/math.test.js.
2. coder-b: make add in src/math.js throw a TypeError when either argument is not a finite number, with a test appended to test/math.test.js.
Each coder gets its work reviewed by code-review. ${END}`,
    exercised: (evidence) => evidence.rebases.some((operation) => operation.repair || operation.repairs?.length) || "the second rebase did not conflict",
  },
}

const options = parseArgs({ options: {
  registry: { type: "string" }, coordinator: { type: "string" }, coder: { type: "string" }, "coder-b": { type: "string" }, reviewer: { type: "string" },
  scenario: { type: "string", default: "single,reject,parallel,conflict" }, out: { type: "string" }, "timeout-min": { type: "string", default: "90" }, "task-minutes": { type: "string", default: "60" },
  opencode: { type: "string", default: runtimeExecutable() }, force: { type: "boolean", default: false }, "skip-checks": { type: "boolean", default: false },
} }).values
for (const name of ["registry", "coordinator", "coder", "reviewer"]) if (!options[name]) throw new Error(`--${name} is required`)
const names = options.scenario.split(",").map((name) => name.trim()).filter(Boolean)
for (const name of names) if (!SCENARIOS[name]) throw new Error(`Unknown scenario ${name}; choose from ${Object.keys(SCENARIOS).join(", ")}`)
const base = await loadRegistry(path.resolve(options.registry))
const out = path.resolve(options.out ?? path.join(os.tmpdir(), "nurelcode-acceptance", new Date().toISOString().replace(/[:.]/g, "-")))
await mkdir(out, { recursive: true })
const results = []
for (const name of names) {
  const result = await scenario(name, SCENARIOS[name]).catch((error) => ({ name, passed: false, failures: [error.message] }))
  results.push(result)
  console.log(`${result.passed ? "PASS" : "FAIL"} ${name}${result.notExercised ? ` (partial: ${result.notExercised})` : ""}${result.failures.length ? `\n  ${result.failures.join("\n  ")}` : ""}`)
}
await writeFile(path.join(out, "summary.json"), `${JSON.stringify({ models: pick(options), results }, null, 2)}\n`)
console.log(`Evidence: ${out}`)
process.exitCode = results.every((result) => result.passed) ? 0 : 1

async function scenario(name, spec) {
  const folder = path.join(out, name)
  await mkdir(path.join(folder, "project"), { recursive: true })
  // The runtime keys sessions by the resolved directory (/tmp is /private/tmp on macOS).
  const project = await realpath(path.join(folder, "project"))
  const registry = scenarioRegistry(spec)
  const problems = slotConflicts(registry)
  if (problems.length) throw new Error(problems.join("; "))
  await busySlots(registry)
  const registryFile = path.join(folder, "registry.json")
  await writeFile(registryFile, `${JSON.stringify(registry, null, 2)}\n`)
  await createProject(project, spec.files)
  const started = Date.now()
  const { server, log, url } = await serve(folder, registryFile, project)
  try {
    console.log(`${name}: coordinator ${registry.main}; serving ${url}`)
    const coordinator = execute(options.opencode, ["run", "--attach", url, "--dir", project, "--agent", "nurel", "--format", "json", "--", spec.prompt],
      { cwd: project, maxBuffer: 64 * 1024 * 1024, timeout: minutes() })
    // opencode run reads a non-TTY stdin to its end before sending the prompt.
    coordinator.child.stdin.end()
    const run = await coordinator.catch((error) => ({ stdout: error.stdout ?? "", failed: error.message }))
    await writeFile(path.join(folder, "coordinator.jsonl"), run.stdout)
    const settled = await settle(project, url, spec.tasks, started + minutes())
    const evidence = await collect(name, folder, project, url, run.stdout)
    const failures = [
      ...(run.failed ? [`coordinator run failed: ${run.failed.slice(0, 300)}`] : []),
      ...(settled ? [] : ["the team did not settle before the timeout"]),
      ...(evidence.tasks.length === spec.tasks ? [] : [`expected ${spec.tasks} tasks, the coordinator started ${evidence.tasks.length}`]),
      ...evidence.tasks.filter((task) => task.state !== "merged").map((task) => `${task.agent} task ${task.id} ended ${task.state}: ${task.lastError ?? ""}`),
      ...(evidence.tests.passed ? [] : [`node --test fails on the merged checkout: ${evidence.tests.output.slice(-400)}`]),
      ...(evidence.clean ? [] : ["the main checkout has uncommitted changes after merging"]),
    ]
    const oracle = await behaviour(folder, project, spec.oracle)
    if (!oracle.passed) failures.push(`the requested behaviour is missing: ${oracle.output.slice(-400)}`)
    const exercised = spec.exercised?.(evidence) ?? true
    return { name, passed: !failures.length, failures, oracle: oracle.passed, notExercised: exercised === true ? undefined : exercised, minutes: +((Date.now() - started) / 60000).toFixed(1),
      tasks: evidence.tasks.map((task) => ({ agent: task.agent, state: task.state, counters: task.counters })), queue: evidence.queue.map((request) => [request.status, request.detail]) }
  } finally {
    await stop(server)
    log.end()
  }
}

// The registry you passed, with this scenario's team: two coders, one reviewer, and
// nothing else in the background. Provider settings, slots and team limits are kept.
function scenarioRegistry(spec) {
  const review = base.specialists["code-review"] ?? { kind: "agent", description: "Independent code review", steps: 32 }
  // Local models with review rounds can need longer than the 30 minute default per task.
  const coder = (model, description) => ({ kind: "agent", role: "coder", model, enabled: true, steps: 40, description, timeoutMs: Number(options["task-minutes"]) * 60000 })
  const registry = {
    ...base, main: options.coordinator,
    specialists: {
      ...Object.fromEntries(Object.entries(base.specialists).map(([id, specialist]) => [id, { ...specialist, enabled: false }])),
      "code-review": { ...review, model: options.reviewer, enabled: true, ...(spec.review ? { prompt: `${review.prompt ?? ""}\n\n${spec.review}`.trim() } : {}) },
      "coder-a": coder(options.coder, "Acceptance coder A"),
      "coder-b": coder(options["coder-b"] ?? options.coder, "Acceptance coder B"),
    },
    team: { ...base.team, test: "node --test", merge: "auto", reviewRounds: Math.max(base.team?.reviewRounds ?? 3, 3) },
  }
  validateRegistry(registry)
  return registry
}

// Refuses to start while a llama.cpp slot this scenario uses is generating for someone else.
async function busySlots(registry) {
  const used = [registry.main, ...Object.values(registry.specialists).filter((specialist) => specialist.enabled).map((specialist) => specialist.model)]
  for (const reference of new Set(used)) {
    const selected = resolveModel(registry, reference, false)
    if (selected.model.slot === undefined) continue
    const slots = await fetch(new URL("/slots", selected.provider.baseURL), { signal: AbortSignal.timeout(5000) }).then((response) => response.json()).catch(() => undefined)
    const slot = Array.isArray(slots) ? slots.find((item) => item.id === selected.model.slot) : undefined
    if (slot?.is_processing && !options.force) throw new Error(`Slot ${selected.model.slot} on ${physicalKey(selected.provider.baseURL)} is busy; wait for it or pass --force`)
  }
}

async function createProject(project, files) {
  for (const [file, content] of Object.entries({ "package.json": `{ "type": "module" }\n`, ".gitignore": ".nurel/\n", ...files })) {
    await mkdir(path.dirname(path.join(project, file)), { recursive: true })
    await writeFile(path.join(project, file), content)
  }
  const git = (args) => execute("git", args, { cwd: project })
  await git(["init", "-q", "-b", "main"])
  await git(["config", "user.name", "Nurelcode acceptance"])
  await git(["config", "user.email", "acceptance@invalid.example"])
  await git(["add", "-A"])
  await git(["commit", "-qm", "acceptance base"])
}

// Waits until the expected tasks exist, every task has ended and the coordinator has
// been idle for two polls in a row (a woken coordinator may still be starting a
// replacement task), printing each change of the team's state as it goes.
async function settle(project, url, expected, deadline) {
  // The headless run exits after dispatch. While this test is watching,
  // keep its coordinator attached just as an open team view would.
  const store = await teamStore(project)
  try {
    return await watchTeam(store, project, url, expected, deadline)
  } finally {
    await detachSession(store)
  }
}

async function watchTeam(store, project, url, expected, deadline) {
  let quiet = 0
  let last = ""
  while (Date.now() < deadline) {
    const tasks = await store.tasks()
    if (tasks.length) await attachSession(store, tasks[0].coordinator.sessionID)
    const queue = await requests(store)
    const line = [...tasks.map((task) => `${task.agent} ${task.state}${task.phase && task.phase !== task.state ? `/${task.phase}` : ""} req=${task.counters.modelRequests} rounds=${task.counters.reviewRounds ?? 0}`),
      ...queue.map((request) => `queue ${request.status}`)].join(" | ")
    if (line !== last) console.log(`  ${new Date().toISOString().slice(11, 19)} ${line || "no tasks yet"}`)
    last = line
    // Anything but a successful status object counts as busy.
    const busy = await fetch(`${url}/session/status?directory=${encodeURIComponent(project)}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) })
      .then((response) => response.ok ? response.json() : null)
      .then((status) => !status || typeof status !== "object" || Array.isArray(status) || Object.values(status).some((item) => item?.type !== "idle"), () => true)
    quiet = busy ? 0 : quiet + 1
    // A merged task's worktree cleanup has finished, or was retained with no retry left.
    const cleaned = tasks.filter((task) => task.state === "merged").every((task) => queue.some((request) => request.taskID === task.id
      && (request.cleanup?.status === "done" || request.cleanup?.status === "retained" && request.cleanup.retryAt === null)))
    if (tasks.length >= expected && tasks.every(ended) && cleaned && quiet >= 2) return true
    await new Promise((resolve) => setTimeout(resolve, 5000))
  }
  return false
}

async function collect(name, folder, project, url, coordinator) {
  const store = await teamStore(project)
  const tasks = await store.tasks()
  const reviews = (await Promise.all((await store.records("reviews").list()).map((file) => store.records("reviews").read(file)))).filter(Boolean)
  const rebases = (await Promise.all((await store.records("rebase-operations").list()).map((file) => store.records("rebase-operations").read(file)))).filter(Boolean)
  const log = await readTeamLog(store.directory)
  await writeFile(path.join(folder, "timeline.txt"), `${formatTeamLog(log, { full: true })}\n`)
  await cp(store.directory, path.join(folder, "team-store"), { recursive: true }).catch(() => undefined)
  // Every native conversation, so a wrong turn can be read afterwards.
  const sessions = [
    ...[...new Set(coordinator.match(/"sessionID":"[^"]+"/g)?.map((match) => match.slice(13, -1)))].map((id) => ({ label: "coordinator", id, directory: project })),
    ...tasks.map((task) => ({ label: `${task.agent}-${task.id.slice(5, 13)}`, id: task.sessionID, taskID: task.id, directory: task.worktree })),
    ...reviews.filter((review) => review.sessionID).map((review) => ({ label: `review-${review.id.slice(7, 15)}`, id: review.sessionID, taskID: review.taskID, directory: review.directory })),
  ]
  await mkdir(path.join(folder, "transcripts"), { recursive: true })
  for (const session of sessions.filter((item) => item.id)) {
    const directory = session.taskID ? await terminalHistoryDirectory(store, session.taskID, session.directory) : session.directory
    const messages = await fetch(`${url}/session/${session.id}/message?directory=${encodeURIComponent(directory)}`, { signal: AbortSignal.timeout(10000) })
      .then((response) => response.json()).catch((error) => ({ error: error.message }))
    await writeFile(path.join(folder, "transcripts", `${session.label}.json`), `${JSON.stringify(messages, null, 1)}\n`)
  }
  const tests = await execute(process.execPath, ["--test"], { cwd: project, timeout: 300000 }).then(({ stdout }) => ({ passed: true, output: stdout }), (error) => ({ passed: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` }))
  const status = (await execute("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: project })).stdout.trim()
  await writeFile(path.join(folder, "git-log.txt"), (await execute("git", ["log", "--graph", "--stat", "--format=%h %s"], { cwd: project })).stdout)
  console.log(`${name}: ${log.filter((entry) => entry.type === "message").length} messages, ${log.filter((entry) => entry.type === "verdict").length} verdicts logged`)
  return { tasks, queue: await requests(store), reviews, rebases, verdicts: log.filter((entry) => entry.type === "verdict"), tests, clean: !status }
}

// Runs the scenario's oracle against the merged checkout, from outside it.
// testsCatch(file, name, mutant) copies the project, replaces one export with a
// mutant expression (original is the real export) and is true when the project's own
// tests then fail: proof that they check the behaviour the mutant breaks. The same
// wrapper around the unchanged export must pass first, so a test that only reacts to
// the wrapping cannot count, and only a test failure (exit 1) counts, never a timeout.
async function behaviour(folder, project, body) {
  const code = `import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
const project = ${JSON.stringify(project)}
const root = ${JSON.stringify(pathToFileURL(`${project}/`).href)}
const module = (file) => import(new URL(file, root).href)
const testsWith = async (file, name, wrapper) => {
  const copy = await mkdtemp(path.join(tmpdir(), "nurel-oracle-"))
  try {
    await cp(project, copy, { recursive: true, filter: (item) => !/[\\\\/](\\.git|\\.nurel|node_modules)$/.test(item) })
    const original = file.replace(/\\.js$/, ".original.js")
    await rename(path.join(copy, file), path.join(copy, original))
    const from = "./" + path.basename(original)
    await writeFile(path.join(copy, file), \`export * from "\${from}"\\nconst source = await import("\${from}")\\nexport const \${name} = ((original) => \${wrapper})(source.\${name})\\n\`)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT"))
    return await new Promise((resolve) => execFile(process.execPath, ["--test"], { cwd: copy, timeout: 300000, env },
      (error) => resolve(!error ? "passed" : error.code === 1 && !error.killed ? "failed" : "broken")))
  } finally {
    await rm(copy, { recursive: true, force: true })
  }
}
const testsCatch = async (file, name, mutant) => {
  const identity = await testsWith(file, name, "(...values) => original(...values)")
  assert.equal(identity, "passed", "the project's tests pass with the wrapper alone")
  return await testsWith(file, name, mutant) === "failed"
}
${body}`
  await writeFile(path.join(folder, "oracle.mjs"), code)
  return execute(process.execPath, [path.join(folder, "oracle.mjs")], { cwd: folder, timeout: 600000 })
    .then(() => ({ passed: true, output: "" }), (error) => ({ passed: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` }))
}

async function requests(store) {
  const queue = store.records("integration-queue")
  return (await Promise.all((await queue.list().catch(() => [])).map((file) => queue.read(file)))).filter(Boolean)
}

// The launcher checks every model before serving. A small model sometimes fails that
// check (it must echo an exact value through a tool call), so a launch it stops is
// tried again, three times at most; serve.log keeps every attempt.
async function serve(folder, registryFile, project) {
  const log = createWriteStream(path.join(folder, "serve.log"))
  for (let attempt = 1; ; attempt++) {
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const server = spawn(process.execPath, [entry, "--registry", registryFile, "--workspace", project, ...(options["skip-checks"] ? ["--skip-checks"] : []), "--", "serve", "--port", String(port), "--print-logs", "--log-level", "INFO"],
      { stdio: ["ignore", "pipe", "pipe"], detached: true })
    server.stdout.pipe(log, { end: false })
    server.stderr.pipe(log, { end: false })
    const failure = await ready(url, server, path.join(folder, "serve.log")).then(() => undefined, (error) => error)
    if (!failure) return { server, log, url }
    await stop(server)
    if (attempt >= 3 || !/Launch stopped/.test(failure.message)) {
      log.end()
      throw failure
    }
    console.log(`  the launch check stopped attempt ${attempt}; retrying`)
  }
}

// The launcher checks every model before serving; a failed check ends it early.
async function ready(url, server, log) {
  const deadline = Date.now() + 300000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`nurelcode serve exited: ${(await readFile(log, "utf8")).trim().split("\n").slice(-3).join(" ")}`)
    if (await fetch(`${url}/session`, { signal: AbortSignal.timeout(2000) }).then((response) => response.ok, () => false)) return
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`nurelcode serve did not answer at ${url}`)
}

// The server runs in its own process group so the runtime child stops with it.
async function stop(server) {
  if (server.exitCode !== null) return
  const exited = new Promise((resolve) => server.once("exit", resolve))
  process.kill(-server.pid, "SIGTERM")
  const timer = setTimeout(() => process.kill(-server.pid, "SIGKILL"), 10000)
  await exited
  clearTimeout(timer)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
}

function minutes() {
  return Number(options["timeout-min"]) * 60000
}

function pick(values) {
  return { coordinator: values.coordinator, coder: values.coder, coderB: values["coder-b"] ?? values.coder, reviewer: values.reviewer }
}
