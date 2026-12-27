import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { freezeReviewer } from "../src/team-config.js"
import { COORDINATOR_MAIL_GUIDE, MAIL_GUIDE, REVIEWER_MAIL_GUIDE, readInbox, rosterNotice, sendMail, teamNote } from "../src/team-mail.js"
import { peer, team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"

// A task under an active detached review by code-review.
async function review(store, task, letter) {
  const snapshot = freezeReviewer(teamRegistry(), "code-review")
  const reviewID = `review-${letter.repeat(32)}`
  const folder = path.join(store.workspace, ".nurel", "reviews", reviewID)
  await mkdir(folder, { recursive: true })
  const commit = "c".repeat(40)
  const candidate = { commit, tree: "d".repeat(40), ref: `refs/nurel/candidates/${task.id}/${commit}`, writerCommit: "e".repeat(40) }
  await store.withStoreLock(() => store.records("reviews").write(`${reviewID}.json`, { version: 1, id: reviewID, taskID: task.id, coordinator: { sessionID: "ses_coord", directory: store.workspace },
    directory: folder, candidate, base: { commit: task.baseCommit, tree: task.baseTree }, reviewer: { agent: "code-review", snapshotDigest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), snapshot }, sessionID: null }))
  let current = await store.task(task.id)
  current = await store.transition(task.id, { revision: current.revision, state: "waiting-review", candidate })
  await store.transition(task.id, { revision: current.revision, state: "reviewing", reviewID })
  await store.registerReviewer({ sessionID: `ses_reviewer_${letter}`, directory: folder, agent: "code-review" })
  return { reviewID, reviewer: await store.actor({ sessionID: `ses_reviewer_${letter}`, directory: folder }) }
}

test("a coder's assignment lists the peers its mail can reach, and coders who start later are announced once", async (t) => {
  const { store, coder: first } = await team(t)
  assert.equal(await teamNote(store, first), undefined, "nobody else at work: no note")
  await peer(store, "coder-c", { title: "Other main's work", coordinator: { sessionID: "ses_other", directory: store.workspace } })
  assert.equal(await rosterNotice(store, first, "call_1"), undefined, "another main session's coders are out of reach, so not listed")
  const b = await peer(store, "coder-b", { title: "Read parsed values", paths: ["src/api/use.js"] })
  const announced = "[Team now: coder-b: \"Read parsed values\" (running; paths src/api/use.js) started. Message one of them with workflow_message (to: its name) when your work meets theirs.]"
  assert.equal(await rosterNotice(store, first, "call_2"), announced)
  assert.equal(await rosterNotice(store, first, "call_2"), announced, "a retried tool call keeps its notice")
  assert.equal(await rosterNotice(store, first, "call_3"), undefined, "each peer is announced once")
  assert.equal(await teamNote(store, b.actor), "[Team now] glm-coder: \"API\" (running). Message one of them with workflow_message (to: its name) when your work meets theirs.")
  assert.equal(await rosterNotice(store, b.actor, "call_1"), undefined, "peers in the assignment are not announced again")
})

test("a reviewer is told whose work it reviews and who else is at work", async (t) => {
  const { store, task } = await team(t)
  await peer(store, "coder-b", { title: "Read parsed values", paths: ["src/api/use.js"] })
  const { reviewer } = await review(store, task, "b")
  assert.equal(await teamNote(store, reviewer), "[Team now] You review glm-coder's work; message it as glm-coder. Also at work: coder-b: \"Read parsed values\" (running; paths src/api/use.js). Message one of them with workflow_message (to: its name) when this candidate meets its work.")
})

