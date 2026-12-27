import { test } from "node:test"
import assert from "node:assert/strict"
import { TRANSCRIPT_PAGE, storedTranscript } from "../src/team-transcript.js"
import { CONTINUE_TEXT, admittedRoot } from "../src/team-lineage.js"

const actor = { sessionID: "ses_coder", directory: "/private/coder" }
const user = () => ({ info: { id: "msg_user", sessionID: actor.sessionID, role: "user" }, parts: [{ type: "text", text: "Implement" }] })
const roots = new Set(["msg_user"])

test("shared transcript lookup preserves stored order and refuses foreign, duplicate or malformed evidence", async () => {
  const messages = [user(), { info: { id: "msg_assistant", sessionID: actor.sessionID, role: "assistant", parentID: "msg_user" }, parts: [] }]
  let response = { data: messages }
  const client = { session: { async messages(input) {
    assert.deepEqual(input.path, { id: actor.sessionID })
    assert.deepEqual(input.query, { directory: actor.directory, limit: TRANSCRIPT_PAGE })
    return response
  } } }
  assert.deepEqual(await storedTranscript({ client, actor, roots }), messages)
  for (const invalid of [null, { error: { message: "unavailable" }, data: messages }, { data: {} }, { data: [user(), user()] },
    { data: [{ ...user(), info: { ...user().info, sessionID: "ses_other" } }] },
    { data: [{ ...user(), info: { ...user().info, id: 1 } }] },
    { data: [{ ...user(), info: { ...user().info, role: "system" } }] },
    { data: [{ ...user(), parts: null }] }]) {
    response = invalid
    await assert.rejects(storedTranscript({ client, actor, roots }), /transcript/)
  }
})

test("transcript lookup honors cancellation before dispatch and after an in-flight SDK read", async () => {
  const controller = new AbortController()
  let calls = 0
  const client = { session: { async messages(input) {
    calls++
    assert.equal(input.signal, controller.signal)
    controller.abort(new Error("request cancelled"))
    return { data: [user()] }
  } } }
  await assert.rejects(storedTranscript({ client, actor, signal: controller.signal, roots }), /cancelled/)
  assert.equal(calls, 1)
  await assert.rejects(storedTranscript({ client, actor, signal: controller.signal, roots }), /cancelled/)
  assert.equal(calls, 1, "an already-cancelled request must not start an SDK read")
})

// A long session as the runtime pages it: the newest `limit` messages before a cursor, oldest first,
// with the cursor of the page before them while older messages remain.
function pagedSession(messages) {
  const served = { messages: 0, unbounded: 0, pages: 0 }
  const client = { session: { async messages(input) {
    if (!input.query.limit) {
      served.unbounded += 1
      served.messages += messages.length
      return { data: messages }
    }
    const end = input.query.before === undefined ? messages.length : Number(input.query.before)
    const start = Math.max(0, end - input.query.limit)
    served.pages += 1
    served.messages += end - start
    return { data: messages.slice(start, end), response: { headers: new Headers(start > 0 ? { "x-next-cursor": String(start) } : {}) } }
  } } }
  return { client, served }
}

test("a lineage read pages back only to the admitted user it ends at, never through a long session's whole history", async () => {
  const message = (id, role, extra = {}) => ({ info: { id, sessionID: actor.sessionID, role, ...extra }, parts: [{ type: "text", text: `${id} ${"x".repeat(200)}` }] })
  // A thousand messages of earlier rounds, then the admitted round: its user, a step, an automatic
  // compaction with its summary and the synthetic continuation the newest step answers.
  const earlier = Array.from({ length: 1000 }, (_, index) => index % 2 ? message(`msg_old_${index}`, "assistant", { parentID: `msg_old_${index - 1}` }) : message(`msg_old_${index}`, "user"))
  const round = [message("msg_root", "user"), message("msg_step", "assistant", { parentID: "msg_root", finish: "tool-calls" }),
    { info: { id: "msg_compact", sessionID: actor.sessionID, role: "user" }, parts: [{ type: "compaction", auto: true }] },
    { info: { id: "msg_summary", sessionID: actor.sessionID, role: "assistant", parentID: "msg_compact", summary: true, mode: "compaction", agent: "compaction", finish: "stop", time: { created: 1, completed: 2 } }, parts: [{ type: "text", text: "Summary" }] },
    { info: { id: "msg_continue", sessionID: actor.sessionID, role: "user" }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] }]
  const session = pagedSession([...earlier, ...round, ...Array.from({ length: 70 }, (_, index) => message(`msg_new_${index}`, "assistant", { parentID: "msg_continue" }))])
  const read = await storedTranscript({ client: session.client, actor, roots: new Set(["msg_root"]) })
  assert.equal(session.served.unbounded, 0, "no read asked for the whole history")
  assert.equal(session.served.pages, 2, "the newest page, then the one holding the admitted user")
  assert.ok(session.served.messages <= 2 * TRANSCRIPT_PAGE, `${session.served.messages} messages read`)
  assert.equal(read.at(-1).info.id, "msg_new_69", "the window ends at the newest message")
  assert.equal(new Set(read.map((item) => item.info.id)).size, read.length, "pages join without repeats, oldest first")
  assert.equal(admittedRoot(read, "msg_continue", new Set(["msg_root"])), "msg_root", "the walk ends where it ends in the whole transcript")
  // A session without any admitted user stored is read to its start, still a page at a time.
  const unrooted = pagedSession(earlier)
  assert.equal((await storedTranscript({ client: unrooted.client, actor, roots: new Set(["msg_missing"]) })).length, earlier.length)
  assert.deepEqual([unrooted.served.unbounded, unrooted.served.pages], [0, Math.ceil(earlier.length / TRANSCRIPT_PAGE)])
})

test("a cursor that does not move ends the read, and the page it repeats is refused", async () => {
  const client = { session: { async messages() {
    return { data: [user()], response: { headers: new Headers({ "x-next-cursor": "same" }) } }
  } } }
  await assert.rejects(storedTranscript({ client, actor, roots: new Set(["msg_missing"]) }), /transcript/)
})
