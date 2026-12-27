import { test } from "node:test"
import assert from "node:assert/strict"
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { EXPECTATIONS, runtimePackages } from "../src/engine/index.js"
import { CHECKS, childSession, runtimeWords, turnShapes, verifyRuntime, verifyTable } from "../src/runtime-verify.js"
import { removeLast } from "./fixtures/remove-last.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("runtime contract IDs stay distinct across the process and prompt checks", () => {
  assert.equal(new Set(CHECKS.map((check) => check.id)).size, CHECKS.length)
  assert.equal(CHECKS.find((check) => check.id === "C21").group, "server")
  assert.equal(CHECKS.find((check) => check.id === "C24").group, "prompt")
})

// src/task-plugin.js tells a child that answered nothing by the task result's wrapper, a runtime string:
// C8 fails a runtime whose task result no longer carries the child's answer inside it.
test("C8 checks the task result carries the child's answer inside the runtime's task_result tags", async () => {
  const probed = (output) => ({ main: "ses_main", probe: [{ type: "event", part: { tool: "task", status: "completed", sessionId: "ses_child" } },
    { session: { id: "ses_child", parentID: "ses_main" } }, { type: "request", child: true }, ...output === undefined ? [] : [{ type: "task-output", output }]] })
  assert.equal((await childSession(probed("task_id: ses_child (for resuming)\n\n<task_result>\nProbe child finished\n</task_result>"))).ok, true)
  for (const output of ["task_id: ses_child\n\nProbe child finished", "<result>Probe child finished</result>", undefined]) {
    const report = await childSession(probed(output))
    assert.equal(report.ok, false, String(output))
    assert.match(report.detail, /the task result does not carry the child's answer between <task_result> and <\/task_result>/)
  }
  assert.deepEqual(EXPECTATIONS.output.taskResult, ["<task_result>", "</task_result>"])
})

// Each of these is a runtime shape a NurelCode feature relies on without saying so: a runtime patch that
// changed one would break the feature with no error. C28 names each that the probe's turn did not show.
test("C28 fails a turn that shows any shape NurelCode's plugins rely on otherwise than they read it", () => {
  const turn = () => [
    { type: "request", tools: ["nurel_probe"], child: false, effort: EXPECTATIONS.shapes.effort, maxTokens: EXPECTATIONS.shapes.maxOutputTokens },
    { type: "sampling", messageID: true }, { type: "history", sessionID: true }, { type: "system", environment: true },
    { type: "event", event: "message.part.delta", delta: true }, { type: "event", idle: true }, { type: "hook", hook: "tools" },
    { type: "shapes", agents: ["build", ...EXPECTATIONS.shapes.agents], cursor: true, page: 1, replaced: [{ id: true, text: "second" }] }]
  assert.equal(turnShapes({ probe: turn() }).ok, true, turnShapes({ probe: turn() }).detail)
  const broken = (change) => turnShapes({ probe: turn().map((entry) => change(entry) || entry) }).detail
  assert.match(broken((entry) => entry.type === "request" && { ...entry, effort: undefined }), /reasoningEffort high reached the request as reasoning_effort/)
  assert.match(broken((entry) => entry.type === "request" && { ...entry, maxTokens: 4096 }), /maxOutputTokens 1234 reached the request as 4096/)
  assert.match(broken((entry) => entry.type === "sampling" && { ...entry, messageID: false }), /input\.message\.id/)
  assert.match(broken((entry) => entry.type === "history" && { ...entry, sessionID: false }), /info\.sessionID/)
  assert.match(broken((entry) => entry.type === "system" && { ...entry, environment: false }), /environment block/)
  assert.match(broken((entry) => entry.delta && { ...entry, delta: undefined }), /message\.part\.delta/)
  assert.match(broken((entry) => entry.idle && { ...entry, idle: undefined }), /went idle/)
  assert.match(broken((entry) => entry.hook === "tools" && { ...entry, hook: "beforeTool" }), /tool_calls\[0\] delta/)
  assert.match(broken((entry) => entry.type === "shapes" && { ...entry, agents: ["build", "compaction"] }), /lists no title, summary agent/)
  assert.match(broken((entry) => entry.type === "shapes" && { ...entry, cursor: false }), /x-next-cursor/)
  assert.match(broken((entry) => entry.type === "shapes" && { ...entry, replaced: [{ id: true, text: "first" }, { id: false, text: "second" }] }), /did not replace the first/)
})

test("C29 names each of the runtime's words NurelCode matches that a binary lacks", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-verify-words-"))
  removeLast(t, folder)
  const binary = path.join(folder, "opencode")
  const words = Object.values(EXPECTATIONS.words).flat()
  await writeFile(binary, `\0${words.join("\0")}\0`)
  assert.equal((await runtimeWords(binary)).ok, true)
  await writeFile(binary, `\0${words.filter((word) => word !== EXPECTATIONS.words.stepLimitNotice).join("\0")}\0`)
  assert.match((await runtimeWords(binary)).detail, /not in the runtime: stepLimitNotice "CRITICAL - MAXIMUM STEPS REACHED"/)
})

