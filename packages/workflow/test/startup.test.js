import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { STARTUP_VARIABLE, beginStartup, formatStartup, readStartups, releaseStartup, startupFolder, startupMark, startupReport, startupStep, startupTimed } from "../src/startup.js"
import { runtimeEnv } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

// Marks are written once the work that made them yields; a check waits for them.
async function until(read, done) {
  for (let tries = 0; tries < 200; tries++) {
    const value = await read()
    if (done(value)) return value
    await sleep(10)
  }
  assert.fail("the timeline was not written")
}

const stateFolder = async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-startup-"))
  removeLast(t, folder)
  return folder
}

test("a launch's marks wait until its runtime starts, then each step lands in the launch's timeline with when and how long", async (t) => {
  const env = { XDG_STATE_HOME: await stateFolder(t) }
  const origin = Date.now() - 500
  const file = beginStartup({ workspace: "/work/3d", terminal: true }, { env, pid: 4242, origin })
  assert.equal(path.dirname(file), startupFolder(env))
  startupMark("launcher", "cli loaded", { at: origin + 60 })
  assert.equal(await startupStep("launcher", "registry", () => sleep(20).then(() => "loaded")), "loaded", "a step resolves as its work does")
  await sleep(20)
  assert.equal(await readFile(file, "utf8").catch(() => undefined), undefined, "a launch that never starts its runtime writes nothing")
  assert.equal(releaseStartup(), file, "the runtime is told the timeline's file")
  startupMark("launcher", "spawn", { runtime: "1.19.3", child: 4243 })
  const plugin = startupTimed("fixture-plugin", async (input, options) => ({ input, options }))
  assert.deepEqual(await plugin(1, 2), { input: 1, options: 2 }, "a timed plugin is called as it was")
  await plugin(3, 4)
  const lines = await until(() => readFile(file, "utf8").then((text) => text.trim().split("\n").map((line) => JSON.parse(line)), () => []), (read) => read.length >= 6)
  assert.deepEqual(lines.map((line) => line.name).sort(), ["cli loaded", "fixture-plugin init", "fixture-plugin loaded", "launch", "registry", "spawn"],
    "the plugin's start is timed once, on the first Instance it serves")
  const named = Object.fromEntries(lines.map((line) => [line.name, line]))
  assert.deepEqual([named.launch.at, named.launch.pid, named.launch.workspace, named.launch.by], [Math.round(origin), 4242, "/work/3d", "launcher"])
  assert.ok(named.registry.ms >= 15 && named.registry.at <= Date.now())
  assert.deepEqual([named["fixture-plugin init"].by, typeof named["fixture-plugin init"].ms], ["server", "number"])
})

test("the report puts each launch's steps on its own timeline, leaves out a later Instance and names the slowest steps", async (t) => {
  const env = { XDG_STATE_HOME: await stateFolder(t) }
  const folder = startupFolder(env)
  await mkdir(folder, { recursive: true })
  const start = Date.parse("2026-10-21T22:27:55.000Z")
  const latest = [
    { at: start, by: "launcher", name: "launch", workspace: "/work/3d" },
    { at: start + 90, by: "launcher", name: "launch screen" },
    { at: start + 100, by: "launcher", name: "registry", ms: 6 },
    { at: start + 400, by: "launcher", name: "spawn", runtime: "1.19.3" },
    { at: start + 3900, by: "tui", name: "tui first frame" },
    { at: start + 6000, by: "server", name: "team-plugin loaded" },
    { at: start + 6100, by: "server", name: "team-plugin init", ms: 860 },
    { at: start + 14000, by: "tui", name: "chat shown" },
    // A task's Instance long after the chat showed is no part of this launch's start.
    { at: start + 120000, by: "server", name: "council-plugin init", ms: 5000 },
  ]
  // A line cut short by a crash is skipped.
  await writeFile(path.join(folder, "2026-10-21T22-27-55-000Z-100.jsonl"), `${latest.map((line) => JSON.stringify(line)).join("\n")}\n{"at":`)
  await writeFile(path.join(folder, "2026-10-21T22-20-00-000Z-99.jsonl"), `${[{ at: start - 475000, by: "launcher", name: "launch" },
    { at: start - 474000, by: "launcher", name: "registry", ms: 1200 }].map((line) => JSON.stringify(line)).join("\n")}\n`)
  const report = startupReport(await readStartups({ env, launches: 5 }))
  assert.equal(report.launches.length, 2)
  const [newest, earlier] = report.launches
  assert.deepEqual([newest.workspace, newest.runtime, newest.screenMs, newest.spawnMs, newest.firstFrameMs, newest.chatMs], ["/work/3d", "1.19.3", 90, 400, 3900, 14000])
  assert.deepEqual(newest.steps.map((step) => [step.by, step.name, step.startMs, step.ms]), [["launcher", "registry", 100, 6], ["server", "team-plugin init", 6100, 860]])
  assert.equal(earlier.chatMs, undefined, "a launch whose chat never showed says so")
  assert.deepEqual(report.slowest.map((step) => [step.name, step.ms, step.launches]), [["registry", 1200, 2], ["team-plugin init", 860, 1]], "a step's slowest time across launches")
  const text = formatStartup(report)
  assert.match(text, /screen 90 ms · runtime started 400 ms · first frame 3\.9 s · chat 14\.0 s/)
  assert.match(text, /\+6\.1 s {2}server {3}team-plugin init \(860 ms\)/)
  assert.match(text, /chat not shown/)
  assert.doesNotMatch(text, /council-plugin/)
  assert.equal(startupReport(await readStartups({ env, launches: 1 })).launches.length, 1, "only the latest launches are read")
  assert.match(formatStartup(startupReport([])), /No launch has been timed yet/)
})

test("the latest 20 timelines are kept, and only the runtime a launch starts writes to its timeline", async (t) => {
  const env = { XDG_STATE_HOME: await stateFolder(t) }
  const folder = startupFolder(env)
  await mkdir(folder, { recursive: true })
  for (let day = 1; day <= 22; day++)
    await writeFile(path.join(folder, `2026-09-${String(day).padStart(2, "0")}T10-00-00-000Z-${day}.jsonl`), `${JSON.stringify({ at: day, by: "launcher", name: "launch" })}\n`)
  const file = beginStartup({ terminal: true }, { env, pid: 7, origin: Date.parse("2026-10-21T10:00:00.000Z") })
  releaseStartup()
  const names = await until(() => readdir(folder), (read) => read.length === 20 && read.includes(path.basename(file)))
  assert.ok(!names.includes("2026-09-01T10-00-00-000Z-1.jsonl") && names.includes("2026-09-04T10-00-00-000Z-4.jsonl"), "the oldest go first")
  assert.equal(runtimeEnv({ [STARTUP_VARIABLE]: "/inherited.jsonl" }, { cwd: "/project" })[STARTUP_VARIABLE], undefined,
    "a runtime a plugin starts does not write into the launch that started its parent")
  assert.equal(runtimeEnv({}, { cwd: "/project", startup: file })[STARTUP_VARIABLE], file)
})

test("a launch outside a terminal (a test's, a script's) records no timeline, so the user's own launches stay among the kept", async (t) => {
  const env = { XDG_STATE_HOME: await stateFolder(t) }
  assert.equal(beginStartup({ workspace: "/tmp/fixture", terminal: false }, { env, pid: 9 }), undefined)
  startupMark("launcher", "cli loaded")
  assert.equal(releaseStartup(), undefined, "the runtime is named no timeline")
  await sleep(30)
  assert.deepEqual(await readdir(startupFolder(env)).catch(() => []), [])
})
