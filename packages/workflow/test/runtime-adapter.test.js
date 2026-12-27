import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import timers from "node:timers/promises"
import { CAPABILITIES, DISPOSE_QUIET_MS, EXPECTATIONS, FAILURES_VARIABLE, PRIVATE_ENV, RUNTIME, RUNTIME_STORAGE, VERSION_VARIABLE, attachmentConfig, banner, cli, hookSpec, hooks, pluginModules, providerTimeouts, refusals, requestSession, retryStatus, runOutcome, disposeInstance, reloadInstance, runtimeDatabase, runtimeEnv, runtimePackages, runtimeProfile, runtimeSettings, sendTimeouts, strippedHeaders, transcript, useRuntime, writePart, replyPermission } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

// Each test that selects a runtime's profile goes back to the pinned one, as the process started.
const onRuntime = (t, version) => {
  t.after(() => useRuntime(undefined))
  return useRuntime(version)
}

test("the backend's storage migration description cannot be changed by a consumer", () => {
  assert.throws(() => { RUNTIME_STORAGE.moveData = [] }, TypeError)
  for (const names of [RUNTIME_STORAGE.moveData, RUNTIME_STORAGE.moveCache, RUNTIME_STORAGE.copyData]) {
    assert.ok(names.length && names.every((name) => typeof name === "string" && name.length > 0 && path.basename(name) === name && ![".", ".."].includes(name)))
    assert.equal(new Set(names).size, names.length)
    assert.throws(() => names.push("another-backend-entry"), TypeError)
  }
  for (const suffixes of [RUNTIME_STORAGE.databaseFiles, RUNTIME_STORAGE.busyDatabaseFiles]) {
    assert.equal(suffixes[0], "", "the main database file is first, so the copier publishes it last")
    assert.equal(new Set(suffixes).size, suffixes.length)
    assert.ok(suffixes.slice(1).every((suffix) => typeof suffix === "string" && suffix.length > 0 && path.basename(suffix) === suffix))
    assert.throws(() => suffixes.push("-another-sidecar"), TypeError)
  }
  assert.ok(RUNTIME_STORAGE.busyDatabaseFiles.every((suffix) => RUNTIME_STORAGE.databaseFiles.includes(suffix)))
  assert.ok(RUNTIME_STORAGE.copyData.every((name) => !RUNTIME_STORAGE.moveData.includes(name)), "a data entry has one migration role")
})

test("plugin API lookup follows the selected runtime and can explicitly select the pinned API", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-plugin-api-"))
  removeLast(t, directory)
  onRuntime(t, "1.19.3")
  const candidates = [RUNTIME.version, "1.19.3"].map((version) => path.join(directory, version, "node_modules"))
  await Promise.all(candidates.map(async (folder, index) => {
    await mkdir(path.join(folder, RUNTIME.pluginPackage), { recursive: true })
    await writeFile(path.join(folder, RUNTIME.pluginPackage, "package.json"), JSON.stringify({ version: [RUNTIME.version, "1.19.3"][index] }))
  }))
  assert.equal(await pluginModules(candidates), candidates[1])
  assert.equal(await pluginModules(candidates, RUNTIME.version), candidates[0])
})

test("a runtime gets the profile of its minor version, the latest when it is newer, and the pinned one when its version is unreadable; only a measured version is known", () => {
  assert.deepEqual(runtimeProfile("1.4.3"), { profile: "1.19", version: "1.4.3", known: false, newer: false })
  assert.deepEqual(runtimeProfile("1.4.0"), { profile: "1.19", version: "1.4.0", known: false, newer: false })
  assert.deepEqual(runtimeProfile("1.19.3"), { profile: "1.19", version: "1.19.3", known: false, newer: false }, "another patch of a profile's minor version: its strings were not measured")
  assert.deepEqual(runtimeProfile("1.19.7-next.2"), { profile: "1.19", version: "1.19.7-next.2", known: false, newer: false })
  assert.deepEqual(runtimeProfile(RUNTIME.version), { profile: "1.19", version: RUNTIME.version, known: true, newer: false })
  assert.deepEqual(runtimeProfile("1.20.0"), { profile: "1.19", version: "1.20.0", known: false, newer: true })
  assert.deepEqual(runtimeProfile("2.0.1"), { profile: "1.19", version: "2.0.1", known: false, newer: true })
  assert.deepEqual(runtimeProfile("1.18.34-next"), { profile: "1.19", version: "1.18.34-next", known: false, newer: false }, "between profiles: the newest at or below it")
  assert.deepEqual(runtimeProfile("0.9.1"), { profile: "1.19", version: "0.9.1", known: false, newer: false })
  for (const unreadable of [undefined, "", "opencode", "1.19"])
    assert.deepEqual(runtimeProfile(unreadable), { profile: RUNTIME.version.split(".").slice(0, 2).join("."), version: undefined, known: false, newer: false }, String(unreadable))
  // 2 prints its name with the version.
  assert.deepEqual(runtimeProfile("opencode v2.1.3"), { profile: "1.19", version: "2.1.3", known: false, newer: true })
  assert.deepEqual(runtimeProfile("v1.19.4\n"), { profile: "1.19", version: "1.19.4", known: true, newer: false })
})

test("each runtime generation names its own packages, and an unreadable version the pinned runtime's", () => {
  assert.deepEqual([runtimePackages(RUNTIME.version).package, runtimePackages(RUNTIME.version).pluginPackage, runtimePackages(RUNTIME.version).sdkPackage],
    [RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage])
  assert.equal(runtimePackages("1.4.3").pluginPackage, "@opencode-ai/plugin")
  assert.deepEqual([runtimePackages("opencode v2.1.3").package, runtimePackages("opencode v2.1.3").pluginPackage, runtimePackages("2.1.3").platformPackage],
    ["@opencode/cli", "@opencode/plugin", "@opencode/cli"])
  assert.equal(runtimePackages("3.0.0").pluginPackage, "@opencode/plugin", "a newer generation takes the newest one's names")
  assert.equal(runtimePackages(undefined).pluginPackage, RUNTIME.pluginPackage)
})

