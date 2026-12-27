import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import teamPlugin from "../src/team-plugin.js"
import { buildConfig } from "../src/config.js"
import { createTaskRunner } from "../src/team-runner.js"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { reviewTask } from "./fixtures/review-task.js"
import userWaitingPlugin from "../src/user-waiting-plugin.js"

test("a repeated single-task status keeps its public task fields", async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await Promise.allSettled([lifecycle.pending, lifecycle.transition]); await lifecycle.hooks?.dispose?.() })
  const setup = await team(t)
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-review.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, options)
  lifecycle.controller = new AbortController()
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal }).then(JSON.parse)
  const first = await query()
  assert.equal(first.id, setup.task.id)
  const task = await setup.store.task(setup.task.id)
  lifecycle.transition = setTimeout(50).then(() => setup.store.transition(task.id, { revision: task.revision, state: "fixing", phase: "fixing" }))
  const second = await (lifecycle.pending = query())
  await lifecycle.transition
  assert.equal(second.id, first.id, "adding a wait note must preserve the single-task result fields")
})

test("aborting a waiting status call stops further Native observation", async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await Promise.allSettled([lifecycle.pending, lifecycle.transition]); await lifecycle.hooks?.dispose?.() })
  const setup = await team(t)
  lifecycle.controller = new AbortController()
  const calls = { beforeAbort: 0, afterAbort: 0 }
  const observed = Promise.withResolvers()
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-review.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async (request) => {
    if (request.query.directory === setup.task.worktree) {
      calls[lifecycle.controller.signal.aborted ? "afterAbort" : "beforeAbort"]++
      observed.resolve()
    }
    return { data: { ses_coder: { type: "busy" } } }
  } } } }, options)
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal }).then(JSON.parse)
  await query()
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  assert.equal(held.acquired, true)
  await runner.markStop(held.ticket, { status: "unconfirmed", detail: "Private fake Native remains busy" })
  lifecycle.pending = query()
  await observed.promise
  await setTimeout(100)
  assert.ok(calls.beforeAbort >= 1, "the real broker status inspected its recorded unconfirmed Native stop")
  lifecycle.controller.abort(new Error("Private status call cancelled"))
  const outcome = await lifecycle.pending.then(() => ({ returned: true }), (error) => ({ returned: false, error: { name: error.name, message: error.message } }))
  if (!outcome.returned) assert.match(outcome.error.name + " " + outcome.error.message, /abort|cancel/i)
  assert.equal(calls.afterAbort, 0, "a cancelled poll must not start another SDK observation")
})

test("root disposal settles its newly introduced status wait", async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await Promise.allSettled([lifecycle.pending, lifecycle.transition]); await lifecycle.hooks?.dispose?.() })
  const setup = await team(t)
  lifecycle.controller = new AbortController()
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-review.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, options)
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal })
  await query()
  lifecycle.pending = query().then(() => ({ returned: true }), (error) => ({ returned: false, error }))
    .finally(() => { lifecycle.finished = true })
  await setTimeout(100)
  await lifecycle.hooks.dispose()
  await setTimeout(50)
  assert.equal(Boolean(lifecycle.finished), true, "dispose must settle or cancel the wait before returning")
  const outcome = await lifecycle.pending
  if (!outcome.returned) assert.match(outcome.error.name + " " + outcome.error.message, /abort|cancel/i)
})

test("manual task status does not promise the automatic wake needed by its advice", async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await Promise.allSettled([lifecycle.pending, lifecycle.transition]); await lifecycle.hooks?.dispose?.() })
  const setup = await reviewTask(t, { merge: "manual" })
  assert.equal((await setup.store.task(setup.task.id)).snapshot.team.merge, "manual")
  lifecycle.controller = new AbortController()
  const options = buildConfig(setup.registry, "/tmp/unused-status-manual-review.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, options)
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal }).then(JSON.parse)
  await query()
  lifecycle.transition = setTimeout(50).then(() => setup.state("reviewing"))
  const result = await (lifecycle.pending = query())
  await lifecycle.transition
  const misleadingAdvice = !/manual/i.test(result.note) && /end your turn[;:] the team wakes you/.test(result.note)
  assert.equal(misleadingAdvice, false, "manual review/integration needs an explicit coordinator action")
})

for (const cancellation of ["caller", "root"]) test(`${cancellation} cancellation settles an in-flight status observation without confirming the coder stopped`, async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await lifecycle.hooks?.dispose?.(); await lifecycle.pending })
  const setup = await team(t)
  lifecycle.controller = new AbortController()
  const observed = Promise.withResolvers()
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-inflight.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async (request) => {
    if (request.query.directory !== setup.task.worktree) return { data: {} }
    return new Promise((resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
      observed.resolve(request.signal)
    })
  } } } }, options)
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  assert.equal(held.acquired, true)
  await runner.markStop(held.ticket, { status: "unconfirmed", detail: "Private observation has not confirmed idle" })
  lifecycle.pending = lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, {
    sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal,
  }).then(() => ({ returned: true }), (error) => ({ returned: false, error }))
  const signal = await observed.promise
  if (cancellation === "caller") lifecycle.controller.abort(new DOMException("Status caller cancelled", "AbortError"))
  if (cancellation === "root") await lifecycle.hooks.dispose()
  const outcome = await lifecycle.pending
  assert.equal(outcome.returned, false)
  assert.equal(outcome.error.name, "AbortError")
  assert.equal(signal.aborted, true)
  assert.equal(signal.reason.name, "AbortError", "caller/disposal cancellation reaches the SDK before its separate timeout")
  const after = await runner.inspect(setup.task.id)
  assert.equal(after.record.status, "active")
  assert.equal(after.record.nativeStop.status, "unconfirmed", "cancelling observation is not evidence that the coder stopped")
})

