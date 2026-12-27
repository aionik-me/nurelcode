import { test } from "node:test"
import assert from "node:assert/strict"
import { sendMail, readInbox, mailNotice, mailAdmission, unreadUrgent } from "../src/team-mail.js"
import { peer, team } from "./fixtures/team-mail.js"

test("a coder messages the coordinator by role and the coordinator replies by agent name; senders come from identity", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  const sent = await sendMail(store, coder, { to: "coordinator", body: "Schema question: is email unique?" })
  assert.equal(sent.to, "coordinator-ses_coord")
  const inbox = await readInbox(store, coordinator)
  assert.equal(inbox.messages.length, 1)
  assert.deepEqual(inbox.messages[0].from, { role: "coder", agent: "glm-coder", taskID: task.id, sessionID: "ses_coder" })
  assert.equal(inbox.messages[0].body, "Schema question: is email unique?")
  assert.equal((await readInbox(store, coordinator)).messages.length, 0, "read messages are not returned again")
  await sendMail(store, coordinator, { to: "glm-coder", body: "Yes, unique and case-insensitive." })
  const reply = await readInbox(store, coder)
  assert.deepEqual([reply.messages[0].from.role, reply.messages[0].body], ["coordinator", "Yes, unique and case-insensitive."])
})

test("NurelCode's own notice reads as from NurelCode in main's mailbox, never from main; main's mail to a coder stays the coordinator's", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  await sendMail(store, coordinator, { to: "coordinator", intent: "finding", urgent: true, body: "Automatic team notice: the gate failed" }, { noticeTask: task.id })
  await sendMail(store, coder, { to: "coordinator", intent: "question", urgent: true, body: "Which schema?" })
  assert.equal(await mailNotice(store, coordinator), "[2 new messages from NurelCode, glm-coder — read with workflow_inbox]")
  assert.deepEqual((await unreadUrgent(store, coordinator)).urgent.map((message) => message.from.role), ["nurelcode", "coder"])
  assert.deepEqual((await readInbox(store, coordinator)).messages.map((message) => [message.from, message.body]),
    [[{ role: "nurelcode" }, "Automatic team notice: the gate failed"], [{ role: "coder", agent: "glm-coder", taskID: task.id, sessionID: "ses_coder" }, "Which schema?"]])
  assert.deepEqual((await store.records("mail/coordinator-ses_coord").read("000000000001.json")).from, { role: "coordinator", sessionID: "ses_coord" },
    "the notice's record keeps the identity it was sent with")
  await sendMail(store, coordinator, { to: "glm-coder", body: "Use v2." })
  assert.deepEqual((await readInbox(store, coder)).messages[0].from, { role: "coordinator", sessionID: "ses_coord" })
})

test("timed waits see new requests only for Main, leave copies quiet and preserve unread and urgent mail", async (t) => {
  const { store, coordinator, coder } = await team(t)
  const other = await peer(store, "coder-b")
  const pending = (actor) => unreadUrgent(store, actor, { requests: true })
  await sendMail(store, coder, { to: "coder-b", intent: "request", body: "Share the helper signature", cc: true })
  await sendMail(store, coder, { to: "coordinator", intent: "update", body: "The engine is ready" })
  assert.equal((await pending(other.actor)).request, false)
  assert.equal((await pending(coordinator)).request, false)
  await sendMail(store, coder, { to: "coordinator", intent: "question", body: "Which controls should I preserve?" })
  assert.equal((await unreadUrgent(store, coordinator)).request, undefined)
  assert.equal((await pending(coordinator)).request, true)
  assert.match(await mailNotice(store, coordinator, "call_wait"), /3 new messages/)
  assert.equal((await pending(coordinator)).request, false)
  const urgent = await sendMail(store, coder, { to: "coordinator", intent: "request", body: "Restore the contract", urgent: true })
  await mailNotice(store, coordinator, "call_second")
  const next = await pending(coordinator)
  assert.equal(next.request, false)
  assert.equal(next.unread, 4)
  assert.deepEqual(next.urgent.map((item) => item.id), [urgent.id])
})

test("addressing refuses unknown agents, oneself, oversized bodies and empty text", async (t) => {
  const { store, coordinator, coder } = await team(t)
  await assert.rejects(sendMail(store, coordinator, { to: "nobody", body: "x" }), /No active task or review for nobody/)
  await assert.rejects(sendMail(store, coordinator, { to: "coordinator", body: "x" }), /cannot message itself/)
  await assert.rejects(sendMail(store, coder, { to: "glm-coder", body: "x" }), /cannot message itself/)
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: "x".repeat(16385) }), /at most 16384 bytes/)
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: "  " }), /non-empty/)
})

