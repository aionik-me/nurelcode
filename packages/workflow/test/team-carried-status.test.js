import { test } from "node:test"
import assert from "node:assert/strict"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { readTeamView, formatTeamTask } from "../src/team-view.js"
import { teamPanel } from "../src/team-panel.js"
import { readInbox } from "../src/team-mail.js"
import { notifyFlakyTest } from "../src/team-reminders.js"
import { taskRebaseOperations } from "../src/team-rebase-record.js"
import { agentDetailView, taskDetailView } from "../src/ui/detail-model.js"
import { multiReviewTasks } from "./fixtures/multi-review-tasks.js"
import { commandResult } from "./fixtures/command-result.js"

async function catchUp(t, options) {
  const setup = await multiReviewTasks(t, { ...options, count: 2, rebaseReview: "changed" })
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const worker = createIntegrationWorker(setup.store, { rebases: setup.rebases, settled: (identity, taskID) => {
    if (taskID !== setup.tasks[0].id) throw new Error("Fixture holds the next main integration")
    return setup.broker.verifySettled(identity, taskID)
  } })
  await worker.drain()
  return { ...setup, worker, carried: await setup.store.task(setup.tasks[1].id) }
}

test("carried approval status shows current tested candidate and original provenance without a new native reviewer", async (t) => {
  const setup = await catchUp(t)
  assert.equal(setup.carried.state, "ready")
  assert.ok(setup.carried.approvalID)
  assert.equal(setup.carried.reviewID, null)
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  const row = view.tasks.find((task) => task.id === setup.carried.id)
  assert.equal(row.review.approvalID, setup.carried.approvalID)
  assert.equal(row.review.id, setup.tasks[1].reviewID)
  assert.equal(row.review.sessionID, null, "a carried verdict does not create or activate a native review session")
  assert.deepEqual(row.review.candidate, row.candidate)
  assert.equal(row.review.verdict.carried, true)
  assert.equal(row.review.test.status, "passed")
  assert.equal(row.reviewBudget.used, 0, "an approved review and its carry are not content rejections")
  const detail = taskDetailView({ task: row })
  const approval = detail.sections.find((section) => section.key === "review")
  assert.equal(approval.title, "CARRIED APPROVAL")
  assert.equal(approval.rows[0].note, row.review.approvalID)
  assert.equal(approval.rows.find((item) => item.label === "review").value, row.review.id)
  assert.equal(approval.rows.find((item) => item.label === "reviewed").value, row.review.sourceCandidate.commit)
  assert.equal(approval.rows.find((item) => item.label === "tested").value, row.review.candidate.commit)
  assert.equal(approval.rows.find((item) => item.label === "rejections").text, "0/3")
  const reviewer = agentDetailView({ item: { id: "code-review", role: "reviewer", status: "idle" }, tasks: view.tasks })
  assert.equal(reviewer.sections.some((section) => section.key === "task"), false, "carried provenance is not an active native reviewer assignment")
  assert.ok(reviewer.sections.find((section) => section.key === "recent").rows.some((task) => task.id === row.id))
  assert.match(formatTeamTask(row), /Approval carried/)
  assert.equal((await setup.store.records("reviews").list()).length, 2)
  const panel = teamPanel({ main: { id: "nurel", status: "idle" }, specialists: [{ id: "code-review", kind: "agent", role: "reviewer", enabled: true, status: "idle" }] }, view.tasks)
  assert.equal(panel.find((group) => group.title === "Reviewers").items[0].status, "idle")
})