// What the 1.19 profile turns on holds on every patch of it: a pin bump (the pin itself, the patch
// before it, a later one) that silently turned off original image bytes (the runtime would resize
// them before any hook) or the structured summary codec (summaries would lose their continuation)
// fails here.
test("every 1.19 patch, the pin among them, keeps original images and the structured summary codec", (t) => {
  const model = (field) => ({ api: { npm: "@ai-sdk/openai-compatible" }, capabilities: field ? { interleaved: { field } } : {} })
  for (const version of ["1.19.3", RUNTIME.version, "1.19.9", "1.20.0"]) {
    onRuntime(t, version)
    assert.deepEqual(attachmentConfig().attachment?.image, { auto_resize: false, max_width: Number.MAX_SAFE_INTEGER, max_height: Number.MAX_SAFE_INTEGER, max_base64_bytes: Number.MAX_SAFE_INTEGER }, version)
    assert.deepEqual([transcript.messageCodec(model("reasoning_content")), transcript.messageCodec(model())], ["openai-compatible:reasoning_content:1", "openai-compatible:direct:1"], version)
  }
})

test("the runtime keeps NurelCode's sessions in a database of NurelCode's own, and in the shared one only until a launch copies it there", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "nurel-runtime-database-"))
  removeLast(t, home)
  const shared = path.join(home, ".local", "share", "opencode", "opencode.db")
  const own = path.join(home, ".local", "share", "nurelcode", "runtime", "opencode.db")
  // A new install: no shared database to bring along, so the runtime starts on its own one, in a folder made for it.
  assert.deepEqual(runtimeDatabase({ HOME: home }), { shared, own, active: own })
  const fresh = runtimeEnv({ HOME: home, OPENCODE_DB: "/inherited/opencode.db" }, { cwd: "/project" })
  assert.equal(fresh.OPENCODE_DB, own, "an inherited database names another process's home")
  assert.ok((await stat(path.dirname(own))).isDirectory(), "the runtime opens the file but would not make its folder")
  // Sessions in the shared database stay there until a launch copies them (moveRuntimeDatabase).
  await mkdir(path.dirname(shared), { recursive: true })
  await writeFile(shared, "shared")
  assert.equal(runtimeDatabase({ HOME: home }).active, shared)
  assert.equal(runtimeEnv({ HOME: home, OPENCODE_DB: own }, { cwd: "/project" }).OPENCODE_DB, undefined, "the runtime opens the shared database by default")
  await writeFile(own, "own")
  assert.equal(runtimeEnv({ HOME: home }, { cwd: "/project" }).OPENCODE_DB, own, "copied, its own database wins")
  // XDG_DATA_HOME places the runtime's data folder, as it does for the runtime; no home names none.
  const data = path.join(home, "data")
  assert.deepEqual(runtimeDatabase({ HOME: home, XDG_DATA_HOME: data }), { shared: path.join(data, "opencode", "opencode.db"), own: path.join(data, "nurelcode", "runtime", "opencode.db"), active: path.join(data, "nurelcode", "runtime", "opencode.db") })
  assert.equal(runtimeDatabase({}), undefined)
  assert.equal(runtimeEnv({ OPENCODE_DB: own }, { cwd: "/project" }).OPENCODE_DB, undefined)
})

test("the runtime's native file search stays on unless the environment NurelCode starts it from turns it off", () => {
  assert.equal(runtimeEnv({}, { cwd: "/project" }).OPENCODE_DISABLE_FFF, undefined, "on by default")
  // The runtime reads it once, as it starts, for every Instance: a process-wide switch, never one per Instance.
  assert.equal(runtimeEnv({ OPENCODE_DISABLE_FFF: "1" }, { cwd: "/project" }).OPENCODE_DISABLE_FFF, "1")
})

test("Instance disposals run one at a time from a timer, each resolving after the route answered and a quiet time, and one that fails never stops the next", async () => {
  const calls = []
  const answers = []
  const client = { instance: { dispose: (request) => {
    calls.push(request)
    return new Promise((resolve) => answers.push(resolve))
  } } }
  const first = disposeInstance(client, "/project/.nurel/worktrees/task-a")
  const second = disposeInstance(client, "/project/.nurel/reviews/review-a")
  assert.deepEqual(calls, [], "never inside the caller's own request handling")
  while (!calls.length) await timers.setTimeout(5)
  await timers.setTimeout(50)
  assert.deepEqual(calls, [{ query: { directory: "/project/.nurel/worktrees/task-a" } }], "the second waits for the first")
  const answered = performance.now()
  answers[0]()
  await first
  assert.ok(performance.now() - answered >= DISPOSE_QUIET_MS - 5, "the first resolves a quiet time after the route answered")
  assert.equal(calls.length, 1, "and the second starts only after it")
  while (calls.length < 2) await timers.setTimeout(5)
  assert.deepEqual(calls[1], { query: { directory: "/project/.nurel/reviews/review-a" } })
  answers[1]()
  await second
  // A refused route, or a client without the route, resolves all the same, and the next one runs.
  await disposeInstance({ instance: { dispose: async () => { throw new Error("connection refused") } } }, "/gone")
  await disposeInstance({}, "/gone")
  const after = []
  await disposeInstance({ instance: { dispose: async (request) => { after.push(request.query.directory) } } }, "/project/.nurel/worktrees/task-b")
  assert.deepEqual(after, ["/project/.nurel/worktrees/task-b"])
})

