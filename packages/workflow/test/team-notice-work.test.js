import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, writeFile, rm, rename, stat } from "node:fs/promises"
import path from "node:path"
import { reviewTask } from "./fixtures/review-task.js"
import { notifyTaskFailure } from "../src/team-reminders.js"
import { readInbox } from "../src/team-mail.js"
import { runGit } from "../src/team-worktree.js"

test("interruption notice names saved commits and dirty files without refreshing the Git index", async (t) => {
  const setup = await reviewTask(t, { request: false })
  await writeFile(path.join(setup.task.worktree, "src/api/app.js"), "uncommitted change\n")
  await writeFile(path.join(setup.task.worktree, "src/api/notes\npending.txt"), "untracked\n")
  const index = (await runGit(setup.task.worktree, ["rev-parse", "--git-path", "index"])).toString().trim()
  const bytes = await readFile(index)
  const modified = (await stat(index)).mtimeMs
  const task = await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: setup.task.state, phase: "interrupted", lastError: "Fixture connection ended" })
  const before = await setup.store.task(task.id)
  await notifyTaskFailure(setup.store, task)
  const sent = (await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages
  assert.equal(sent.length, 1)
  assert.ok(sent[0].body.includes(task.branch))
  assert.match(sent[0].body, /1 commit ahead of base; 2 uncommitted files/)
  assert.deepEqual(await setup.store.task(task.id), before)
  assert.deepEqual(await readFile(index), bytes)
  assert.equal((await stat(index)).mtimeMs, modified)
})

test("failure notice retries retain their first work snapshot when working files change", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const task = await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: setup.task.state, phase: "interrupted", lastError: "Fixture connection ended" })
  const first = await notifyTaskFailure(setup.store, task)
  const body = (await setup.store.records(`mail/${first.to}`).read(`${first.id}.json`)).body
  await rm(path.join(setup.store.directory, "failure-notices", `${task.id}.json`))
  await writeFile(path.join(task.worktree, "src/api/new.txt"), "new work\n")
  const retry = await notifyTaskFailure(setup.store, task)
  assert.equal(retry.id, first.id)
  assert.equal((await setup.store.records(`mail/${retry.to}`).read(`${retry.id}.json`)).body, body)
  assert.match(body, /1 commit ahead of base; 0 uncommitted files/)
  assert.equal((await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages.length, 1)
})

test("unavailable worktree counts cannot suppress an urgent interruption notice or pretend zero work", async (t) => {
  const setup = await reviewTask(t, { request: false })
  await rename(setup.task.worktree, `${setup.task.worktree}.moved`)
  const task = await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: setup.task.state, phase: "interrupted", lastError: "Fixture connection ended" })
  await notifyTaskFailure(setup.store, task)
  const sent = (await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages
  assert.equal(sent.length, 1)
  assert.equal(sent[0].urgent, true)
  assert.match(sent[0].body, /counts unavailable/)
  assert.doesNotMatch(sent[0].body, /0 commits? ahead/)
})

test("a failure resolved during notice preparation reserves no mail and does not throw", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const task = await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: setup.task.state, phase: "interrupted", lastError: "Fixture connection ended" })
  const pending = {}
  await setup.store.withStoreLock(async (transaction) => {
    pending.notice = notifyTaskFailure(setup.store, task)
    await transaction.transition(task.id, { revision: task.revision, state: task.state, phase: "waiting-review", lastError: null })
  })
  assert.deepEqual(await pending.notice, { delivered: false, reason: "Notice is no longer current" })
  assert.equal((await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages.length, 0)
})

test("concurrent failure preparations freeze one body and publish one notice", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const task = await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: setup.task.state, phase: "interrupted", lastError: "Fixture connection ended" })
  const sent = await Promise.all(Array.from({ length: 5 }, () => notifyTaskFailure(setup.store, task)))
  assert.equal(new Set(sent.filter(Boolean).map((notice) => notice.id)).size, 1)
  assert.equal((await setup.store.records(`notice-bodies/${task.id}`).list()).length, 1)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.match(inbox.messages[0].body, /1 commit ahead of base; 0 uncommitted files/)
})

test("damaged frozen notice bodies refuse publication", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const { taskNoticeBody } = await import("../src/team-notice-work.js")
  const key = "f".repeat(64)
  await taskNoticeBody(setup.store, setup.task, key, "Fixture notice")
  const records = setup.store.records(`notice-bodies/${setup.task.id}`)
  await records.write(`${key}.json`, { ...await records.read(`${key}.json`), snapshotDigest: "0".repeat(64) })
  await assert.rejects(taskNoticeBody(setup.store, setup.task, key, "Fixture notice"), /Damaged task notice body/)
  assert.equal((await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages.length, 0)
})

test("saved-work context cannot overflow a valid mail body and suppress its delivery", async (t) => {
  const setup = await reviewTask(t, { request: false })
  const { taskNoticeBody } = await import("../src/team-notice-work.js")
  const { sendMail } = await import("../src/team-mail.js")
  const key = "e".repeat(64)
  const body = "考".repeat(5461)
  const planned = await taskNoticeBody(setup.store, setup.task, key, body)
  assert.equal(planned, body)
  const sent = await sendMail(setup.store, await setup.store.actor(setup.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: planned }, { noticeTask: setup.task.id, deliveryKey: key })
  assert.ok(sent.id)
  assert.equal((await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages[0].body, body)
})
