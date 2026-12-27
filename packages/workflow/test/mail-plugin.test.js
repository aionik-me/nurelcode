import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { lockState } from "../src/lock.js"
import mailPlugin from "../src/mail-plugin.js"
import { sendMail } from "../src/team-mail.js"
import { coordinatorQuestionState } from "../src/team-questions.js"
import { peer, team } from "./fixtures/team-mail.js"
import { councilSnapshot } from "./fixtures/council-snapshot.js"
import { attachSession, detachSession, finishTakeover } from "../src/team-attach.js"

// One plugin Instance per directory, as OpenCode loads it for the coordinator and each worktree.
async function instance(setup, directory, extra = {}) {
  const calls = { wake: [], toast: [], hooks: [] }
  const broker = {
    async wake(...args) { calls.wake.push(args); return { delivered: true } },
    registerAdmissionHook(fn, key) { calls.hooks.push({ fn, key }); return () => {} },
  }
  const client = { tui: { async showToast(request) { calls.toast.push(request.body) } } }
  const hooks = await mailPlugin({ directory, client }, { workspace: setup.workspace, coordinator: "nurel", broker, ...extra })
  return { hooks, calls }
}

const userMessage = (agent, sessionID, messageID) => ({ hook: { agent, sessionID, messageID }, output: { message: { id: messageID, role: "user" }, parts: [{ type: "text", text: "go" }] } })