test("a disposal still unanswered at its bound answers false, its request is never sent twice, and no later disposal is sent or answers true until it was answered", async (t) => {
  // The bound never holds the process open, and nothing else here does while a disposal hangs.
  const hold = setInterval(() => {}, 1000)
  t.after(() => clearInterval(hold))
  const calls = []
  const answers = []
  const client = { instance: { dispose: (request) => {
    calls.push(request.query.directory)
    return new Promise((resolve) => answers.push(resolve))
  } } }
  assert.equal(await disposeInstance(client, "/project/.nurel/worktrees/task-h", { waitMs: 50 }), false, "its checkout stays")
  assert.equal(await disposeInstance(client, "/project/.nurel/worktrees/task-h", { waitMs: 50 }), false, "a later call joins the same request")
  assert.deepEqual(calls, ["/project/.nurel/worktrees/task-h"])
  const sent = []
  const another = { instance: { dispose: async (request) => { sent.push(request.query.directory) } } }
  assert.equal(await disposeInstance(another, "/project/.nurel/reviews/review-h", { waitMs: 50 }), false, "another checkout's disposal is not sent while it runs")
  const other = disposeInstance(another, "/project/.nurel/reviews/review-h", { waitMs: 2000 })
  await timers.setTimeout(100)
  assert.deepEqual(sent, [])
  answers[0]()
  assert.equal(await other, true, "it is sent once the unanswered one was answered, and answers true")
  assert.deepEqual(sent, ["/project/.nurel/reviews/review-h"])
  const again = disposeInstance(client, "/project/.nurel/worktrees/task-h", { waitMs: 2000 })
  while (calls.length < 2) await timers.setTimeout(5)
  answers[1]()
  assert.equal(await again, true, "once answered, a new request answers")
  // A retry of a retirement whose request already went waits for it and never asks again.
  const late = disposeInstance(client, "/project/.nurel/worktrees/task-l", { waitMs: 50 })
  assert.equal(await late, false)
  answers[2]()
  assert.equal(await disposeInstance(client, "/project/.nurel/worktrees/task-l", { waitMs: 2000, send: false }), true, "answered late, before the retry")
  assert.equal(calls.filter((directory) => directory.endsWith("task-l")).length, 1, "the retired Instance is not started again to be disposed")
})

test("a reload whose Instance a turn holds by the time its disposal would go, or whose disposal goes unanswered, keeps the configuration the Instance runs on", async (t) => {
  // The bound never holds the process open, and nothing else here does while a disposal hangs.
  const hold = setInterval(() => {}, 1000)
  t.after(() => clearInterval(hold))
  const previous = process.env.OPENCODE_CONFIG_CONTENT
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
    if (previous !== undefined) process.env.OPENCODE_CONFIG_CONTENT = previous
  })
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: "old/model" })
  const sent = []
  const answers = []
  const client = { instance: { dispose: (request) => { sent.push(request.query.directory); return new Promise((resolve) => answers.push(resolve)) } } }
  const asked = []
  // The caller found the Instance idle; a turn was submitted before the disposal's turn in the queue.
  const busy = reloadInstance(client, "/project", { model: "new/model" }, { idle: async () => { asked.push(process.env.OPENCODE_CONFIG_CONTENT); return false } })
  assert.equal(await busy, false, "nothing is disposed under a running turn")
  assert.deepEqual(sent, [])
  assert.equal(asked.length, 1, "the check is made in the queue, last")
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT, JSON.stringify({ model: "old/model" }), "an Instance started later runs what the root runs")
  const late = reloadInstance(client, "/project", { model: "new/model" }, { waitMs: 50, idle: async () => true })
  assert.equal(await late, false, "a route that does not answer in time")
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT, JSON.stringify({ model: "old/model" }))
  answers[0]()
  const served = reloadInstance(client, "/project", { model: "new/model" }, { waitMs: 2000, idle: async () => true })
  while (sent.length < 2) await timers.setTimeout(5)
  answers[1]()
  assert.equal(await served, true)
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT, JSON.stringify({ model: "new/model" }), "the configuration the Instance starts again on")
})

// A child's answer or a conversation that itself holds its wrapper's tag was cut at the first close
// (a task result) or read on past the conversation into an earlier summary (a summary's history).
test("a task's answer and a summary's history are read inside their outermost wrapper, whatever tags they hold", () => {
  // As 1.19's task tool writes its result, each piece on lines of its own.
  const result = (answer) => ["<task id=\"ses_child\" state=\"completed\">", "<summary>Review the parser</summary>", "<task_result>", answer, "</task_result>", "</task>"].join("\n")
  const answer = "The parser reads <task_result> and </task_result> as plain text now.\nSee test/parser.test.js."
  assert.equal(transcript.taskAnswer(result(answer)), answer)
  assert.equal(transcript.taskAnswer(result("")), "")
  assert.equal(transcript.taskAnswer("no wrapper"), undefined)
  const entries = ["[User]: Why does the summary read </conversation> early?", "[Tool result]: const text = `<conversation>\\n${history}\\n</conversation>`"]
  const anchored = `Here is the conversation so far:\n\n<conversation>\n${entries.join("\n")}\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.`
  assert.deepEqual(transcript.conversationEntries(anchored).entries, entries)
  const prior = `Here is the conversation so far:\n\n<conversation>\n${entries.join("\n")}\n</conversation>\n\nHere is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\n## Objective\n- Fix how </conversation> is read\n</prior-summary>\n\nUpdate it.`
  const read = transcript.conversationEntries(prior)
  assert.deepEqual(read.entries, entries)
  assert.equal(read.head + read.entries.join("\n") + read.tail, prior)
  assert.ok(read.tail.startsWith("\n</conversation>\n\nHere is the summary"))
})