test("coders and reviewers address peers by name; a coder naming a busy reviewer reaches its own review", async (t) => {
  const { store, coder: first, task } = await team(t)
  const b = await peer(store, "coder-b")
  const one = await review(store, task, "b")
  const two = await review(store, b.task, "f")
  assert.equal((await sendMail(store, first, { to: "coder-b", intent: "update", body: "parse returns { value } now" })).to, b.task.id)
  assert.equal((await sendMail(store, one.reviewer, { to: "coder-b", intent: "finding", body: "Your use.js still reads a string" })).to, b.task.id, "a reviewer tells another coder directly")
  assert.deepEqual((await readInbox(store, b.actor)).messages.map((message) => [message.from.agent, message.intent]), [["glm-coder", "update"], ["code-review", "finding"]])
  assert.equal((await sendMail(store, first, { to: "code-review", body: "Null is handled in the next round" })).to, one.reviewID, "two reviews by code-review: the coder means its own")
  assert.equal((await sendMail(store, b.actor, { to: "code-review", body: "Ready for another look" })).to, two.reviewID)
  await assert.rejects(sendMail(store, await store.actor({ sessionID: "ses_coord", directory: store.workspace }), { to: "code-review", body: "x" }), /names several active reviews/, "the coordinator still names a review id")
})

test("cc sends the coordinator a quiet copy of a peer message", async (t) => {
  const { store, coder: first, coordinator } = await team(t)
  const b = await peer(store, "coder-b")
  const wakes = []
  const sent = await sendMail(store, first, { to: "coder-b", intent: "handoff", body: "The API is ready; wire it in", cc: true, urgent: true },
    { wake: async (...args) => { wakes.push(args); return { delivered: true } } })
  assert.deepEqual(sent.cc, { id: "000000000001", to: "coordinator-ses_coord" })
  assert.deepEqual(wakes.map(([taskID]) => taskID), [b.task.id], "only the peer is woken")
  assert.deepEqual((await readInbox(store, coordinator)).messages.map((message) => [message.from.agent, message.intent, message.urgent, message.body]),
    [["glm-coder", "update", false, "cc of your team's handoff to coder-b: The API is ready; wire it in"]])
  assert.equal((await sendMail(store, first, { to: "coordinator", body: "Done", cc: true })).cc, undefined, "a message to the coordinator needs no copy")
  const long = await sendMail(store, first, { to: "coder-b", body: "é".repeat(8192), cc: true })
  const copy = (await readInbox(store, coordinator)).messages.find((message) => message.id === long.cc.id)
  assert.ok(Buffer.byteLength(copy.body) <= 16384 && copy.body.startsWith("cc of your team's note to coder-b: é"), "a long copy is cut at a whole character within the limit")
})

test("the same unread peer message is delivered and woken for once", async (t) => {
  const { store, coder: first, coordinator, task } = await team(t)
  const b = await peer(store, "coder-b")
  const wakes = []
  const wake = async (...args) => { wakes.push(args); return { delivered: true } }
  const once = await sendMail(store, first, { to: "coder-b", body: "parse changed", urgent: true }, { wake })
  const again = await sendMail(store, first, { to: "coder-b", body: "parse changed", urgent: true }, { wake })
  assert.equal(again.id, once.id)
  assert.equal(again.duplicate, true)
  assert.equal(wakes.length, 1)
  assert.equal((await readInbox(store, b.actor)).messages.length, 1)
  assert.notEqual((await sendMail(store, first, { to: "coder-b", body: "parse changed", urgent: true }, { wake })).id, once.id, "once read, the same text is new mail")
  await sendMail(store, coordinator, { to: task.id, body: "Reminder: submit your work" })
  assert.equal((await sendMail(store, coordinator, { to: task.id, body: "Reminder: submit your work" })).duplicate, undefined, "the harness's reminders as the coordinator repeat on purpose")
})

test("each role's guide says when to message a peer and when main", () => {
  assert.match(MAIL_GUIDE, /Message the agent your work meets rather than going through the coordinator/)
  assert.match(MAIL_GUIDE, /alters an interface, file or path it uses or owns/)
  assert.match(MAIL_GUIDE, /Ask the coordinator only about scope, priorities and blockers/)
  assert.match(MAIL_GUIDE, /cc: true/)
  assert.match(REVIEWER_MAIL_GUIDE, /paused until your verdict .* belongs in your findings/)
  assert.match(REVIEWER_MAIL_GUIDE, /another coder listed in \[Team now\], tell that coder directly/)
  assert.match(COORDINATOR_MAIL_GUIDE, /you need not relay between them/)
  assert.doesNotMatch(REVIEWER_MAIL_GUIDE + COORDINATOR_MAIL_GUIDE, /your assignment lists/)
})
