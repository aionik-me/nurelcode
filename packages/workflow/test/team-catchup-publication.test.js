import { test } from "node:test"
import assert from "node:assert/strict"
import { multiReviewTasks } from "./fixtures/multi-review-tasks.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { taskRebaseOperations } from "../src/team-rebase-record.js"
import { effectiveTaskBase } from "../src/team-base.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { commandResult } from "./fixtures/command-result.js"

async function interruptedPublication(t, { phase, rebaseReview = "always", receiptGap = false } = {}) {
  const interrupted = { taskID: null, done: false }
  const setup = await multiReviewTasks(t, { count: 2, rebaseReview, afterPhase: async (current, operation) => {
    if (!receiptGap && current === phase && operation.core.taskID === interrupted.taskID && !interrupted.done) {
      interrupted.done = true
      throw new Error("fixture process loss before queue settlement")
    }
  } })
  interrupted.taskID = setup.tasks[1].id
  if (receiptGap) {
    const records = setup.store.records
    setup.store.records = (folder) => {
      const current = records(folder)
      if (folder !== "rebase-operations") return current
      return { ...current, write: (name, operation) => {
        if (operation.phase === "base-published" && operation.core.taskID === interrupted.taskID && !interrupted.done) {
          interrupted.done = true
          throw new Error("fixture process loss after base receipt, before phase write")
        }
        return current.write(name, operation)
      } }
    }
    // The publisher captures its record interface at construction; install the
    // durable-write fault before constructing this actual publisher instance.
    setup.rebases = createTaskRebases({ store: setup.store, broker: setup.broker,
      checks: createReviewChecks({ store: setup.store, run: async () => commandResult() }) })
  }
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const options = { rebases: setup.rebases, settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID) }
  await createIntegrationWorker(setup.store, options).drain()
  const task = await setup.store.task(interrupted.taskID)
  const [operation] = await taskRebaseOperations(setup.store, task.id)
  assert.equal(operation.phase, receiptGap ? "git-verified" : phase)
  assert.equal(task.state, "integrating")
  const queue = setup.store.records("integration-queue")
  const request = await queue.read(`${task.id}.json`)
  // A thrown fixture fault lets the original handler finish. Actual process loss
  // before that handler retains this queue stage; leave the Git journal intact.
  await queue.write(`${task.id}.json`, { ...request, status: "catching-up", owner: null })
  return { ...setup, options, pending: task, operation }
}

for (const rebaseReview of ["always", "changed"]) for (const phase of ["git-verified", "base-published", "candidate-published"])
  test(`catch-up resumes completed ${phase} publication with ${rebaseReview} review policy`, async (t) => {
    const setup = await interruptedPublication(t, { phase, rebaseReview })
    assert.equal((await effectiveTaskBase(setup.workspace, setup.pending)).commit,
      phase === "git-verified" ? setup.operation.core.fromBase.commit : setup.tasks[0].candidate.commit)
    await createIntegrationWorker(setup.store, setup.options).drain()
    const task = await setup.store.task(setup.pending.id)
    assert.equal(task.state, rebaseReview === "always" ? "waiting-review" : "ready")
    assert.equal(task.deadlineAt, setup.tasks[1].deadlineAt)
    assert.deepEqual(task.counters, setup.tasks[1].counters)
    const [operation] = await taskRebaseOperations(setup.store, task.id)
    assert.equal(operation.id, setup.operation.id)
    assert.equal(operation.phase, "done")
    assert.deepEqual(operation.writerAfter, setup.operation.writerAfter, "completed private Git is not replayed")
    assert.equal((await setup.store.records("reviews").list()).length, 2)
  })

test("catch-up resumes a durable completed-base receipt before its journal phase write", async (t) => {
  const setup = await interruptedPublication(t, { receiptGap: true, rebaseReview: "changed" })
  assert.equal((await effectiveTaskBase(setup.workspace, setup.pending)).commit, setup.tasks[0].candidate.commit)
  await createIntegrationWorker(setup.store, setup.options).drain()
  const task = await setup.store.task(setup.pending.id)
  assert.equal(task.state, "ready")
  const [operation] = await taskRebaseOperations(setup.store, task.id)
  assert.equal(operation.id, setup.operation.id)
  assert.equal(operation.phase, "done")
  assert.deepEqual(operation.writerAfter, setup.operation.writerAfter)
  assert.deepEqual(task.counters, setup.tasks[1].counters)
  assert.equal(task.deadlineAt, setup.tasks[1].deadlineAt)
})

test("catch-up never dispatches prepared or uncertain Git journals during publication recovery", async (t) => {
  const setup = await interruptedPublication(t, { phase: "prepared" })
  const calls = []
  const rebases = { ...setup.rebases, run: async (...args) => { calls.push(args); throw new Error("fixture forbids private Git replay") } }
  const queue = setup.store.records("integration-queue")
  for (const phase of ["prepared", "rebasing", "continuing", "unknown"]) {
    await setup.store.records("rebase-operations").write(`${setup.operation.id}.json`, { ...setup.operation, phase })
    const request = await queue.read(`${setup.pending.id}.json`)
    await queue.write(`${setup.pending.id}.json`, { ...request, status: "catching-up", owner: null })
    await createIntegrationWorker(setup.store, { ...setup.options, rebases }).drain()
    assert.deepEqual(calls, [], `phase ${phase} cannot dispatch the private publisher`)
    assert.equal((await taskRebaseOperations(setup.store, setup.pending.id))[0].phase, phase)
    assert.equal((await setup.store.task(setup.pending.id)).state, "integrating")
  }
  assert.equal((await setup.git(["rev-parse", setup.tasks[1].branch])).trim(), setup.operation.core.writerBefore.commit)
})
