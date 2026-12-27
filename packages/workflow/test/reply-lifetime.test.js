import { test } from "node:test"
import assert from "node:assert/strict"
import { createHook } from "node:async_hooks"
import { getEventListeners } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { gatewayOutage } from "../src/gateway-outage.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { extendClock, extendWithin, heldFrom, heldRun, openExtend, openRequest, requestLifetime } from "../src/reply-lifetime.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"

// One owner per request for its lifetime (docs/superpowers/specs/2026-10-24-reply-lifetime.md): every
// way an answer ends leaves no timer, listener or session entry behind; the healthy time an extend reply
// spends within its contract's safety net only ever grows; a breach keeps one identity; the caller's
// cancel wins.

const encoder = new TextEncoder()
const EXTEND = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
const SSE = { "content-type": "text/event-stream" }
const progress = (tokens) => `: nurel-thinking {"v":2,"event":"progress","folds":1,"reasoning_tokens":${tokens}}\n\n`
const frame = (delta) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`

// An upstream body the test feeds: push(text), end(), fail(error); cancelled holds the reason a reader
// cancelled it with, and a request signal that aborts errors it, as fetch does.
function upstream(headers = EXTEND, signal) {
  const source = { cancelled: undefined }
  const body = new ReadableStream({
    start(controller) {
      source.push = (text) => controller.enqueue(encoder.encode(text))
      source.end = () => controller.close()
      source.fail = (error) => controller.error(error)
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
    },
    cancel(reason) { source.cancelled = reason ?? "cancelled" },
  }, { highWaterMark: 0 })
  return { source, response: new Response(body, { headers }) }
}

// The real timers created while run() goes on that are still pending once it settled, as the runtime
// creates and destroys them: an end that leaves no timer behind leaves 0 here.
// The owner's own timers never keep the process alive, so one made before counting keeps it alive
// while run() waits for them.
async function pendingTimers(run) {
  const live = new Set()
  const alive = setInterval(() => {}, 1000)
  const hook = createHook({ init: (id, type) => { if (type === "Timeout") live.add(id) }, destroy: (id) => live.delete(id) })
  hook.enable()
  try {
    await run()
    // A cleared timer's destroy is reported after the turn that cleared it.
    for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve))
  } finally {
    hook.disable()
    clearInterval(alive)
  }
  return live.size
}

// What a read came to: its chunk's text, "done", or its error: an outage's code (its words without
// one), else the error's code or name.
const outcome = (read) => read.then((chunk) => chunk.done ? "done" : new TextDecoder().decode(chunk.value),
  (error) => gatewayOutage(error?.message) ? gatewayOutage(error.message).code ?? error.message : typeof error?.code === "string" ? error.code : error?.name)

// A request's lifetime once connectFetch sent it in a session's conversation, under a gateway's own bounds.
const sentIn = (session, ...lifetime) => {
  const life = requestLifetime(...lifetime)
  life.sent(session, providerBounds({ kind: "nurel" }))
  return life
}

// A net with short bounds for real timers: wall in ms past the response, silence in ms.
const net = ({ wallMs, silenceMs = 180000, tokens = 167936 } = {}) => ({ silenceMs, limits: { budget: 131072, wall: 1, answer: 32768 }, ...wallMs ? { wallMs } : {}, tokens })

test("every way an answer ends leaves no timer, listener, pending read or session entry behind, and its upstream read to its end or cancelled", { timeout: 20000 }, async () => {
  const cases = {
    // Read to its end, after its finish (a gateway's stream that ends with neither [DONE] nor a finish
    // broke off).
    async eof() {
      const life = sentIn("ses_eof", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      source.push(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] })}\n\n`)
      await reader.read()
      source.end()
      assert.equal(await outcome(reader.read()), "done")
      return { source, session: "ses_eof", ended: true }
    },
    // Its terminal [DONE] went by, and its gateway kept the connection open: the stream ends there, and
    // the next read finds it ended, not the provider's wait between chunks.
    async finished() {
      const life = requestLifetime(undefined, 60000)
      const { source, response } = upstream(SSE)
      const reader = life.answer(response, { quiet: 30, gateway: true }).body.getReader()
      source.push("data: [DONE]\n\n")
      assert.equal(await outcome(reader.read()), "data: [DONE]\n\n")
      assert.equal(await outcome(reader.read()), "done")
      assert.equal(life.signal.aborted, false)
      return { source, session: undefined, ended: true }
    },
    // An extend reply's [DONE] went by: its wall timer goes too.
    async finishedExtend() {
      const life = sentIn("ses_finished", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      source.push("data: [DONE]\n\n")
      await reader.read()
      assert.equal(await outcome(reader.read()), "done")
      return { source, session: "ses_finished", ended: true }
    },
    // The client cancelled it.
    async cancel() {
      const life = sentIn("ses_cancel", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      source.push(progress(10))
      await reader.read()
      await reader.cancel("stop")
      return { source, session: "ses_cancel", ended: true }
    },
    // The connection broke: a broken answer.
    async error() {
      const life = sentIn("ses_error", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      const read = outcome(reader.read())
      source.fail(new Error("socket hang up"))
      assert.match(await read, /^NurelCode: the answer from the nurel gateway broke off while the model was answering/)
      return { source, session: "ses_error", ended: true }
    },
    // The gateway's thinking continuity failed in the stream: held back, then the stream fails.
    async failure() {
      const life = sentIn("ses_failure", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      source.push(`data: {"error":{"message":"x","type":"server_error","code":"thinking_fold_dispatch"}}\n\n: nurel-thinking {"v":2,"event":"end"}\n\ndata: [DONE]\n\n`)
      await reader.read()
      assert.equal(await outcome(reader.read()), "thinking_fold_dispatch")
      return { source, session: "ses_failure", ended: true }
    },
    // The caller aborted while a read was pending.
    async abort() {
      const caller = new AbortController()
      const life = sentIn("ses_abort", caller.signal, 60000)
      const { source, response } = upstream(EXTEND, life.signal)
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      const read = outcome(reader.read())
      caller.abort(new DOMException("stopped by the user", "AbortError"))
      assert.equal(await read, "AbortError")
      return { source, session: "ses_abort", ended: true, aborted: true }
    },
    // Past its wall clock: hung, ended at once as a broken answer.
    async wall() {
      const life = sentIn("ses_wall", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 30 }), gateway: true }).body.getReader()
      assert.equal(await outcome(reader.read()), "extend_wall")
      return { source, session: "ses_wall", ended: true }
    },
    // Past its budget by the gateway's own count.
    async budget() {
      const life = sentIn("ses_budget", undefined, 60000)
      const { source, response } = upstream()
      const reader = life.answer(response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      source.push(progress(167937))
      assert.equal(await outcome(reader.read()), "extend_budget")
      return { source, session: "ses_budget", ended: true }
    },
    // A reply in any other mode past the provider's own wait between chunks.
    async quiet() {
      const life = requestLifetime(undefined, 60000)
      const { source, response } = upstream(SSE)
      const reader = life.answer(response, { quiet: 30, stall: 30, gateway: true }).body.getReader()
      assert.equal(await outcome(reader.read()), "ECONNRESET")
      return { source, session: undefined, ended: true }
    },
    // A shorter provider wait still applies after output.
    async shorterQuiet() {
      const { source, response } = upstream(SSE)
      const reader = requestLifetime().answer(response, { quiet: 30, stall: 60000, gateway: true }).body.getReader()
      source.push(frame({ content: "Partly" }))
      await reader.read()
      assert.equal(await outcome(reader.read()), "ECONNRESET")
      return { source, ended: true }
    },
    // Make the stall timer wake early and rearm. A generic wait for the same interval used to win
    // this race, losing the point of the stall and the advice for the retry.
    async equalBounds() {
      const life = requestLifetime(undefined, 60000, { now: () => performance.now() / 2 })
      const { source, response } = upstream(SSE)
      const reader = life.answer(response, { quiet: 60, stall: 60, gateway: true }).body.getReader()
      source.push(frame({ content: "Partly" }))
      await reader.read()
      assert.equal(await outcome(reader.read()), "output_stall")
      return { source, ended: true }
    },
    // A reply that began answering, then sent no output for its stall bound.
    async stall() {
      // A whole bound that would end it, the stall bound missing, a second later.
      const life = sentIn("ses_stall", undefined, 1000)
      const { source, response } = upstream(SSE, life.signal)
      const reader = life.answer(response, { stall: 30, gateway: true }).body.getReader()
      source.push(frame({ content: "Partly" }))
      await reader.read()
      assert.equal(await outcome(reader.read()), "output_stall")
      return { source, session: "ses_stall", ended: true }
    },
    // The direct path has no gateway, whole timer or extend session entry: its one owner still clears
    // the output timer and abort listener on every terminal path.
    async directStall() {
      const caller = new AbortController()
      const { source, response } = upstream(SSE)
      const reader = requestLifetime(caller.signal).answer(response, { stall: 30 }).body.getReader()
      source.push(frame({ content: "Partly" }))
      await reader.read()
      assert.equal(await outcome(reader.read()), "output_stall")
      return { source, ended: true, signal: caller.signal }
    },
    async directDone() {
      const caller = new AbortController()
      const { source, response } = upstream(SSE)
      const reader = requestLifetime(caller.signal).answer(response, { stall: 60000 }).body.getReader()
      source.push(frame({ content: "Done." }) + "data: [DONE]\n\n")
      await reader.read()
      assert.equal(await outcome(reader.read()), "done")
      return { source, ended: true, signal: caller.signal }
    },
    async directCancel() {
      const caller = new AbortController()
      const { source, response } = upstream(SSE)
      const reader = requestLifetime(caller.signal).answer(response, { stall: 60000 }).body.getReader()
      source.push(frame({ content: "Partly" }))
      await reader.read()
      await reader.cancel("caller stopped")
      return { source, ended: true, signal: caller.signal }
    },
    async directEof() {
      const caller = new AbortController()
      const { source, response } = upstream(SSE)
      const reader = requestLifetime(caller.signal).answer(response, { stall: 60000 }).body.getReader()
      source.push(frame({ content: "Done." }))
      await reader.read()
      source.end()
      assert.equal(await outcome(reader.read()), "done")
      return { source, ended: true, drained: true, signal: caller.signal }
    },
    async directError() {
      const caller = new AbortController()
      const { source, response } = upstream(SSE)
      const reader = requestLifetime(caller.signal).answer(response, { stall: 60000 }).body.getReader()
      source.push(frame({ content: "Partly" }))
      await reader.read()
      source.fail(new Error("direct source failed"))
      assert.equal(await outcome(reader.read()), "Error")
      return { source, ended: true, drained: true, signal: caller.signal }
    },
    // The session's next request takes over its session entry; the reply it had open keeps its own
    // bounds until its reader ends it.
    async superseded() {
      const first = upstream()
      const earlier = sentIn("ses_next", undefined, 60000).answer(first.response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
      const next = upstream(SSE)
      const reader = sentIn("ses_next", undefined, 60000).answer(next.response, { gateway: true }).body.getReader()
      assert.equal(openExtend("ses_next"), undefined)
      next.source.push("data: [DONE]\n\n")
      await reader.read()
      await earlier.cancel()
      return { source: first.source, session: "ses_next", ended: true }
    },
    // A request its caller stopped before its answer arrived.
    async stopped() {
      const caller = new AbortController()
      caller.abort(new DOMException("stopped by the user", "AbortError"))
      const life = requestLifetime(caller.signal, 60000)
      sentIn("ses_stopped", caller.signal).answer(upstream().response, { net: net({ wallMs: 60000 }), gateway: true })
      life.end()
      return { session: "ses_stopped" }
    },
    // No answer to read (a throw, a refusal made final), and an answer with no body.
    async unanswered() {
      sentIn("ses_unanswered", undefined, 60000).end()
      sentIn("ses_unanswered", undefined, 60000).answer(new Response(null, { status: 204 }))
      return { session: "ses_unanswered" }
    },
  }
  for (const [name, run] of Object.entries(cases)) {
    const seen = {}
    assert.equal(await pendingTimers(async () => Object.assign(seen, await run())), 0, `${name}: no timer left`)
    assert.equal(openRequest(seen.session), undefined, `${name}: no open request left`)
    if (seen.signal) assert.equal(getEventListeners(seen.signal, "abort").length, 0, `${name}: no abort listener left`)
    if (seen.ended) assert.ok(seen.aborted || seen.drained || seen.source.cancelled !== undefined || name === "eof" || name === "error", `${name}: its upstream was cancelled`)
  }
})