test("a fabricated reply id directs Main to resend new mail without re and delivers only the retry", async (t) => {
  const setup = await team(t)
  const coordinator = await instance(setup, setup.workspace)
  const coder = await instance(setup, setup.coder.directory)
  const send = (args) => coordinator.hooks.tool.workflow_message.execute({
    to: setup.task.id, intent: "finding", urgent: true, body: "Review the extraction timing", ...args,
  }, { sessionID: "ses_coord" })
  await assert.rejects(send({ re: "msg-creative-loop" }), /retry without re.*copy the exact message id from workflow_inbox/)
  assert.equal(coordinator.calls.wake.length, 0)
  const sent = JSON.parse(await send({}))
  const inbox = JSON.parse(await coder.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coder" }))
  assert.deepEqual(inbox.messages.map((message) => message.id), [sent.id])
  assert.equal(inbox.messages[0].re, undefined)
  assert.equal(coordinator.calls.wake.length, 1)
})

test("question and reply tools update the waiting state without consuming either inbox", async (t) => {
  const setup = await team(t)
  const coder = await instance(setup, setup.coder.directory)
  const coordinator = await instance(setup, setup.workspace)
  const question = JSON.parse(await coder.hooks.tool.workflow_message.execute({ to: "coordinator", intent: "question", body: "Which API?" }, { sessionID: "ses_coder" }))
  const task = await setup.store.task(setup.task.id)
  assert.deepEqual((await coordinatorQuestionState(setup.store, task)).questions, [question.to + "/" + question.id])
  const reply = JSON.parse(await coordinator.hooks.tool.workflow_message.execute({ to: task.id, intent: "reply", re: question.id, body: "Version two", urgent: true }, { sessionID: "ses_coord" }))
  assert.equal((await coordinatorQuestionState(setup.store, task)).pending, false)
  assert.equal(coordinator.calls.wake.length, 1)
  assert.equal(JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coord" })).messages[0].id, question.id)
  assert.equal(JSON.parse(await coder.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coder" })).messages[0].id, reply.id)
})

test("an inbox page is read once the runtime has its call's output: a call aborted, or a runtime that stopped first, leaves its messages unread", async (t) => {
  const setup = await team(t)
  const coder = await instance(setup, setup.coder.directory)
  const coordinator = await instance(setup, setup.workspace)
  const sent = JSON.parse(await coder.hooks.tool.workflow_message.execute({ to: "coordinator", body: "Done with the parser" }, { sessionID: "ses_coder" }))
  const read = (callID) => coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coord", callID }).then(JSON.parse)
  assert.deepEqual((await read("call_aborted")).messages.map((item) => item.id), [sent.id])
  // That call never returned its output: the model's next call reads the same page.
  const shown = await read("call_shown")
  assert.deepEqual(shown.messages.map((item) => item.id), [sent.id])
  const output = { output: JSON.stringify(shown) }
  await coordinator.hooks["tool.execute.after"]({ tool: "workflow_inbox", sessionID: "ses_coord", callID: "call_shown" }, output)
  assert.equal(output.output, JSON.stringify(shown), "its output is the page, with no notice added")
  assert.deepEqual(await read("call_next"), { messages: [], remaining: 0 })
})

// An earlier main session's task taken over by a later one (Take them over here), as the root records it.
const takeOver = (setup, task, to) => finishTakeover(setup.store, { version: 1, id: `takeover-${to}`, from: "ses_coord", to, at: Date.now() }, { results: [{ id: task.id, managed: true }] })

test("a taken task's mail reaches the main session that manages it: it hears, reads and answers its coder's question; shown again, the holder gets the next", async (t) => {
  const setup = await team(t)
  t.after(() => detachSession(setup.store))
  await setup.store.registerCoordinator({ sessionID: "ses_b", directory: setup.workspace })
  await takeOver(setup, setup.task, "ses_b")
  await attachSession(setup.store, "ses_b")
  const coder = await instance(setup, setup.coder.directory)
  const coordinator = await instance(setup, setup.workspace)
  const question = JSON.parse(await coder.hooks.tool.workflow_message.execute({ to: "coordinator", intent: "question", body: "Which API?" }, { sessionID: "ses_coder" }))
  assert.equal(question.to, "coordinator-ses_b")
  const output = { output: "ok" }
  await coordinator.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_b", callID: "call_b" }, output)
  assert.equal(output.output, "ok\n\n[1 new message from glm-coder — read with workflow_inbox]")
  const inbox = JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_b" }))
  assert.deepEqual(inbox.messages.map((item) => [item.id, item.body]), [[question.id, "Which API?"]])
  const task = await setup.store.task(setup.task.id)
  assert.deepEqual((await coordinatorQuestionState(setup.store, task)).questions, [`coordinator-ses_b/${question.id}`])
  const reply = JSON.parse(await coordinator.hooks.tool.workflow_message.execute({ to: "glm-coder", intent: "reply", re: question.id, body: "Version two" }, { sessionID: "ses_b" }))
  assert.equal(reply.to, setup.task.id)
  assert.equal((await coordinatorQuestionState(setup.store, task)).pending, false, "the manager's reply answers the question")
  assert.deepEqual(JSON.parse(await coder.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coder" })).messages.map((item) => [item.from, item.body]),
    [[{ role: "coordinator", sessionID: "ses_b" }, "Version two"]])
  await attachSession(setup.store, "ses_coord")
  await coder.hooks.tool.workflow_message.execute({ to: "coordinator", intent: "question", body: "And the timeout?" }, { sessionID: "ses_coder" })
  assert.deepEqual(JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_b" })).messages, [], "shown again, the holder manages its task")
  assert.deepEqual(JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coord" })).messages.map((item) => item.body), ["And the timeout?"])
})

// A question the coder asks while one session manages its task, and the session managing it when it is answered.
for (const [title, asked, answering] of [
  ["asked of the holder before the takeover goes to the session that took the task over", "ses_coord", "ses_b"],
  ["asked of the session that took the task over goes back to the holder once it is shown again", "ses_b", "ses_coord"],
  ["asked of and answered by the same managing session stays its own", "ses_b", "ses_b"],
]) test(`an open question ${title}: it reads it and its answer settles it`, async (t) => {
  const setup = await team(t)
  t.after(() => detachSession(setup.store))
  await setup.store.registerCoordinator({ sessionID: "ses_b", directory: setup.workspace })
  const coder = await instance(setup, setup.coder.directory)
  const coordinator = await instance(setup, setup.workspace)
  if (asked === "ses_b") await takeOver(setup, setup.task, "ses_b")
  const question = JSON.parse(await coder.hooks.tool.workflow_message.execute({ to: "coordinator", intent: "question", urgent: true, body: "Which version?" }, { sessionID: "ses_coder" }))
  assert.equal(question.to, `coordinator-${asked}`)
  if (asked === "ses_coord") await takeOver(setup, setup.task, "ses_b")
  if (answering === "ses_coord") await attachSession(setup.store, "ses_coord")
  const pending = async () => (await coordinatorQuestionState(setup.store, await setup.store.task(setup.task.id))).pending
  assert.equal(await pending(), true)
  const inbox = JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: answering }))
  assert.deepEqual(inbox.messages.map((item) => [item.from.agent, item.intent, item.body, item.urgent]), [["glm-coder", "question", "Which version?", true]])
  if (asked !== answering) assert.deepEqual(JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: answering })).messages, [], "forwarded once")
  await coordinator.hooks.tool.workflow_message.execute({ to: "glm-coder", intent: "reply", re: inbox.messages[0].id, body: "Version two" }, { sessionID: answering })
  assert.equal(await pending(), false, "the managing session's answer settles the question")
  assert.deepEqual(JSON.parse(await coder.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coder" })).messages.map((item) => [item.from.sessionID, item.body]), [[answering, "Version two"]])
})

test("an earlier session's tasks split between two later sessions: each hears, reads and answers only its own task's question, and none is lost", async (t) => {
  const setup = await team(t)
  const second = await peer(setup.store, "coder-b")
  for (const sessionID of ["ses_b", "ses_c"]) await setup.store.registerCoordinator({ sessionID, directory: setup.workspace })
  await takeOver(setup, setup.task, "ses_b")
  await takeOver(setup, second.task, "ses_c")
  const coordinator = await instance(setup, setup.workspace)
  const ask = async (directory, sessionID, body) => JSON.parse(await (await instance(setup, directory)).hooks.tool.workflow_message.execute({ to: "coordinator", intent: "question", urgent: true, body }, { sessionID }))
  const asked = [await ask(setup.coder.directory, "ses_coder", "Question of B's task"), await ask(second.task.worktree, "ses_coder-b", "Question of C's task")]
  assert.deepEqual(asked.map((item) => item.to), ["coordinator-ses_b", "coordinator-ses_c"])
  const inbox = async (sessionID) => JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID })).messages
  const b = await inbox("ses_b")
  const c = await inbox("ses_c")
  assert.deepEqual([b.map((item) => item.body), c.map((item) => item.body), await inbox("ses_coord")], [["Question of B's task"], ["Question of C's task"], []])
  const pending = async (task) => (await coordinatorQuestionState(setup.store, await setup.store.task(task.id))).pending
  await assert.rejects(coordinator.hooks.tool.workflow_message.execute({ to: "coder-b", intent: "reply", re: b[0].id, body: "Not mine to answer" }, { sessionID: "ses_b" }), /No active task or review for coder-b/)
  await coordinator.hooks.tool.workflow_message.execute({ to: "glm-coder", intent: "reply", re: b[0].id, body: "B answers" }, { sessionID: "ses_b" })
  assert.deepEqual([await pending(setup.task), await pending(second.task)], [false, true], "B's reply answers only B's task's question")
  await coordinator.hooks.tool.workflow_message.execute({ to: "coder-b", intent: "reply", re: c[0].id, body: "C answers" }, { sessionID: "ses_c" })
  assert.equal(await pending(second.task), false)
})