test("a process starts on the pinned runtime's profile with no version known, and useRuntime switches every profile-dependent name", (t) => {
  assert.equal(RUNTIME.version, "1.19.4")
  assert.deepEqual([CAPABILITIES.profile, CAPABILITIES.version], ["1.19", undefined])
  assert.equal(runtimeEnv({ [VERSION_VARIABLE]: "1.4.3" }, { cwd: "/project" })[VERSION_VARIABLE], undefined, "an inherited version names another runtime")
  const pinned = { capabilities: { ...CAPABILITIES }, env: { ...PRIVATE_ENV }, expected: EXPECTATIONS.env, events: EXPECTATIONS.events }
  assert.equal(pinned.env.OPENCODE_DISABLE_SHARE, undefined, "1.19 no longer reads it; config share: disabled covers it")
  assert.ok(!pinned.expected.includes("OPENCODE_DISABLE_SHARE"))
  assert.ok(!pinned.events.some((type) => type.startsWith("server.instance")), "no disposed event is expected")
  assert.deepEqual(onRuntime(t, RUNTIME.version), { profile: "1.19", version: RUNTIME.version, known: true, newer: false })
  assert.deepEqual([CAPABILITIES.profile, CAPABILITIES.version, CAPABILITIES.disposeHook, CAPABILITIES.disposedEvent, CAPABILITIES.runErrorExit, CAPABILITIES.providerTimeouts, CAPABILITIES.sortsTools, CAPABILITIES.compactionInput],
    ["1.19", RUNTIME.version, true, false, true, "phases", true, "serialized"])
  assert.deepEqual({ ...PRIVATE_ENV }, pinned.env)
  assert.deepEqual(EXPECTATIONS.env, pinned.expected)
  assert.deepEqual(EXPECTATIONS.events, pinned.events)
  const env = runtimeEnv({ [VERSION_VARIABLE]: "1.4.3" }, { cwd: "/project", fastBoot: true })
  assert.equal(env[VERSION_VARIABLE], RUNTIME.version, "plugins are told the runtime actually selected")
  assert.equal(env.OPENCODE_FAST_BOOT, "1")
  useRuntime(undefined)
  assert.equal(runtimeEnv({}, { cwd: "/project", fastBoot: true }).OPENCODE_FAST_BOOT, "1", "1.19's terminal UI draws at once")
  assert.equal(runtimeEnv({}, { cwd: "/project" }).OPENCODE_FAST_BOOT, undefined)
  assert.deepEqual({ ...CAPABILITIES }, pinned.capabilities)
  assert.deepEqual({ ...PRIVATE_ENV }, pinned.env)
  assert.deepEqual(EXPECTATIONS.env, pinned.expected)
})

// A node process whose executable is a launcher under the runtime's binary name stands in for a
// runtime process: the plugins it loads read the version their launcher passed, else ask the binary
// they run in, which runs node. A copy of node itself would not do: a node linked to a library beside
// it (Homebrew's, libnode.dylib) cannot load from another folder.
test("inside a runtime process the adapter takes the version its launcher passed, else asks the runtime once", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-adapter-runtime-"))
  removeLast(t, folder)
  const binary = path.join(folder, RUNTIME.binary)
  await writeFile(binary, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 })
  const adapter = new URL("../src/engine/index.js", import.meta.url).href
  const read = async (env) => JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    `process.execPath = ${JSON.stringify(binary)}; const m = await import(${JSON.stringify(adapter)}); console.log(JSON.stringify([m.CAPABILITIES.profile, m.CAPABILITIES.version, process.env.${VERSION_VARIABLE} ?? null]))`],
  { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } })).stdout)
  assert.deepEqual(await read({ [VERSION_VARIABLE]: "1.19.3" }), ["1.19", "1.19.3", "1.19.3"])
  assert.deepEqual(await read({ [VERSION_VARIABLE]: "1.4.3" }), ["1.19", "1.4.3", "1.4.3"])
  // This stand-in's own --version is node's.
  const asked = process.version.slice(1)
  assert.deepEqual(await read({}), [runtimeProfile(asked).profile, asked, asked], "asked once, and what it starts is told")
})

test("a runtime process names its working directory in PWD and gets the runtime's variables for config, TUI config and switches", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "nurel-runtime-env-"))
  removeLast(t, home)
  const base = { PWD: "/launcher", HOME: home, OPENCODE_DISABLE_PROJECT_CONFIG: "1" }
  const env = runtimeEnv(base, { cwd: "/project", config: { model: "lan/glm" }, tuiConfig: "/tmp/tui.json", externalSkills: false })
  assert.equal(env.PWD, "/project")
  assert.equal(env.HOME, home)
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT), { model: "lan/glm" })
  assert.equal(env.OPENCODE_TUI_CONFIG, "/tmp/tui.json")
  assert.equal(env.OPENCODE_DISABLE_TERMINAL_TITLE, "true", "the managed TUI plugin owns the title")
  assert.equal(env.OPENCODE_DISABLE_EXTERNAL_SKILLS, "true")
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1", "an unset switch leaves the base's value")
  assert.equal(base.PWD, "/launcher", "the base is not changed")
  assert.equal(runtimeEnv(base, { cwd: "/project", projectConfig: true }).OPENCODE_DISABLE_PROJECT_CONFIG, "false")
  assert.equal(runtimeEnv({}, { cwd: "/project", projectConfig: false }).OPENCODE_DISABLE_PROJECT_CONFIG, "true")
  // The Node.js running NurelCode comes first on PATH, once: the runtime's npm launcher is a Node script.
  const node = path.dirname(process.execPath)
  assert.deepEqual(runtimeEnv({}, { cwd: "/project" }), { PWD: "/project", PATH: node })
  assert.equal(runtimeEnv({ PATH: `/usr/bin${path.delimiter}${node}` }, { cwd: "/project" }).PATH, `${node}${path.delimiter}/usr/bin`)
  assert.throws(() => runtimeEnv({}, {}), /working directory/)
})

test("runtime settings read the user's own environment and leave unset ones undefined", () => {
  assert.deepEqual(runtimeSettings({}), { tuiConfig: undefined, projectConfig: undefined, externalSkills: undefined, terminalTitle: undefined })
  assert.equal(runtimeSettings({ OPENCODE_TUI_CONFIG: "/custom.json" }).tuiConfig, "/custom.json")
  assert.equal(runtimeSettings({ OPENCODE_TUI_CONFIG: "" }).tuiConfig, undefined)
  for (const [value, enabled] of [["true", false], ["TRUE", false], ["1", false], ["false", true], ["0", true], ["", true]])
    assert.equal(runtimeSettings({ OPENCODE_DISABLE_EXTERNAL_SKILLS: value }).externalSkills, enabled, value)
})

