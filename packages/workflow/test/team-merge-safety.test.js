import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { integrate, openIntegration, recoverIntegration } from "../src/team-integrate.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { taskRebaseOperations } from "../src/team-rebase-record.js"
import { readTeamView } from "../src/team-view.js"
import { mergeBlock } from "../src/team-panel.js"
import { gateHealth, formatHealth } from "../src/team-gate-watch.js"
import { readTeamLog } from "../src/team-log.js"
import { readyTask } from "./fixtures/ready-task.js"
import { repository } from "./fixtures/team-repo.js"

const settled = async () => {}

test("a delayed settlement failure cannot reopen a merge completed by another worker", async (t) => {
  const { repo, task, coordinator, candidate } = await readyTask(t)
  const queue = repo.store.records("integration-queue")
  await enqueueIntegration(repo.store, coordinator, task.id)
  const inspecting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const delayed = createIntegrationWorker(repo.store, { settled: async () => {
    inspecting.resolve()
    await resume.promise
    throw new Error("delayed settlement observation")
  } }).drain()
  await Promise.race([inspecting.promise, delayed.then(() => assert.fail("worker never inspected the task"))])
  const [winner] = await createIntegrationWorker(repo.store, { settled }).drain().finally(resume.resolve)
  await delayed
  assert.equal(winner.status, "merged")
  assert.deepEqual(await queue.read(`${task.id}.json`), winner)
  assert.equal(repo.head().commit, candidate.commit)
  assert.deepEqual((await repo.store.records("integrations").list()).filter((name) => name !== "current.json"), [`${winner.intentID}.json`])
})

test("a coordinator delayed before publication cannot replace a completed receipt", async (t) => {
  const { repo, task, coordinator } = await readyTask(t)
  const queue = repo.store.records("integration-queue")
  await enqueueIntegration(repo.store, coordinator, task.id)
  const worker = createIntegrationWorker(repo.store, { settled })
  const delayed = { ...repo.store, withStoreLock: async (...args) => {
    assert.equal((await worker.drain())[0].status, "merged")
    return repo.store.withStoreLock(...args)
  } }
  await assert.rejects(enqueueIntegration(delayed, coordinator, task.id), /changed|merged/)
  assert.equal((await queue.read(`${task.id}.json`)).status, "merged")
})

test("a replaced claim during the drain withdraws before Git and leaves its successor intact", async (t) => {
  const { repo, task, coordinator } = await readyTask(t)
  const before = repo.checkout()
  const queue = repo.store.records("integration-queue")
  await enqueueIntegration(repo.store, coordinator, task.id)
  const name = `${task.id}.json`
  let successor
  await createIntegrationWorker(repo.store, { settled: async () => {
    const latest = await queue.read(name)
    if (latest.status !== "running") return
    successor = { ...latest, owner: { ...latest.owner, token: "replacement" } }
    await queue.write(name, successor)
  } }).drain()
  assert.ok(successor)
  assert.deepEqual(repo.checkout(), before)
  assert.deepEqual(await queue.read(name), successor)
  assert.equal(await openIntegration(repo.store), undefined)
})

test("an unfinished Git merge blocks even a disjoint candidate, then retries once the user aborts", async (t) => {
  const { repo, task, coordinator, base, candidate } = await readyTask(t)
  const other = repo.commit(base.commit, { "README.md": "user merge\n" })
  repo.git(["merge", "-q", "--no-commit", "--no-ff", other.commit])
  const before = repo.checkout()
  assert.equal(repo.git(["ls-files", "-u"]), "")
  await enqueueIntegration(repo.store, coordinator, task.id)
  const worker = createIntegrationWorker(repo.store, { settled })
  const [held] = await worker.drain()
  assert.deepEqual([held.status, held.checkout?.kind], ["dirty", "operation"])
  assert.match(held.detail, /merge.*in progress/)
  const view = await readTeamView(repo.store, { sessionID: coordinator.sessionID })
  assert.equal(mergeBlock(view.tasks).body, held.detail)
  const health = formatHealth({ gate: await gateHealth(repo.store) })
  assert.match(health, /merge.*in progress/)
  assert.doesNotMatch(health, /other tasks keep merging/)
  assert.deepEqual(await worker.drain(), [])
  assert.deepEqual((await repo.store.records("integrations").list()).filter((name) => name !== "current.json"), [`${held.intentID}.json`])
  assert.deepEqual(repo.checkout(), before)
  assert.equal(repo.git(["rev-parse", "MERGE_HEAD"]), other.commit)
  repo.git(["merge", "--abort"])
  assert.equal((await worker.drain()).at(-1)?.status, "merged")
  assert.equal(repo.head().commit, candidate.commit)
})

test("an operation beginning after checkout holds both ref advancement and explicit recovery", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "next\n" })
  const result = await integrate(repo.store, { taskID: repo.taskID, target: "main", base, candidate }, {
    afterPhase: async (phase) => {
      if (phase === "tree-updated") await writeFile(path.join(repo.directory, ".git", "CHERRY_PICK_HEAD"), base.commit + "\n")
    },
  })
  assert.equal(result.outcome, "unknown")
  assert.match(result.detail, /cherry-pick/)
  assert.equal((await recoverIntegration(repo.store, { explicit: true })).outcome, "unknown")
  assert.equal(repo.head().commit, base.commit)
  assert.equal(repo.git(["write-tree"]), candidate.tree)
})

