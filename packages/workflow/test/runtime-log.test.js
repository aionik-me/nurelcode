import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { PLUGIN_FAILURE, RUNTIME_LOG_VARIABLE, closeRuntimeLog, openRuntimeLog, recentPluginFailures, runtimeLogHeadline } from "../src/runtime-log.js"
import { hooks } from "../src/engine/index.js"
import { startupTimed } from "../src/startup.js"
import { removeLast } from "./fixtures/remove-last.js"

test("a launch's runtime error output goes to its own private file; an empty one is removed, ten are kept, and the end is returned to print", async (t) => {
  const state = await mkdtemp(path.join(tmpdir(), "nurel-runtime-log-"))
  removeLast(t, state)
  const folder = path.join(state, "nurelcode", "runtime-logs")
  const quiet = await openRuntimeLog({ XDG_STATE_HOME: state }, new Date(Date.UTC(2026, 9, 20, 21, 0, 0)))
  assert.equal(await closeRuntimeLog(quiet), undefined)
  assert.deepEqual(await readdir(folder), [], "a launch that wrote nothing leaves nothing")
  const ended = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  assert.deepEqual(await once(ended, "exit"), [0, null])
  for (const minute of Array.from({ length: 11 }, (_, index) => index)) await writeFile(path.join(folder, `2026-10-20T20-${String(minute).padStart(2, "0")}-00-000Z-${ended.pid}.log`), "old\n")
  const log = await openRuntimeLog({ XDG_STATE_HOME: state }, new Date(Date.UTC(2026, 9, 20, 21, 1, 0)))
  await log.handle.write("TypeError: undefined is not an object\n    at <anonymous> (worker.js:312979:17)\n")
  assert.equal((await readdir(folder)).length, 10, "the ten latest are kept, this one among them")
  const printed = await closeRuntimeLog(log)
  assert.match(printed, /^The runtime reported:\nTypeError: undefined is not an object\n {4}at <anonymous>/)
  assert.ok(printed.endsWith(`Full log: ${log.file}\n`))
  assert.ok((await readdir(folder)).includes(path.basename(log.file)), "kept for the user to read")
})

test("opening another runtime log keeps an older launch's live stderr path readable", async (t) => {
  const state = await mkdtemp(path.join(tmpdir(), "nurel-live-runtime-log-"))
  removeLast(t, state)
  const logs = []
  t.after(() => Promise.all(logs.map((log) => closeRuntimeLog(log))))
  for (const minute of Array.from({ length: 11 }, (_, index) => index))
    logs.push(await openRuntimeLog({ XDG_STATE_HOME: state }, new Date(Date.UTC(2026, 9, 20, 21, minute))))
  await logs[0].handle.write("Error: older launch is still working\n")
  assert.equal(await readFile(logs[0].file, "utf8"), "Error: older launch is still working\n", "the TUI still reads the file Native stderr writes")
})

// The runtime's server swallows what its plugins throw: a NurelCode plugin that failed left no line.
test("a plugin that fails to start or in a hook is noted in the runtime log, once a minute per failure, and the runtime sees the same failure", async (t) => {
  const state = await mkdtemp(path.join(tmpdir(), "nurel-plugin-failures-"))
  removeLast(t, state)
  const log = await openRuntimeLog({ XDG_STATE_HOME: state })
  t.after(() => log.handle.close())
  const previous = process.env[RUNTIME_LOG_VARIABLE]
  process.env[RUNTIME_LOG_VARIABLE] = log.file
  t.after(() => {
    if (previous === undefined) delete process.env[RUNTIME_LOG_VARIABLE]
    if (previous !== undefined) process.env[RUNTIME_LOG_VARIABLE] = previous
  })
  const lines = async (count) => {
    for (let waited = 0; waited < 3000; waited += 20) {
      const found = (await readFile(log.file, "utf8")).split("\n").filter((line) => line.startsWith(PLUGIN_FAILURE))
      if (found.length >= count) return found
      await setTimeout(20)
    }
    return (await readFile(log.file, "utf8")).split("\n").filter((line) => line.startsWith(PLUGIN_FAILURE))
  }
  const thrown = new TypeError("Cannot read properties of undefined (reading 'parts')")
  const rejected = new Error(`The cutoff store refused sk-${"a".repeat(40)}`)
  const failing = startupTimed("failing-probe-plugin", async () => hooks({
    onEvent: () => { throw thrown },
    rewriteHistory: async () => { throw rejected },
    sampling: () => 42,
    userMessage: async () => { throw new Error("A refusal is the hook's answer") },
  }))
  const built = await failing({}, {})
  assert.throws(() => built.event({ event: { type: "session.idle" } }), (error) => error === thrown, "a hook that throws at once still throws at once")
  await assert.rejects(built["experimental.chat.messages.transform"]({}, { messages: [] }), (error) => error === rejected)
  assert.equal(built["chat.params"]({}, {}), 42, "a value comes back as it was")
  await assert.rejects(built["chat.message"]({ sessionID: "ses" }, { message: {}, parts: [] }), /refusal/)
  assert.throws(() => built.event({ event: { type: "session.idle" } }), (error) => error === thrown)
  // The hooks' failures are written before the start's is: a note is appended as its write comes up, so
  // the log's last line is the last failure only once the earlier ones are in it.
  await lines(2)
  const starting = startupTimed("broken-start-plugin", async () => { throw new Error("The registry could not be read") })
  await assert.rejects(starting({}, {}), /could not be read/)
  const noted = await lines(3)
  assert.equal(noted.length, 3, "the same failure again within a minute adds nothing, and a refusal is no failure")
  assert.match(noted.find((line) => line.includes(" event:")), / failing-probe-plugin event: TypeError: Cannot read properties of undefined \(reading 'parts'\) \(at /)
  assert.match(noted.find((line) => line.includes("transform")), /failing-probe-plugin experimental\.chat\.messages\.transform: Error: The cutoff store refused \[…\]/)
  assert.ok(!noted.some((line) => line.includes("a".repeat(24))), "a key-like run never reaches the log")
  assert.match(noted.find((line) => line.includes("init")), / broken-start-plugin init: Error: The registry could not be read/)
  // nurelcode doctor says so.
  const recent = await recentPluginFailures({ env: { XDG_STATE_HOME: state } })
  assert.equal(recent.count, 3)
  assert.equal(recent.file, log.file)
  assert.match(recent.latest, /broken-start-plugin init/)
  assert.equal(await recentPluginFailures({ env: { XDG_STATE_HOME: state }, now: Date.now() + 2 * 86400000 }), undefined, "older than a day is not recent")
})

test("the notice names the error, not a stack frame, clipped to a line", () => {
  assert.equal(runtimeLogHeadline("\n    at evaluate (worker.js:10465:32)\nRangeError: Maximum call stack size exceeded\n"), "RangeError: Maximum call stack size exceeded")
  assert.equal(runtimeLogHeadline("    at runLoop (worker.js:10495:109)\n"), undefined)
  assert.equal(runtimeLogHeadline(`Error: ${"x".repeat(300)}`).length, 160)
})