test("runtime command arguments keep the session, resume and pass-through order", () => {
  assert.deepEqual(cli.version(), ["--version"])
  assert.deepEqual(cli.run({ format: "json", agent: "code-review", message: "Review auth.js" }), ["run", "--format", "json", "--agent", "code-review", "Review auth.js"])
  assert.deepEqual(cli.run({ format: "json", agent: "nurel", session: "ses_1", message: "Continue" }), ["run", "--format", "json", "--agent", "nurel", "--session", "ses_1", "Continue"])
  assert.deepEqual(cli.tui({ session: "ses_1", passthrough: ["--log-level", "DEBUG"] }), ["--session", "ses_1", "--log-level", "DEBUG"])
  assert.deepEqual(cli.tui({ resume: true }), ["--continue"])
  assert.deepEqual(cli.tui({}), [])
  assert.equal(cli.tuiOwnership([]), "owned")
  assert.equal(cli.tuiOwnership(["attach", "http://127.0.0.1:4096"]), "attached")
  assert.equal(cli.tuiOwnership(["--port", "4096"]), "unknown", "HTTP server flags are never evidence of a separate server process")
  assert.equal(cli.tuiOwnership(["--log-level", "DEBUG", "attach", "http://localhost:4096"]), "unknown", "unclassified argv is never guessed attached")
})

test("a run's outcome tells a session error from a crashed process on each runtime", (t) => {
  const error = { type: "error", error: { name: "APIError", data: { message: "Model unavailable" } } }
  for (const version of [RUNTIME.version]) {
    onRuntime(t, version)
    assert.deepEqual(runOutcome({ code: 0, events: [{ type: "text" }] }), { ok: true, crashed: false, error: undefined })
    assert.deepEqual(runOutcome({ code: 0, events: [error] }), { ok: false, crashed: false, error: "Model unavailable" })
    assert.equal(runOutcome({ code: 0, events: [{ type: "error", error: { name: "MessageAbortedError" } }] }).error, "MessageAbortedError")
    assert.equal(runOutcome({ code: 1, events: [] }).crashed, true)
    assert.equal(runOutcome({ code: null, events: [] }).crashed, true, "a signal or a spawn failure")
    assert.equal(runOutcome({ code: 2, events: [error] }).crashed, true)
    assert.deepEqual(runOutcome({ code: 0, events: [] }), { ok: false, crashed: false, error: "No turn ran" }, "an empty successful process is not a completed turn")
  }
  useRuntime("1.19.3")
  assert.deepEqual(runOutcome({ code: 1, events: [error] }), { ok: false, crashed: false, error: "Model unavailable" }, "1.19 exits 1 after one")
})

test("the exit epilogue yields its session's title and id, and nothing else does", () => {
  const epilogue = ["                     ▄     ", "  █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█", "  █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀", "  ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀", "",
    "  Session   A saved session", "  Continue  opencode -s ses_123ABC", "", ""].join("\n")
  assert.deepEqual(banner.parse(epilogue), { title: "A saved session", sessionID: "ses_123ABC" })
  assert.deepEqual(banner.parse(epilogue.replace(/\n\n$/, "\n")), { title: "A saved session", sessionID: "ses_123ABC" })
  for (const other of ["opencode -s ses_123ABC", `Model says:\n${epilogue}`, epilogue.replace("ses_123ABC", "undefined"), epilogue.replace("█▀▀█ █▀▀█ █▀▀█ █▀▀▄", "logo")])
    assert.equal(banner.parse(other), undefined)
  for (const text of EXPECTATIONS.output.epilogue) assert.ok(epilogue.includes(text), text)
})

test("provider timeouts give every bound the runtime applies the same value, and only unused session identifiers are stripped", (t) => {
  for (const [version, keys, stripped] of [[RUNTIME.version, ["timeout", "headerTimeout", "chunkTimeout"], ["x-session-id", "x-opencode-session-id", "x-opencode-parent-session-id"]]]) {
    onRuntime(t, version)
    const options = providerTimeouts(1800000)
    assert.deepEqual(options, Object.fromEntries(keys.map((key) => [key, 1800000])), version)
    assert.deepEqual(Object.keys(options), EXPECTATIONS.config.providerOptions)
    assert.deepEqual(strippedHeaders(), stripped, version)
    for (const name of EXPECTATIONS.headers) assert.ok(!strippedHeaders().includes(name), name)
    assert.equal(requestSession(new Headers({ "X-Session-Affinity": "ses_1", "x-opencode-session-id": "ses_2" })), "ses_1", "1.19 still names the session in the affinity header")
  }
})

test("a queued provider's bounds start when its request is sent: the request bound on each runtime, and the header bound where the runtime has one", async (t) => {
  const delayed = (ms) => async (_url, init) => {
    await new Promise((resolve, reject) => {
      if (init.signal.aborted) return reject(init.signal.reason)
      const timer = setTimeout(resolve, ms)
      init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason) }, { once: true })
    })
    return new Response("ok")
  }
  for (const version of [RUNTIME.version]) {
    onRuntime(t, version)
    const options = { ...providerTimeouts(80), fetch: "kept" }
    const bound = sendTimeouts(options)
    assert.deepEqual(options, { timeout: false, headerTimeout: false, chunkTimeout: 80, fetch: "kept" }, `${version}: the runtime starts no bound before the queue; chunks stay with it`)
    // A request queued longer than its bound still runs; one that takes too long once sent does not.
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(await (await bound(delayed(10))("http://fixture.invalid", {})).text(), "ok")
    await assert.rejects(bound(delayed(400))("http://fixture.invalid", {}), { name: "TimeoutError" })
    const caller = new AbortController()
    const pending = bound(delayed(400))("http://fixture.invalid", { signal: caller.signal })
    caller.abort(new Error("caller stopped"))
    await assert.rejects(pending, /caller stopped/)
  }
  // Where the runtime bounds headers on their own, a shorter header bound cuts the wait for them.
  useRuntime("1.19.3")
  const bound = sendTimeouts({ timeout: 5000, headerTimeout: 60 })
  await assert.rejects(bound(delayed(400))("http://fixture.invalid", {}), /No response headers/)
  const unbounded = { timeout: false }
  const send = delayed(1)
  assert.equal(sendTimeouts(unbounded)(send), send, "nothing to apply leaves the fetch as it is")
})