test("a gateway reply's stall bound runs from its first output, moves only with output or a rising count, and ends it as a stalled answer however many comments come", { timeout: 10000 }, async () => {
  const life = requestLifetime(undefined, 60000)
  const { source, response } = upstream(SSE)
  const reader = life.answer(response, { stall: 80, gateway: true }).body.getReader()
  // A first prefill: 150 ms of comments and an empty opening event, and no output yet.
  for (const text of [": keepalive\n\n", frame({ role: "assistant", content: "" }), ": keepalive\n\n", ": keepalive\n\n", ": keepalive\n\n"]) {
    await delay(30)
    source.push(text)
    assert.equal(await outcome(reader.read()), text, "before any output nothing stalls")
  }
  source.push(frame({ reasoning_content: "Let me look." }))
  await reader.read()
  // 200 ms of rising counts alone, a reasoning count its gateway reports.
  for (let tokens = 100; tokens <= 500; tokens += 100) {
    await delay(40)
    source.push(progress(tokens))
    assert.match(await outcome(reader.read()), /reasoning_tokens/)
  }
  source.push(frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "edit", arguments: "{\"pa" } }] }))
  await reader.read()
  const last = performance.now()
  // Then, every 15 ms in turn, a count that does not rise, a keepalive and an empty event.
  const fillers = { turn: 0, texts: [progress(500), ": keepalive\n\n", frame({})] }
  const pushing = setInterval(() => source.cancelled === undefined && source.push(fillers.texts[fillers.turn++ % fillers.texts.length]), 15)
  const reads = []
  for (let read = await outcome(reader.read()); ; read = await outcome(reader.read())) {
    reads.push(read)
    // A reply nothing bounds goes on as long as the fillers do: five seconds show it.
    if (read === "output_stall" || read === "done" || performance.now() - last > 5000) break
  }
  clearInterval(pushing)
  const waited = performance.now() - last
  assert.equal(reads.at(-1), "output_stall")
  assert.ok(reads.length > 3, `fillers kept coming meanwhile: ${reads.length - 1}`)
  assert.ok(waited >= 75 && waited < 2500, `ended at the 80 ms bound past the last output, not with the fillers' five seconds: ${Math.round(waited)} ms`)
  assert.ok(source.cancelled !== undefined, "its upstream was stopped")
})