test("a manager's inbox is one oldest-first page over its own and its taken tasks' mail, and leaves what it did not return unread", async (t) => {
  const setup = await team(t)
  const own = await peer(setup.store, "coder-b", { coordinator: { sessionID: "ses_b", directory: setup.workspace } })
  await takeOver(setup, setup.task, "ses_b")
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Older, from the taken task" })
  await sendMail(setup.store, own.actor, { to: "coordinator", body: "Newer, from its own task" })
  const coordinator = await instance(setup, setup.workspace)
  const page = async () => JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({ limit: 1 }, { sessionID: "ses_b" }))
  const first = await page()
  assert.deepEqual([first.messages.map((item) => item.body), first.remaining], [["Older, from the taken task"], 1])
  const next = await page()
  assert.deepEqual([next.messages.map((item) => item.body), next.remaining], [["Newer, from its own task"], 0])
})

test("a keyed notice goes to the task's manager, and one its holder already received before the takeover is not delivered again", async (t) => {
  const setup = await team(t)
  await setup.store.registerCoordinator({ sessionID: "ses_b", directory: setup.workspace })
  const notice = (key) => sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body: `Notice ${key}` }, { noticeTask: setup.task.id, deliveryKey: key.repeat(64) })
  const before = await notice("a")
  await takeOver(setup, setup.task, "ses_b")
  assert.deepEqual([(await notice("a")).to, before.to], ["coordinator-ses_coord", "coordinator-ses_coord"], "the holder's receipt keeps it delivered once")
  assert.equal((await notice("b")).to, "coordinator-ses_b")
  assert.equal((await sendMail(setup.store, setup.coordinator, { to: setup.task.id, intent: "request", urgent: true, body: "A reminder the harness sends with the holder's identity" })).to, setup.task.id,
    "the holder's identity, which every action on the task goes with, still reaches its coder")
  const coordinator = await instance(setup, setup.workspace)
  assert.deepEqual(JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_b" })).messages.map((item) => item.body), ["Notice b"])
})