test("the inbox pages oldest first, and each message triggers one notice until read", async (t) => {
  const { store, coordinator, coder } = await team(t)
  for (const index of [1, 2, 3]) await sendMail(store, coder, { to: "coordinator", body: `note ${index}` })
  assert.equal(await mailNotice(store, coordinator), "[3 new messages from glm-coder — read with workflow_inbox]")
  assert.equal(await mailNotice(store, coordinator), undefined, "the same messages are not announced twice")
  const page = await readInbox(store, coordinator, { limit: 2 })
  assert.deepEqual([page.messages.map((item) => item.body), page.remaining], [["note 1", "note 2"], 1])
  await sendMail(store, coder, { to: "coordinator", body: "note 4" })
  assert.equal(await mailNotice(store, coordinator), "[1 new message from glm-coder — read with workflow_inbox]")
  assert.deepEqual((await readInbox(store, coordinator)).messages.map((item) => item.body), ["note 3", "note 4"])
})

test("a coordinator admission snapshot is frozen per message id; urgent mail wakes an idle coder", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "done with step 1" })
  const first = await mailAdmission(store, coordinator, "msg_1")
  assert.equal(first, "[Mailbox: 1 unread message from glm-coder — read with workflow_inbox]")
  await sendMail(store, coder, { to: "coordinator", body: "and step 2" })
  assert.equal(await mailAdmission(store, coordinator, "msg_1"), first, "an exact retry keeps its snapshot")
  assert.equal(await mailAdmission(store, coordinator, "msg_0-empty"), "[Mailbox: 2 unread messages from glm-coder — read with workflow_inbox]")
  const wakes = []
  await sendMail(store, coordinator, { to: task.id, body: "Stop: the schema changed", urgent: true }, { wake: async (...args) => { wakes.push(args); return { delivered: true } } })
  assert.deepEqual(wakes, [[task.id, { text: "[Urgent message from the coordinator — read with workflow_inbox]", source: "mail" }]])
  assert.equal((await readInbox(store, coder)).messages[0].urgent, true)
})

test("message order is a per-mailbox sequence: bursts in one millisecond are never reordered or skipped", async (t) => {
  const { store, coordinator, coder } = await team(t)
  for (let index = 0; index < 25; index++) await sendMail(store, coder, { to: "coordinator", body: `burst ${index}` })
  const first = await readInbox(store, coordinator, { limit: 10 })
  for (let index = 25; index < 30; index++) await sendMail(store, coder, { to: "coordinator", body: `burst ${index}` })
  const rest = await readInbox(store, coordinator, { limit: 50 })
  assert.deepEqual([...first.messages, ...rest.messages].map((item) => item.body), Array.from({ length: 30 }, (_, index) => `burst ${index}`))
  assert.deepEqual(first.messages.slice(0, 3).map((item) => item.id), ["000000000001", "000000000002", "000000000003"])
})

test("a notice is frozen per tool call, and unread mail always appears in the next admission", async (t) => {
  const { store, coordinator, coder } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "one" })
  const notice = await mailNotice(store, coordinator, "call_1")
  assert.equal(await mailNotice(store, coordinator, "call_1"), notice, "the same tool call keeps its notice")
  assert.equal(await mailNotice(store, coordinator, "call_2"), undefined)
  // A notice that may never have been stored does not hide the mail: admissions count unread.
  assert.equal(await mailAdmission(store, coordinator, "msg_7"), "[Mailbox: 1 unread message from glm-coder — read with workflow_inbox]")
})

test("a tool call that finds no new mail freezes nothing, so retried it gains the mail that came meanwhile", async (t) => {
  const { store, coordinator, coder } = await team(t)
  const notices = store.records("mail/coordinator-ses_coord/notices")
  assert.equal(await mailNotice(store, coordinator, "call_x"), undefined)
  assert.deepEqual(await notices.list(), [], "an empty notice is never written")
  await sendMail(store, coder, { to: "coordinator", body: "late" })
  const notice = await mailNotice(store, coordinator, "call_x")
  assert.match(notice, /1 new message/)
  assert.equal(await mailNotice(store, coordinator, "call_x"), notice, "a notice with mail stays frozen with its call")
  assert.equal(await mailNotice(store, coordinator, "call_y"), undefined)
  assert.deepEqual(await notices.list(), ["call_x.json"])
})

