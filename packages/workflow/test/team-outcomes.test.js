import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { teamStats } from "../src/team-stats.js"
import { launchRecord, learnedModels, outcomeTable, readOutcomes, recordOutcomes } from "../src/team-outcomes.js"
import { appendTiming } from "../src/timing-log.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const DAY = 86400000

// A team store with a long history, in real files: recorded outcomes, ended tasks that never got
// one, and two days of large timing logs. ended() ends real tasks now, which the next pass records.
async function history(t, { outcomes = 1200, archived = 2000, logMiB = 16 } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-outcomes-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const now = Date.now()
  const id = (index) => `task-${index.toString(16).padStart(32, "0")}`
  const models = ["lan/writer", "lan/coder", "cloud/large"]
  const profiles = ["focused", "standard", "deep"]
  const files = [
    ...Array.from({ length: outcomes }, (_, index) => [path.join(store.directory, "outcomes", `${id(index)}.json`), JSON.stringify({ version: 1, taskID: id(index),
      agent: "coder", model: models[index % 3], kind: "implement", profile: profiles[index % 3], createdAt: now - (index + 2) * 60000, endedAt: now - (index + 1) * 60000,
      minutes: index % 40, requests: 12, toolCalls: 30, reviewRounds: index % 3, outcome: index % 4 ? "merged" : "cancelled", success: index % 4 !== 0,
      usage: [{ role: "coder", model: models[index % 3], requests: 12, output: 900, thinking: 300, streamedOutput: 800 + index, outputMs: 20000 + index }] })]),
    // Ended tasks of an older layout that never got an outcome: only ever listed and looked at.
    ...Array.from({ length: archived }, (_, index) => [path.join(store.directory, "archive", `${id(outcomes + index)}.json`), "{}"]),
    // Model requests of other sessions: a reader that parses a day's log in one go holds the event loop.
    ...[now, now - DAY].map((at, day) => [path.join(workspace, ".nurel", "timing-log", `${new Date(at).toISOString().slice(0, 10)}.jsonl`),
      `${JSON.stringify({ at: at - day, agent: "coder", kind: "model", session: "ses_other", ms: 1200, outputTokens: 400, reasoningTokens: 100, firstOutputMs: 300, model: "lan/writer" })}\n`
        .repeat(Math.ceil(logMiB * 1024 * 1024 / 190))]),
  ]
  await mkdir(path.join(store.directory, "outcomes"), { recursive: true })
  await mkdir(path.join(workspace, ".nurel", "timing-log"), { recursive: true })
  for (let start = 0; start < files.length; start += 100) await Promise.all(files.slice(start, start + 100).map(([file, text]) => writeFile(file, text)))
  const ended = async (count) => {
    for (let index = 0; index < count; index++) {
      const task = await store.createTask({ coordinator, title: `Ended ${index}`, prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40),
        snapshot: { ...snapshot(`ended-${index}`), work: { kind: "implement", profile: "focused", by: "main", tier: "T1", domain: null, effort: { level: null } } } })
      await store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
    }
  }
  const recorded = async () => (await readdir(path.join(store.directory, "outcomes"))).length
  return { workspace, store, ended, recorded }
}

// Whether the process stays quiet, no file system request or queued immediate, for 150 ms once settle
// ms have passed: what a launch that left its gathering running cannot do.
async function quietAfter(settle) {
  await timers.setTimeout(settle)
  const until = performance.now() + 150
  while (performance.now() < until) {
    if (process.getActiveResourcesInfo().some((name) => /^(FS|File)|^CloseReq$|^Immediate$/.test(name))) return false
    await timers.setTimeout(5)
  }
  return true
}

test("launch reads the team's record at once, however long the history, and finished tasks keep it current", { timeout: 120000 }, async (t) => {
  const setup = await history(t)
  // nurelcode team stats refreshes everything; tasks that end afterwards wait for the next pass.
  await teamStats(setup.store)
  // Reading the history is the work a launch that rebuilt the record would do: the launch takes a
  // fraction of it, measured here on the same machine at the same time.
  const reading = performance.now()
  const learned = learnedModels(await readOutcomes(setup.store))
  const read = performance.now() - reading
  await setup.ended(3)
  const recorded = await setup.recorded()
  const started = performance.now()
  const launched = await launchRecord(setup.workspace)
  const elapsed = performance.now() - started
  assert.ok(elapsed < read / 2, `launch took ${Math.round(elapsed)} ms, reading the history ${Math.round(read)} ms`)
  assert.deepEqual(launched, learned, "the capability card reads what it always read")
  assert.equal(await setup.recorded(), recorded, "launch records nothing itself")
  // The root records tasks as they end, and the record follows.
  assert.equal(await recordOutcomes(setup.store), 3)
  assert.deepEqual(await launchRecord(setup.workspace), learnedModels(await readOutcomes(setup.store)))
})