test("a carried flaky pass sends one notice bound to the new check and the original native review", async (t) => {
  const calls = new Map()
  const setup = await catchUp(t, { runCheck: async (input) => {
    if (!input.directory.includes("/approval-")) return commandResult()
    const count = (calls.get(input.directory) ?? 0) + 1
    calls.set(input.directory, count)
    return commandResult(count === 1 ? 1 : 0)
  } })
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  const notices = inbox.messages.filter((message) => /flaky test gate/.test(message.body))
  assert.equal(notices.length, 1)
  assert.ok(notices[0].body.includes(setup.carried.approvalID))
  assert.ok(notices[0].body.includes(setup.tasks[1].reviewID))
  assert.ok(notices[0].body.includes(setup.carried.candidate.commit))
  await setup.worker.drain()
  const again = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(again.messages.filter((message) => /flaky test gate/.test(message.body)).length, 0, "an already-read notice is not sent again")
  assert.equal((await setup.store.records("flaky-test-notices").list()).length, 1)
})

test("a carried flaky notice recovers after the task already merged and left the active list", async (t) => {
  const counts = new Map()
  const setup = await multiReviewTasks(t, { count: 2, rebaseReview: "changed", runCheck: async (input) => {
    if (!input.directory.includes("/approval-")) return commandResult()
    const count = (counts.get(input.directory) ?? 0) + 1
    counts.set(input.directory, count)
    return commandResult(count === 1 ? 1 : 0)
  } })
  const availability = { deliver: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (!folder.startsWith("mail/")) return current
    return { ...current, write: (name, value) => {
      if (!availability.deliver && name === "pending-delivery.json" && /flaky test gate/.test(value.record?.body ?? ""))
        throw new Error("fixture flaky mail delivery unavailable")
      return current.write(name, value)
    } }
  }
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const options = { rebases: setup.rebases, settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID) }
  await createIntegrationWorker(setup.store, options).drain()
  const task = await setup.store.task(setup.tasks[1].id)
  assert.equal(task.state, "merged")
  assert.equal((await setup.store.records("integration-queue").read(`${task.id}.json`)).flakyNoticePending, true)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter((message) => /flaky test gate/.test(message.body)).length, 0)
  availability.deliver = true
  await createIntegrationWorker(setup.store, options).drain()
  const recovered = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(recovered.messages.filter((message) => /flaky test gate/.test(message.body)).length, 1)
  assert.equal((await setup.store.records("integration-queue").read(`${task.id}.json`)).flakyNoticePending, false)
  assert.equal((await setup.store.records("reviews").list()).length, 2)
})

test("damaged carried provenance cannot display an approved current candidate", async (t) => {
  const setup = await catchUp(t)
  const records = setup.store.records("approval-carries")
  const record = await records.read(`${setup.carried.approvalID}.json`)
  await records.write(`${record.id}.json`, { ...record, sourceHash: "0".repeat(64) })
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  const row = view.tasks.find((task) => task.id === setup.carried.id)
  assert.equal(row.review, null)
  assert.match(row.issues.join("\n"), /carried approval/i)
})

test("an original flaky notice survives failed delivery and a later nonflaky carried check", async (t) => {
  const calls = new Map()
  const setup = await multiReviewTasks(t, { count: 2, rebaseReview: "changed", runCheck: async (input) => {
    if (input.directory.includes("/approval-")) return commandResult()
    const count = (calls.get(input.directory) ?? 0) + 1
    calls.set(input.directory, count)
    return commandResult(calls.size === 2 && count === 1 ? 1 : 0)
  } })
  const availability = { deliver: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (!folder.startsWith("mail/")) return current
    return { ...current, write: (name, value) => {
      if (!availability.deliver && name === "pending-delivery.json" && /flaky test gate/.test(value.record?.body ?? ""))
        throw new Error("fixture flaky mail delivery unavailable")
      return current.write(name, value)
    } }
  }
  await assert.rejects(notifyFlakyTest(setup.store, setup.tasks[1]), /fixture flaky mail/)
  const [name] = await setup.store.records("flaky-test-notices").list()
  const planned = await setup.store.records("flaky-test-notices").read(name)
  assert.equal(planned.reviewID, setup.tasks[1].reviewID)
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const options = { rebases: setup.rebases, settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID) }
  await createIntegrationWorker(setup.store, options).drain()
  const task = await setup.store.task(setup.tasks[1].id)
  assert.equal(task.state, "merged")
  assert.equal((await setup.store.records(`review-checks/${task.approvalID}`).read("test.json")).flaky, false)
  availability.deliver = true
  await createIntegrationWorker(setup.store, options).drain()
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  const notices = inbox.messages.filter((message) => /flaky test gate/.test(message.body))
  assert.equal(notices.length, 1)
  assert.equal(notices[0].body, planned.body, "recovery sends the exact frozen original report")
  assert.ok(notices[0].body.includes(setup.tasks[1].candidate.commit))
  assert.equal((await setup.store.records("flaky-test-notices").read(`${planned.checkID}.json`)).messageID, notices[0].id)
  assert.equal((await setup.store.records("integration-queue").read(`${task.id}.json`)).flakyNoticePending, false)
  assert.equal((await setup.store.records("reviews").list()).length, 2)
})