test("notices frozen earlier stay as they were: an empty one keeps its call without a notice, one with text is replayed byte for byte, also after a restart", async (t) => {
  const { store, workspace, coordinator, coder } = await team(t)
  const notices = store.records("mail/coordinator-ses_coord/notices")
  // As earlier releases froze them: an empty notice per tool call, and one with text.
  await notices.publish("call_empty.json", { text: null })
  await notices.publish("call_old.json", { text: "[1 new message from glm-coder — read with workflow_inbox]" })
  assert.equal(await mailNotice(store, coordinator, "call_old"), "[1 new message from glm-coder — read with workflow_inbox]", "replayed with no mail now")
  await sendMail(store, coder, { to: "coordinator", body: "after the upgrade" })
  assert.equal(await mailNotice(store, coordinator, "call_empty"), undefined, "a call frozen empty stays without a notice")
  assert.deepEqual(await notices.read("call_empty.json"), { text: null }, "and its record stays")
  const notice = await mailNotice(store, coordinator, "call_new")
  assert.equal(notice, "[1 new message from glm-coder — read with workflow_inbox]", "the mail is still announced, to the next call")
  await readInbox(store, coordinator)
  assert.equal(await mailNotice(store, coordinator, "call_new"), notice, "a retry after its mail was read keeps its notice")
  const { execFileSync } = await import("node:child_process")
  const script = `const { teamStore } = await import(${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)})
const { mailNotice } = await import(${JSON.stringify(new URL("../src/team-mail.js", import.meta.url).href)})
const store = await teamStore(${JSON.stringify(workspace)})
const actor = await store.actor({ sessionID: "ses_coord", directory: ${JSON.stringify(workspace)} })
console.log(JSON.stringify(await Promise.all(["call_new", "call_old", "call_empty", "call_fresh"].map((call) => mailNotice(store, actor, call).then((text) => text ?? null)))))`
  const restarted = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }))
  assert.deepEqual(restarted, [notice, "[1 new message from glm-coder — read with workflow_inbox]", null, null], "another process reads the same frozen notices")
})

test("concurrent tool calls announce new mail once and never move the cursor back", async (t) => {
  const { store, coordinator, coder } = await team(t)
  for (const body of ["a", "b", "c"]) await sendMail(store, coder, { to: "coordinator", body })
  const texts = await Promise.all(Array.from({ length: 6 }, (_, index) => mailNotice(store, coordinator, `call_${index}`)))
  assert.deepEqual(texts.filter(Boolean), ["[3 new messages from glm-coder — read with workflow_inbox]"], "one call announces the mail")
  assert.equal((await store.records("mail/coordinator-ses_coord/notices").list()).length, 1, "only the call that announced it is frozen")
  await sendMail(store, coder, { to: "coordinator", body: "d" })
  const [, inbox] = await Promise.all([mailNotice(store, coordinator, "call_6"), readInbox(store, coordinator), mailNotice(store, coordinator, "call_7")])
  assert.equal(inbox.messages.length, 4)
  assert.deepEqual(await store.records("mail/coordinator-ses_coord").read("cursor.json"), { read: "000000000004", notified: "000000000004" })
  assert.equal(await mailNotice(store, coordinator, "call_8"), undefined)
})

test("mail that arrives just after a call found none is announced to the next call and admission, and urgent mail is still found", async (t) => {
  const { store, coordinator, coder } = await team(t)
  assert.equal(await mailNotice(store, coder, "call_1"), undefined)
  await sendMail(store, coordinator, { to: "glm-coder", body: "Stop and rebase", urgent: true })
  assert.deepEqual((await unreadUrgent(store, coder)).urgent.map((item) => item.from.role), ["coordinator"], "urgent delivery sees it")
  assert.equal(await mailNotice(store, coder, "call_2"), "[1 new message from coordinator — read with workflow_inbox]")
  assert.equal(await mailAdmission(store, coder, "adm_1"), "[Mailbox: 1 unread message from coordinator — read with workflow_inbox]", "unread until read")
  assert.deepEqual((await readInbox(store, coder)).messages.map((item) => item.body), ["Stop and rebase"])
})