test("a coder's tool result announces a coder that started after it, beside its mail notice, and cc copies a peer message to main", async (t) => {
  const setup = await team(t)
  const coder = await instance(setup, setup.coder.directory)
  const b = await peer(setup.store, "coder-b", { title: "Read parsed values", paths: ["src/api/use.js"] })
  await sendMail(setup.store, b.actor, { to: "glm-coder", intent: "question", body: "Does parse accept null?" })
  const output = { output: "Wrote file successfully." }
  await coder.hooks["tool.execute.after"]({ tool: "write", sessionID: "ses_coder", callID: "call_1" }, output)
  assert.equal(output.output, "Wrote file successfully.\n\n[1 new message from coder-b — read with workflow_inbox]\n\n[Team now: coder-b: \"Read parsed values\" (running; paths src/api/use.js) started. Message one of them with workflow_message (to: its name) when your work meets theirs.]")
  const next = { output: "ok" }
  await coder.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_coder", callID: "call_2" }, next)
  assert.equal(next.output, "ok", "nothing new: no notes")
  const sent = JSON.parse(await coder.hooks.tool.workflow_message.execute({ to: "coder-b", intent: "reply", body: "Yes, null gives an empty value", cc: true }, { sessionID: "ses_coder" }))
  assert.equal(sent.to, b.task.id)
  assert.equal(sent.cc.to, "coordinator-ses_coord")
})

test("team members send and read mail through the tools; anyone else is refused", async (t) => {
  const setup = await team(t)
  const coder = await instance(setup, setup.coder.directory)
  const sent = JSON.parse(await coder.hooks.tool.workflow_message.execute({ to: "coordinator", body: "API ready for review" }, { sessionID: "ses_coder" }))
  assert.equal(sent.to, "coordinator-ses_coord")
  const coordinator = await instance(setup, setup.workspace)
  const inbox = JSON.parse(await coordinator.hooks.tool.workflow_inbox.execute({}, { sessionID: "ses_coord" }))
  assert.deepEqual(inbox.messages.map((item) => [item.from.agent, item.body]), [["glm-coder", "API ready for review"]])
  await assert.rejects(coder.hooks.tool.workflow_message.execute({ to: "coordinator", body: "x" }, { sessionID: "ses_stranger" }), /Team mail is available to the coordinator, its coders and active reviewers only/)
})

test("a successful tool result carries one frozen notice for unread mail; mail tools and strangers get none", async (t) => {
  const setup = await team(t)
  const coordinator = await instance(setup, setup.workspace)
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "question" })
  const output = { output: "file contents" }
  await coordinator.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_coord", callID: "call_1" }, output)
  assert.equal(output.output, "file contents\n\n[1 new message from glm-coder — read with workflow_inbox]")
  const replay = { output: "file contents" }
  await coordinator.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_coord", callID: "call_1" }, replay)
  assert.equal(replay.output, output.output, "the same tool call keeps its notice")
  const inbox = { output: "{}" }
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "another" })
  await coordinator.hooks["tool.execute.after"]({ tool: "workflow_inbox", sessionID: "ses_coord", callID: "call_2" }, inbox)
  assert.equal(inbox.output, "{}")
  const stranger = { output: "x" }
  await coordinator.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_stranger", callID: "call_3" }, stranger)
  assert.equal(stranger.output, "x")
})

test("tool calls that find no new mail write nothing and take no store lock turn; a call with mail keeps its notice", async (t) => {
  const setup = await team(t)
  const coordinator = await instance(setup, setup.workspace)
  const coder = await instance(setup, setup.coder.directory)
  const lock = path.join(setup.store.directory, "locks", "store.lock")
  const generation = (await lockState(lock)).generation
  for (const index of [1, 2, 3, 4, 5, 6]) {
    const [hooks, sessionID] = index % 2 ? [coordinator.hooks, "ses_coord"] : [coder.hooks, "ses_coder"]
    const output = { output: "ok" }
    await hooks["tool.execute.after"]({ tool: "read", sessionID, callID: `call_${index}` }, output)
    assert.equal(output.output, "ok")
  }
  const mail = path.join(setup.store.directory, "mail")
  const files = async () => (await readdir(mail, { recursive: true }).catch(() => [])).filter((name) => name.endsWith(".json")).sort()
  assert.deepEqual(await files(), [], "no notice file for a call without mail")
  assert.equal((await lockState(lock)).generation, generation, "no store lock turn for a call without mail")
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Which API?" })
  const output = { output: "ok" }
  await coordinator.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_coord", callID: "call_mail" }, output)
  assert.equal(output.output, "ok\n\n[1 new message from glm-coder — read with workflow_inbox]")
  const retried = { output: "ok" }
  await coordinator.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_coord", callID: "call_mail" }, retried)
  assert.equal(retried.output, output.output, "a retried call keeps its notice")
  assert.deepEqual((await files()).filter((name) => name.includes("notices")), [path.join("coordinator-ses_coord", "notices", "call_mail.json")])
})

