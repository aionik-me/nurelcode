import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { setTimeout } from "node:timers/promises"
import path from "node:path"
import { toolTimingObserver, toolTimingStore, loadToolTiming, toolTimingLabel, runningToolObserver } from "../src/tool-timing.js"
import { removeLast } from "./fixtures/remove-last.js"

const tick = () => new Promise((resolve) => setImmediate(resolve))
const message = (id = "msg_main", sessionID = "ses_main", agent = "nurel", providerID = "lan", modelID = "glm") => ({ event: { type: "message.updated", properties: { info: { id, sessionID, role: "assistant", agent, providerID, modelID, time: { created: 1 } } } } })
const part = (status, extra = {}) => ({ event: { type: "message.part.updated", properties: { part: { id: "prt_main", sessionID: "ses_main", messageID: "msg_main", callID: "call_reused", tool: "read", type: "tool", ...extra, state: { status, input: { private: "SECRET_ARGUMENT" }, output: "SECRET_OUTPUT", error: "SECRET_ERROR", time: { start: 999999 }, ...extra.state } } } } })
const call = { sessionID: "ses_main", callID: "call_reused", tool: "read" }
function fixture(options = {}) {
  const clock = { now: 0 }
  const records = []
  const observer = toolTimingObserver({ now: () => clock.now, wall: () => 1000 + clock.now, onRecord: (record) => records.push(record), ...options })
  return { observer, clock, records }
}

test("finished tool elapsed uses the first before clock, not progress metadata; records contain no content", async () => {
  const { observer, clock, records } = fixture()
  observer.event(message())
  observer.before(call)
  clock.now = 50
  observer.event(part("running"))
  clock.now = 100
  observer.event(part("running", { state: { time: { start: 1234567 }, metadata: { private: "SECRET_METADATA" } } }))
  clock.now = 150
  observer.after(call)
  clock.now = 155
  observer.event(part("completed"))
  await tick()
  assert.equal(records.length, 1)
  assert.deepEqual([records[0].agent, records[0].reference, records[0].sessionID], ["nurel", "lan/glm", "ses_main"])
  assert.equal(records[0].calls[0].elapsedMs, 150)
  assert.equal(records[0].calls[0].outcome, "completed")
  assert.doesNotMatch(JSON.stringify(records), /SECRET_/)
})

test("errors and interruption finalize without an after hook; repeated call IDs and duplicate events cannot merge turns", async () => {
  const { observer, clock, records } = fixture()
  observer.event(message())
  observer.before(call)
  clock.now = 25
  observer.event(part("error"))
  observer.event(part("error"))
  observer.event(message("msg_next"))
  clock.now = 40
  observer.before(call)
  observer.event(part("error")) // late terminal from the earlier message
  clock.now = 90
  observer.event(part("error", { id: "prt_next", messageID: "msg_next", state: { metadata: { interrupted: true } } }))
  await tick()
  assert.equal(records.length, 2)
  assert.deepEqual(records[1].calls.map((item) => [item.messageID, item.elapsedMs, item.outcome]), [["msg_main", 25, "error"], ["msg_next", 50, "interrupted"]])
})

test("parallel main and child calls stay separate, and idle/deleted sessions drop only their own unfinished joins", async () => {
  const { observer, clock, records } = fixture()
  observer.event(message())
  observer.event(message("msg_child", "ses_child", "code-review", "review", "model"))
  observer.before(call)
  observer.before({ ...call, sessionID: "ses_child" })
  observer.event({ event: { type: "session.idle", properties: { sessionID: "ses_child" } } })
  observer.before({ ...call, sessionID: "ses_child" }) // new before cancels idle cleanup
  observer.event({ event: { type: "session.status", properties: { sessionID: "ses_main", status: { type: "idle" } } } })
  await setTimeout(5100)
  clock.now = 50
  observer.event(part("completed"))
  observer.event(part("completed", { sessionID: "ses_child", messageID: "msg_child", id: "prt_child" }))
  observer.event(message())
  observer.before(call)
  observer.event({ event: { type: "session.deleted", properties: { info: { id: "ses_main" } } } })
  observer.event(part("completed"))
  await tick()
  assert.equal(records.length, 1)
  assert.deepEqual([records[0].agent, records[0].sessionID, records[0].reference], ["code-review", "ses_child", "review/model"])
})

test("native idle-before-abort ordering retains the observed start briefly without inventing completion", async () => {
  const { observer, clock, records } = fixture()
  observer.event(message())
  observer.before(call)
  clock.now = 40
  observer.event({ event: { type: "session.status", properties: { sessionID: "ses_main", status: { type: "idle" } } } })
  observer.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
  await tick()
  assert.equal(records.length, 0, "idle alone is not a terminal tool event")
  clock.now = 300
  observer.event(part("error", { state: { metadata: { interrupted: true } } }))
  observer.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
  await tick()
  assert.equal(records.length, 1)
  assert.equal(records[0].calls[0].elapsedMs, 300)
  assert.equal(records[0].calls[0].outcome, "interrupted")
})