// The runtime under test (the pinned one, or a candidate NurelCode has a profile for) passes on its own profile.
test("the runtime under test passes every check of runtime verify", { skip: !executable, timeout: 540000 }, async () => {
  const report = await verifyRuntime({ candidate: executable, branded: false })
  assert.ok(report.profile.known, `${report.version} has a profile of its own`)
  assert.deepEqual(report.checks.filter((check) => !check.ok).map((check) => `${check.id} ${check.detail}`), [])
  assert.deepEqual(report.checks.map((check) => check.id), ["C0", "C1", "C2", "C3", "C4", "C5", "C6", "C6t", "C27", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C21", "C22", "C25", "C26", "C28", "C29", "C30", "C19", "C14", "C15", "C16", "C17", "C18", "C20", "C23", "C24"], "every contract runs by default")
})

// NurelCode runs the runtime reworded: a full verify checks a reworded copy too (here its CLI checks alone).
test("the runtime under test, reworded as an install rewords it, passes the same checks", { skip: !executable, timeout: 300000 }, async () => {
  const report = await verifyRuntime({ candidate: executable, only: ["cli"], branded: true })
  assert.equal(report.reworded.status, "branded", report.reworded.reason)
  assert.deepEqual(report.checks.map((check) => [check.id, check.ok]), [["C1", true], ["C2", true], ["C1r", true], ["C2r", true]], JSON.stringify(report.checks))
  assert.match(report.checks.at(-1).name, /\(reworded\)$/)
})

// C25 alone, focused as `--only files` runs it: the runtime under test serves the Files panel and Changes view.
test("the runtime under test passes the Files and Changes API check alone", { skip: !executable, timeout: 180000 }, async () => {
  const report = await verifyRuntime({ candidate: executable, only: ["files"] })
  assert.deepEqual(report.checks.map((check) => [check.id, check.ok, check.detail]), [["C25", true, report.checks[0].detail]])
  assert.match(report.checks[0].detail, /^3 changes by repository name, by project name a\/notes\.txt, new\.txt, notes\.txt; notes\.txt and a\/notes\.txt each get their own patch/)
})

test("the runtime under test passes the turn shapes check alone, and its words are all in it", { skip: !executable, timeout: 240000 }, async () => {
  const report = await verifyRuntime({ candidate: executable, only: ["shapes"] })
  assert.deepEqual(report.checks.map((check) => [check.id, check.ok, check.detail]), [["C28", true, report.checks[0].detail]])
  assert.deepEqual(await runtimeWords(executable), { ok: true, detail: (await runtimeWords(executable)).detail })
})

// C30 alone, focused as `--only deletion` runs it: what nurelcode sessions prune and a launch's tidying delete through.
test("the runtime under test passes the session deletion check alone", { skip: !executable, timeout: 180000 }, async () => {
  const report = await verifyRuntime({ candidate: executable, only: ["deletion"] })
  assert.deepEqual(report.checks.map((check) => [check.id, check.ok, check.detail]), [["C30", true, report.checks[0].detail]])
  assert.match(report.checks[0].detail, /^serve --pure listed and answering; GET \/session\/status a table; DELETE \/session\/\{id\} removes its row, 404 once gone; deleteSession deletes through the SDK and takes one not there as gone$/)
})

// A stand-in runtime whose run help leaves out --session, which reads none of NurelCode's
// variables and whose printed configuration drops the agents it was given.
test("a runtime without a flag, the variables or the configuration fails the checks that name them", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-verify-fake-"))
  removeLast(t, folder)
  // The plugin API of its version's generation (the newest NurelCode knows).
  await mkdir(path.join(folder, "node_modules", runtimePackages("9.9.9").pluginPackage), { recursive: true })
  await writeFile(path.join(folder, "node_modules", runtimePackages("9.9.9").pluginPackage, "package.json"), JSON.stringify({ version: "9.9.9" }))
  const candidate = path.join(folder, "bin", "runtime")
  await mkdir(path.dirname(candidate))
  await writeFile(candidate, `#!${process.execPath}
const args = process.argv.slice(2).join(" ")
if (args === "--version") console.log("9.9.9")
else if (args === "run --help") console.log("run [message..]\\n      --format  format\\n      --agent   agent to use")
else if (args === "--help") console.log("  -s, --session  session id to continue\\n  -c, --continue  continue the last session")
else if (args === "debug config") console.log(JSON.stringify({ share: "disabled", agent: {} }))
else process.exit(2)
`)
  await chmod(candidate, 0o755)
  const report = await verifyFixture(t, { candidate, only: ["cli"] })
  assert.equal(report.version, "9.9.9")
  const [surface, environment] = report.checks
  assert.deepEqual([surface.id, surface.ok, environment.id, environment.ok], ["C1", false, "C2", false])
  assert.equal(surface.detail, "help does not list run --session")
  assert.match(environment.detail, /^not read: OPENCODE_[A-Z_]+/)
  assert.match(environment.detail, /the config content's agent is missing/)
  const table = verifyTable(report)
  assert.match(table, /^ {2}C1 {3}FAIL {2}Version and CLI surface {2}help does not list run --session \(slice 1\)$/m)
  assert.ok(table.endsWith(`0 passed, 2 failed; sandbox ${report.workspace}\nDiagnostics: ${report.diagnostics}\n`))
})

// A stand-in for a runtime of the next generation: it prints its name with its version, and its plugin
// API is @opencode/plugin. Every call notes the home it ran with.
async function nextGeneration(t, { run = "process.exit(2)" } = {}) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-verify-next-")))
  removeLast(t, folder)
  await mkdir(path.join(folder, "node_modules", "@opencode", "plugin"), { recursive: true })
  await writeFile(path.join(folder, "node_modules", "@opencode", "plugin", "package.json"), JSON.stringify({ version: "2.1.3" }))
  const candidate = path.join(folder, "bin", "runtime")
  const homes = path.join(folder, "homes.jsonl")
  await mkdir(path.dirname(candidate))
  await writeFile(candidate, `#!${process.execPath}
const args = process.argv.slice(2).join(" ")
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}")
const probe = config.plugin?.[0]?.[1]
require("node:fs").appendFileSync(${JSON.stringify(homes)}, JSON.stringify({ args, home: process.env.HOME, data: process.env.XDG_DATA_HOME,
  probe: probe ? { compaction: probe.compaction, sessions: probe.sessions, failures: probe.failures, stored: probe.stored, directory: probe.compactionDirectory,
    seedAllowed: config.agent?.[${JSON.stringify(EXPECTATIONS.compaction.agent)}]?.permission?.[${JSON.stringify(EXPECTATIONS.compaction.seedTool)}] } : null }) + "\\n")
if (args === "--version") console.log("opencode v2.1.3")
else if (args.startsWith("run ") && !args.endsWith("--help")) { ${run} }
else process.exit(2)
`)
  await chmod(candidate, 0o755)
  return { candidate, folder, homes: async () => (await readFile(homes, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) }
}

test("a runtime that prints its name with its version is read as that version and checked with its own generation's plugin API, every call in the sandbox", async (t) => {
  const next = await nextGeneration(t)
  const report = await verifyFixture(t, { candidate: next.candidate, only: ["cli"] })
  assert.equal(report.version, "2.1.3")
  assert.deepEqual([report.profile.version, report.profile.newer, report.profile.known], ["2.1.3", true, false])
  assert.match(report.checks.find((check) => check.id === "C1").detail, /^help does not list/, "past the version, to the flags it lacks")
  const calls = await next.homes()
  assert.deepEqual(calls[0].args, "--version", "the fixture asks its version first")
  // Even --version writes the runtime's log into its data folder: never the caller's own.
  const sandboxes = path.join(await realpath(tmpdir()), "nurel-native-")
  for (const call of calls) assert.ok(call.home !== homedir() && call.home.startsWith(sandboxes) && call.data.startsWith(path.dirname(call.home)), `${call.args}: ${call.home}, ${call.data}`)
})

test("a probe run that fails fails the exit epilogue and the TUI checks, and the verifier still reports", async (t) => {
  const next = await nextGeneration(t)
  const report = await verifyFixture(t, { candidate: next.candidate, only: ["tui"] })
  assert.deepEqual(report.checks.map((check) => [check.id, check.ok]), [["C19", false], ["C14", false], ["C15", false], ["C16", false], ["C17", false], ["C18", false], ["C20", false], ["C23", false]])
  assert.ok(report.checks.every((check) => check.detail === "No session: the probe run failed"), JSON.stringify(report.checks))
})

test("a failed probe still reports C11's synchronous result and every selected server check", async (t) => {
  const next = await nextGeneration(t)
  const report = await verifyFixture(t, { candidate: next.candidate, only: ["server"] })
  assert.deepEqual(report.checks.map((check) => check.id), ["C0", "C3", "C4", "C5", "C6", "C6t", "C27", "C7", "C8", "C9", "C10", "C11", "C12", "C13", "C21", "C22", "C25", "C26", "C28", "C29", "C30"])
  assert.match(report.checks.find((check) => check.id === "C26").detail, /^The probe run failed:/)
  assert.equal(report.checks.find((check) => check.id === "C11").ok, false)
  assert.match(report.checks.find((check) => check.id === "C11").detail, /^The probe run failed:/)
  assert.equal(report.checks.find((check) => check.id === "C10").ok, false)
  assert.match(report.checks.find((check) => check.id === "C10").detail, /^The probe run failed:/)
  assert.equal(report.checks.find((check) => check.id === "C13").ok, false)
  assert.match(report.checks.find((check) => check.id === "C13").detail, /^The probe run failed:/)
  assert.equal(report.checks.find((check) => check.id === "C22").ok, false)
  assert.match(report.checks.find((check) => check.id === "C22").detail, /^The probe run failed:/)
  assert.ok(report.checks.every((check) => typeof check.ok === "boolean"))
  assert.equal(report.checks.find((check) => check.id === "C21").ok, true, "even an incompatible process can exit without leaving descendants")
  const probes = (await next.homes()).filter((call) => call.args.includes("Run the NurelCode runtime probe."))
  assert.equal(probes.length, 1, "C10, C11, C13 and C22 share the existing probe process")
  assert.deepEqual(probes[0].probe, { compaction: true, sessions: true, failures: true, stored: true,
    directory: path.join(path.dirname(probes[0].home), "project", "compaction-probe"), seedAllowed: "allow" })
})

test("C11 runs by default and the failures selector still focuses just that server check", async (t) => {
  const next = await nextGeneration(t)
  const defaults = await verifyFixture(t, { candidate: next.candidate })
  assert.equal(defaults.checks.find((check) => check.id === "C11").group, "server")
  assert.equal(defaults.checks.find((check) => check.id === "C24").group, "prompt")
  assert.equal(defaults.checks.filter((check) => check.id === "C11").length, 1)
  assert.equal(defaults.checks.some((check) => check.id === "C10"), true)
  assert.equal(defaults.checks.some((check) => check.id === "C23"), true)
  assert.equal(defaults.checks.some((check) => check.id === "C13"), true)
  const focused = await verifyFixture(t, { candidate: next.candidate, only: ["failures"] })
  assert.deepEqual(focused.checks.map((check) => [check.id, check.group, check.ok]), [["C11", "server", false]])
  assert.match(focused.checks[0].detail, /^The probe run failed:/)
})

test("C25 runs by default without the probe run, and the files selector focuses just that server check", async (t) => {
  const next = await nextGeneration(t)
  const focused = await verifyFixture(t, { candidate: next.candidate, only: ["files"] })
  assert.deepEqual(focused.checks.map((check) => [check.id, check.group, check.ok]), [["C25", "server", false]])
  // Its generation's SDK is not beside the stand-in's plugin API: the check fails with that reason.
  assert.match(focused.checks[0].detail, /@opencode\/sdk/)
  assert.ok(focused.workspace && focused.diagnostics, "a negative C25 grade retains its fixture too")
  assert.match(JSON.parse(await readFile(path.join(focused.diagnostics, "failure.json"), "utf8")).error, /C25 .*@opencode\/sdk/)
  assert.ok(!(await next.homes()).some((call) => call.args.includes("Run the NurelCode runtime probe.")), "no probe run for C25 alone")
})

// These selected checks exercise reporting and retention using private Node stand-ins, never the
// installed runtime. Successful stand-ins provide the contract data only to reach the cleanup path.
async function diagnosticCandidate(t, passing = false) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-verify-retention-")))
  removeLast(t, folder)
  await mkdir(path.join(folder, "node_modules", runtimePackages("9.9.9").pluginPackage), { recursive: true })
  await writeFile(path.join(folder, "node_modules", runtimePackages("9.9.9").pluginPackage, "package.json"), JSON.stringify({ version: "9.9.9" }))
  const candidate = path.join(folder, "bin", "runtime")
  const calls = path.join(folder, "calls.jsonl")
  await mkdir(path.dirname(candidate))
  await writeFile(candidate, `#!${process.execPath}
// ${EXPECTATIONS.env.join(" ")}
const args = process.argv.slice(2).join(" ")
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, home: process.env.HOME }) + "\\n")
if (args === "--version") console.log("9.9.9")
else if (args === "run --help") {
  console.error("fixture startup detail one\\nfixture startup detail two\\nfixture startup detail three")
  console.log(${JSON.stringify(passing ? EXPECTATIONS.cli.run.join("\n") : "run [message..]")})
}
else if (args === "--help") console.log(${JSON.stringify(passing ? EXPECTATIONS.cli.tui.join("\n") : "tui")})
else if (args === "debug config") console.log(${passing ? 'process.env.OPENCODE_CONFIG_CONTENT || "{}"' : 'JSON.stringify({ agent: {} })'})
else process.exit(2)
`)
  await chmod(candidate, 0o755)
  return { candidate, folder, calls: async () => (await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) }
}

// Deliberately negative fixture reports are expected test results; remove only their own private
// paths after the assertions. Unexpected fixture errors keep the same cleanup and still reject.
function verifyFixture(t, options) {
  const cleanup = (result) => {
    t.after(async () => {
      const root = await realpath(tmpdir())
      await Promise.all([...new Set([result.workspace, result.diagnostics].filter(Boolean))].map(async (folder) => {
        assert.ok(folder.startsWith(root + path.sep), "fixture cleanup stays under its temporary root")
        assert.ok(path.basename(folder).startsWith("nurel-native-") || path.basename(path.dirname(folder)) === `nurel-runtime-failures-${process.getuid()}`)
        await rm(folder, { recursive: true, force: true })
      }))
      // The folder the failures were kept in goes with its last one (a run that leaves it fails, test/run.js).
      await rmdir(path.join(root, `nurel-runtime-failures-${process.getuid()}`)).catch(() => {})
    })
    return result
  }
  return verifyRuntime(options).then(cleanup, (error) => { cleanup(error); throw error })
}

test("failed runtime checks retain the sandbox and full child diagnostics without requiring keep", async (t) => {
  const fake = await diagnosticCandidate(t)
  for (const keep of [undefined, false, true]) {
    const report = await verifyFixture(t, { candidate: fake.candidate, only: ["cli"], ...keep === undefined ? {} : { keep } })
    assert.deepEqual(report.checks.map((check) => [check.id, check.ok]), [["C1", false], ["C2", false]], "all selected checks are reported before retaining the failed fixture")
    assert.ok(report.workspace, "a negative report must retain its workspace even with keep omitted or false")
    assert.ok(report.diagnostics, "the report names the diagnostic capture, not just the workspace")
    await access(path.join(report.workspace, "project"))
    const failure = JSON.parse(await readFile(path.join(report.diagnostics, "failure.json"), "utf8"))
    assert.equal(failure.directory, report.workspace)
    assert.match(failure.error, /C1 .*help does not list/)
    assert.match(failure.error, /C2 .*config content's agent is missing/)
    const stderr = (await readdir(report.diagnostics)).find((name) => name.endsWith("-run-help.stderr.log"))
    assert.ok(stderr)
    assert.equal(await readFile(path.join(report.diagnostics, stderr), "utf8"), "fixture startup detail one\nfixture startup detail two\nfixture startup detail three\n")
    assert.match(verifyTable(report), /; sandbox /)
    assert.ok(verifyTable(report).includes(`\nDiagnostics: ${report.diagnostics}\n`))
  }
})

test("successful runtime checks release their sandbox unless keep was requested", async (t) => {
  const fake = await diagnosticCandidate(t, true)
  for (const keep of [false, true]) {
    const report = await verifyFixture(t, { candidate: fake.candidate, only: ["cli"], keep })
    assert.deepEqual(report.checks.map((check) => [check.id, check.ok]), [["C1", true], ["C2", true]])
    assert.equal(report.diagnostics, undefined)
    assert.doesNotMatch(verifyTable(report), /^Diagnostics:/m)
    const directory = path.dirname((await fake.calls()).at(-1).home)
    if (keep) {
      assert.equal(report.workspace, directory)
      await access(directory)
      continue
    }
    assert.equal(report.workspace, undefined)
    await assert.rejects(access(directory), { code: "ENOENT" })
  }
})

test("unexpected verifier setup failures still reject with their diagnostics instead of becoming graded reports", async (t) => {
  const fake = await diagnosticCandidate(t)
  await assert.rejects(verifyFixture(t, { candidate: fake.candidate, modules: path.join(fake.folder, "missing-modules"), only: ["cli"] }), (error) => {
    assert.match(error.message, /Expected .*9\.9\.9/)
    assert.ok(error.workspace && error.diagnostics)
    return true
  })
})

async function filesWaitCandidate(t, held) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-files-wait-")))
  removeLast(t, folder)
  const modules = path.join(folder, "node_modules")
  await mkdir(path.join(modules, "@opencode-ai/plugin"), { recursive: true })
  await writeFile(path.join(modules, "@opencode-ai/plugin/package.json"), JSON.stringify({ version: "1.19.4" }))
  const sdk = path.join(modules, "@opencode-ai/sdk")
  await mkdir(sdk, { recursive: true })
  await writeFile(path.join(sdk, "package.json"), JSON.stringify({ type: "module", exports: { "./v2/client": { import: "./client.js" } } }))
  // A dependency-free client stand-in uses actual loopback HTTP, so held replies cross a real
  // child-process/socket boundary. A held client call stays pending on transport loss, so the
  // server-end observation does not depend on socket-close ordering. This is not an SDK wire test.
  await writeFile(path.join(sdk, "client.js"), `export function createOpencodeClient(options) {
  const held = ${JSON.stringify(held)}
  const get = (route, input) => {
    const url = new URL(route, options.baseUrl)
    url.searchParams.set("directory", input.directory)
    return fetch(url, { headers: options.headers }).then(async (response) => ({ data: await response.json() })).catch((error) => {
      if (held.includes(route) && error.cause?.code !== "ECONNREFUSED") return new Promise(() => {})
      throw error
    })
  }
  return { path: { get: (input) => get("/path", input) }, vcs: { status: (input) => get("/vcs/status", input) }, file: { status: (input) => get("/file/status", input) } }
}
`)
  const candidate = path.join(folder, "runtime")
  const requests = path.join(folder, "requests.jsonl")
  await writeFile(candidate, `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === "--version") { console.log("1.19.4"); process.exit(0) }
if (!args.includes("serve")) process.exit(2)
const held = ${JSON.stringify(held)}
const seen = new Set()
setTimeout(() => process.exit(8), 8000).unref()
require("node:fs").writeFileSync(${JSON.stringify(path.join(folder, "server.json"))}, JSON.stringify({ pid: process.pid, port: Number(args[args.indexOf("--port") + 1]) }))
require("node:http").createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1")
  require("node:fs").appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ route: url.pathname }) + "\\n")
  if (held.includes(url.pathname)) {
    seen.add(url.pathname)
    if (seen.size === held.length) setTimeout(() => process.exit(7), 120)
    return
  }
  const directory = url.searchParams.get("directory")
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify(url.pathname === "/path" ? { worktree: require("node:path").dirname(directory), directory } : []))
}).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => console.log("opencode server listening on http://127.0.0.1:" + args[args.indexOf("--port") + 1]))
`)
  await chmod(candidate, 0o755)
  return { candidate, modules, requests, server: path.join(folder, "server.json") }
}

for (const held of [["/vcs/status"], ["/file/status"], ["/path", "/vcs/status"]]) {
  test(`C25 operation trace distinguishes completed replies from the held ${held.join(" and ")} request`, async (t) => {
    const fake = await filesWaitCandidate(t, held)
    const report = await verifyFixture(t, { candidate: fake.candidate, modules: fake.modules, only: ["files"] })
    assert.deepEqual(report.checks.map((check) => [check.id, check.ok]), [["C25", false]])
    assert.match(report.checks[0].detail, /before its initial Files and Changes API observation completed/)
    assert.doesNotMatch(report.checks[0].detail, /before it answered/)
    const trace = JSON.parse(await readFile(path.join(report.workspace, "files-observation.json"), "utf8"))
    assert.ok(report.checks[0].detail.includes(path.join(report.workspace, "files-observation.json")))
    assert.ok(trace.events.length > 0 && trace.events.length < 2000)
    assert.ok(trace.events.every((event) => Object.keys(event).every((key) => ["atMs", "operation", "state"].includes(key))))
    assert.ok(trace.events.every((event) => Number.isFinite(event.atMs) && event.atMs >= 0))
    assert.deepEqual(trace.events[0], { atMs: trace.events[0].atMs, operation: "server", state: "listening" }, "asked only once the server announced it listens")
    const operations = { "/path": "path.get", "/vcs/status": "vcs.status", "/file/status": "file.status" }
    for (const route of held) {
      assert.ok(trace.events.some((event) => event.operation === operations[route] && event.state === "waiting"))
      assert.ok(!trace.events.some((event) => event.operation === operations[route] && event.state === "answered"))
    }
    for (const route of ["/path", "/vcs/status"].filter((route) => !held.includes(route))) {
      assert.ok(trace.events.some((event) => event.operation === operations[route] && event.state === "answered"))
    }
    if (!held.includes("/file/status")) assert.ok(!trace.events.some((event) => event.operation === "file.status"))
    const requests = (await readFile(fake.requests, "utf8")).trim().split("\n").map((line) => JSON.parse(line).route)
    assert.deepEqual(requests.toSorted(), [...held.includes("/file/status") ? ["/file/status"] : [], "/path", "/vcs/status"].toSorted())
    if (process.env.NUREL_FILES_WAIT_EVIDENCE) await writeFile(path.join(process.env.NUREL_FILES_WAIT_EVIDENCE, held.map((route) => route.replaceAll("/", "-")).join("+") + ".json"),
      JSON.stringify({ held, trace, requests, server: JSON.parse(await readFile(fake.server, "utf8")), grade: report.checks[0] }, null, 2) + "\n", { flag: "wx" })
  })
}