test("a council member's tool results carry no team mail notice", async (t) => {
  const setup = await team(t)
  const root = await instance(setup, setup.workspace)
  await setup.store.registerCouncil({ sessionID: "ses_fork", directory: setup.workspace, snapshot: councilSnapshot() })
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "question" })
  const output = { output: "file contents" }
  await root.hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_fork", callID: "call_1" }, output)
  assert.equal(output.output, "file contents")
})

test("each coordinator user message carries a frozen mailbox snapshot; other agents' messages do not", async (t) => {
  const setup = await team(t)
  const coordinator = await instance(setup, setup.workspace)
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "done" })
  const first = userMessage("nurel", "ses_coord", "msg_1")
  await coordinator.hooks["chat.message"](first.hook, first.output)
  const note = first.output.parts.at(-1)
  assert.equal(note.synthetic, true)
  assert.equal(note.text, "[Mailbox: 1 unread message from glm-coder — read with workflow_inbox]")
  const retry = userMessage("nurel", "ses_coord", "msg_1")
  await coordinator.hooks["chat.message"](retry.hook, retry.output)
  assert.equal(retry.output.parts.at(-1).text, note.text)
  const other = userMessage("code-review", "ses_coord", "msg_2")
  await coordinator.hooks["chat.message"](other.hook, other.output)
  assert.equal(other.output.parts.length, 1)
})

test("urgent mail wakes an idle coder or shows the coordinator a toast; coder admissions freeze their snapshot", async (t) => {
  const setup = await team(t)
  const coordinator = await instance(setup, setup.workspace)
  await coordinator.hooks.tool.workflow_message.execute({ to: "glm-coder", body: "Stop: schema changed", urgent: true }, { sessionID: "ses_coord" })
  assert.deepEqual(coordinator.calls.wake, [[setup.task.id, { text: "[Urgent message from the coordinator — read with workflow_inbox]", source: "mail" }]])
  const coder = await instance(setup, setup.coder.directory)
  await coder.hooks.tool.workflow_message.execute({ to: "coordinator", body: "Blocked on credentials", urgent: true }, { sessionID: "ses_coder" })
  assert.equal(coder.calls.toast[0].title, "Urgent from glm-coder")
  const registration = coder.calls.hooks[0]
  assert.deepEqual(registration.key, { workspace: setup.store.workspace, key: "mail" })
  const admission = await registration.fn(setup.coder, { id: "adm_1", kind: "wake" })
  assert.equal(admission, "[Mailbox: 1 unread message from coordinator — read with workflow_inbox]")
  await sendMail(setup.store, setup.coordinator, { to: "glm-coder", body: "one more" })
  assert.equal(await registration.fn(setup.coder, { id: "adm_1", kind: "wake" }), admission, "a retried admission keeps its snapshot")
  assert.equal(await registration.fn(setup.coder, { id: "adm_2", kind: "resume" }), "[Mailbox: 2 unread messages from coordinator — read with workflow_inbox]", "a new admission counts current unread mail")
})

test("a detached reviewer's Instance has the mail tools while its review is active; a root reviewer does not", async (t) => {
  const { createHash } = await import("node:crypto")
  const { mkdir } = await import("node:fs/promises")
  const path = await import("node:path")
  const { freezeReviewer } = await import("../src/team-config.js")
  const { teamRegistry } = await import("./fixtures/team-registry.js")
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
  await store.transition(task.id, { revision: current.revision, state: "reviewing", reviewID })
  await store.registerReviewer({ sessionID: "ses_reviewer", directory: folder, agent: "code-review" })
  const detached = await instance(setup, folder)
  const sent = JSON.parse(await detached.hooks.tool.workflow_message.execute({ to: "coordinator", body: "Verdict pending: one blocker" }, { sessionID: "ses_reviewer" }))
  assert.equal(sent.to, "coordinator-ses_coord")
  await store.registerReviewer({ sessionID: "ses_legacy", directory: store.workspace, agent: "code-review", snapshot })
  const root = await instance(setup, store.workspace)
  await assert.rejects(root.hooks.tool.workflow_message.execute({ to: "coordinator", body: "x" }, { sessionID: "ses_legacy" }), /available to the coordinator, its coders and active reviewers/)
})
