import { test } from "node:test"
import assert from "node:assert/strict"
import { rm, stat } from "node:fs/promises"
import { mailStatus, readInbox } from "../src/team-mail.js"
import { notifyReviewResumeFailure, stuckReview } from "../src/team-reminders.js"
import { orphanReview } from "./fixtures/orphan-review.js"

for (const mode of ["unchanged", "terminal", "new-owner", "publication-failure", "early-notice-io"]) test(`orphan refusal notice preserves its source and retries delivery: ${mode}`, async (t) => {
  const setup = await orphanReview(t, { mode })
  await setup.idle()
  await setup.idle()
  assert.equal(setup.state.resumeCalls, 1)
  assert.equal(setup.state.readFaults, 1)
  if (["publication-failure", "early-notice-io"].includes(mode)) {
    await rm(setup.obstruction, { recursive: true })
    await setup.idle()
    await setup.idle()
  }
  if (mode === "unchanged") { await setup.dispose(); await setup.open(); await setup.idle(); await setup.idle() }
  const after = await setup.execution.inspect(setup.review.id)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, ["terminal", "new-owner"].includes(mode) ? 0 : 1)
  assert.equal(setup.state.resumeCalls, 1, "delivery and root reload never repeat the refused resume")
  assert.equal(setup.state.reviewerPrompts, 0)
  assert.equal(setup.state.aborts, 0)
  if (!["terminal", "new-owner"].includes(mode)) {
    assert.deepEqual(after, setup.before, "notification does not change task, input, review or owner authority")
    assert.match(inbox.messages[0].body, /This records that attempt; inspect current workflow_task_status/)
    assert.doesNotMatch(inbox.messages[0].body, /fresh review|workflow_task_review/)
    assert.equal(setup.state.mainPrompts, 1)
  }
})

test("the refusal notice's cancel action retains the private work and frozen review", async (t) => {
  const setup = await orphanReview(t)
  await setup.idle()
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.match(inbox.messages[0].body, /workflow_task_cancel retains the private work/)
  assert.equal(setup.state.aborts, 0)
  setup.state.allowCancel = true
  const result = JSON.parse(await setup.tool().workflow_task_cancel.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID }))
  assert.equal(result.cancelled, true)
  assert.equal((await setup.store.task(setup.task.id)).state, "cancelled")
  assert.equal((await stat(setup.task.worktree)).isDirectory(), true)
  const after = await setup.execution.inspect(setup.review.id)
  assert.deepEqual(after.input, setup.before.input)
  assert.deepEqual(after.task.counters, setup.before.task.counters)
  assert.equal(after.task.deadlineAt, setup.before.task.deadlineAt)
  assert.equal(setup.state.reviewerPrompts, 0)
})

for (const transfer of [false, true]) test(`a committed refusal mail plan recovers through the root${transfer ? " after owner transfer" : ""}`, async (t) => {
  const setup = await orphanReview(t, { openRoot: false })
  const fault = { armed: true }
  const store = { ...setup.store, records(group) {
    const records = setup.store.records(group)
    if (group !== `mail/coordinator-${setup.coordinator.sessionID}`) return records
    return { ...records, async write(name, value) {
      await records.write(name, value)
      if (fault.armed && name === "pending-delivery.json" && value.record) {
        fault.armed = false
        const error = new Error("Private I/O failure after durable publication planning")
        error.code = "EIO"
        throw error
      }
    } }
  } }
  await assert.rejects(notifyReviewResumeFailure({ store, execution: setup.execution }, setup.before.task, {
    source: setup.before, cause: "Private refused continuation",
  }), /after durable publication planning/)
  const box = setup.store.records(`mail/coordinator-${setup.coordinator.sessionID}`)
  const plan = await box.read("pending-delivery.json")
  assert.ok(plan.record)
  assert.equal(await box.read(`${plan.record.id}.json`), undefined)
  if (transfer) {
    const next = await setup.execution.acquireForRun(setup.review.id)
    assert.equal(next.acquired, true)
    setup.retain(next.ticket)
  }
  const beforeRecovery = await setup.execution.inspect(setup.review.id)
  await setup.open()
  await setup.idle()
  await setup.idle()
  assert.equal((await box.read("pending-delivery.json")).pending, null)
  assert.deepEqual(await box.read(`${plan.record.id}.json`), plan.record)
  const records = setup.store.records(`review-resume-failures/${setup.task.id}`)
  const names = await records.list()
  assert.equal(names.length, 1)
  assert.equal((await records.read(names[0])).messageID, plan.record.id)
  assert.deepEqual(await setup.execution.inspect(setup.review.id), beforeRecovery)
  // The replayed mail is history: the same review, handed to a new active owner, is not the run it
  // refused, so it exempts no cancel that says nothing about the work.
  if (transfer) {
    const cancel = JSON.parse(await setup.tool().workflow_task_cancel.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID }))
    assert.equal(cancel.cancelled, false, "the running review is not cancelled without a reason")
    assert.match(cancel.reason, /is under review/)
  }
  await setup.dispose()
  await setup.open()
  await setup.idle()
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 1)
  assert.equal(setup.state.resumeCalls, 0, "saved refusal recovery never calls the SDK resume path")
  assert.equal(setup.state.mainPrompts, 1)
})