// C25 asks a server only after this line: its port accepts connections before it handles requests.
test("a server's listening announcement is read once its line is whole", () => {
  assert.equal(cli.listening("opencode server listening on http://127.0.0.1:6"), undefined, "a chunk that splits the URL")
  assert.equal(cli.listening("Warning: OPENCODE_SERVER_PASSWORD is not set; server is unsecured.\nopencode server listening on http://127.0.0.1:62766\n"), "http://127.0.0.1:62766")
})

test("the adapter's expectations list every flag and variable it hands the runtime", async (t) => {
  const flags = [...cli.run({ format: "json", agent: "a", session: "s" }), ...cli.tui({ session: "s", resume: true }), ...cli.version()].filter((arg) => arg.startsWith("--"))
  const expected = Object.values(EXPECTATIONS.cli).flat()
  for (const flag of flags) assert.ok(expected.includes(flag), flag)
  const data = await mkdtemp(path.join(tmpdir(), "nurel-runtime-expected-"))
  removeLast(t, data)
  // NurelCode's folders are decided from a home (src/folders.js), as every real environment has one.
  const env = runtimeEnv({ ...PRIVATE_ENV, HOME: data, XDG_DATA_HOME: data }, { cwd: "/project", config: {}, tuiConfig: "/tmp/tui.json", projectConfig: false, externalSkills: false, fastBoot: true })
  assert.ok(env.OPENCODE_DB)
  for (const name of Object.keys(env).filter((name) => !["PWD", "PATH", "HOME", "XDG_DATA_HOME"].includes(name))) assert.ok(EXPECTATIONS.env.includes(name), name)
})

test("retry and completed reply observations validate the runtime's evidence", () => {
  const pending = { type: "retry", attempt: 3, message: "Cannot connect to API", next: 1792467351488 }
  assert.deepEqual(retryStatus(pending), { attempt: 3, message: pending.message, nextAt: pending.next })
  for (const status of [undefined, { ...pending, type: "busy" }, { ...pending, attempt: "3" }, { ...pending, attempt: 0 }, { ...pending, attempt: -1 }])
    assert.equal(retryStatus(status), null, "no retry decision comes from absent or malformed evidence")
  const final = { role: "assistant", time: { completed: 2 }, error: { name: "APIError", data: { message: "Private server failed" } } }
  assert.equal(transcript.isComplete(final), true)
  assert.equal(transcript.errorMessage(final), "Private server failed")
  assert.equal(transcript.isComplete({ ...final, time: {} }), false, "an interrupted reply is not a finished one")
  assert.equal(transcript.isComplete({ ...final, time: { completed: "2" } }), false)
  assert.equal(transcript.errorMessage({ role: "assistant" }), null)
  for (const finish of ["tool-calls", "tool_calls"]) assert.equal(transcript.isToolStep({ finish }), true)
  assert.equal(transcript.isToolStep({ finish: "stop" }), false)
})

test("hooks() hands the runtime each hook under its key and refuses names it does not know", async () => {
  const spec = Object.fromEntries(["configure", "tools", "beforeTool", "afterTool", "userMessage", "sampling", "headers", "rewriteHistory", "rewriteSystem", "onEvent", "shellEnv", "describeTool", "compactionContinue", "compacting"]
    .map((name) => [name, name === "tools" ? { probe: { description: "probe" } } : async (...args) => [name, ...args]]))
  const built = hooks(spec)
  assert.deepEqual(Object.keys(built), ["config", "tool", "tool.execute.before", "tool.execute.after", "chat.message", "chat.params", "chat.headers",
    "experimental.chat.messages.transform", "experimental.chat.system.transform", "event", "shell.env", "tool.definition", "experimental.compaction.autocontinue", "experimental.session.compacting"])
  // Each is the plugin's own function, or one that calls it with the runtime's arguments and answers as it does (its failures noted, src/runtime-log.js).
  assert.deepEqual(await built["chat.params"]("input", "output"), ["sampling", "input", "output"])
  assert.equal(built["tool.execute.before"], spec.beforeTool)
  assert.equal(built.tool, spec.tools)
  assert.deepEqual(Object.keys(built), EXPECTATIONS.hooks)
  const again = hookSpec(built)
  assert.deepEqual(Object.keys(again), Object.keys(spec))
  assert.equal(again.userMessage, built["chat.message"], "a plugin running another's hooks keeps message normalization")
  assert.deepEqual(await again.onEvent({ event: "probe" }), ["onEvent", { event: "probe" }])
  assert.deepEqual(hooks({ userMessage: undefined }), {}, "an absent hook is left out")
  assert.deepEqual(hooks({}), {})
  assert.throws(() => hooks({ "chat.message": async () => {} }), /Unknown plugin hooks: chat\.message/)
  assert.throws(() => hooks({ onDispose: async () => {} }), /Instance directory/)
})

