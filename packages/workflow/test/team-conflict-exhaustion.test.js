import { test } from "node:test"
import assert from "node:assert/strict"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { buildConfig } from "../src/config.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { exhaustedConflict, openTaskRebase, taskRebaseOperations } from "../src/team-rebase-record.js"
import { notifyBlockedIntegration } from "../src/team-reminders.js"
import { mailStatus, readInbox } from "../src/team-mail.js"
import { cancelledBy, cancelRecord } from "../src/cancel-record.js"
import { formatTeamTask, readTeamView, teamTaskLabel, teamTaskSummary } from "../src/team-view.js"
import { runGit } from "../src/team-worktree.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"
import { attachSession } from "../src/team-attach.js"

test("eight actual repairs stay UNKNOWN but visibly blocked with one durable coordinator escalation", { timeout: 180000 }, async (t) => {
  const setup = await rebaseTask(t)
  const before = await setup.store.task(setup.task.id)
  await setup.advance({ conflict: true })
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher,
    conflicts: { start: setup.broker.startConflict, settled: setup.broker.verifyConflictSettled } })
  const requested = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await worker.drain())[0].status, "rebase-conflict")
  const inputs = []
  let result
  for (let step = 1; step <= 8; step++) {
    const calls = scriptedRepair(setup, { content: "<<<<<<< ours\nleft over\n=======\nother\n>>>>>>> theirs\n", suffix: `_cap${step}` })
    assert.equal((await worker.drain())[0].status, "repairing")
    assert.equal((await setup.broker.wait(setup.task.id))?.error, undefined)
    inputs.push(...calls)
    result = (await worker.drain())[0]
    assert.equal(result.status, step === 8 ? "unknown" : "rebase-conflict")
  }
  assert.equal(inputs.length, 8)
  assert.equal(result.reason, "conflict-repairs-exhausted")
  assert.match(result.detail, new RegExp(`all 8 frozen repairs.*remains unknown and is kept.*To continue the work, start a new task with workflow_task_start continue_from: "${setup.task.id}", which ends this task`, "i"))
  const source = await exhaustedConflict(setup.store, result)
  assert.ok(source)
  assert.equal(source.operation.id, result.rebaseOperationID)
  assert.equal(source.operation.phase, "unknown")
  assert.equal(openTaskRebase(source.operation), true, "escalation does not release the Git reservation")
  const task = await setup.store.task(setup.task.id)
  const operation = await setup.publisher.inspect(source.operation.id)
  assert.equal(task.state, "fixing")
  assert.equal(task.sessionID, before.sessionID)
  assert.equal(task.deadlineAt, before.deadlineAt)
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  const index = await runGit(task.worktree, ["ls-files", "--stage", "-z"])
  const writer = await runGit(task.worktree, ["rev-parse", "HEAD"])
  const main = await setup.git(["rev-parse", "HEAD"])
  const admissions = await setup.store.records(`admissions/${task.id}`).list()
  assert.equal((await setup.store.records("conflict-intents").list()).length, 8)
  await assert.rejects(setup.publisher.prepareRepair(setup.coordinator, operation.id), /Only a verified private conflict/)

  let busy = true
  const prompts = []
  setup.client.session.status = async (args) => ({ data: args.query.directory === setup.workspace
    ? { [setup.coordinator.sessionID]: { type: busy ? "busy" : "idle" } } : {} })
  setup.client.session.promptAsync = async (args) => { prompts.push(args); return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-conflict-cap-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  let root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => root.dispose?.())
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await idle()
  assert.equal(prompts.length, 0, "the blocked notice cannot interrupt a busy coordinator")
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 1)
  let row = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.equal(row.state, "fixing", "details preserve the real task state")
  assert.equal(row.integration.status, "unknown", "the queue stays quarantined")
  assert.equal(row.integration.currentOperation, operation.id)
  assert.match(teamTaskLabel(row), /blocked/)
  assert.match(teamTaskSummary(row), /blocked/)
  assert.ok(formatTeamTask(row).includes(`Integration: unknown · ${requested.target}`))
  assert.match(formatTeamTask(row), new RegExp(`Private Git: .*blocked, kept for inspection; to continue, start a new task with workflow_task_start continue_from: "${task.id}"`))

  // Recover the exact legacy generic outcome without replaying a repair. The
  // operation identity is persisted so subsequent reads need no history scan.
  const queue = setup.store.records("integration-queue")
  const { reason, rebaseOperationID, ...legacy } = result
  await queue.write(`${task.id}.json`, { ...legacy, detail: "The continued private rebase is unknown" })
  await root.dispose()
  t.mock.timers.enable({ apis: ["Date"], now: task.deadlineAt + 60001 })
  await attachSession(setup.store, setup.coordinator.sessionID)
  root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  busy = false
  await idle()
  const recovered = await queue.read(`${task.id}.json`)
  assert.equal(recovered.status, "unknown")
  assert.equal(recovered.reason, "conflict-repairs-exhausted")
  assert.equal(recovered.rebaseOperationID, operation.id)
  assert.equal(recovered.requestedAt, requested.requestedAt)
  assert.equal(prompts.length, 1)
  t.mock.timers.tick(60001)
  await root.dispose()
  await attachSession(setup.store, setup.coordinator.sessionID)
  root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  await idle()
  assert.equal(prompts.length, 1, "reload and cooldown cannot duplicate the same escalation")
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 1)
  await root.dispose()

  for (const change of [
    { candidate: { ...recovered.candidate, tree: "f".repeat(40) } },
    { coordinator: "ses_other" },
    { target: "other-branch" },
    { reason: "another-unknown-cause" },
  ]) {
    const unrelated = { ...recovered, ...change }
    assert.equal(await exhaustedConflict(setup.store, unrelated), undefined)
    assert.equal(await notifyBlockedIntegration(setup.store, unrelated), undefined)
  }
  const tasks = setup.store.records("tasks")
  const record = await tasks.read(`${task.id}.json`)
  for (const change of [
    { writeEpoch: task.writeEpoch + 1 },
    { counters: { ...task.counters, modelRequests: task.counters.modelRequests + 1 } },
    { state: "cancelled" },
  ]) {
    await tasks.write(`${task.id}.json`, { ...record, ...change })
    assert.equal(await exhaustedConflict(setup.store, recovered), undefined, "a stale operation does not explain a newer epoch, consumed counters or ended task")
    assert.equal(await notifyBlockedIntegration(setup.store, recovered), undefined)
    await tasks.write(`${task.id}.json`, record)
  }
  const operations = setup.store.records("rebase-operations")
  await operations.write(`${operation.id}.json`, { ...operation, detail: "A different unknown outcome" })
  row = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.doesNotMatch(teamTaskLabel(row), /blocked/)
  assert.equal(await notifyBlockedIntegration(setup.store, recovered), undefined)
  await operations.write(`${operation.id}.json`, operation)

  assert.deepEqual(await setup.store.task(task.id), task, "notice and UI do not change task epoch, limits or counters")
  assert.deepEqual(await setup.publisher.inspect(operation.id), operation)
  assert.equal((await taskRebaseOperations(setup.store, task.id)).filter(openTaskRebase).length, 1)
  assert.deepEqual(await runGit(task.worktree, ["ls-files", "--stage", "-z"]), index)
  assert.deepEqual(await runGit(task.worktree, ["rev-parse", "HEAD"]), writer)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), main)
  assert.deepEqual(await setup.store.records(`admissions/${task.id}`).list(), admissions, "no ninth admission exists")
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.match(inbox.messages[0].body, /Automatic team notice.*blocked.*all 8 frozen repairs.*remains unknown and is kept/)
  assert.match(inbox.messages[0].body, new RegExp(`If the work is still needed, start a new task with workflow_task_start continue_from: "${task.id}", which ends this task and brings its committed work`))
})

