import { test } from "node:test"
import assert from "node:assert/strict"
import { notifyReviewStartFailure } from "../src/team-reminders.js"
import { readInbox, mailStatus } from "../src/team-mail.js"
import { reviewTask } from "./fixtures/review-task.js"

test("review admission failure sends one durable cause and recovery finding without changing the candidate or budgets", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const before = await setup.store.task(setup.task.id)
  const failure = { reviewer: "code-review", cause: "Ollama could not load fixture-review:latest (model not found)" }
  await notifyReviewStartFailure(setup.store, before, failure)
  await notifyReviewStartFailure(setup.store, before, failure)
  await notifyReviewStartFailure(setup.store, before)
  const actor = await setup.store.actor(setup.coordinator)
  assert.equal((await mailStatus(setup.store, actor)).unread, 1)
  const messages = (await readInbox(setup.store, actor)).messages
  assert.equal(messages.length, 1)
  assert.equal(messages[0].urgent, true)
  assert.equal(messages[0].intent, "finding")
  assert.ok(messages[0].body.includes(before.id))
  assert.ok(messages[0].body.includes(failure.cause))
  assert.match(messages[0].body, /candidate remains frozen and unapproved/)
  assert.match(messages[0].body, /workflow_agents_status.*workflow_task_review.*another enabled reviewer.*workflow_task_cancel/)
  const record = await setup.store.records("review-start-failures").read(`${before.id}.json`)
  assert.match(record.deliveryKey, /^[a-f0-9]{64}$/)
  assert.equal(record.messageID, messages[0].id)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
})

test("a crash after keyed delivery but before the notice marker recovers without duplicate mail", async (t) => {
  const setup = await reviewTask(t, { request: false })
  let interrupted = false
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    if (folder !== "review-start-failures") return records
    return { ...records, async write(name, record) {
      if (record.messageID && !interrupted) {
        interrupted = true
        throw new Error("Simulated stop before delivered marker")
      }
      return records.write(name, record)
    } }
  } }
  await assert.rejects(notifyReviewStartFailure(store, setup.task, { reviewer: "code-review", cause: "review server unavailable" }), /Simulated stop/)
  const prior = await setup.store.records("review-start-failures").read(`${setup.task.id}.json`)
  assert.equal(prior.messageID, undefined)
  await notifyReviewStartFailure(setup.store, setup.task)
  const actor = await setup.store.actor(setup.coordinator)
  const messages = (await readInbox(setup.store, actor)).messages
  assert.equal(messages.length, 1)
  assert.equal((await setup.store.records("review-start-failures").read(`${setup.task.id}.json`)).messageID, messages[0].id)
})

test("a later admitted review invalidates an older undelivered start-failure record", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const store = { ...setup.store, actor: async () => { throw new Error("Simulated stop before mail") } }
  await assert.rejects(notifyReviewStartFailure(store, setup.task, { reviewer: "code-review", cause: "temporary server failure" }), /Simulated stop/)
  await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  await notifyReviewStartFailure(setup.store, await setup.store.task(setup.task.id))
  const actor = await setup.store.actor(setup.coordinator)
  assert.equal((await mailStatus(setup.store, actor)).unread, 0)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("a cancelled candidate never publishes its undelivered review-start failure", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const store = { ...setup.store, actor: async () => { throw new Error("Simulated stop before mail") } }
  await assert.rejects(notifyReviewStartFailure(store, setup.task, { cause: "no reviewer is enabled" }), /Simulated stop/)
  const cancelled = await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: "cancelled" })
  await notifyReviewStartFailure(setup.store, cancelled)
  const actor = await setup.store.actor(setup.coordinator)
  assert.equal((await mailStatus(setup.store, actor)).unread, 0)
})