for (const version of [RUNTIME.version]) test(`message admission uses the runtime-resolved agent when omitted on ${version}`, async (t) => {
  onRuntime(t, version)
  const calls = []
  const built = hooks({ userMessage: async (input, output) => { calls.push({ input, output }); output.parts.push({ type: "text", text: "admitted" }) } })
  const input = Object.freeze({ sessionID: "ses_headless" })
  const output = { message: { role: "user", agent: "nurel" }, parts: [] }
  await built["chat.message"](input, output)
  assert.deepEqual(calls[0].input, { sessionID: "ses_headless", agent: "nurel" })
  assert.equal(input.agent, undefined, "normalizing one plugin never mutates the runtime's shared input")
  assert.equal(calls[0].output, output)
  assert.deepEqual(output.parts, [{ type: "text", text: "admitted" }])
  // Nested plugins receive the same effective identity, without another fallback.
  await hooks({ userMessage: hookSpec(built).userMessage })["chat.message"](calls[0].input, output)
  assert.equal(calls[1].input, calls[0].input)
  for (const agent of ["code-review", "unknown", ""]) {
    const explicit = Object.freeze({ sessionID: "ses_explicit", agent })
    await built["chat.message"](explicit, output)
    assert.equal(calls.at(-1).input, explicit, "an explicit identity is never replaced by the message's agent")
  }
  await built["chat.message"](input, { message: { role: "user" }, parts: [] })
  assert.equal(calls.at(-1).input, input, "an unresolved identity is never guessed")
})

test("onDispose runs on the disposed event for the plugin's own directory, and every other event reaches onEvent", async (t) => {
  const capabilities = { ...CAPABILITIES, disposeHook: false, disposedEvent: true }
  const calls = []
  const built = hooks({ directory: "/project", onDispose: async () => { calls.push("dispose") }, onEvent: async (input) => { calls.push(input.event.type) } }, capabilities)
  const disposed = (directory) => ({ event: { type: "server.instance.disposed", properties: { directory } } })
  assert.equal(typeof built.event, "function")
  await built.event(disposed("/elsewhere"))
  await built.event({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } })
  assert.deepEqual(calls, ["server.instance.disposed", "session.idle"], "another Instance's disposal is just an event")
  await built.event(disposed("/project"))
  assert.deepEqual(calls.slice(2), ["dispose"], "this Instance's disposal tears the plugin down and is not an event to it")
  await built.dispose()
  await built.event(disposed("/project"))
  assert.deepEqual(calls.slice(2), ["dispose"], "a teardown runs once, whoever asks again")
  const quiet = hooks({ directory: "/project", onDispose: async () => { calls.push("quiet") } }, capabilities)
  await quiet.event({ event: { type: "session.idle" } })
  await quiet.event(disposed("/project"))
  assert.deepEqual(calls.slice(3), ["quiet"], "a plugin without onEvent still gets the event hook for its teardown")
})

// Capability-driven hook construction stays independent of the shipped profile: each selected
// disposal boundary must tear down once, including a backend with an event-only boundary.
test("hook construction tears down exactly once at the selected disposal boundary", async (t) => {
  for (const [version, delivers] of [["event", ["event"]], ["hook", ["hook"]]]) {
    const capabilities = { ...CAPABILITIES, disposeHook: version === "hook", disposedEvent: version === "event" }
    const calls = []
    const built = hooks({ directory: "/project", onDispose: async () => { calls.push("dispose") }, onEvent: async (input) => { calls.push(input.event.type) } }, capabilities)
    const disposed = { event: { type: "server.instance.disposed", properties: { directory: "/project" } } }
    for (const boundary of delivers) await (boundary === "hook" ? built.dispose() : built.event(disposed))
    assert.deepEqual(calls, ["dispose"], version)
    // A runtime that delivered the other boundary too, or a holder that disposes again, changes nothing.
    await built.dispose()
    await built.event(disposed)
    assert.equal(calls.filter((call) => call === "dispose").length, 1, version)
    assert.equal(calls.includes("server.instance.disposed"), version === "hook", `${version}: ${version === "hook" ? "the event is just an event" : "the event is the teardown"}`)
  }
})

test("where the runtime calls the dispose hook, it is the one teardown and the disposed event never runs it again", async () => {
  const calls = []
  const onEvent = async (input) => { calls.push(input.event.type) }
  const spec = { directory: "/project", onDispose: async () => { calls.push("dispose") }, onEvent }
  const later = hooks(spec, { ...CAPABILITIES, disposeHook: true, disposedEvent: false })
  await later.dispose()
  assert.deepEqual(calls.splice(0), ["dispose"])
  await later.event({ event: { type: EXPECTATIONS.events[0], properties: { directory: "/project" } } })
  assert.deepEqual(calls.splice(0), [EXPECTATIONS.events[0]], "events go straight to onEvent, the disposed one too")
  const both = hooks(spec, { ...CAPABILITIES, disposeHook: true, disposedEvent: true })
  await both.event({ event: { type: EXPECTATIONS.events[0], properties: { directory: "/project" } } })
  await both.dispose()
  assert.deepEqual(calls, [EXPECTATIONS.events[0], "dispose"], "a runtime with both boundaries tears the plugin down once")
  assert.deepEqual(Object.keys(hooks({ directory: "/project", onDispose: async () => {} }, { ...CAPABILITIES, disposeHook: true, disposedEvent: false })), ["dispose"])
})