test("a launch that gives up stops building the record and leaves no work behind", { timeout: 120000 }, async (t) => {
  // Outcomes recorded before the team kept its record: the first launch has to build it.
  const setup = await history(t)
  await setup.ended(3)
  const recorded = await setup.recorded()
  // A launch whose building won the race would return the record.
  assert.equal(await launchRecord(setup.workspace, { timeoutMs: 20 }), undefined, "launch gave up on time")
  assert.equal(await quietAfter(100), true, "nothing the launch started still reads or writes files")
  assert.equal(await setup.recorded(), recorded, "no outcome was recorded after it gave up")
})

// The inference team's comparison (their contract, section 4): fewer compactions and watchdog stops at
// equal task success. An outcome says how many of its coder's replies the gateway ran in extend.
test("a coding task's outcome counts the replies its gateway ran in extend, so success with and without can be compared", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-outcomes-extend-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ coordinator, title: "Extend", prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40),
    snapshot: { ...snapshot("coder"), work: { kind: "implement", profile: "focused", by: "main", tier: "T1", domain: null, effort: { level: null } } } })
  await mkdir(task.worktree, { recursive: true })
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  const request = (thinking) => appendTiming(workspace, { kind: "model", at: Date.now(), agent: "coder", session: "ses_coder", reference: "lan/writer", ms: 1000, ...thinking ? { thinking, outputTokens: 400, firstOutputMs: 100, ...(thinking.mode === "guard" ? { attemptOffsetMs: 600, outputMs: 300 } : {}) } : {} })
  await request({ mode: "extend", usage: { v: 2, mode: "extend", folds: 2 } })
  await request({ mode: "guard", usage: { v: 2, mode: "guard", folds: 0 } })
  await request()
  await store.transition(task.id, { revision: bound.revision, state: "cancelled", phase: "ended" })
  assert.equal(await recordOutcomes(store), 1)
  const [outcome] = await readOutcomes(store)
  assert.deepEqual([outcome.usage[0].requests, outcome.usage[0].extended], [3, 1])
  assert.deepEqual([outcome.usage[0].outputRequests, outcome.usage[0].output], [2, 800])
  assert.equal(outcome.usage[0].outputMs, 1200, "the stopped attempt adds no decode time to its successor")
  assert.equal(outcomeTable([outcome])[0].output, null, "a partial sum is not a complete task total")
  assert.deepEqual([outcome.usage[0].thinkingRequests, outcome.usage[0].thinking, outcome.usage[0].measuredOutput], [0, null, 0])
})

test("specialty outcomes count checked work without misattributing a switched model, failed gate or user cancellation", async (t) => {
  const { specialtyResult } = await import("../src/team-outcomes.js")
  const { store } = await history(t, { outcomes: 0, archived: 0, logMiB: 0 })
  const id = "review-" + "a".repeat(32)
  const task = { id: "task-" + "b".repeat(32), snapshot: { routing: { identity: "iris", engine: "iris", specialties: ["ui"] } },
    reviewHistory: [id], state: "merged", counters: { reviewRounds: 1 } }
  const read = (folder, name) => store.records(folder).read(name)
  const served = (model) => ({ gateway: { attempts: [{ matched: true, model, dispatched: "true" }] } })
  const result = (...requests) => specialtyResult(task, requests, read)
  const gate = store.records("review-checks/" + id)
  await gate.write("test.json", { taskID: task.id, status: "passed" })
  assert.equal((await result(served("iris"))).firstPass, true)
  await gate.write("test.json", { taskID: task.id, status: "passed", previousAttempts: [{ status: "failed" }] })
  assert.deepEqual(await result(served("iris")), { specialtyModel: "iris", specialties: ["ui"], firstPass: false, failedChecks: 1 })
  assert.deepEqual(await result(served("iris"), served("other")), {})
  assert.deepEqual(await result(), {})
  task.state = "cancelled"
  assert.deepEqual(await result(served("iris")), {})
})
