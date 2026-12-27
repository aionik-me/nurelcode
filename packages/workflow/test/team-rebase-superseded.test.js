import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { once } from "node:events"
import path from "node:path"
import { effectiveTaskBase } from "../src/team-base.js"
import { openTaskRebase } from "../src/team-rebase-record.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"

async function emptyTask(t, options = {}) {
  const setup = await rebaseTask(t, options)
  await writeFile(path.join(setup.workspace, "src/api/app.js"), await readFile(path.join(setup.task.worktree, "src/api/app.js")))
  await setup.git(["add", "src/api/app.js"])
  await setup.git(["commit", "-qm", "another coder already applied the change"])
  return setup
}

async function repairedTask(t, content, options) {
  const setup = await rebaseTask(t, options)
  await setup.advance({ conflict: true })
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  scriptedRepair(setup, { content: content ?? await readFile(path.join(setup.workspace, "src/api/app.js"), "utf8") })
  await setup.publisher.prepareRepair(setup.coordinator, operation.id)
  assert.equal((await setup.broker.startConflict(setup.coordinator, operation.id)).started, true)
  const result = await setup.broker.wait(setup.task.id)
  assert.ok(!result?.error, result?.error)
  return { ...setup, operation }
}

async function superseded(setup, operation) {
  const before = await setup.store.task(setup.task.id)
  const root = await setup.git(["rev-parse", "HEAD"])
  const result = await setup.publisher.finishRepair(setup.coordinator, operation.id)
  assert.equal(result.phase, "abandoned")
  assert.equal(result.outcome, "superseded")
  assert.equal(openTaskRebase(result), false)
  const after = await setup.store.task(before.id)
  assert.equal(after.state, "cancelled")
  assert.equal(after.phase, "ended")
  assert.equal(after.candidate, null)
  assert.equal(after.reviewID, null)
  assert.match(after.lastError, /superseded/i)
  for (const key of ["deadlineAt", "snapshot", "counters", "sessionID", "writeEpoch"]) assert.deepEqual(after[key], before[key])
  assert.equal((await setup.store.records("rebases").list()).length, 0, "an empty result never advances the effective base")
  assert.equal((await effectiveTaskBase(setup.workspace, after)).commit, before.baseCommit)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), root, "no merge or main mutation")
  assert.deepEqual(await setup.run(operation.id), result, "terminal outcome is idempotent")
}

test("an already-applied clean rebase ends superseded without an empty candidate or base receipt", async (t) => {
  const setup = await emptyTask(t)
  await superseded(setup, await setup.prepare())
})

test("repair choosing the target content ends superseded without restoring stale approval", async (t) => {
  const setup = await repairedTask(t)
  await superseded(setup, setup.operation)
})

for (const eol of ["\n", "\r\n"]) test(`valid setext equals underline survives repair (${JSON.stringify(eol)})`, async (t) => {
  const content = ["Heading", "=======", "body", ""].join(eol)
  const setup = await repairedTask(t, content)
  const result = await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)
  assert.equal(result.phase, "done")
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  assert.equal(await readFile(path.join(setup.task.worktree, "src/api/app.js"), "utf8"), content)
})

for (const content of ["<<<<<<< ours\nleft\n=======\nright\n>>>>>>> theirs\n", "left\n>>>>>>> theirs\n"]) test(`actual conflict boundary needs a bounded corrective repair (${content.slice(0, 12)})`, async (t) => {
  const setup = await repairedTask(t, content)
  assert.equal((await setup.publisher.finishRepair(setup.coordinator, setup.operation.id)).phase, "conflict")
  assert.equal((await setup.publisher.inspect(setup.operation.id)).conflictStep, 2)
  assert.equal((await setup.store.task(setup.task.id)).state, "integrating")
  assert.equal((await setup.store.records("rebases").list()).length, 0)
})