test("damaged mail state fails loudly instead of hiding mail, and is never overwritten", async (t) => {
  const { store, coordinator, coder } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "important" })
  const box = store.records("mail/coordinator-ses_coord")
  for (const cursor of [{}, { read: "garbage", notified: null }]) {
    await box.write("cursor.json", cursor)
    await assert.rejects(readInbox(store, coordinator), /Damaged team mail cursor/)
    assert.deepEqual(await box.read("cursor.json"), cursor)
  }
  await box.write("cursor.json", { read: null, notified: null })
  await box.write("000000000001.json", { version: 1, id: "000000000009", from: { role: "coordinator", sessionID: "ses_x" }, to: "elsewhere", body: "x", urgent: false, at: "now" })
  await assert.rejects(readInbox(store, coordinator), /Damaged team mail message 000000000001/)
})

test("a failed wake after delivery is reported, not thrown, and the message exists once", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  const sent = await sendMail(store, coordinator, { to: "glm-coder", body: "urgent!", urgent: true }, { wake: async () => { throw new Error("broker offline") } })
  assert.deepEqual(sent.wake, { delivered: false, reason: "broker offline" })
  assert.equal(sent.to, task.id)
  const inbox = await readInbox(store, coder)
  assert.deepEqual(inbox.messages.map((item) => item.body), ["urgent!"])
})

test("a message published before its counter advanced (a crash) is still delivered in order", async (t) => {
  const { store, coordinator, coder } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "first" })
  const box = store.records("mail/coordinator-ses_coord")
  // The crash: message 2 is published, the mailbox counter still says 2 is next.
  await box.publish("000000000002.json", { version: 1, id: "000000000002", from: { role: "coder", agent: "glm-coder", taskID: coder.taskID, sessionID: "ses_coder" }, to: "coordinator-ses_coord", body: "second", urgent: false, at: new Date().toISOString() })
  await sendMail(store, coder, { to: "coordinator", body: "third" })
  assert.deepEqual((await readInbox(store, coordinator)).messages.map((item) => [item.id, item.body]), [["000000000001", "first"], ["000000000002", "second"], ["000000000003", "third"]])
})

test("only the coordinator, its coders and active reviewers have mail authority; other registered actors are refused", async (t) => {
  const { store, coder } = await team(t)
  const reviewer = { role: "reviewer", agent: "code-review", sessionID: "ses_review", directory: coder.directory }
  await assert.rejects(sendMail(store, reviewer, { to: "coordinator", body: "x" }), /Team mail is for the coordinator, its coders and active reviewers/)
  await assert.rejects(readInbox(store, reviewer), /Team mail is for the coordinator, its coders and active reviewers/)
  await assert.rejects(mailNotice(store, reviewer, "call_1"), /Team mail is for the coordinator, its coders and active reviewers/)
  await assert.rejects(mailAdmission(store, reviewer, "adm_1"), /Team mail is for the coordinator, its coders and active reviewers/)
})

test("a large backlog is read a page at a time and summarized from at most 20 messages", async (t) => {
  const { store, coordinator, coder } = await team(t)
  for (let index = 0; index < 120; index++) await sendMail(store, coder, { to: "coordinator", body: `m${index}` })
  assert.equal(await mailNotice(store, coordinator, "call_1"), "[120 new messages (first 20 from glm-coder) — read with workflow_inbox]")
  const page = await readInbox(store, coordinator, { limit: 50 })
  assert.deepEqual([page.messages.length, page.messages[0].body, page.messages.at(-1).body, page.remaining], [50, "m0", "m49", 70])
  assert.equal(await mailAdmission(store, coordinator, "msg_1"), "[Mailbox: 70 unread messages (first 20 from glm-coder) — read with workflow_inbox]")
})

test("impossible mail state fails fast: a future cursor, a missing message below the counter, a runaway counter", async (t) => {
  const { store, coordinator, coder } = await team(t)
  for (const body of ["a", "b", "c"]) await sendMail(store, coder, { to: "coordinator", body })
  const box = store.records("mail/coordinator-ses_coord")
  await box.write("cursor.json", { read: "999999999999", notified: null })
  await assert.rejects(readInbox(store, coordinator), /Damaged team mail cursor/)
  await box.write("cursor.json", { read: null, notified: null })
  const { rm } = await import("node:fs/promises")
  const path = await import("node:path")
  await rm(path.join(store.directory, "mail", "coordinator-ses_coord", "000000000002.json"))
  await assert.rejects(readInbox(store, coordinator), /Damaged team mail: message 000000000002 is missing/)
  const fresh = await team(t)
  await fresh.store.records("mail/coordinator-ses_coord").write("state.json", { version: 1, next: 1000000000 })
  const started = Date.now()
  await assert.rejects(mailNotice(fresh.store, fresh.coordinator, "call_1"), /Damaged team mail: message 000999999999 is missing/)
  assert.ok(Date.now() - started < 2000, "a runaway counter never scans a billion files")
})

