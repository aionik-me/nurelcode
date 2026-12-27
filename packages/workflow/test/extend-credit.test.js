import { test } from "node:test"
import assert from "node:assert/strict"
import { councilCredit, earnCouncilCredit, earnReviewCredit, reviewCredit } from "../src/extend-credit.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"

// A reviewer's input deadline and a council member's turn job deadline are fixed when the work is
// sent; a durable credit beside each holds the time its session spent inside healthy extend replies
// (the inference team's contract, section 3.4), and the job is due at its deadline plus that credit.

const EXTEND = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
const minute = 60000

// The team store's record folders, in memory: records(folder).read(name) and write(name, value).
function folders() {
  const saved = new Map()
  const records = (folder) => ({ read: async (name) => structuredClone(saved.get(`${folder}/${name}`)), write: async (name, value) => { saved.set(`${folder}/${name}`, structuredClone(value)) } })
  return { records, saved }
}

// An extend reply streaming in a session, as connectFetch tracks one, on clock.at: beat() sends a
// keepalive at the clock's time, done() its terminal [DONE].
async function thinking(session, clock) {
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(new TextEncoder().encode(text)) } }, { highWaterMark: 0 })
  const life = requestLifetime(undefined, undefined, { now: () => clock.at })
  life.sent(session, providerBounds({ kind: "nurel" }))
  const reader = life.answer(new Response(body, { headers: EXTEND }), { net: extendNet(new Headers(EXTEND)), gateway: true }).body.getReader()
  const send = async (text) => {
    feed.push(text)
    await reader.read()
  }
  await send(": nurel-thinking {\"v\":2,\"event\":\"progress\",\"folds\":0,\"reasoning_tokens\":10}\n\n")
  return { beat: () => send(": keepalive\n\n"), done: () => send("data: [DONE]\n\n") }
}

const review = (t0, session) => ({ id: "review-0123456789abcdef0123456789abcdef", sessionID: session, taskDeadlineAt: t0 + 24 * 60 * minute })
const input = (t0) => ({ id: "input-review-0123456789abcdef0123456789abcdef", digest: "d".repeat(64), status: "bound", createdAt: t0 - 1000, dispatchedAt: t0, deadlineAt: t0 + 30 * minute })

test("a review input earns credit for the time its session's extend replies hold to their contract, kept durably, never earned twice, and none after a breach", async () => {
  const t0 = 1_800_000_000_000
  const { records, saved } = folders()
  const clock = { at: t0 + 5 * minute }
  const session = "ses_credit_review"
  const reply = await thinking(session, clock)
  for (clock.at += 15000; clock.at <= t0 + 35 * minute; clock.at += 15000) await reply.beat()
  clock.at -= 15000
  // 30 minutes of healthy thinking since minute 5: the frozen 30-minute deadline is 30 minutes later.
  const earned = await earnReviewCredit(records, review(t0, session), input(t0), clock.at)
  // No fresh time window yet (src/extend-credit.js reviewWindow): the extension is the credit alone.
  const none = { ms: 0, through: t0, seen: [] }
  assert.deepEqual(earned, { ms: 30 * minute, through: t0 + 35 * minute, window: none, extended: 30 * minute, due: t0 + 60 * minute })
  assert.deepEqual(saved.get(`review-credits/${review(t0, session).id}.json`), { version: 1, reviewID: review(t0, session).id, inputID: input(t0).id, inputDigest: input(t0).digest,
    sessionID: session, ms: 30 * minute, through: t0 + 35 * minute })
  // Read again (a restart, another process) it is the same; earned again it adds nothing it already has.
  assert.deepEqual(await reviewCredit(records, review(t0, session), input(t0)), earned)
  assert.deepEqual(await earnReviewCredit(records, review(t0, session), input(t0), clock.at), earned)
  // A process that never carried the session earns nothing.
  assert.deepEqual(await earnReviewCredit(folders().records, review(t0, "ses_elsewhere"), input(t0), clock.at), { ms: 0, through: t0, window: none, extended: 0, due: t0 + 30 * minute })
  // Silent from minute 35 on: healthy for the contract's 180 s, nothing after; a late byte gives none back.
  clock.at = t0 + 45 * minute
  await reply.beat()
  const after = await earnReviewCredit(records, review(t0, session), input(t0), clock.at)
  assert.equal(after.ms, 33 * minute, "three more minutes, not ten")
  await reply.done()
  // The task's own deadline stays the last word.
  assert.equal((await reviewCredit(records, { ...review(t0, session), taskDeadlineAt: t0 + 40 * minute }, input(t0))).due, t0 + 40 * minute)
  // A finished input, or one not dispatched yet, earns nothing.
  assert.equal((await earnReviewCredit(records, review(t0, session), { ...input(t0), status: "completed" }, t0 + 50 * minute)).ms, 33 * minute)
  assert.deepEqual(await reviewCredit(records, review(t0, session), { ...input(t0), dispatchedAt: null, deadlineAt: null }), { ms: 0, through: null, window: { ms: 0, through: null, seen: [] }, extended: 0, due: null })
})

test("a credit is an explicit, bounded addition: one that names another input or session, or claims more time than passed, is damage", async () => {
  const t0 = 1_800_000_000_000
  const { records, saved } = folders()
  const file = `review-credits/${review(t0, "ses_a").id}.json`
  const good = { version: 1, reviewID: review(t0, "ses_a").id, inputID: input(t0).id, inputDigest: input(t0).digest, sessionID: "ses_a", ms: 60000, through: t0 + 60000 }
  for (const damaged of [{ ...good, ms: 60001 }, { ...good, through: t0 - 1, ms: 0 }, { ...good, inputDigest: "e".repeat(64) }, { ...good, sessionID: "ses_b" },
    { ...good, ms: -1 }, { ...good, ms: 1.5 }, { ...good, version: 2 }, { ...good, extra: true }]) {
    saved.set(file, damaged)
    await assert.rejects(reviewCredit(records, review(t0, "ses_a"), input(t0)), /Damaged review extend credit/)
  }
  saved.set(file, good)
  assert.equal((await reviewCredit(records, review(t0, "ses_a"), input(t0))).due, t0 + 31 * minute)
})

test("a council job earns credit the same way, from its admission, so the member's next request after a long think is due later", async () => {
  const t0 = 1_800_000_000_000
  const { records } = folders()
  const job = { version: 1, sessionID: "ses_member", messageID: "msg_turn", limit: 3, counters: { modelRequests: 1 }, admittedAt: t0, deadlineAt: t0 + 20 * minute - 1000 }
  const clock = { at: t0 + minute }
  const reply = await thinking("ses_member", clock)
  for (clock.at += 15000; clock.at <= t0 + 26 * minute; clock.at += 15000) await reply.beat()
  clock.at -= 15000
  await reply.done()
  const earned = await earnCouncilCredit(records, job, t0 + 26 * minute)
  assert.deepEqual(earned, { ms: 25 * minute, through: t0 + 26 * minute, due: t0 + 45 * minute - 1000 })
  assert.deepEqual(await councilCredit(records, job), earned)
  assert.deepEqual(await earnCouncilCredit(records, job, t0 + 27 * minute), earned, "nothing more once the reply ended")
  assert.equal((await councilCredit(records, { ...job, messageID: "msg_other" })).ms, 0, "another turn's job has earned nothing")
  await assert.rejects(councilCredit(records, { ...job, admittedAt: t0 + 10 * minute }), /Damaged council job extend credit/, "more time than passed since the job began")
})
