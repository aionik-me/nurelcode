import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { freezeReviewer } from "../src/team-config.js"
import { mailNotice, mailStatus, readInbox, sendMail } from "../src/team-mail.js"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"

// The coder's task under an active detached review by code-review.
async function reviewing(t) {
  const setup = await team(t)
  const { store, task } = setup
  const snapshot = freezeReviewer(teamRegistry(), "code-review")
  const reviewID = `review-${"b".repeat(32)}`
  const folder = path.join(store.workspace, ".nurel", "reviews", reviewID)
  await mkdir(folder, { recursive: true })
  const commit = "c".repeat(40)
  const candidate = { commit, tree: "d".repeat(40), ref: `refs/nurel/candidates/${task.id}/${commit}`, writerCommit: "e".repeat(40) }
  await store.withStoreLock(() => store.records("reviews").write(`${reviewID}.json`, { version: 1, id: reviewID, taskID: task.id, coordinator: { sessionID: "ses_coord", directory: store.workspace },
    directory: folder, candidate, base: { commit: task.baseCommit, tree: task.baseTree }, reviewer: { agent: "code-review", snapshotDigest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), snapshot }, sessionID: null }))
  let current = await store.task(task.id)
  current = await store.transition(task.id, { revision: current.revision, state: "waiting-review", candidate })
  current = await store.transition(task.id, { revision: current.revision, state: "reviewing", reviewID })
  await store.registerReviewer({ sessionID: "ses_reviewer", directory: folder, agent: "code-review" })
  return { ...setup, reviewID, reviewer: await store.actor({ sessionID: "ses_reviewer", directory: folder }) }
}

test("an active detached reviewer exchanges mail with the coordinator and the coder it reviews", async (t) => {
  const { store, coordinator, coder, reviewer, reviewID, task } = await reviewing(t)
  assert.equal((await sendMail(store, reviewer, { to: "coordinator", body: "Blocking: missing auth check" })).to, "coordinator-ses_coord")
  assert.equal((await sendMail(store, reviewer, { to: "glm-coder", body: "Line 12 drops the token" })).to, task.id)
  const fromReviewer = { role: "reviewer", agent: "code-review", reviewID, taskID: task.id, sessionID: "ses_reviewer" }
  assert.deepEqual((await readInbox(store, coordinator)).messages.map((item) => [item.from, item.body]), [[fromReviewer, "Blocking: missing auth check"]])
  assert.deepEqual((await readInbox(store, coder)).messages.map((item) => item.from), [fromReviewer])
  await sendMail(store, coordinator, { to: reviewID, body: "Please also check rate limits" })
  await sendMail(store, coder, { to: "code-review", body: "Fixed in the next round" })
  assert.equal(await mailNotice(store, reviewer, "call_1"), "[2 new messages from coordinator, glm-coder — read with workflow_inbox]")
  assert.deepEqual((await readInbox(store, reviewer)).messages.map((item) => item.body), ["Please also check rate limits", "Fixed in the next round"])
  await assert.rejects(sendMail(store, reviewer, { to: reviewID, body: "x" }), /cannot message itself/)
})

test("only an active detached review has mail: root reviewers and finished reviews are refused", async (t) => {
  const { store, coordinator, reviewer, reviewID, task } = await reviewing(t)
  await store.registerReviewer({ sessionID: "ses_legacy", directory: store.workspace, agent: "code-review", snapshot: freezeReviewer(teamRegistry(), "code-review") })
  const legacy = await store.actor({ sessionID: "ses_legacy", directory: store.workspace })
  await assert.rejects(sendMail(store, legacy, { to: "coordinator", body: "x" }), /coordinator, its coders and active reviewers/)
  const current = await store.task(task.id)
  await store.transition(task.id, { revision: current.revision, state: "fixing" })
  await assert.rejects(sendMail(store, reviewer, { to: "coordinator", body: "late" }), new RegExp(`Review ${reviewID} is not an active review`))
  await assert.rejects(readInbox(store, reviewer), /not an active review/)
  await assert.rejects(mailStatus(store, reviewer), /not an active review/, "even unread counts stop")
  await assert.rejects(sendMail(store, coordinator, { to: reviewID, body: "x" }), new RegExp(`No active task or review for ${reviewID}`))
})

test("a reviewer reply cannot follow the agent into another round, even when the verdict races the read", async (t) => {
  const { store, coordinator, reviewer, reviewID, task } = await reviewing(t)
  const sent = await sendMail(store, reviewer, { to: "coordinator", body: "Check the empty case", intent: "finding" })
  const original = (await readInbox(store, coordinator, { consume: false })).messages[0]
  assert.equal(original.replyTo, reviewID)
  const reply = { to: reviewer.agent, intent: "reply", re: sent.id, body: "Checking it" }
  assert.equal((await sendMail(store, coordinator, reply)).to, reviewID)
  const current = await store.task(task.id)
  const fixing = await store.transition(task.id, { revision: current.revision, state: "fixing" })
  const next = `review-${"f".repeat(32)}`
  const reviews = store.records("reviews")
  await store.withStoreLock(async () => reviews.write(`${next}.json`, { ...await reviews.read(`${reviewID}.json`), id: next, sessionID: "ses_next" }))
  const waiting = await store.transition(task.id, { revision: fixing.revision, state: "waiting-review", candidate: current.candidate })
  await store.transition(task.id, { revision: waiting.revision, state: "reviewing", reviewID: next })
  const history = (await readInbox(store, coordinator)).messages[0]
  assert.equal(history.body, original.body)
  assert.equal(history.replyTo, null)
  assert.match(history.replyNote, /Do not retry/)
  for (const to of [reviewer.agent, reviewID, next]) {
    await assert.rejects(sendMail(store, coordinator, { ...reply, to }), /original review/)
  }
  const fresh = await sendMail(store, coordinator, { to: reviewer.agent, body: "New round" })
  assert.equal(fresh.to, next)
  assert.equal(fresh.id, "000000000001")
})
