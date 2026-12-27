import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstat } from "node:fs/promises"
import path from "node:path"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { commandResult } from "./fixtures/command-result.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { terminalHistoryDirectory } from "../src/team-cleanup.js"

test("a carried approval retires its checkout without inventing a native actor stop observation", async t => {
  // Real private Git/store/approval/cleanup paths; every configured command
  // and native session observation is injected by the existing fixture.
  const setup = await rebaseTask(t, { rebaseReview: "changed", runCheck: async () => commandResult() })
  const before = await setup.store.task(setup.task.id)
  await enqueueIntegration(setup.store, setup.coordinator, before.id)
  await setup.advance()
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, rebases: setup.publisher,
    cleanup: setup.broker.cleanup, drainMs: 0, review: async () => assert.fail("A clean carry must not launch another native review") })
  await worker.drain()
  const carried = await setup.store.task(before.id)
  assert.equal(carried.state, "ready")
  assert.ok(carried.approvalID)
  await worker.drain()
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "merged")
  assert.equal(task.counters.reviewRounds, before.counters.reviewRounds)
  assert.equal(task.deadlineAt, before.deadlineAt)
  const records = setup.store.records("cleanup")
  const receipt = await records.read(`${task.id}.json`)
  assert.equal(receipt.status, "done")
  assert.equal(receipt.core.resources.length, 3)
  assert.deepEqual(receipt.core.observations.map(actor => actor.id), [task.id, setup.review.id])
  console.log("CARRY_CLEANUP_OBSERVATIONS", JSON.stringify({ resources: receipt.core.resources.length, nativeActors: receipt.core.observations.length }))
  for (const directory of [task.worktree, setup.review.directory, path.join(setup.workspace, ".nurel/reviews", task.approvalID)]) {
    await assert.rejects(lstat(directory), { code: "ENOENT" })
    assert.equal(await terminalHistoryDirectory(setup.store, task.id, directory), setup.workspace)
  }
  assert.equal((await setup.broker.cleanup(setup.coordinator, task.id)).status, "done")
  assert.deepEqual((await records.read(`${task.id}.json`)).core, receipt.core, "Repeated cleanup preserves the exact actor/resource proof")
  for (const observations of [receipt.core.observations.slice(1), [...receipt.core.observations, { ...receipt.core.observations[1], id: task.approvalID }],
    [...receipt.core.observations].reverse()]) {
    const core = { ...receipt.core, observations }
    await records.write(`${task.id}.json`, { ...receipt, core, digest: createHash("sha256").update(JSON.stringify(core)).digest("hex") })
    await assert.rejects(terminalHistoryDirectory(setup.store, task.id, task.worktree), /Damaged|stale/)
  }
  await records.write(`${task.id}.json`, receipt)
  assert.equal(await terminalHistoryDirectory(setup.store, task.id, task.worktree), setup.workspace)
})