for (const claimed of [false, true]) {
  test(`an interrupted catch-up ${claimed ? "after" : "before"} task claim releases its reservation when the target returns to base`, async (t) => {
    const { repo, task, coordinator, candidate } = await readyTask(t)
    const request = await enqueueIntegration(repo.store, coordinator, task.id)
    await repo.store.records("integration-queue").write(`${task.id}.json`, { ...request, status: "catching-up", outcome: "moved", startedAt: Date.now() })
    if (claimed) await repo.store.transition(task.id, { revision: task.revision, state: "integrating", phase: "integrating" })
    const worker = createIntegrationWorker(repo.store, { settled, rebases: createTaskRebases({ store: repo.store, broker: { verifySettled: settled } }) })
    await worker.drain()
    await worker.drain()
    assert.equal((await repo.store.task(task.id)).state, "merged")
    assert.equal(repo.head().commit, candidate.commit)
    assert.deepEqual(await taskRebaseOperations(repo.store, task.id), [])
  })
}

test("an expired catch-up reservation with a moved target ends without starting private Git", async (t) => {
  const { repo, task, coordinator, base } = await readyTask(t, undefined, { timeoutMs: 1000 })
  const request = await enqueueIntegration(repo.store, coordinator, task.id)
  const other = repo.commit(base.commit, { "README.md": "advance\n" })
  repo.git(["merge", "-q", "--ff-only", other.commit])
  await repo.store.records("integration-queue").write(`${task.id}.json`, { ...request, status: "catching-up", outcome: "moved", startedAt: Date.now() })
  await repo.store.transition(task.id, { revision: task.revision, state: "integrating", phase: "integrating" })
  await setTimeout(Math.max(0, task.deadlineAt - Date.now()) + 20)
  const worker = createIntegrationWorker(repo.store, { settled, rebases: createTaskRebases({ store: repo.store, broker: { verifySettled: settled } }) })
  await worker.drain()
  await worker.drain()
  assert.equal((await repo.store.task(task.id)).state, "timed-out")
  assert.equal(repo.head().commit, other.commit)
  assert.deepEqual(await taskRebaseOperations(repo.store, task.id), [])
})

test("an idle worker lists its queue once per sweep", async (t) => {
  const repo = await repository(t)
  const queue = repo.store.records("integration-queue")
  let scans = 0
  const observed = { ...repo.store, records: (folder) => folder !== "integration-queue" ? repo.store.records(folder) : {
    ...queue, list: (options) => { scans++; return queue.list(options) },
  } }
  assert.deepEqual(await createIntegrationWorker(observed, { settled }).drain(), [])
  assert.equal(scans, 1)
})

test("a broken queue entry cannot stall an unrelated reviewed task or masquerade as it", async (t) => {
  const { repo, coordinator, task, candidate } = await readyTask(t)
  const request = await enqueueIntegration(repo.store, coordinator, task.id)
  const malformed = `task-${"a".repeat(32)}.json`
  const misplaced = `task-${"b".repeat(32)}.json`
  const folder = path.join(repo.store.directory, "integration-queue")
  await writeFile(path.join(folder, malformed), "{")
  await repo.store.records("integration-queue").write(misplaced, { ...request, status: "merged" })
  const worker = createIntegrationWorker(repo.store, { settled })
  assert.equal((await worker.drain())[0].status, "merged")
  assert.equal(repo.head().commit, candidate.commit)
  assert.deepEqual(await worker.drain(), [])
  const log = await readTeamLog(repo.store.directory)
  for (const name of [malformed, misplaced])
    assert.equal(log.filter((entry) => entry.detail?.includes(name)).length, 1)
  await assert.rejects(repo.store.records("integration-queue").read(malformed), /Corrupt JSON/)
})

test("recovery ignores another target's receipt for the same task", async (t) => {
  const { repo, coordinator, task, base, candidate } = await readyTask(t)
  const request = await enqueueIntegration(repo.store, coordinator, task.id)
  await repo.store.transition(task.id, { revision: task.revision, state: "integrating", phase: "integrating" })
  await repo.store.records("integration-queue").write(`${task.id}.json`, { ...request, status: "running", startedAt: Date.now() })
  const id = `int-${"a".repeat(32)}`
  await repo.store.records("integrations").write(`${id}.json`, { version: 1, taskID: task.id, id, target: "other",
    old: base, new: candidate, phase: "done", outcome: "merged", createdAt: Date.now(), finishedAt: Date.now() })
  const [result] = await createIntegrationWorker(repo.store, { settled }).drain()
  assert.equal(result.status, "aborted")
  assert.equal((await repo.store.task(task.id)).state, "ready")
  assert.equal(repo.head().commit, base.commit)
})