// The same lifecycle, judged directly: the refusal of the review as it is now, with no runner to
// resume it, exempts it; an obsolete or another review's record does not, nor does the delivered
// record once the review is handed to a new owner, or goes on to testing and ready.
test("only a current refusal of the review as it is now exempts its task from the cancel guard", async (t) => {
  const setup = await orphanReview(t)
  const stuck = async () => stuckReview({ store: setup.store, execution: setup.execution }, await setup.store.task(setup.task.id))
  assert.equal(await stuck(), false, "nothing recorded")
  await setup.idle()
  const records = setup.store.records(`review-resume-failures/${setup.task.id}`)
  const [name] = await records.list()
  const delivered = await records.read(name)
  assert.match(delivered.messageID, /^\d{12}$/)
  assert.equal(await stuck(), true, "its delivered refusal describes the review as it is")
  for (const [change, why] of [[{ obsolete: true }, "an obsolete refusal"], [{ reviewID: `review-${"c".repeat(32)}` }, "another review's refusal"]]) {
    await records.write(name, { ...delivered, ...change })
    assert.equal(await stuck(), false, why)
  }
  await records.write(name, delivered)
  const next = await setup.execution.acquireForRun(setup.review.id)
  assert.equal(next.acquired, true)
  setup.retain(next.ticket)
  assert.equal(await stuck(), false, "the review runs under its new owner")
  await setup.execution.release(next.ticket)
  assert.equal(await stuck(), false, "the run that ended is not the refused one")
  for (const state of ["approved", "testing", "ready"]) {
    await setup.store.transition(setup.task.id, { revision: (await setup.store.task(setup.task.id)).revision, state })
    assert.equal(await stuck(), false, `the review went on to ${state}`)
  }
  assert.deepEqual(await records.read(name), delivered, "the historical refusal and its mail are kept")
})

test("a changed owner before first mail planning suppresses a saved refusal intent", async (t) => {
  const setup = await orphanReview(t, { openRoot: false })
  const race = { armed: false, transferred: false }
  const store = { ...setup.store,
    withStoreLock: async (work) => {
      if (race.armed) {
        race.armed = false
        const next = await setup.execution.acquireForRun(setup.review.id)
        assert.equal(next.acquired, true)
        setup.retain(next.ticket)
        race.transferred = true
      }
      return setup.store.withStoreLock(work)
    },
    records(group) {
      const records = setup.store.records(group)
      if (group !== `review-resume-failures/${setup.task.id}`) return records
      return { ...records, async write(...args) { await records.write(...args); race.armed = !race.transferred } }
    },
  }
  const result = await notifyReviewResumeFailure({ store, execution: setup.execution }, setup.before.task, {
    source: setup.before, cause: "Private refused continuation",
  })
  assert.equal(race.transferred, true)
  assert.equal(result.obsolete, true)
  const box = setup.store.records(`mail/coordinator-${setup.coordinator.sessionID}`)
  assert.equal(await box.read("pending-delivery.json"), undefined)
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0)
  assert.equal(setup.state.resumeCalls, 0)
})

test("a genuine busy review job is retried after its claim clears without recording a refusal", async (t) => {
  const setup = await orphanReview(t, { mode: "busy" })
  await setup.idle({ settle: false })
  await setup.entered
  const held = await setup.execution.inspect(setup.review.id)
  assert.equal(held.record.status, "active")
  assert.notEqual(held.record.token, setup.before.record.token)
  assert.deepEqual(await setup.store.records(`review-resume-failures/${setup.task.id}`).list(), [])
  assert.equal(setup.state.resumeCalls, 1)
  setup.release()
  assert.match((await setup.runner.wait(setup.review.id)).error, /private busy-job control/)
  assert.equal((await setup.execution.inspect(setup.review.id)).record.status, "interrupted")
  await setup.idle()
  await setup.runner.wait(setup.review.id)
  assert.equal(setup.state.resumeCalls, 2, "the busy result did not permanently mark the review routed")
  // A started retry that stops again is a new stop: it is brought back again, five stops at most,
  // and then the coordinator hears why instead of the task waiting for the next restart.
  assert.equal((await setup.execution.inspect(setup.review.id)).record.status, "interrupted")
  for (let pass = 0; pass < 6; pass++) {
    await setup.idle()
    await setup.runner.wait(setup.review.id)
  }
  assert.equal(setup.state.resumeCalls, 6, "the busy attempt and five recoveries")
  const failures = await setup.store.records(`review-resume-failures/${setup.task.id}`).list()
  assert.equal(failures.length, 1)
  assert.match(JSON.stringify(await setup.store.records(`review-resume-failures/${setup.task.id}`).read(failures[0])), /stopped 5 times without finishing/)
  assert.equal(setup.state.reviewerPrompts, 0)
})