test("every operation checks the counter's newest message before trusting it; damaged or exhausted counters change nothing", async (t) => {
  const { store, coordinator, coder } = await team(t)
  const { readdir } = await import("node:fs/promises")
  const path = await import("node:path")
  const box = store.records("mail/coordinator-ses_coord")
  const folder = path.join(store.directory, "mail", "coordinator-ses_coord")
  await box.write("state.json", { version: 1, next: 1000000000 })
  const before = (await readdir(folder, { recursive: true })).sort()
  const operations = [() => sendMail(store, coder, { to: "coordinator", body: "x" }), () => readInbox(store, coordinator), () => mailNotice(store, coordinator, "call_1"), () => mailAdmission(store, coordinator, "msg_1")]
  for (const operation of operations) await assert.rejects(operation(), /Damaged team mail: message 000999999999 is missing/)
  assert.deepEqual((await readdir(folder, { recursive: true })).sort(), before, "a rejected operation writes nothing")
  assert.deepEqual(await box.read("state.json"), { version: 1, next: 1000000000 })
  // A record that is not this mailbox's message does not vouch for the counter.
  await box.publish("000999999999.json", { version: 1, id: "000999999999", from: { role: "coordinator", sessionID: "ses_coord" }, to: "coordinator-elsewhere", body: "x", urgent: false, at: new Date().toISOString() })
  await assert.rejects(operations[0](), /Damaged team mail message 000999999999/)
  for (const next of [0, 1000000000001, 2 ** 53]) {
    await box.write("state.json", { version: 1, next })
    await assert.rejects(operations[0](), /Damaged team mail counter/)
  }
  // The last 12-digit id is used once; after it the mailbox is full, never a 13-digit id.
  const full = await team(t)
  const last = full.store.records("mail/coordinator-ses_coord")
  await last.publish("999999999998.json", { version: 1, id: "999999999998", from: { role: "coder", agent: "glm-coder", taskID: full.coder.taskID, sessionID: "ses_coder" }, to: "coordinator-ses_coord", body: "older", urgent: false, at: new Date().toISOString() })
  await last.write("state.json", { version: 1, next: 999999999999 })
  assert.equal((await sendMail(full.store, full.coder, { to: "coordinator", body: "last" })).id, "999999999999")
  await assert.rejects(sendMail(full.store, full.coder, { to: "coordinator", body: "one more" }), /mailbox is full/)
  assert.deepEqual(await last.read("state.json"), { version: 1, next: 1000000000000 })
})

test("a malformed message in the crash tail stops a send before the tail grows", async (t) => {
  const { store, coder } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "first" })
  const box = store.records("mail/coordinator-ses_coord")
  await box.publish("000000000002.json", { version: 1, id: "000000000002", from: { role: "coordinator", sessionID: "ses_coord" }, to: "coordinator-elsewhere", body: "x", urgent: false, at: new Date().toISOString() })
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: "second" }), /Damaged team mail message 000000000002/)
  assert.equal(await box.read("000000000003.json"), undefined)
  assert.deepEqual(await box.read("state.json"), { version: 1, next: 2 })
})

test("reassigning a coder does not redirect a threaded reply to its new task", async (t) => {
  const { store, coordinator, task, coder } = await team(t)
  const sent = await sendMail(store, coder, { to: "coordinator", body: "Scope?", intent: "question" })
  assert.equal((await readInbox(store, coordinator, { consume: false })).messages[0].replyTo, task.id)
  const current = await store.task(task.id)
  await store.transition(task.id, { revision: current.revision, state: "cancelled" })
  const next = await peer(store, coder.agent)
  const old = (await readInbox(store, coordinator)).messages[0]
  assert.equal(old.replyTo, null)
  assert.match(old.replyNote, /original task/)
  for (const to of [coder.agent, task.id, next.task.id]) {
    await assert.rejects(sendMail(store, coordinator, { to, body: "Old instructions", intent: "reply", re: sent.id }), /original task/)
  }
  assert.deepEqual((await readInbox(store, next.actor)).messages, [])
  assert.equal((await sendMail(store, coordinator, { to: coder.agent, body: "Fresh request" })).to, next.task.id)
})