// 1.19 answers a turn whose userMessage hook throws with an opaque server error (and `run` exits 1
// without printing why). The refusal is shown anyway: noted for the launcher, toasted to a TUI.
test("where the runtime hides why a turn was refused, hooks() shows the reason once and still refuses", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-adapter-refusal-"))
  const file = path.join(folder, "refusals.jsonl")
  const before = process.env[FAILURES_VARIABLE]
  process.env[FAILURES_VARIABLE] = file
  t.after(async () => {
    if (before === undefined) delete process.env[FAILURES_VARIABLE]
    else process.env[FAILURES_VARIABLE] = before
    await rm(folder, { recursive: true, force: true })
  })
  const toasts = []
  const client = { tui: { showToast: async (request) => { toasts.push(request.body) } } }
  const refused = async () => { throw new Error("Team runtime unavailable: Invalid team manifest") }
  onRuntime(t, RUNTIME.version)
  const pinned = hooks({ client, userMessage: refused }, { ...CAPABILITIES, hookErrors: "stderr" })
  await assert.rejects(pinned["chat.message"]({}, {}))
  assert.deepEqual(await refusals(file), [])
  useRuntime("1.19.3")
  const built = hooks({ client, userMessage: refused })
  await assert.rejects(built["chat.message"]({}, {}), /Team runtime unavailable: Invalid team manifest/)
  // A plugin that runs another's hooks inside its own notes the same refusal once.
  await assert.rejects(hooks({ userMessage: hookSpec(built).userMessage })["chat.message"]({}, {}))
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 2)
  assert.deepEqual(await refusals(file), ["Team runtime unavailable: Invalid team manifest"])
  await timers.setTimeout(700)
  assert.deepEqual(toasts.map((toast) => [toast.title, toast.message, toast.variant]), Array(2).fill(["NurelCode", "Team runtime unavailable: Invalid team manifest", "error"]), "a toast for each refused turn")
  assert.deepEqual(await refusals(path.join(folder, "missing.jsonl")), [])
  assert.equal(runtimeEnv({}, { cwd: "/project", failures: file })[FAILURES_VARIABLE], file)
})

test("a deliberately undefined refusal stays quiet and leaves no failure journal", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-quiet-refusal-"))
  removeLast(t, folder)
  const file = path.join(folder, "refusals.jsonl")
  const script = `const m = await import(${JSON.stringify(new URL("../src/engine/index.js", import.meta.url).href)}); m.useRuntime("1.19.4")
await m.hooks({ userMessage: async () => { throw undefined } })["chat.message"]({}, {}).catch((error) => { if (error !== undefined) throw error })`
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, "x", cli.run({})[0]],
    { env: { PATH: process.env.PATH, [FAILURES_VARIABLE]: file } })
  const messages = await refusals(file)
  t.diagnostic(JSON.stringify({ stderr: result.stderr, messages }))
  assert.equal(result.stderr, "", "a handled hidden request is not an error notice")
  assert.deepEqual(messages, [])
})

test("a refused turn in a runtime's run process reaches its caller's stderr", async () => {
  const adapter = new URL("../src/engine/index.js", import.meta.url).href
  // node -e names its arguments from argv[1]; the runtime names its command at argv[2], as here.
  const script = `const m = await import(${JSON.stringify(adapter)}); m.useRuntime("1.19.3")
await m.hooks({ userMessage: async () => { throw new Error("Team runtime unavailable: Invalid team manifest") } })["chat.message"]({}, {}).catch(() => {})`
  const ran = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, "x", cli.run({})[0]], { env: { PATH: process.env.PATH } })
  assert.equal(ran.stderr, "Team runtime unavailable: Invalid team manifest\n")
  const tui = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, "x", "--session"], { env: { PATH: process.env.PATH } })
  assert.equal(tui.stderr, "", "the TUI's process draws on the terminal")
})

test("a failed refusal journal preserves the original error and still delivers its TUI notice", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-refusal-io-"))
  const before = process.env[FAILURES_VARIABLE]
  process.env[FAILURES_VARIABLE] = folder
  t.after(async () => {
    if (before === undefined) delete process.env[FAILURES_VARIABLE]
    else process.env[FAILURES_VARIABLE] = before
    await rm(folder, { recursive: true, force: true })
  })
  onRuntime(t, "1.19.3")
  const original = new Error("The actual turn refusal")
  const toasts = []
  const built = hooks({ client: { tui: { showToast: async (value) => toasts.push(value.body.message) } }, userMessage: async () => { throw original } })
  await assert.rejects(built["chat.message"]({}, {}), (error) => error === original)
  await timers.setTimeout(700)
  assert.deepEqual(toasts, [original.message])
})

test("a partial or malformed refusal journal keeps complete messages without breaking exit", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-refusal-lines-"))
  removeLast(t, folder)
  const file = path.join(folder, "refusals.jsonl")
  await writeFile(file, [{ message: "Original refusal" }, { message: "Original refusal" }, { message: 3 }, null, { message: "Another refusal" }]
    .map((entry) => JSON.stringify(entry)).join("\n") + '\n{"message":"cut off')
  assert.deepEqual(await refusals(file), ["Original refusal", "Another refusal"])
})

test("replyPermission answers through the reply route with the agent's reason, and through the session route without one where that is all a client has", async () => {
  const sent = []
  const request = { id: "per_1", sessionID: "ses_member", permission: "bash", patterns: ["sudo true"] }
  await replyPermission({ _client: { post: async (body) => { sent.push(body); return { data: true } } } }, request, "reject", { directory: "/project", message: "Nobody watches this session" })
  assert.deepEqual(sent, [{ url: EXPECTATIONS.routes.replyPermission.replace(/^POST /, ""), path: { requestID: "per_1" }, query: { directory: "/project" },
    body: { reply: "reject", message: "Nobody watches this session" }, headers: { "Content-Type": "application/json" } }])
  await replyPermission({ postSessionIdPermissionsPermissionId: async (body) => { sent.push(body); return { data: true } } }, request, "reject", { directory: "/project" })
  assert.deepEqual(sent[1], { path: { id: "ses_member", permissionID: "per_1" }, query: { directory: "/project" }, body: { response: "reject" } })
})

test("writePart sends the part through the plugin client's request client, and a client without one is skipped", async () => {
  const sent = []
  const part = { id: "prt_1", sessionID: "ses_1", messageID: "msg_1", type: "tool", state: { status: "running", title: "waiting" } }
  await writePart({ _client: { patch: async (request) => { sent.push(request); return { data: request.body } } } }, part, "/project")
  assert.deepEqual(sent, [{ url: EXPECTATIONS.routes.writePart.replace(/^PATCH /, ""), path: { sessionID: "ses_1", messageID: "msg_1", partID: "prt_1" }, query: { directory: "/project" }, body: part }])
  assert.equal(writePart({ session: {} }, part, "/project"), undefined)
})
