import { test } from "node:test"
import assert from "node:assert/strict"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { claimTool, releaseTool } from "../src/team-integrate.js"
import { taskRebaseOperations } from "../src/team-rebase-record.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { multiReviewTasks } from "./fixtures/multi-review-tasks.js"
import { writeFile } from "node:fs/promises"
import path from "node:path"

test("one merge catches up all waiting ready candidates before they attempt another main integration", async (t) => {
  const setup = await multiReviewTasks(t)
  const settled = []
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const results = await createIntegrationWorker(setup.store, { rebases: setup.rebases,
    settled: async (identity, taskID) => { settled.push(taskID); return setup.broker.verifySettled(identity, taskID) },
  }).drain()
  assert.equal(results[0].status, "merged", results[0].detail)
  const merged = await setup.store.task(setup.tasks[0].id)
  for (const before of setup.tasks.slice(1)) {
    const task = await setup.store.task(before.id)
    const operations = await taskRebaseOperations(setup.store, task.id)
    assert.equal(task.state, "waiting-review")
    assert.equal(operations.length, 1, "each waiting task rebases once onto this target")
    assert.equal(operations[0].phase, "done")
    assert.equal((await effectiveTaskBase(setup.workspace, task)).commit, merged.candidate.commit)
    assert.equal(task.deadlineAt, before.deadlineAt)
    assert.deepEqual(task.counters, before.counters)
    assert.equal((await setup.store.records("integration-queue").read(`${task.id}.json`)).status, "rebased", "the old queued snapshot cannot overwrite catch-up publication")
  }
  assert.deepEqual(settled, [merged.id, merged.id], "waiting tasks use the private publisher's own settlement checks and skip redundant main integration attempts")
})

test("a busy main checkout with no successful merge does not trigger private catch-up rebases", async (t) => {
  const setup = await multiReviewTasks(t)
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const claim = await claimTool(setup.store, { sessionID: setup.coordinator.sessionID, callID: "call_held", tool: "edit" })
  try {
    const results = await createIntegrationWorker(setup.store, { rebases: setup.rebases, drainMs: 0,
      settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
    }).drain()
    assert.ok(results.every((result) => result.status === "queued" && result.outcome === "busy"))
    for (const task of setup.tasks) {
      assert.equal((await setup.store.task(task.id)).state, "ready")
      assert.deepEqual(await taskRebaseOperations(setup.store, task.id), [])
    }
  } finally { await releaseTool(setup.store, claim.token) }
})

test("one interrupted private catch-up stays held while the other waiting task still rebases", async (t) => {
  const blocked = { taskID: undefined }
  const setup = await multiReviewTasks(t, { afterPhase: async (phase, operation) => {
    if (phase === "prepared" && operation.core.taskID === blocked.taskID) throw new Error("fixture interrupted after durable preparation")
  } })
  blocked.taskID = setup.tasks[1].id
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  await createIntegrationWorker(setup.store, { rebases: setup.rebases,
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
  }).drain()
  const held = await setup.store.task(blocked.taskID)
  const other = await setup.store.task(setup.tasks[2].id)
  assert.equal(held.state, "integrating")
  assert.equal((await taskRebaseOperations(setup.store, held.id))[0].phase, "prepared")
  assert.equal((await setup.store.records("integration-queue").read(`${held.id}.json`)).status, "unknown")
  assert.equal(other.state, "waiting-review")
  assert.equal((await taskRebaseOperations(setup.store, other.id))[0].phase, "done")
})

test("catch-up passes the request's originally captured target to the private publisher", async (t) => {
  const setup = await multiReviewTasks(t)
  const targets = []
  const rebases = { ...setup.rebases, prepare: async (identity, taskID, options) => {
    targets.push(options?.target)
    return setup.rebases.prepare(identity, taskID, options)
  } }
  const requests = []
  for (const task of setup.tasks) requests.push(await enqueueIntegration(setup.store, setup.coordinator, task.id))
  await createIntegrationWorker(setup.store, { rebases,
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
  }).drain()
  assert.deepEqual(targets, requests.slice(1).map((request) => request.target))
})