test("an already-cancelled or disposed status call starts no SDK observation", async (t) => {
  const lifecycle = {}
  t.after(() => lifecycle.hooks?.dispose?.())
  const setup = await team(t)
  const calls = []
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-precancelled.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async (request) => {
    calls.push(request)
    return { data: {} }
  } } } }, options)
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  await runner.markStop(held.ticket, { status: "unconfirmed", detail: "Private pending stop" })
  const controller = new AbortController()
  controller.abort(new DOMException("Already cancelled", "AbortError"))
  await assert.rejects(lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, {
    sessionID: setup.coordinator.sessionID, abort: controller.signal,
  }), { name: "AbortError" })
  const pending = lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, {
    sessionID: setup.coordinator.sessionID, abort: new AbortController().signal,
  })
  const rejected = assert.rejects(pending, { name: "AbortError" })
  await lifecycle.hooks.dispose()
  await rejected
  await assert.rejects(lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, {
    sessionID: setup.coordinator.sessionID,
  }), { name: "AbortError" })
  assert.equal(calls.length, 0)
})

test("an unchanged repeated status ends at its deadline even when wall time is frozen", { timeout: 45000 }, async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await lifecycle.pending; await lifecycle.hooks?.dispose?.() })
  const setup = await team(t)
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-deadline.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, options)
  lifecycle.controller = new AbortController()
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, {
    sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal,
  }).then(JSON.parse)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const first = await query()
  const started = performance.now()
  const result = await (lifecycle.pending = query())
  assert.ok(performance.now() - started >= 29000, "the repeated call really waits for a change")
  assert.ok(performance.now() - started < 35000, "wall-clock changes cannot extend the bounded status wait")
  assert.equal(result.id, first.id)
  assert.equal(result.state, first.state)
  assert.match(result.note, /^No task changed state in 30 s\./)
})

for (const change of ["phase", "execution", "wake-error"]) test(`a repeated status immediately reports a ${change} change found by its first read`, { timeout: 45000 }, async (t) => {
  const lifecycle = {}
  t.after(async () => { lifecycle.controller?.abort(); await Promise.allSettled([lifecycle.pending]); await lifecycle.hooks?.dispose?.() })
  const setup = await team(t)
  lifecycle.controller = new AbortController()
  const native = { busy: true }
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-execution.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: native.busy ? { ses_coder: { type: "busy" } } : {} }) } } }, options)
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  assert.equal(held.acquired, true)
  await runner.markStop(held.ticket, { status: "unconfirmed", detail: "Private status test has no idle evidence yet" })
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, {
    sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal,
  }).then(JSON.parse)
  const first = await query()
  assert.equal(first.execution.runner, "active")
  assert.equal(first.execution.nativeStop.status, "unconfirmed")
  if (change === "phase") {
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state: "fixing", phase: "fixing" })
  }
  if (change !== "wake-error") native.busy = false
  if (change === "wake-error") await setup.store.records("wake-errors").write(`${setup.task.id}.json`, {
    taskID: setup.task.id, at: Date.now(), detail: "Private wake transmission refused",
  })
  const second = await (lifecycle.pending = query())
  if (change === "wake-error") assert.equal(second.execution.wakeError, "Private wake transmission refused")
  if (change !== "wake-error") {
    assert.equal(second.execution.runner, "interrupted")
    assert.equal(second.execution.nativeStop.status, "confirmed")
  }
  if (change !== "phase") assert.deepEqual([second.state, second.phase], [first.state, first.phase])
  assert.equal(second.note, undefined, "a change already observed by the first read must not enter the unchanged-state wait")
})

test("a repeated status stops waiting as soon as the user writes to the coordinator", { timeout: 45000 }, async (t) => {
  const lifecycle = {}
  const users = await userWaitingPlugin({}, {})
  const setup = await team(t)
  // Main's next request carries the message, so later waits in this process wait again.
  t.after(async () => { await users["chat.params"]({ sessionID: setup.coordinator.sessionID, message: { id: "msg_user" } }, {}); lifecycle.controller?.abort(); await Promise.allSettled([lifecycle.pending]); await lifecycle.hooks?.dispose?.() })
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-user.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  lifecycle.hooks = await teamPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, options)
  lifecycle.controller = new AbortController()
  const query = () => lifecycle.hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID, abort: lifecycle.controller.signal }).then(JSON.parse)
  const first = await query()
  const started = performance.now()
  lifecycle.pending = query()
  await setTimeout(100)
  await users["chat.message"]({ sessionID: setup.coordinator.sessionID, agent: "nurel" }, { message: { role: "user", id: "msg_user", agent: "nurel" }, parts: [] })
  const second = await lifecycle.pending
  assert.ok(performance.now() - started < 15000, `the user's message ends the up-to-30 s wait: ${Math.round(performance.now() - started)} ms`)
  assert.deepEqual([second.id, second.state], [first.id, first.state])
  assert.match(second.note, /^The user sent a message: answer it now\./)
})
