import { test } from "node:test"
import assert from "node:assert/strict"
import { team } from "./fixtures/team-mail.js"
import { sendMail, readInbox } from "../src/team-mail.js"
import { coordinatorQuestionState, forwardQuestions, waitingForCoordinatorInTransaction } from "../src/team-questions.js"
import { finishTakeover } from "../src/team-attach.js"

test("saved questions pause reminders without consuming mail; only their qualified replies answer them", async (t) => {
  const setup = await team(t)
  const task = await setup.store.task(setup.task.id)
  const before = await setup.store.task(task.id)
  const question = await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", body: "Which API?" })
  const waiting = () => setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task))
  assert.equal(await waiting(), true)
  assert.equal((await readInbox(setup.store, setup.coordinator)).messages[0].id, question.id)
  assert.deepEqual(await setup.store.task(task.id), before)
  await sendMail(setup.store, setup.coordinator, { to: task.id, intent: "update", re: question.id, body: "Still checking" })
  await sendMail(setup.store, setup.coordinator, { to: task.id, intent: "reply", re: "coordinator-another/000000000001", body: "Another conversation" })
  assert.equal(await waiting(), true)
  await sendMail(setup.store, setup.coordinator, { to: task.id, intent: "reply", re: question.id, body: "Use version two" })
  assert.equal(await waiting(), false)
  assert.deepEqual(await coordinatorQuestionState(setup.store, task), { pending: false, checking: false, questions: [], remaining: 0 })
  assert.deepEqual(await setup.store.task(task.id), before)
})

test("a reply indexed before its question's page cannot resurrect that question later", async (t) => {
  const setup = await team(t)
  const task = await setup.store.task(setup.task.id)
  const questions = []
  for (const body of ["One", "Two", "Three"]) questions.push(await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", body }))
  await sendMail(setup.store, setup.coordinator, { to: task.id, intent: "reply", re: questions[2].id, body: "Third answer" })
  const waiting = () => setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task, { limit: 2 }))
  assert.equal(await waiting(), true)
  assert.deepEqual((await coordinatorQuestionState(setup.store, task)).questions, questions.slice(0, 2).map((question) => question.to + "/" + question.id))
  assert.equal((await coordinatorQuestionState(setup.store, task)).checking, true)
  assert.equal(await waiting(), true)
  assert.equal((await coordinatorQuestionState(setup.store, task)).checking, false)
  for (const question of questions.slice(0, 2)) await sendMail(setup.store, setup.coordinator, { to: task.id, intent: "reply", re: question.id, body: "Answered" })
  assert.equal(await waiting(), false)
})

test("point updates show new questions beyond the history page and do not lose an immediate answer", async (t) => {
  const setup = await team(t)
  const task = await setup.store.task(setup.task.id)
  for (const body of ["Old one", "Old two"]) await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "update", body })
  const question = await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", body: "Current decision?" })
  assert.equal(await setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task, { limit: 1, questionID: `${question.to}/${question.id}` })), true)
  assert.deepEqual((await coordinatorQuestionState(setup.store, task)).questions, [question.to + "/" + question.id])
  const reply = await sendMail(setup.store, setup.coordinator, { to: task.id, intent: "reply", re: question.id, body: "Decided" })
  await setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task, { limit: 1, replyID: reply.id }))
  assert.equal((await coordinatorQuestionState(setup.store, task)).pending, false)
  assert.equal(await setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task, { limit: 1 })), false)
})

test("damaged question state refuses a reminder check", async (t) => {
  const setup = await team(t)
  const task = await setup.store.task(setup.task.id)
  await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", body: "Which API?" })
  await setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task))
  const records = setup.store.records("coordinator-questions")
  await records.write(`${task.id}.json`, { ...await records.read(`${task.id}.json`), coordinatorSessionID: "ses_another" })
  await assert.rejects(setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task)), /Damaged coordinator question state/)
})

test("a question answered through its forwarded copy before the bounded pages reach it stays answered as they pass it", async (t) => {
  const setup = await team(t)
  for (let index = 0; index < 512; index++) await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "update", body: `Update ${index}` })
  const question = await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", body: "Which API?" })
  assert.equal(question.id, "000000000513")
  const task = await setup.store.task(setup.task.id)
  const index = (options) => setup.store.withStoreLock(() => waitingForCoordinatorInTransaction(setup.store, task, options))
  await index({ questionID: `${question.to}/${question.id}` })
  await setup.store.registerCoordinator({ sessionID: "ses_b", directory: setup.workspace })
  await finishTakeover(setup.store, { version: 1, id: "takeover-b", from: "ses_coord", to: "ses_b", at: Date.now() }, { results: [{ id: task.id, managed: true }] })
  await forwardQuestions(setup.store, "ses_b")
  const b = await setup.store.actor({ sessionID: "ses_b", directory: setup.workspace })
  const copy = (await readInbox(setup.store, b)).messages
  assert.deepEqual(copy.map((message) => [message.id, message.re, message.body]), [["000000000001", "coordinator-ses_coord/000000000513", "Which API?"]])
  const reply = await sendMail(setup.store, b, { to: task.id, intent: "reply", re: copy[0].id, body: "Version two" })
  await index({ replyID: reply.id })
  const state = await setup.store.records("coordinator-questions").read(`${task.id}.json`)
  assert.deepEqual([state.coordinatorThrough, state.coordinatorHigh, state.questions, state.answered], [512, 513, [], ["coordinator-ses_coord/000000000513"]])
  assert.equal(await index(), false, "the pages pass the answered question without finding it open")
  assert.deepEqual(await coordinatorQuestionState(setup.store, task), { pending: false, checking: false, questions: [], remaining: 0 })
  assert.deepEqual((await setup.store.records("coordinator-questions").read(`${task.id}.json`)).answered, [], "and forget it once passed")
})
