import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createCommsFeed } from "../src/comms-runtime.js"
import { logTeam } from "../src/team-log.js"

const context = { taskIDs: new Set(["task-a"]), tasks: new Map([["task-a", { agent: "coder" }]]), coordinator: "nurel", sessionIDs: new Set(["ses_main"]) }
const row = (task = "task-a", source = "log:day:1:0") => ({ source, at: "2026-10-14T10:00:00Z", type: "message", task, from: "coordinator", to: task, body: "Update" })
const settle = () => new Promise(resolve => setImmediate(resolve))

test("the feed reads bounded batches only while visible, without replay on reentry", async () => {
  const calls = []
  const timers = new Set()
  const feed = createCommsFeed({ workspace: "/private/fixture", read: (directory, options) => {
    assert.equal(directory, "/private/fixture/.nurel/team")
    assert.equal(options.tailBytes, 262144)
    assert.equal(options.maxBytes, 262144)
    assert.equal(options.maxRows, 500)
    return { read: async () => { calls.push(true); return calls.length === 1 ? [row()] : [] } }
  }, schedule: (fn, ms) => { assert.equal(ms, 2000); timers.add(fn); return fn }, cancel: fn => timers.delete(fn) })
  feed.setContext(context)
  await settle()
  assert.equal(calls.length, 0)
  feed.setVisible(true)
  await settle()
  assert.equal(feed.events().length, 1)
  feed.setVisible(true)
  assert.equal(timers.size, 1)
  feed.setVisible(false)
  assert.equal(timers.size, 0)
  feed.setVisible(true)
  await settle()
  assert.equal(calls.length, 2)
  assert.equal(feed.events().length, 1)
  feed.dispose()
  assert.equal(timers.size, 0)
})

test("inflight reads do not overlap and apply the latest context, never the old session", async () => {
  const pending = Promise.withResolvers()
  const timers = new Set()
  let reads = 0
  const feed = createCommsFeed({ workspace: "/private/fixture", read: () => ({ read: () => { reads++; return pending.promise } }),
    schedule: fn => { timers.add(fn); return fn }, cancel: fn => timers.delete(fn) })
  feed.setContext(context)
  feed.setVisible(true)
  for (const timer of timers) timer()
  feed.setContext({ ...context, taskIDs: new Set(["task-b"]), tasks: new Map([["task-b", { agent: "coder" }]]), sessionIDs: new Set(["ses_other"]) })
  pending.resolve([row("task-a"), row("task-b", "log:day:1:100")])
  await settle()
  assert.equal(reads, 1)
  assert.deepEqual(feed.events().map(event => event.task), ["task-b"])
  feed.setContext(context)
  assert.deepEqual(feed.events().map(event => event.task), ["task-a"], "bounded cached rows resolve a later ownership snapshot")
  feed.dispose()
})

test("dispose suppresses late publishes and errors recover on the next visible poll", async () => {
  const timers = new Set()
  let attempt = 0
  const feed = createCommsFeed({ workspace: "/private/fixture", read: () => ({ read: async () => {
    if (++attempt === 1) throw new Error("log unavailable")
    return [row()]
  } }), schedule: fn => { timers.add(fn); return fn }, cancel: fn => timers.delete(fn) })
  feed.setContext(context)
  const received = []
  feed.onChange(events => received.push(events))
  feed.setVisible(true)
  await settle()
  assert.equal(feed.error, "log unavailable")
  for (const timer of timers) timer()
  await settle()
  assert.equal(feed.error, undefined)
  assert.equal(feed.events().length, 1)
  feed.dispose()
  const count = received.length
  feed.setVisible(true)
  await settle()
  assert.equal(received.length, count)
  assert.equal(timers.size, 0)
})

test("the actual filesystem adapter resolves cached owned rows with bounded text", { timeout: 5000 }, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-comms-feed-"))
  const feed = createCommsFeed({ workspace, schedule: () => 1, cancel: () => {} })
  t.after(async () => { feed.dispose(); await rm(workspace, { recursive: true, force: true }) })
  // The feed reads from yesterday on, so the row is written now rather than at the fixed fixture date.
  await logTeam(path.join(workspace, ".nurel/team"), { ...row(), at: new Date().toISOString(), source: undefined, body: "x".repeat(10_000) })
  const ready = Promise.withResolvers()
  feed.setContext(context)
  feed.onChange(events => { if (events.length) ready.resolve(events) })
  feed.setVisible(true)
  const [event] = await ready.promise
  assert.equal(event.body.length, 2000)
  assert.ok(event.source.startsWith("log:"))
  feed.setContext({ ...context, taskIDs: new Set() })
  assert.deepEqual(feed.events(), [])
  feed.setContext(context)
  assert.equal(feed.events()[0].body.length, 2000)
})

