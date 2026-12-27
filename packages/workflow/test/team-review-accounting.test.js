import { test } from "node:test"
import assert from "node:assert/strict"
import { reviewRoundsUsed } from "../src/team-review-refunds.js"
import { teamStore } from "../src/team-store.js"
import { reviewIdentity } from "../src/team-review-record.js"
import { completedReview } from "./fixtures/completed-review.js"


test("approved review attempts do not consume a content rejection round", async (t) => {
  const setup = await completedReview(t)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.counters.reviewRounds, 1, "attempt identity remains monotonic")
  assert.equal(reviewRoundsUsed(task), 0, "approval uses none of the rejection allowance")
})

test("a negative verdict uses one round only after its native final is confirmed", async (t) => {
  const setup = await completedReview(t, { approved: false, complete: false })
  assert.equal(reviewRoundsUsed(await setup.store.task(setup.task.id)), 0, "an unfinished or voided verdict is not a settled content rejection")
  await setup.finish()
  for (let repeat = 0; repeat < 3; repeat++) assert.equal(reviewRoundsUsed(await setup.store.task(setup.task.id)), 1)
  const reopened = await teamStore(setup.workspace)
  assert.equal(reviewRoundsUsed(await reopened.task(setup.task.id)), 1)
})

test("an explicit fresh review of approved content remains available at a one-rejection limit", async (t) => {
  const setup = await completedReview(t)
  // This fixture changes metadata only to exercise admission, not integration.
  for (const state of ["approved", "testing", "ready", "waiting-review"]) await setup.state(state)
  const before = await setup.store.task(setup.task.id)
  const next = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  assert.notEqual(next.id, setup.review.id)
  assert.equal(next.round, 2)
  const after = await setup.store.task(setup.task.id)
  assert.equal(reviewRoundsUsed(after), 0)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.deepEqual(after.candidate, before.candidate)
})

test("legacy task history preserves a verified content rejection", async (t) => {
  const setup = await completedReview(t, { approved: false })
  const records = setup.store.records("tasks")
  const raw = await records.read(`${setup.task.id}.json`)
  const { reviewHistory, ...legacy } = raw
  await records.write(`${setup.task.id}.json`, legacy)
  const reopened = await teamStore(setup.workspace)
  assert.equal(reviewRoundsUsed(await reopened.task(setup.task.id)), 1)
})

test("a completed content rejection exhausts the one-rejection limit even after reopening metadata", async (t) => {
  const setup = await completedReview(t, { approved: false })
  await setup.state("fixing")
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", candidate: setup.task.candidate })
  await assert.rejects(setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /round limit/)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("a shortened review history cannot hide a spent attempt or its rejection", async (t) => {
  const setup = await completedReview(t, { approved: false })
  const records = setup.store.records("tasks")
  const raw = await records.read(`${setup.task.id}.json`)
  await records.write(`${setup.task.id}.json`, { ...raw, reviewHistory: [] })
  await assert.rejects(setup.store.task(setup.task.id), /review history|attempt history/i)
})

test("legacy approval history ignores an unpublished orphan and admits the next attempt atomically", async (t) => {
  const setup = await completedReview(t)
  for (const state of ["approved", "testing", "ready", "waiting-review"]) await setup.state(state)
  const reviews = setup.store.records("reviews")
  const original = await reviews.read(`${setup.review.id}.json`)
  const orphanID = `review-${"f".repeat(32)}`
  const orphan = { ...original, id: orphanID, directory: `${setup.workspace}/.nurel/reviews/${orphanID}`, sessionID: null }
  orphan.identityHash = reviewIdentity(orphan)
  await reviews.publish(`${orphanID}.json`, orphan)
  const tasks = setup.store.records("tasks")
  const { reviewHistory, ...legacy } = await tasks.read(`${setup.task.id}.json`)
  await tasks.write(`${setup.task.id}.json`, legacy)
  const reopened = await teamStore(setup.workspace)
  const seen = await reopened.task(setup.task.id)
  assert.deepEqual(seen.reviewHistory, [setup.review.id])
  seen.reviewHistory.length = 0
  assert.deepEqual((await reopened.task(setup.task.id)).reviewHistory, [setup.review.id], "returned observations do not mutate cached legacy history")
  const next = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  const current = await setup.store.task(setup.task.id)
  assert.deepEqual(current.reviewHistory, [setup.review.id, next.id])
  assert.deepEqual((await tasks.read(`${setup.task.id}.json`)).reviewHistory, current.reviewHistory)
  assert.equal(reviewRoundsUsed(current), 0)
})