for (const repair of [false, true]) for (const boundary of ["superseding", "superseded-task"]) test(`superseded ${repair ? "repair" : "clean rebase"} recovers a crash at ${boundary}`, async (t) => {
  let interrupted = false
  const options = { afterPhase: async (phase) => {
    if (phase === boundary && !interrupted) { interrupted = true; throw new Error("Injected superseded crash") }
  } }
  const setup = repair ? await repairedTask(t, undefined, options) : await emptyTask(t, options)
  const operation = setup.operation ?? await setup.prepare()
  await assert.rejects(setup.publisher.finishRepair(setup.coordinator, operation.id), /Injected superseded crash/)
  assert.equal((await setup.publisher.inspect(operation.id)).phase, "superseding")
  assert.equal((await setup.store.task(setup.task.id)).state, boundary === "superseding" ? "integrating" : "cancelled")
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker })
  await superseded({ ...setup, publisher, run: id => publisher.run(setup.coordinator, id) }, operation)
})

test("a damaged superseding writer cannot terminate the claimed task", async (t) => {
  const setup = await emptyTask(t, { afterPhase: async phase => { if (phase === "superseding") throw new Error("Pause intent") } })
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Pause intent/)
  const journal = await setup.publisher.inspect(operation.id)
  await setup.store.records("rebase-operations").write(`${operation.id}.json`, { ...journal, writerAfter: { ...journal.writerAfter, tree: setup.task.baseTree } })
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker })
  await assert.rejects(publisher.run(setup.coordinator, operation.id), /exact target tree/)
  assert.equal((await setup.store.task(setup.task.id)).state, "integrating")
  assert.equal((await setup.store.records("rebases").list()).length, 0)
})

for (const repair of [false, true]) test(`root queue settles an empty ${repair ? "conflict repair" : "clean rebase"} as superseded without dispatching review`, async (t) => {
  const setup = repair ? await rebaseTask(t) : await emptyTask(t)
  if (repair) await setup.advance({ conflict: true })
  const head = await setup.git(["rev-parse", "HEAD"])
  let reviews = 0
  const worker = createIntegrationWorker(setup.store, {
    settled: setup.broker.verifySettled, rebases: setup.publisher,
    conflicts: { start: setup.broker.startConflict, settled: setup.broker.verifyConflictSettled },
    review: async () => { reviews++; throw new Error("Empty work cannot be reviewed") },
  })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  let result = (await worker.drain())[0]
  if (repair) {
    assert.equal(result.status, "rebase-conflict")
    scriptedRepair(setup, { content: await readFile(path.join(setup.workspace, "src/api/app.js"), "utf8") })
    assert.equal((await worker.drain())[0].status, "repairing")
    await setup.broker.wait(setup.task.id)
    result = (await worker.drain())[0]
  }
  assert.equal(result.status, "superseded", result.detail)
  assert.equal(result.outcome, "superseded")
  assert.equal((await setup.store.task(setup.task.id)).state, "cancelled")
  assert.equal(reviews, 0)
  assert.deepEqual(await worker.drain(), [])
  assert.equal(await setup.git(["rev-parse", "HEAD"]), head)
})

for (const boundary of ["superseding", "superseded-task"]) test(`a replacement root reconciles a running request after ${boundary}`, async (t) => {
  let running
  const setup = await emptyTask(t, { afterPhase: async phase => {
    if (phase !== boundary) return
    running = await setup.store.records("integration-queue").read(`${setup.task.id}.json`)
    throw new Error("Root stopped at superseded publication")
  } })
  const options = { settled: setup.broker.verifySettled, rebases: setup.publisher }
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await createIntegrationWorker(setup.store, options).drain())[0].status, "unknown")
  assert.equal(running.status, "running")
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  const [code, signal] = await once(child, "close")
  assert.equal(code, 0)
  assert.equal(signal, null)
  // Restore the last durable running request as process loss would leave it.
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...running, owner: { ...running.owner, pid: child.pid } })
  const publisher = createTaskRebases({ store: setup.store, broker: setup.broker })
  const worker = createIntegrationWorker(setup.store, { ...options, rebases: publisher })
  const [result] = await worker.drain()
  assert.equal(result.status, "superseded", result.detail)
  assert.equal((await setup.store.task(setup.task.id)).state, "cancelled")
  assert.deepEqual(await worker.drain(), [])
})
