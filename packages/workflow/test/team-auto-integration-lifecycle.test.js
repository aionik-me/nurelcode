import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { buildConfig } from "../src/config.js"
import { reviewTask } from "./fixtures/review-task.js"
import { attachSession } from "../src/team-attach.js"
import { useRuntime } from "../src/engine/index.js"

async function root(t, { ready = false, taskTimeoutMs, status = async () => ({ data: {} }) } = {}) {
  const setup = await reviewTask(t, { taskTimeoutMs })
  if (ready) for (const state of ["reviewing", "approved", "testing", "ready"]) await setup.state(state)
  const calls = []
  const client = { session: { status: async (args) => { calls.push(args); return status(args) } } }
  const options = buildConfig(setup.registry, "/tmp/unused-root-lifecycle-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // A terminal UI shows the coordinator: the root starts turns only for attached sessions.
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  return { ...setup, calls, hooks, idle: async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) } }
}

test("an idle coordinator driven by a turn running above it auto-merges its ready task; with no such turn and no terminal UI the task waits", { timeout: 120000 }, async (t) => {
  const setup = await reviewTask(t)
  for (const state of ["reviewing", "approved", "testing", "ready"]) await setup.state(state)
  // A turn of ses_main created and prompted the coordinator, as an API client or a tool in
  // `opencode run` does; no terminal UI shows either session.
  const status = { data: {} }
  const client = { session: { status: async () => status, get: async (args) => ({ data: { id: args.path.id, parentID: args.path.id === setup.coordinator.sessionID ? "ses_main" : undefined } }) } }
  const options = buildConfig(setup.registry, "/tmp/unused-root-lifecycle-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const queued = () => setup.store.records("integration-queue").read(`${setup.task.id}.json`)
  await idle()
  assert.equal(await queued(), undefined, "nothing shows or drives the coordinator, so its work waits")
  status.data = { ses_main: { type: "busy" } }
  await idle()
  assert.equal((await queued())?.taskID, setup.task.id, "the running turn above keeps the idle coordinator attached, so its quiet boundary merges")
})

test("root idle observations coalesce while the SDK status lookup is in flight", { timeout: 120000 }, async (t) => {
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const setup = await root(t, { status: () => { entered.resolve(); return gate.promise } })
  const frames = Array.from({ length: 3 }, () => setup.hooks.dispatch({ event: {
    type: "session.idle", properties: { sessionID: setup.coordinator.sessionID },
  } }))
  const timeout = new AbortController()
  try {
    await Promise.race([(async () => { await entered.promise; await Promise.all(frames.map(frame => frame.delivered)) })(),
      setTimeout(5000, undefined, { signal: timeout.signal }).then(() => { throw new Error("The idle frames did not reach the held SDK lookup") })])
    assert.equal(setup.calls.length, 1, "all three frames are delivered while one status lookup is held")
    gate.resolve({ data: {} })
    await Promise.all(frames.map(frame => frame.settled))
    assert.equal(setup.calls.length, 1, "actual reconciliation completion starts no duplicate lookup")
  } finally {
    timeout.abort()
    gate.resolve({ data: {} })
    await Promise.allSettled(frames.map(frame => frame.settled))
  }
})

test("disposing during status lookup does not enqueue or start automatic integration", { timeout: 120000 }, async (t) => {
  const gate = Promise.withResolvers()
  const setup = await root(t, { ready: true, status: () => gate.promise })
  const job = setup.idle()
  await setTimeout(20)
  const stopping = setup.hooks.dispose?.()
  gate.resolve({ data: {} })
  await job
  await stopping
  assert.equal((await setup.store.records("integration-queue").list()).length, 0)
  assert.equal(typeof setup.hooks.dispose, "function")
})

test("root settlement retries share one timer across overlapping idle events", { timeout: 120000 }, async (t) => {
  const setup = await root(t, { ready: true })
  await setup.idle()
  await Promise.all([setup.idle(), setup.idle()])
  const before = setup.calls.length
  await setTimeout(3300)
  assert.equal(setup.calls.length - before, 1, "one settling task must not fan out multiple full scans")
})

test("root sweep stops SDK observations after plugin disposal", { timeout: 120000 }, async (t) => {
  // The production 10 s sweep interval runs on a simulated clock; its work runs in real time.
  t.mock.timers.enable({ apis: ["setInterval"] })
  const setup = await root(t)
  t.mock.timers.tick(10500)
  for (let wait = 0; setup.calls.length === 0 && wait < 400; wait++) await setTimeout(25)
  assert.equal(setup.calls.length, 1, "the actual production sweep timer fired")
  await setup.hooks.dispose?.()
  t.mock.timers.tick(10500)
  await setTimeout(500)
  assert.equal(setup.calls.length, 1, "no old root timer fires after its teardown boundary")
})

test("another Instance's teardown cannot stop the current root; its own dispose hook does", { timeout: 120000 }, async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const setup = await root(t)
  await setup.hooks.event({ event: { type: "server.instance.disposed", properties: { directory: `${setup.workspace}-other` } } })
  await setup.idle()
  assert.equal(setup.calls.length, 1, "another Instance cannot stop this root")
  await setup.hooks.dispose()
  await setup.idle()
  assert.equal(setup.calls.length, 1, "the current dispose hook stops future sweeps")
  await setup.hooks.dispose()
})

test("fast settlement retries stop at the task's original deadline", { timeout: 120000 }, async (t) => {
  const setup = await root(t, { ready: true })
  // Setup includes real Git and review admission. Advance only the scoped test
  // clock afterward, preserving the task's original frozen allowance/deadline.
  t.mock.timers.enable({ apis: ["Date"], now: setup.task.deadlineAt + 20 })
  await setup.idle()
  // The jump reads as the UI's computer having slept: the heartbeat idle() writes comes after none
  // for longer than an attachment lives, so its session counts as attached anew and the attached
  // folder's watcher starts one pass of its own (src/team-plugin.js watched.at).
  for (let wait = 0; setup.calls.length < 2 && wait < 200; wait++) await setTimeout(25)
  assert.equal(setup.calls.length, 2, "the idle pass, then the one pass the lapsed UI's heartbeat starts")
  await setTimeout(3300)
  assert.equal(setup.calls.length, 2, "an expired task does not keep a fast retry loop alive")
  assert.equal((await setup.store.task(setup.task.id)).deadlineAt, setup.task.deadlineAt)
})