test("a disposed inflight read cannot publish and repeated visibility leaves one reader", async () => {
  const pending = Promise.withResolvers()
  const timers = new Set()
  let factories = 0
  const feed = createCommsFeed({ workspace: "/private/fixture", read: () => { factories++; return { read: () => pending.promise } },
    schedule: fn => { timers.add(fn); return fn }, cancel: fn => timers.delete(fn) })
  feed.setContext(context)
  const received = []
  feed.onChange(events => received.push(events))
  for (let i = 0; i < 10; i++) { feed.setVisible(true); feed.setVisible(false) }
  assert.equal(factories, 1)
  assert.equal(timers.size, 0)
  feed.dispose()
  const count = received.length
  pending.resolve([row()])
  await settle()
  assert.equal(received.length, count)
  assert.deepEqual(feed.events(), [])
})

test("the rows the feed reads reach row listeners unscoped, with threading and lock fields, only as new rows arrive", async () => {
  const timers = new Set()
  const batches = [[{ ...row("task-a"), id: "task-a/000000000002", re: "coordinator-ses/000000000001", urgent: true, intent: "reply" },
    { source: "log:day:1:200", at: "2026-10-14T10:01:00Z", type: "integration-lock", task: "task-z", phase: "queued", target: "main", waitedMs: 60000, timeoutMs: 60000, ownerPID: 7 }], [], [row("task-b", "log:day:1:300")]]
  const feed = createCommsFeed({ workspace: "/private/fixture", read: () => ({ read: async () => batches.shift() ?? [] }),
    schedule: fn => { timers.add(fn); return fn }, cancel: fn => timers.delete(fn) })
  feed.setContext(context)
  const received = []
  const stop = feed.onRows(rows => received.push(rows))
  assert.deepEqual(received, [[]], "a listener starts with what is held")
  feed.setVisible(true)
  await settle()
  assert.equal(received.length, 2)
  assert.deepEqual(received[1].map(item => [item.re, item.urgent, item.intent]), [["coordinator-ses/000000000001", true, "reply"], [undefined, undefined, undefined]])
  assert.deepEqual([received[1][1].task, received[1][1].phase, received[1][1].target, received[1][1].waitedMs, received[1][1].timeoutMs, received[1][1].ownerPID],
    ["task-z", "queued", "main", 60000, 60000, undefined], "a row outside the scope stays, without fields the view does not use")
  for (const timer of timers) timer()
  await settle()
  assert.equal(received.length, 2, "a poll that read nothing new tells nobody")
  for (const timer of timers) timer()
  await settle()
  assert.deepEqual(received[2].map(item => item.source), ["log:day:1:0", "log:day:1:200", "log:day:1:300"])
  stop()
  feed.dispose()
  assert.equal(feed.onRows(() => assert.fail("a disposed feed has no rows to offer"))(), undefined)
})

test("quiet polls reuse normalized log events while live calls, new rows and ownership still refresh", async (t) => {
  const timers = new Set()
  const batches = [[row()], [], [], [{ ...row(), body: "New log body" }], new Error("log unavailable"), []]
  const parts = [{ id: "part-live", sessionID: "ses_main", type: "tool", tool: "task", state: { status: "running",
    input: { subagent_type: "helper", prompt: "Live work" }, time: { start: Date.parse("2026-10-14T10:01:00Z") } } }]
  const feed = createCommsFeed({ workspace: "/private/fixture", read: () => ({ read: async () => {
    const next = batches.shift()
    if (next instanceof Error) throw next
    return next ?? []
  } }), schedule: (run) => { timers.add(run); return run }, cancel: (run) => timers.delete(run) })
  t.after(() => feed.dispose())
  feed.setContext({ ...context, parts })
  feed.setVisible(true)
  await settle()
  const original = feed.events().find((event) => event.source.startsWith("log:"))
  for (const timer of timers) timer()
  await settle()
  assert.equal(feed.events().find((event) => event.source.startsWith("log:")), original, "an unchanged row is not normalized and allocated again")
  parts[0].state.status = "completed"
  parts[0].state.time.end = Date.parse("2026-10-14T10:02:00Z")
  parts[0].state.output = "Fresh result"
  feed.setContext({ ...context, parts })
  for (const timer of timers) timer()
  await settle()
  assert.equal(feed.events().find((event) => event.kind === "result").body, "Fresh result", "live parts refresh even when no log row arrived")
  assert.equal(feed.events().find((event) => event.source.startsWith("log:")), original)
  feed.setContext({ ...context, coordinator: "new-main", parts })
  assert.equal(feed.events().find((event) => event.source.startsWith("log:")).from, "new-main", "cached rows resolve new ownership")
  for (const timer of timers) timer()
  await settle()
  const updated = feed.events().find((event) => event.source.startsWith("log:"))
  assert.equal(updated.body, "New log body", "a new observation of the same source replaces its cached event")
  assert.equal(updated.from, "new-main")
  for (const timer of timers) timer()
  await settle()
  assert.equal(feed.error, "log unavailable")
  for (const timer of timers) timer()
  await settle()
  assert.equal(feed.error, undefined, "an empty successful poll clears a read error")
  assert.equal(feed.events().find((event) => event.source.startsWith("log:")), updated)
})