test("a pending merge sweep resumes after interrupted observation without another main integration attempt", async (t) => {
  const setup = await multiReviewTasks(t)
  const availability = { interrupted: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (folder !== "integration-queue") return current
    return { ...current, list: async (options) => {
      if (!availability.interrupted && (await setup.store.task(setup.tasks[0].id)).state === "merged") {
        availability.interrupted = true
        throw new Error("fixture catch-up observation interrupted")
      }
      return current.list(options)
    } }
  }
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const options = { rebases: setup.rebases, settled: (identity, taskID) => {
    if (taskID !== setup.tasks[0].id) throw new Error("Fixture holds redundant main integration attempts")
    return setup.broker.verifySettled(identity, taskID)
  } }
  await createIntegrationWorker(setup.store, options).drain()
  const merge = await setup.store.records("integration-queue").read(`${setup.tasks[0].id}.json`)
  assert.equal(merge.catchUpPending, true)
  assert.match(merge.catchUpError, /observation interrupted/)
  for (const task of setup.tasks.slice(1)) assert.deepEqual(await taskRebaseOperations(setup.store, task.id), [])
  await createIntegrationWorker(setup.store, options).drain()
  assert.equal((await setup.store.records("integration-queue").read(`${merge.taskID}.json`)).catchUpPending, false)
  for (const before of setup.tasks.slice(1)) {
    const task = await setup.store.task(before.id)
    assert.equal(task.state, "waiting-review")
    assert.equal((await taskRebaseOperations(setup.store, task.id)).length, 1)
    assert.equal(task.deadlineAt, before.deadlineAt)
  }
})

test("a catch-up reservation published before the task claim is resumed without duplicate private work", async (t) => {
  const setup = await multiReviewTasks(t)
  const availability = { interrupted: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (folder !== "integration-queue") return current
    return { ...current, write: async (name, value) => {
      await current.write(name, value)
      if (!availability.interrupted && value.taskID === setup.tasks[1].id && value.status === "catching-up") {
        availability.interrupted = true
        throw new Error("fixture stopped after queue reservation")
      }
    } }
  }
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const worker = createIntegrationWorker(setup.store, { rebases: setup.rebases,
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
  })
  await worker.drain()
  const pending = await setup.store.records("integration-queue").read(`${setup.tasks[1].id}.json`)
  assert.equal(pending.status, "catching-up")
  assert.equal((await setup.store.task(pending.taskID)).state, "ready")
  assert.deepEqual(await taskRebaseOperations(setup.store, pending.taskID), [])
  await worker.drain()
  const task = await setup.store.task(pending.taskID)
  assert.equal(task.state, "waiting-review")
  assert.equal((await taskRebaseOperations(setup.store, task.id)).length, 1)
  assert.equal((await setup.store.records("integration-queue").read(`${task.id}.json`)).requestedAt, pending.requestedAt)
  assert.deepEqual(task.counters, setup.tasks[1].counters)
})

test("an unconfirmed preflight remains a catch-up request and retries observation before private Git", async (t) => {
  const setup = await multiReviewTasks(t, { count: 2 })
  const availability = { interrupted: false }
  const status = setup.client.session.status
  setup.client.session.status = async (request) => {
    if (!availability.interrupted && request.query.directory === setup.tasks[1].worktree) {
      availability.interrupted = true
      return { error: { message: "fixture original engine observation unavailable" } }
    }
    return status(request)
  }
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const worker = createIntegrationWorker(setup.store, { rebases: setup.rebases,
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
  })
  await worker.drain()
  const pending = await setup.store.records("integration-queue").read(`${setup.tasks[1].id}.json`)
  assert.equal(pending.status, "catching-up")
  assert.equal((await setup.store.task(pending.taskID)).state, "ready")
  assert.deepEqual(await taskRebaseOperations(setup.store, pending.taskID), [])
  await worker.drain()
  const task = await setup.store.task(pending.taskID)
  assert.equal(task.state, "waiting-review")
  assert.equal((await taskRebaseOperations(setup.store, task.id)).length, 1)
  assert.equal(task.deadlineAt, setup.tasks[1].deadlineAt)
})

test("catch-up keeps the captured target when the main checkout changes branches after a merge", async (t) => {
  const setup = await multiReviewTasks(t)
  const requests = []
  for (const task of setup.tasks) requests.push(await enqueueIntegration(setup.store, setup.coordinator, task.id))
  await createIntegrationWorker(setup.store, { rebases: setup.rebases,
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
    cleanup: async (identity, taskID) => {
      if (taskID !== setup.tasks[0].id) return
      await setup.git(["checkout", "-qb", "inspection"])
      await writeFile(path.join(setup.workspace, "inspection.txt"), "Different branch only\n")
      await setup.git(["add", "inspection.txt"])
      await setup.git(["commit", "-qm", "inspection branch change"])
    },
  }).drain()
  assert.equal(await setup.git(["symbolic-ref", "--short", "HEAD"]), "inspection")
  for (const before of setup.tasks.slice(1)) {
    const task = await setup.store.task(before.id)
    const [operation] = await taskRebaseOperations(setup.store, task.id)
    assert.equal(operation.core.target.branch, requests[0].target)
    assert.equal(operation.core.target.commit, setup.tasks[0].candidate.commit)
    assert.equal(task.state, "waiting-review")
  }
})