// The blocked notice's only way on was to cancel the task and start a new one, two calls with nothing
// to carry the work. Continuing from the blocked task is the one call: it ends the task, and the new
// task gets its committed work, or, where that work no longer applies onto the moved target (it
// conflicted there), is told where it is to redo it.
test("a new task that continues a task whose conflict repairs ran out ends that task and carries its work", { timeout: 240000 }, async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher,
    conflicts: { start: setup.broker.startConflict, settled: setup.broker.verifyConflictSettled } })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  assert.equal((await worker.drain())[0].status, "rebase-conflict")
  for (let step = 1; step <= 8; step++) {
    scriptedRepair(setup, { content: "<<<<<<< ours\nleft over\n=======\nother\n>>>>>>> theirs\n", suffix: `_cap${step}` })
    assert.equal((await worker.drain())[0].status, "repairing")
    assert.equal((await setup.broker.wait(setup.task.id))?.error, undefined)
    assert.equal((await worker.drain())[0].reason, step === 8 ? "conflict-repairs-exhausted" : undefined)
  }
  const blocked = await setup.store.task(setup.task.id)
  assert.equal(blocked.state, "fixing")
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Other", prompt: "Other work", continueFrom: "task-" + "0".repeat(32) }), /continue_from names no task/)
  const next = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish the API", prompt: "Finish the API on the current main, resolving its conflict", continueFrom: blocked.id })
  const ended = await setup.store.task(blocked.id)
  assert.equal(ended.state, "cancelled")
  assert.equal(ended.lastError, cancelRecord({ restarted: true }))
  assert.deepEqual(cancelledBy({ state: ended.state, error: ended.lastError }), { label: "restarted → new task" })
  assert.equal((await setup.store.records("cancellations").read(`${blocked.id}.json`)).cancelled, true)
  await setup.broker.wait(next.id)
  const salvage = await setup.store.records("salvage").read(`${next.id}.json`)
  assert.equal(salvage.from, blocked.id)
  assert.equal(salvage.commit, await setup.git(["rev-parse", blocked.branch]))
  // Each file is carried on its own (src/team-worktree.js salvageWork): none of this work applies onto
  // the moved main, so none came in, and each is named for the new coder to redo.
  assert.deepEqual([salvage.status, salvage.error, salvage.files], ["failed", null, []], "the work conflicts with the moved main")
  assert.ok(salvage.rejected.length > 0 && salvage.rejected.every((item) => item.file && item.reason), JSON.stringify(salvage.rejected))
})