// 2026-11-04: the runtime's thread froze for ten minutes while replies streamed at their server; the
// moment it ran again its overdue stall timer ended one of them as stalled, before the output waiting
// for it was read. Here the process stops past LATE_MS and its servers' output comes only after the
// overdue timers ran, as it did then.
test("a quiet bound whose timer fires far past its time, after this process itself stopped, starts again from then; a reply still quiet stalls a whole bound later", { timeout: 20000 }, async () => {
  const plain = upstream(SSE)
  const plainReader = requestLifetime(undefined, 60000).answer(plain.response, { stall: 300, gateway: true }).body.getReader()
  plain.source.push(frame({ reasoning_content: "Let me look." }))
  await plainReader.read()
  const extend = upstream(EXTEND)
  const extendReader = requestLifetime(undefined, 60000).answer(extend.response, { net: net({ silenceMs: 300 }), gateway: true }).body.getReader()
  extend.source.push(progress(100))
  await extendReader.read()
  // The process stops for 5.5 s, as a thread held in a blocking call is.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5500)
  // Due after the overdue timers, so they run first.
  setTimeout(() => {
    plain.source.push(frame({ reasoning_content: " And on." }))
    extend.source.push(progress(200))
  }, 1)
  const resumed = performance.now()
  assert.match(await outcome(plainReader.read()), /And on/, "the output that waited is read, not lost to a stall")
  assert.match(await outcome(extendReader.read()), /reasoning_tokens":200/, "the extend reply goes on too")
  // The owner's timers never keep the process alive by themselves.
  const alive = setInterval(() => {}, 1000)
  const [plainEnd, extendEnd] = await Promise.all([outcome(plainReader.read()), outcome(extendReader.read())]).finally(() => clearInterval(alive))
  assert.deepEqual([plainEnd, extendEnd], ["output_stall", "output_stall"], "a reply quiet for its bound after the stop still stalls")
  assert.ok(performance.now() - resumed >= 250, "a whole bound after the stop")
})

// RC-F7: the team's stall checks read an open request's own bounds (openRequest), which run on timers as
// the runtime's own bounds do, never on the wall clock's arithmetic.
test("an open request's bound runs on timers as the runtime's own: a process frozen within it is no breach, and one frozen past it finds it spent once it runs again", async () => {
  const freeze = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const life = requestLifetime()
  life.sent("ses_frozen", { bound: 1000, whole: 60000, between: 1000 })
  freeze(300)
  await delay(0)
  assert.equal(openRequest("ses_frozen").breach(), undefined, "frozen within its bound")
  freeze(900)
  await delay(0)
  assert.deepEqual([openRequest("ses_frozen").breach().kind, openRequest("ses_frozen").breach().why], ["answer", "no answer from its model server within the 1 s its request allows"])
  life.end()
  assert.equal(openRequest("ses_frozen"), undefined)
})

test("a reply the session's next request took over still ends at its own wall clock", async () => {
  const { source, response } = upstream()
  const reader = sentIn("ses_taken").answer(response, { net: net({ wallMs: 40 }), gateway: true }).body.getReader()
  sentIn("ses_taken").answer(upstream(SSE).response, { gateway: true })
  await delay(60)
  assert.equal(await outcome(reader.read()), "extend_wall")
  assert.ok(source.cancelled !== undefined, "its upstream was stopped")
})

test("a silence waiter resolves at the no-byte bound, moves with each byte, and leaves no timer once the reply ends or its wait is given up", async () => {
  const { source, response } = upstream()
  const reader = sentIn("ses_silent").answer(response, { net: net({ silenceMs: 60 }), gateway: true }).body.getReader()
  const reply = openExtend("ses_silent")
  const started = performance.now()
  const waiting = reply.silent()
  await delay(40)
  source.push(": keepalive\n\n")
  await reader.read()
  assert.equal(await waiting, "silence")
  assert.ok(performance.now() - started >= 95, "the keepalive at 40 ms moved the bound to 100 ms")
  assert.equal(await pendingTimers(async () => {
    source.push(": keepalive\n\n")
    await reader.read()
    const given = new AbortController()
    const up = reply.silent(given.signal)
    given.abort()
    assert.equal(await up, undefined)
    const ending = reply.silent()
    await reader.cancel()
    assert.equal(await ending, undefined)
    assert.equal(await reply.silent(), undefined, "an ended reply never goes silent")
  }), 0)
})

test("the caller's cancel wins over a breach: a stream already hung fails with the abort, and no breach is reported after it", async () => {
  const caller = new AbortController()
  const life = sentIn("ses_wins", caller.signal)
  const { source, response } = upstream(EXTEND)
  const reader = life.answer(response, { net: net({ wallMs: 20 }), gateway: true }).body.getReader()
  await delay(40)
  caller.abort(new DOMException("stopped by the user", "AbortError"))
  assert.equal(await outcome(reader.read()), "AbortError", "the user's Esc, not an outage the turn would go on from")
  assert.equal(openExtend("ses_wins"), undefined)
  assert.ok(source.cancelled !== undefined)
})

// T05 (evidence/release-attribution/extend-budget-review): a late byte retroactively erased silence
// already charged to a work budget.
test("a late byte never gives back time a quiet already charged, and starts a new healthy run", async () => {
  const clock = { at: 5_000_000 }
  const now = () => clock.at
  const start = clock.at
  const counted = extendClock("ses_late_byte", { now })
  const { source, response } = upstream()
  const reader = sentIn("ses_late_byte", undefined, undefined, { now }).answer(response, { net: extendNet(new Headers(EXTEND)), gateway: true }).body.getReader()
  source.push(progress(10))
  await reader.read()
  clock.at = start + 190000
  assert.equal(counted(), 10000, "healthy for the contract's 180 s after its last byte, charged after that")
  clock.at = start + 195000
  source.push(": keepalive\n\n")
  await reader.read()
  assert.equal(counted(), 15000, "the quiet from 180 s to 195 s stays charged")
  clock.at = start + 255000
  source.push(": keepalive\n\n")
  await reader.read()
  assert.equal(counted(), 15000, "healthy again from the late byte on")
  source.push("data: [DONE]\n\n")
  await reader.read()
  clock.at = start + 265000
  assert.equal(counted(), 25000, "past its [DONE], the same runs, then the time after it")
})

// T04 (evidence/release-attribution/extend-budget-review): recreating the council work clock recharged
// healthy time already known to the same process.
test("a clock made again for the same work, and a credit read again, never recharge time already left out", async () => {
  const clock = { at: 9_000_000 }
  const now = () => clock.at
  const since = clock.at
  const { source, response } = upstream()
  const reader = sentIn("ses_recharge", undefined, undefined, { now }).answer(response, { net: extendNet(new Headers(EXTEND)), gateway: true }).body.getReader()
  const original = extendClock("ses_recharge", { now, since })
  for (clock.at = since + 15000; clock.at <= since + 300000; clock.at += 15000) {
    source.push(": keepalive\n\n")
    await reader.read()
  }
  clock.at -= 15000
  assert.equal(original(), 0)
  assert.equal(extendClock("ses_recharge", { now, since })(), 0, "five minutes of one healthy reply are not charged again")
  // Healthy time is counted once per interval, however often it is read.
  const earned = extendWithin("ses_recharge", since, clock.at)
  assert.equal(earned, 300000)
  assert.equal(extendWithin("ses_recharge", since, clock.at) + extendWithin("ses_recharge", clock.at, clock.at), earned)
  await reader.cancel()
  assert.equal(extendWithin("ses_recharge", since, clock.at), earned, "its end keeps what it held, no more")
  clock.at += 10000
  assert.equal(extendClock("ses_recharge", { now, since })(), 10000)
})

// T03 (evidence/release-attribution/extend-stall-review): wall and budget breaches took the latest byte
// time as their identity, so one continuing breach acquired new recovery keys.
test("a breach keeps one identity for as long as it lasts: a quiet by its last byte until a byte ends it, a wall or budget breach ends the reply at once", async () => {
  const clock = { at: 7_000_000 }
  const now = () => clock.at
  const start = clock.at
  const contract = (wall) => ({ ...EXTEND, "x-nurel-thinking-contract": `v=2; mode=extend; scope=answer; budget=65536; folds=2; wall=${wall}; answer=32768` })
  const open = (session, headers) => {
    const { source, response } = upstream(headers)
    const reader = sentIn(session, undefined, undefined, { now }).answer(response, { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
    return { source, reader }
  }
  // Wall 1200 s: its end at 1260 s.
  const quiet = open("ses_identity_quiet", contract(1200))
  quiet.source.push(progress(10))
  await quiet.reader.read()
  const reply = openExtend("ses_identity_quiet")
  assert.equal(reply.breach(start + 179999), undefined)
  const first = reply.breach(start + 180000)
  assert.deepEqual([first.kind, first.since], ["silence", start])
  assert.deepEqual(reply.breach(start + 250000), first, "the same quiet, polled again")
  assert.deepEqual(reply.breach(start + 1300000), first, "past the wall with no byte: still the quiet that began first")
  // A byte ends the quiet; a later quiet is another breach.
  clock.at = start + 260000
  quiet.source.push(": keepalive\n\n")
  await quiet.reader.read()
  assert.equal(reply.breach(start + 260001), undefined)
  assert.deepEqual(reply.breach(start + 440000).since, start + 260000, "a new quiet, a new identity")
  // Past the wall before its timer ended the reply, a quiet that began after the wall's end is the wall's.
  assert.deepEqual([reply.breach(start + 1500000).kind, reply.breach(start + 1500000).since], ["silence", start + 260000])
  await quiet.reader.cancel()
  // A byte past the wall (300 s: its end at 360 s): the reply ends there as hung, so no later byte moves anything.
  clock.at = start
  const wall = open("ses_identity_wall", contract(300))
  clock.at = start + 360001
  wall.source.push(": keepalive\n\n")
  assert.equal(await outcome(wall.reader.read()), "extend_wall")
  assert.equal(openExtend("ses_identity_wall"), undefined)
  // A count past budget + answer + 4096: the same.
  clock.at = start
  const budget = open("ses_identity_budget", contract(300))
  budget.source.push(progress(65536 + 32768 + 4097))
  assert.equal(await outcome(budget.reader.read()), "extend_budget")
  assert.equal(openExtend("ses_identity_budget"), undefined)
})

test("an extend reply's healthy time ends at its wall clock, and a reply that ran past it before its timer gave none of that time", async () => {
  const clock = { at: 11_000_000 }
  const now = () => clock.at
  const start = clock.at
  const headers = { ...EXTEND, "x-nurel-thinking-contract": "v=2; mode=extend; scope=answer; budget=65536; folds=2; wall=300; answer=32768" }
  const { source, response } = upstream(headers)
  const reader = sentIn("ses_wall_cap", undefined, undefined, { now }).answer(response, { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
  for (clock.at = start + 15000; clock.at <= start + 345000; clock.at += 15000) {
    source.push(": keepalive\n\n")
    await reader.read()
  }
  assert.equal(extendWithin("ses_wall_cap", start, start + 500000), 360000, "healthy up to the wall and its minute of grace, no further")
  clock.at = start + 361000
  source.push(": keepalive\n\n")
  assert.equal(await outcome(reader.read()), "extend_wall")
  assert.equal(extendWithin("ses_wall_cap", start, start + 500000), 360000)
})

test("the whole bound runs until the answer arrives; an extend reply gives it up for its own net, any other keeps it to its end", async () => {
  const bounded = requestLifetime(undefined, 30)
  const { response } = upstream(SSE)
  const reader = bounded.answer(response, { gateway: true }).body.getReader()
  await delay(50)
  assert.equal(bounded.signal.aborted, true, "a reply in any other mode is still bounded")
  await reader.cancel()
  const extended = requestLifetime(undefined, 30)
  const reply = upstream(EXTEND)
  const long = extended.answer(reply.response, { net: net({ wallMs: 60000 }), gateway: true }).body.getReader()
  await delay(50)
  assert.equal(extended.signal.aborted, false, "an extend reply's net bounds it from its response")
  await long.cancel()
  // A provider that is no gateway and has no bound: its answer goes on as it came.
  const plain = new Response("ok")
  assert.equal(requestLifetime().answer(plain), plain)
})

test("a wait for room counts toward no limit while it runs, and a long series of waits keeps its whole cover past the run bound", () => {
  const session = "ses_held_cover"
  const hold = {}
  heldFrom(session, 1000, hold)
  assert.equal(extendWithin(session, 0, 1600), 600)
  heldRun(session, 1000, 2000, hold)
  assert.equal(extendWithin(session, 0, 5000), 1000)
  const many = "ses_held_many"
  for (let index = 0; index < 65; index++) heldRun(many, index * 1000, (index + 1) * 1000)
  assert.equal(extendWithin(many, 0, 65000), 65000)
  // Waits with work between them: past the bound, only the waits count, never the work.
  const gaps = "ses_held_gaps"
  for (let index = 0; index < 1000; index++) heldRun(gaps, index * 2000, index * 2000 + 1000)
  assert.equal(extendWithin(gaps, 0, 2000000), 1000000)
  // A clock that began before thousands of waits keeps every one of them, however many.
  const long = "ses_held_long"
  for (let index = 0; index < 5000; index++) heldRun(long, index * 51, index * 51 + 50)
  assert.equal(extendWithin(long, 0, 5000 * 51), 250000)
  // Two requests of one session waiting at once: each its own hold, their overlap counted once.
  const both = "ses_held_both"
  const a = {}
  const b = {}
  heldFrom(both, 1000, a)
  heldFrom(both, 2000, b)
  heldRun(both, 1000, 3000, a)
  assert.equal(extendWithin(both, 0, 3500), 2500)
  heldRun(both, 2000, 4000, b)
  assert.equal(extendWithin(both, 0, 4000), 3000)
})

test("a wait for room and an extend reply at once count once, past thousands of waits, open and closed", async () => {
  const healthy = (session, now) => {
    const life = requestLifetime(undefined, undefined, { now })
    life.sent(session, { bound: 600000, whole: 600000 })
    const reply = life.answer(new Response(new ReadableStream({ start() {}, cancel() {} })), { net: { silenceMs: 600000, wallMs: 600000, limits: { budget: 100, wall: 600, answer: 10 }, tokens: 1000 } })
    const reader = reply.body.getReader()
    assert.ok(openExtend(session))
    return reader
  }
  // A 60 s reply that was also a 60 s wait, then 2050 more waits: the overlap never counts twice.
  {
    const session = "ses_mixed_double"
    let at = 0
    const now = () => at
    const clock = extendClock(session, { since: 0, now })
    const first = {}
    heldFrom(session, 0, first)
    const reader = healthy(session, now)
    at = 60000
    await reader.cancel()
    heldRun(session, 0, 60000, first)
    for (let index = 1; index < 2050; index++) { const hold = {}; heldFrom(session, index * 60001, hold); heldRun(session, index * 60001, index * 60001 + 60000, hold) }
    at = 2050 * 60001
    assert.equal(extendWithin(session, 0, at), 2050 * 60000)
    assert.equal(clock(), 2050)
  }
  // Then a second reply open through 2050 short waits: only the 1 ms between the replies counts.
  {
    const session = "ses_mixed_fallback"
    let at = 0
    const now = () => at
    const clock = extendClock(session, { since: 0, now })
    const first = {}
    heldFrom(session, 0, first)
    const one = healthy(session, now)
    at = 60000
    await one.cancel()
    heldRun(session, 0, 60000, first)
    at = 60001
    const two = healthy(session, now)
    for (let index = 1; index < 2050; index++) { const start = 60001 + (index - 1) * 51; const hold = {}; heldFrom(session, start, hold); heldRun(session, start, start + 50, hold) }
    at = 60001 + 2048 * 51 + 50
    assert.equal(clock(), 1)
    await two.cancel()
    assert.equal(clock(), 1)
    assert.equal(extendWithin(session, 0, at), at - 1)
  }
})

// A nurel gateway ends every inference stream with [DONE] (its contract, section 3.5), so one that
// closes cleanly after its model's output began, with no [DONE] and no finish, broke off: the turn goes
// on from a broken answer rather than taking the cut reply for the model's last word. A provider whose
// protocol does not promise [DONE] ends at its EOF as before.
test("a gateway stream that ends cleanly mid-reply, with no [DONE] and no finish, is a broken answer; anything else ends at its EOF", async () => {
  const ended = async (options, ...texts) => {
    const { source, response } = upstream(SSE)
    const reader = requestLifetime(undefined, 60000).answer(response, options).body.getReader()
    for (const text of texts) source.push(text)
    source.end()
    for (;;) {
      const result = await reader.read().then((chunk) => chunk.done ? "done" : undefined, (error) => gatewayOutage(error.message)?.kind ?? error.message)
      if (result) return result
    }
  }
  assert.equal(await ended({ gateway: true }, frame({ content: "Partly" })), "broken")
  assert.equal(await ended({ gateway: true }, frame({ reasoning_content: "Thinking" }), ": keepalive\n\n"), "broken")
  assert.equal(await ended({ gateway: true }, `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: "All." }, finish_reason: "stop" }] })}\n\n`), "done", "it finished")
  assert.equal(await ended({ gateway: true }, ": keepalive\n\n"), "done", "no output began")
  assert.equal(await ended({ stall: 60000 }, frame({ content: "Partly" })), "done", "a provider that may omit [DONE]")
})

// Audit 2026-12-04: the healthy runs past the 64th were dropped, so the clock jumped forward by their
// whole time (after 65 replies it read 125 s, after 70, 430 s) and a long council turn or background
// job was stopped as timed out while healthy.
test("seventy extend replies, each a minute of healthy thinking after a second of other work, count only those seconds", async () => {
  const clock = { at: 1_000_000 }
  const now = () => clock.at
  const counted = extendClock("ses_seventy", { now })
  for (let index = 1; index <= 70; index++) {
    clock.at += 1000
    const { source, response } = upstream()
    const reader = sentIn("ses_seventy", undefined, undefined, { now }).answer(response, { net: net(), gateway: true }).body.getReader()
    for (let step = 0; step < 4; step++) {
      clock.at += 15000
      source.push(": keepalive\n\n")
      await reader.read()
    }
    await reader.cancel()
    assert.equal(counted(), index * 1000, `after ${index} replies`)
  }
  assert.equal(extendWithin("ses_seventy", clock.at - 70 * 61000, clock.at), 70 * 60000)
})
