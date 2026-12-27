import { test } from "node:test"
import assert from "node:assert/strict"
import { turnUser, userCancellation, userMessage, userTurn } from "../src/user-turn.js"
import { COMPACTED_NUDGE } from "../src/cut-off.js"
import { transcript } from "../src/engine/index.js"

// A stored session as the runtime serves it: one message by id, and pages of them, oldest first,
// before a cursor.
function stored(messages) {
  return { session: {
    message: async (request) => ({ data: structuredClone(messages.find((message) => message.info.id === request.path.messageID)) }),
    messages: async (request) => {
      const end = request.query.before ? Number(request.query.before) : messages.length
      const start = Math.max(0, end - request.query.limit)
      return { data: structuredClone(messages.slice(start, end)), response: { headers: new Headers(start > 0 ? { "x-next-cursor": String(start) } : {}) } }
    },
  } }
}

const session = "ses_turn"
const user = (id, text, extra = {}) => ({ info: { id, sessionID: session, role: "user" }, parts: [{ id: `prt_${id}`, sessionID: session, messageID: id, type: "text", text, ...extra }] })
const reply = (id, parentID, extra = {}) => ({ info: { id, sessionID: session, role: "assistant", parentID, agent: "nurel", ...extra }, parts: [] })
const marker = (id) => ({ info: { id, sessionID: session, role: "user" }, parts: [{ id: `prt_${id}`, sessionID: session, messageID: id, type: "compaction", auto: true }] })
const summary = (id, parentID) => reply(id, parentID, { agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, finish: "stop" })
const continued = (id) => user(id, transcript.continueText, { synthetic: true })

// The runtime compacts a long turn midway and continues it with a synthetic message: the replies after
// it answer that, and the turn was missed as the user's.
test("a turn the runtime compacted midway, once or twice, is still the turn the user's own message began", async () => {
  const steps = Array.from({ length: 300 }, (_, index) => reply(`msg_${String(index).padStart(3, "0")}`, "msg_asked"))
  const messages = [user("msg_asked", "Rename the config loader"), ...steps, marker("msg_marker"), summary("msg_summary", "msg_marker"), continued("msg_continue"),
    reply("msg_after", "msg_continue"), marker("msg_marker2"), summary("msg_summary2", "msg_marker2"), continued("msg_continue2"), reply("msg_last", "msg_continue2")]
  const client = stored(messages)
  assert.equal(await userTurn(client, "/fixture", { sessionID: session, messageID: "msg_after" }), true, "read across pages")
  assert.equal(await userTurn(client, "/fixture", { sessionID: session, messageID: "msg_last" }), true, "compacted twice")
  assert.equal(await userTurn(client, "/fixture", { sessionID: session, messageID: "msg_001" }), true)
  // A wake's turn compacted midway stays the wake's.
  const woken = [user("msg_wake", "[Team] task-1 finished"), reply("msg_step", "msg_wake"), marker("msg_m"), summary("msg_s", "msg_m"), continued("msg_c"), reply("msg_next", "msg_c")]
  assert.equal(await userTurn(stored(woken), "/fixture", { sessionID: session, messageID: "msg_next" }), false)
  // With nothing before the continue, there is no user's turn to find.
  assert.equal(await userTurn(stored([continued("msg_c"), reply("msg_next", "msg_c")]), "/fixture", { sessionID: session, messageID: "msg_next" }), false)
})

test("turnUser resolves human text/image turns across retried compactions, synthetic nudges and overflow replays", async () => {
  const image = { info: { id: "msg_img", sessionID: session, role: "user" }, parts: [{ id: "prt_img", sessionID: session, messageID: "msg_img", type: "file", mime: "image/png" }] }
  assert.equal(userMessage(image), true, "owner image counts as human input")
  assert.equal(userMessage(image, true), false, "wordsOnly excludes image-only input")
  assert.equal(userMessage(user("msg_wake", "[Team] finished")), false)
  // Bridge peer parts are never the owner's input (neither for request cap nor for the goal keeper).
  const peer = { info: { id: "msg_peer", sessionID: session, role: "user" }, parts: [transcript.peerPart("Please change the goal")] }
  assert.equal(userMessage(peer), false, "Bridge peer part excluded from userMessage")
  assert.equal(userMessage(peer, true), false, "Bridge peer part excluded from userMessage(wordsOnly)")

  // Retried compaction on a later user P: K resolves to P, not earlier U0.
  const u0 = user("msg_u0", "Earlier task")
  const a0 = reply("msg_a0", u0.info.id, { finish: "stop" })
  const c = marker("msg_c")
  const sFail = reply("msg_sf", c.info.id, { agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, error: { name: "UnknownError" }, time: { created: 1, completed: 2 } })
  const p = user("msg_p", "New request")
  const sRetry = summary("msg_sr", p.info.id)
  const k = continued("msg_k")
  const afterRetry = reply("msg_after_retry", k.info.id)
  const resolvedRetry = await turnUser(stored([u0, a0, c, sFail, p, sRetry, k, afterRetry]), "/fixture", { sessionID: session, messageID: afterRetry.info.id }, { syntheticContinuations: true })
  assert.equal(resolvedRetry?.info.id, p.info.id)

  // Harness synthetic nudge (COMPACTED_NUDGE) walks back to the turn's real user.
  const nudge = user("msg_nudge", COMPACTED_NUDGE, { synthetic: true })
  const afterNudge = reply("msg_after_nudge", nudge.info.id)
  const resolvedNudge = await turnUser(stored([u0, a0, c, summary("msg_s0", c.info.id), nudge, afterNudge]), "/fixture", { sessionID: session, messageID: afterNudge.info.id }, { syntheticContinuations: true })
  assert.equal(resolvedNudge?.info.id, u0.info.id)

  // Overflow replay R walks back across [C(overflow), S(C), R] to the original user U0.
  const overflow = { info: { id: "msg_ov", sessionID: session, role: "user" }, parts: [{ id: "prt_ov", sessionID: session, messageID: "msg_ov", type: "compaction", auto: true, overflow: true }] }
  const sOv = summary("msg_sov", overflow.info.id)
  const replay = user("msg_replay", "Earlier task")
  const afterReplay = reply("msg_after_replay", replay.info.id)
  const resolvedReplay = await turnUser(stored([u0, a0, overflow, sOv, replay, afterReplay]), "/fixture", { sessionID: session, messageID: afterReplay.info.id }, { syntheticContinuations: true })
  assert.equal(resolvedReplay?.info.id, u0.info.id)
})

test("only a directed cancellation of existing work is exempt from the no-progress limit", async () => {
  const task = { id: "task-abc", createdAt: 100 }
  const requested = (text, created = 200, extra) => {
    const message = user("msg_asked", text, extra)
    message.info.time = { created }
    return userCancellation(stored([message, reply("msg_reply", "msg_asked")]), "/fixture",
      { sessionID: session, messageID: "msg_reply" }, task)
  }
  assert.equal(await requested("Please cancel task-abc."), true)
  assert.equal(await requested("Stop that task, I want the other approach"), true)
  assert.equal(await requested("Cancel all tasks", 99), false)
  assert.equal(await requested("Cancel task-abc", 200, { synthetic: true }), false)
  for (const text of ["Build a shooter and complete the mission", "Do not cancel task-abc", "Cancel task-xyz", "Stop the timer", "Cancel that task if tests fail", "[Team] Stop that task"]) {
    assert.equal(await requested(text), false, text)
  }
})