test("missing identities do not invent elapsed times; bounded joins and history limit diagnostics without controlling tools", async () => {
  const { observer, clock, records } = fixture()
  observer.event(part("completed"))
  observer.before(call)
  observer.event(part("completed")) // no assistant metadata
  observer.event(message())
  for (let index = 0; index < 130; index++) observer.before({ ...call, callID: `call_${index}` })
  observer.event(part("completed", { callID: "call_0" }))
  assert.equal(records.length, 0)
  for (let index = 2; index < 130; index++) {
    clock.now++
    observer.event(part("completed", { id: `prt_${index}`, callID: `call_${index}` }))
  }
  await tick()
  assert.equal(records.length, 128)
  assert.equal(records.at(-1).calls.length, 32)
  assert.equal(records.at(-1).calls[0].callID, "call_98")
})

test("unawaited event hooks swallow synchronous and asynchronous sink failures without unhandled rejections", async (t) => {
  const failures = []
  const unhandled = (error) => failures.push(error)
  process.on("unhandledRejection", unhandled)
  t.after(() => process.removeListener("unhandledRejection", unhandled))
  for (const onRecord of [() => { throw new Error("disk full") }, () => Promise.reject(new Error("disk unavailable"))]) {
    const { observer } = fixture({ onRecord })
    observer.event(message())
    observer.before(call)
    assert.equal(observer.event(part("completed")), undefined)
    assert.doesNotThrow(() => observer.event({ event: { type: "message.part.updated", properties: null } }))
    await tick()
  }
  assert.deepEqual(failures, [])
})

test("finalized writes coalesce per agent to one pending snapshot, including after a write fails", async () => {
  const gate = Promise.withResolvers()
  const writes = []
  const store = toolTimingStore("/unused", { write: async (record) => { writes.push(record); if (writes.length === 1) { await gate.promise; throw new Error("disk full") } } })
  const first = store({ agent: "nurel", sequence: 0 })
  for (let sequence = 1; sequence <= 100; sequence++) store({ agent: "nurel", sequence })
  gate.resolve()
  await first
  assert.deepEqual(writes.map((record) => record.sequence), [0, 100])
  await store({ agent: "nurel", sequence: 101 })
  assert.equal(writes.at(-1).sequence, 101)
})

test("tool timing files are atomic latest snapshots and readers filter session/model ownership", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-tools-"))
  removeLast(t, workspace)
  const store = toolTimingStore(workspace)
  const { observer } = fixture({ onRecord: store })
  observer.event(message())
  observer.before(call)
  observer.event(part("completed"))
  await tick()
  await store.flush()
  const record = await loadToolTiming(workspace, "ses_main", "nurel", "lan/glm")
  assert.equal(record.calls[0].tool, "read")
  assert.equal(await loadToolTiming(workspace, "ses_other", "nurel", "lan/glm"), undefined)
  assert.equal(await loadToolTiming(workspace, "ses_main", "nurel", "other/glm"), undefined)
  assert.equal(await loadToolTiming(workspace, "ses_main", "../escape", "lan/glm"), undefined)
  assert.doesNotMatch(await readFile(path.join(workspace, ".nurel/timings/nurel.tools.json"), "utf8"), /SECRET_/)
  const filename = path.join(workspace, ".nurel/timings/nurel.tools.json")
  for (const invalid of ["{", " ".repeat(65537), JSON.stringify({ ...record, calls: [{ ...record.calls[0], elapsedMs: -1 }] }), JSON.stringify({ ...record, calls: Array(33).fill(record.calls[0]) })]) {
    await writeFile(filename, invalid)
    assert.equal(await loadToolTiming(workspace, "ses_main", "nurel", "lan/glm"), undefined)
  }
})

test("running duration is only an observed lower bound and progress cannot reset it", () => {
  let now = 0
  const running = runningToolObserver({ now: () => now })
  const current = part("running").event.properties.part
  running.observe([current])
  now = 12000
  running.observe([{ ...current, state: { status: "running", time: { start: 999999999 } } }])
  assert.deepEqual(running.list("ses_main"), [{ tool: "read", observedMs: 12000 }])
  assert.match(toolTimingLabel(undefined, running.list("ses_main")), /observed running ≥12\.0 s/)
  running.observe([])
  assert.deepEqual(running.list("ses_main"), [])
})

test("workflow displays only the newest five calls, with error/interrupted labels and no totals or guessed queue", () => {
  const calls = Array.from({ length: 8 }, (_, index) => ({ tool: `tool${index}`, elapsedMs: 1000 + index * 100, outcome: index === 7 ? "error" : index === 6 ? "interrupted" : "completed" }))
  const label = toolTimingLabel({ calls })
  assert.match(label, /Recent tools: tool7 1\.7 s \(error\).*tool6 1\.6 s \(interrupted\)/)
  assert.doesNotMatch(label, /tool[0-2]|total|queue/i)
  assert.match(label, /elapsed, includes waits/)
  assert.equal(toolTimingLabel(undefined), undefined)
})