test("a failed flaky notice plan holds ready publication and resumes cached carried tests", async (t) => {
  const calls = new Map()
  const setup = await multiReviewTasks(t, { count: 2, rebaseReview: "changed", runCheck: async (input) => {
    if (!input.directory.includes("/approval-")) return commandResult()
    const count = (calls.get(input.directory) ?? 0) + 1
    calls.set(input.directory, count)
    return commandResult(count === 1 ? 1 : 0)
  } })
  const availability = { publish: false }
  const records = setup.store.records
  setup.store.records = (folder) => {
    const current = records(folder)
    if (folder !== "flaky-test-notices") return current
    return { ...current, publish: (name, value) => {
      if (!availability.publish) throw new Error("fixture flaky report plan unavailable")
      return current.publish(name, value)
    } }
  }
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  const options = { rebases: setup.rebases, settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID) }
  await createIntegrationWorker(setup.store, options).drain()
  const pending = await setup.store.task(setup.tasks[1].id)
  assert.equal(pending.state, "testing")
  assert.equal((await setup.store.records("integration-queue").read(`${pending.id}.json`)).status, "approval-testing")
  assert.equal(calls.get((await setup.store.records("approval-carries").read(`${pending.approvalID}.json`)).directory), 2)
  availability.publish = true
  await createIntegrationWorker(setup.store, options).drain()
  assert.equal((await setup.store.task(pending.id)).state, "ready")
  assert.equal((await setup.store.records("integration-queue").read(`${pending.id}.json`)).status, "queued")
  await createIntegrationWorker(setup.store, options).drain()
  const task = await setup.store.task(pending.id)
  assert.equal(task.state, "merged")
  assert.deepEqual([...calls.values()], [2], "resumption reuses the verified passing check")
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter((message) => /flaky test gate/.test(message.body)).length, 1)
  assert.equal((await setup.store.records("reviews").list()).length, 2)
})

test("successive merges catch up carried candidates once per new target without another native review", async (t) => {
  const setup = await multiReviewTasks(t, { rebaseReview: "changed" })
  for (const task of setup.tasks) await enqueueIntegration(setup.store, setup.coordinator, task.id)
  await createIntegrationWorker(setup.store, { rebases: setup.rebases,
    settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID),
  }).drain()
  for (const [index, before] of setup.tasks.entries()) {
    const task = await setup.store.task(before.id)
    assert.equal(task.state, "merged")
    assert.deepEqual(task.counters, before.counters)
    assert.equal(task.deadlineAt, before.deadlineAt)
    const operations = await taskRebaseOperations(setup.store, task.id)
    assert.equal(operations.length, index)
    assert.ok(operations.every((operation) => operation.phase === "done" && operation.approvalID))
    assert.equal(new Set(operations.map((operation) => operation.core.target.commit)).size, index)
    assert.equal((await setup.store.records("integration-queue").read(`${task.id}.json`)).catchUpPending, false)
  }
  assert.equal((await setup.store.records("reviews").list()).length, 3)
  assert.equal((await setup.store.records("approval-carries").list()).length, 3)
})
