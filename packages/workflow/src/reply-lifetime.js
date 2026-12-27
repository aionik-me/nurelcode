import timers from "node:timers/promises"
import { chunkWaitError, retriedWords } from "./engine/index.js"
import { GATEWAY_FAILED, spokenSeconds, stalledWords } from "./gateway-outage.js"
import { thinkingComment } from "./thinking-continuity.js"
import { engineTokens } from "./engine-tokens.js"
import { NETWORK_PACE_MS, replyStream } from "./reply-stream.js"

// The one owner of a model request's lifetime (docs/superpowers/specs/2026-10-24-reply-lifetime.md).
// connectFetch (src/nurel-leases.js) opens one for each request it sends: until an answer arrives it
// holds the request's whole bound, and then it is the one reader that times the answer. A reply in any
// mode but extend keeps the whole bound to its end and, where given, the provider's own wait between
// chunks; once its model began answering, no model output for its stall bound (a comment or keepalive is
// none, a rising fold, progress or engine token count is) makes it a stalled answer, which ends at once
// as a broken answer the turn goes on from (src/model-outage.js), whatever bytes still come. A reply its
// gateway runs in extend (src/reply-bounds.js extendNet) gives the whole bound up for
// its contract's safety net, from its response on (contract section 3.4): past its wall clock and the
// minute of grace, or past its budget, answer reserve and 4096 tokens by the gateway's own count, it is
// hung and ends at once as a broken answer the turn goes on from (src/model-outage.js). No byte at all
// for its no-byte bound is a breach the others read (the team's stall checks) until a byte ends it; at
// that bound a silence waiter (the thinking watchdog, while the reply thinks) acts on it, and with none
// a reply that sent any byte has stalled and ends at once as a stalled answer. Only a first prefill,
// before any byte, keeps the provider's own long bound, the runtime's wait between chunks. Everything
// the gateway reports in the stream is read here once: an in-stream failure of its thinking continuity,
// its fold and progress counts, its terminal [DONE], where the answer's stream ends whether or not the
// gateway closes its connection.
//
// From when a request is sent in a session's conversation until it ends, it is that session's open
// request (openRequest), the one place the team's stall checks learn whether its quiet is still within
// the bounds the request itself is held to: a local server's first prefill keeps its provider's long
// wait for an answer, so no stall minutes stop it (src/team-watch.js turnStall). While a reply streams in
// extend it is also the session's open extend reply (openExtend); its healthy time, which no later
// byte lengthens backwards, is the session's excluded time with its waits for room (extendWithin), for
// the clocks and the durable credits that leave that time out. However a request ends (read to its end, [DONE], cancelled,
// failed, stopped or hung) it goes through one end, which leaves no timer, listener or session entry
// behind; the session's next request takes over only its session entry and credit. The caller's own
// cancel always wins over a breach. A library.

// Sessions whose open requests, and whose excluded time, are remembered at most; the least recently
// used goes first.
const SESSIONS = 512
// Each session's excluded time E: one running total of the time any of its waits for room was under
// way or its open extend reply was healthy (to its quiet bound or its wall clock, whichever is first):
// { session, last: when the total was brought up to, total: E(last), holds: the waits under way,
// points: [[at, E]] where E changed rate, the last one [last, total] }. Every source is under way from
// `last` (each event brings the total up to its time before it changes a source), so their union from
// there is one interval, from last to the latest of their ends, and the total is exact. A clock or a
// credit reads E at its two ends and counts the difference. E only rises, never faster than time, so
// past POINTS an old point whose loss moves E least goes and E is read between its neighbours in a line:
// a read there may be off by that much, still never decreasing and never faster than time.
const POINTS = 4096
const excluded = new Map()
// The words an answer that broke off once it streamed reaches the runtime with (src/nurel-leases.js
// says why such a failure is final and what it ran).
const BROKEN = `${GATEWAY_FAILED.broken} while the model was answering; that reply is lost, and a tool call it had not finished was not run.`
// What a stalled answer's words name when its model's or tool's own name reads as a passing failure.
const UNNAMED = { who: "its model", call: "writing a tool call" }
// How far past its time, by this process's own clock, a quiet bound's timer may fire before that is
// taken for the process itself having stopped (its thread held, or the machine asleep) rather than for
// a busy one. Whatever the server sent meanwhile is then still unread, so the quiet is not judged across
// the stop: the bound starts again from then. 2026-11-04: the runtime's thread froze for ten minutes,
// and a reply still streaming at its server was ended as stalled the moment the thread ran again.
const LATE_MS = 5000
// An event that carries model output: a non-empty string for its text or reasoning, or for a tool
// call's name or arguments, or a reasoning_details block (OpenRouter's, whose encrypted reasoning
// carries its content under "data").
const OUTPUT = /"(?:content|reasoning_content|reasoning|text|name|arguments)"\s*:\s*"(?!")|"reasoning_details"\s*:\s*\[\s*\{/
// The same in an event still on its way: such a value with at least one character of it come, or a
// reasoning_details block begun. An opening quote alone may yet close empty.
const ARRIVING = /"(?:content|reasoning_content|reasoning|text|name|arguments)"\s*:\s*"(?:[^"\\]|\\.)|"reasoning_details"\s*:\s*\[\s*\{/
// The tool a call an event begins names, and an event that carries answer text.
const CALL = /"tool_calls"[\s\S]*?"name"\s*:\s*"([^"\\]{1,64})"/
const TEXT = /"(?:content|text)"\s*:\s*"(?!")/
// An event that finishes its choice.
const FINISH = /"finish_reason"\s*:\s*"/

// The request each session has open now (the newest when one session has two).
const requests = new Map()
// The request observer lives outside the gateway transport. These subscriptions carry only its
// capacity wait to that observer, before response headers exist; they end with the fetch. The opaque
// token goes through fetch init spreads, independent of AbortSignals a transport wrapper replaces.
// Fetch ignores this symbol: it is never a header or part of the request body.
export const REQUEST_WAIT = Symbol("request-wait")
const waiting = new WeakMap()

export function watchRequestWait(request, listener) {
  if (!request) return () => {}
  if (!waiting.has(request)) waiting.set(request, new Set())
  const listeners = waiting.get(request)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size && waiting.get(request) === listeners) waiting.delete(request)
  }
}

export function requestWaiting(request, state) {
  for (const listener of request ? waiting.get(request) ?? [] : []) {
    try { Promise.resolve(listener(state)).catch(() => {}) } catch {}
  }
}

/**
 * A request's lifetime as connectFetch sends it. signal: the caller's; whole: the whole request's bound
 * in ms, which aborts signal (the one returned) as the runtime's own bound would, from now. sent(session,
 * bounds) says it goes to its server now in session's conversation (none for the runtime's helpers and
 * session-less calls), under its provider's bounds (src/reply-bounds.js providerBounds, as the runtime
 * applies them): from then until it ends it is that session's open request. end() ends a request that
 * has no answer to read (a throw, a refusal made final). answer(response, options) is the answer the
 * caller reads, which this lifetime owns to its end (answer below). now() reads the clock.
 * @param {AbortSignal | undefined} signal
 * @param {number | undefined} whole
 */
export function requestLifetime(signal, whole, { now = Date.now } = {}) {
  const controller = new AbortController()
  const timer = whole ? setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), whole) : undefined
  timer?.unref?.()
  const bounded = !whole ? signal : signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const sending = { request: undefined }
  return {
    signal: bounded,
    sent: (session, bounds) => { sending.request = session ? opened(session, bounds, now) : undefined },
    end: () => {
      clearTimeout(timer)
      sending.request?.leave()
    },
    answer: (response, options = {}) => answer(response, { ...options, request: sending.request, signal: bounded, whole: Boolean(whole), release: () => clearTimeout(timer), now }),
  }
}

/**
 * The request a session has open now, from when it was sent until it ends, or undefined. breach(at) says
 * whether it is past its own bounds: { kind, since, why }, why following "Stalled turn: " or "showed" in
 * what a stopped turn says, or undefined while they allow it. A reply its gateway runs in extend is held
 * to its contract's safety net (extend.breach, `at` by its lifetime's clock). Any other is past them once
 * no answer came within its provider's wait for one (bound), however long a local server's first prefill
 * takes until then, or once it is still open past its whole bound; at every other bound (a wait between
 * chunks, its stall bound once output began) its lifetime or the runtime ends it, and it is no longer
 * open. Both run on timers, as the runtime's own bounds do: a wall clock set forward never spends them, a
 * machine asleep spends no more of them than the runtime's timers, and a process frozen past one finds it
 * spent the moment it runs again, as the runtime's own bound is.
 */
export const openRequest = (session) => session ? requests.get(session) : undefined

/** The extend reply a session's request streams now, or undefined. */
export const openExtend = (session) => openRequest(session)?.extend

// Words for a request past each of its own bounds (openRequest).
const PAST = {
  answer: (ms) => `no answer from its model server within the ${spokenSeconds(ms / 1000)} its request allows`,
  whole: (ms) => `its request still running past the ${spokenSeconds(ms / 1000)} its own bound allows`,
}

// A request sent in a session's conversation now, under its provider's bounds: the session's open one,
// taking over from the one it had open. answered(reply) says its answer came, an extend reply its gateway
// runs (reply) held to its net from then.
function opened(session, bounds, now) {
  const request = { session, sentAt: now(), overdue: undefined, extend: undefined,
    breach: (at = now()) => request.extend ? request.extend.breach(at) : request.overdue,
    answered: (reply) => {
      clearTimeout(timers.answer)
      if (request.overdue?.kind === "answer") request.overdue = undefined
      if (reply) clearTimeout(timers.whole)
      // The session's excluded time is brought up to the reply's start before the reply counts in it.
      if (reply) advance(session, reply.started)
      request.extend = reply
    },
    // It is no longer its session's open one (it ended, or the session's next request took over): an
    // extend reply's healthy time so far is the session's excluded time, and none after.
    leave: () => {
      clearTimeout(timers.answer)
      clearTimeout(timers.whole)
      if (requests.get(session) !== request) return
      if (request.extend) advance(session, now())
      requests.delete(session)
    } }
  const due = (kind, ms) => {
    const timer = setTimeout(() => { request.overdue ??= { kind, since: request.sentAt, why: PAST[kind](ms) } }, Math.min(ms, 2147483647))
    timer.unref?.()
    return timer
  }
  const timers = { answer: due("answer", bounds.bound), whole: due("whole", bounds.whole) }
  requests.get(session)?.leave()
  remember(requests, session, request)
  return request
}

/**
 * Notes time a session's request waited for a gateway that had no room for it (a refusal no engine
 * saw: slots_leased, a full queue): like a healthy extend reply's, it counts toward no turn's limit.
 */
export function heldRun(session, start, end, hold) {
  if (!session || !(end >= start)) return
  // One with no heldFrom before it is a wait already over: it opens and ends here (what of it lies
  // before the total's last change counts only from there, never twice).
  const key = excluded.get(session)?.holds.has(hold) ? hold : Symbol("held")
  if (key !== hold) heldFrom(session, start, key)
  advance(session, end).holds.delete(key)
}

/**
 * A wait for room that has begun and not yet ended, one per hold (each request's own): it counts toward
 * no limit as it runs, until heldRun with the same hold ends it.
 */
export function heldFrom(session, start, hold) {
  if (session) advance(session, start).holds.add(hold)
}

/**
 * How much of the time from `from` to `to` a session spent waiting for room or inside extend replies
 * that held to their safety net, as this process saw them, each moment once: E(to) − E(from). A quiet
 * past the net, and anything after a reply's wall clock or its end, gives nothing, and a later byte
 * never gives back what a quiet already spent; a process that never carried the session's requests
 * gives 0.
 */
export function extendWithin(session, from, to) {
  const state = session ? excluded.get(session) : undefined
  return state && to > from ? excludedAt(state, to) - excludedAt(state, from) : 0
}

/**
 * A clock for a wall-clock limit of a session's work (a council turn's, a background agent's) that
 * leaves out the time its extend replies spend within their safety net and its waits for room: it reads
 * the ms since `since` (now, unless the work began earlier) that count against the limit, so a healthy
 * extend reply's long think never runs the limit out, and a hung one counts again from its breach. A
 * clock made again for the same work later (a recovery) leaves out the same time. now() reads the clock.
 */
export function extendClock(session, { now = Date.now, since = now() } = {}) {
  // E at its start, read once. A session whose entry is made (or made again, once the least recently
  // used went) after the clock reads it there, before which nothing was excluded.
  const made = session ? excluded.get(session) : undefined
  const start = made ? excludedAt(made, since) : 0
  return () => {
    const at = now()
    const state = session ? excluded.get(session) : undefined
    return at - since - (state ? excludedAt(state, at) - (state === made ? start : excludedAt(state, since)) : 0)
  }
}

// The session's excluded time brought up to `at` (never back) before any of its sources changes, its
// entry made there if it has none: the entry.
function advance(session, at) {
  const state = excluded.get(session) ?? { session, last: at, total: 0, holds: new Set(), points: [[at, 0]] }
  remember(excluded, session, state)
  if (at <= state.last) return state
  const rise = risen(state, at)
  if (rise > 0) point(state, state.last + rise, state.total + rise)
  if (at > state.last) point(state, at, state.total)
  return state
}

// How much E rose from the entry's last to `at` (no earlier) with its sources as they are: they are all
// under way from last, so the rise runs from there to the latest of their ends.
function risen(state, at) {
  const reply = openExtend(state.session)
  const end = state.holds.size ? at : reply ? Math.min(at, quietAt(reply), reply.wallAt) : state.last
  return Math.max(0, end - state.last)
}

// A new last point. One at the same rate as the stretch before it moves that stretch's end. Past POINTS,
// of the older half (the newer half, where credits and recovered clocks read, stays exact) the point
// nearest the line between its neighbours goes.
function point(state, at, total) {
  const points = state.points
  const before = points.at(-2)
  const rate = (total - state.total) / (at - state.last)
  if (before && state.total - before[1] === rate * (state.last - before[0])) points[points.length - 1] = [at, total]
  else points.push([at, total])
  state.last = at
  state.total = total
  if (points.length <= POINTS) return
  const off = (index) => Math.abs(points[index][1] - points[index - 1][1] - (points[index + 1][1] - points[index - 1][1]) * (points[index][0] - points[index - 1][0]) / (points[index + 1][0] - points[index - 1][0]))
  const nearest = points.slice(1, points.length >> 1).reduce((best, _, index) => off(index + 1) < off(best) ? index + 1 : best, 1)
  points.splice(nearest, 1)
}

// E at `at`, a whole ms: from the entry's sources at or after its last, else in a line between the
// points around it; before its first point, nothing was excluded.
function excludedAt(state, at) {
  if (at >= state.last) return state.total + risen(state, at)
  const points = state.points
  if (at <= points[0][0]) return points[0][1]
  let low = 0
  let high = points.length - 1
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (points[middle][0] <= at) low = middle
    else high = middle
  }
  return Math.round(points[low][1] + (points[high][1] - points[low][1]) * (at - points[low][0]) / (points[high][0] - points[low][0]))
}

/**
 * Resolves true once ms of a session's time outside its healthy extend replies have passed
 * (extendClock), or false once signal aborts first; it leaves no timer behind either way, and never
 * keeps the process alive by itself. now() reads the clock.
 */
export async function extendTimer(session, ms, signal, { now = Date.now } = {}) {
  const counted = extendClock(session, { now })
  while (!signal?.aborted) {
    const left = ms - counted()
    // A limit that is no number (NaN) is spent at once, as one timer for it would be.
    if (!(left > 0)) return true
    await timers.setTimeout(Math.min(left, 2147483647), undefined, { signal, ref: false }).catch(() => {})
  }
  return false
}

// The answer, owned to its end. request: the session's open request it answers (sent); net: the safety
// net of a reply its gateway runs in extend; quiet: the longest wait for a chunk, past which the stream ends as the
// runtime's own wait between chunks would; stall: for a model's event stream, the longest it may go
// without model output once that output began (comments and empty events are none; a fold, progress or
// engine token count its gateway reports rising is), past which it ends as a stalled answer; gateway: a
// nurel gateway's inference answer, whose failures reach the runtime as final and whose event stream is
// read for what the gateway reports; name: the model a stalled answer's words name. Without any of these and
// without a whole bound there is nothing to own, and the response goes on as it came. Either way it is
// the network's first reader, so its event stream is read paced (src/reply-stream.js NETWORK_PACE_MS).
function answer(response, { request, net, quiet, stall, gateway, name = UNNAMED.who, signal, whole, release, now }) {
  if (!response.body || !whole && !gateway && !net && !stall) {
    release()
    request?.leave()
    return replyStream(response, { pace: NETWORK_PACE_MS })
  }
  return replyStream(response, { pace: NETWORK_PACE_MS, observers: [(ctx) => owner(ctx, { request, net, quiet, stall, gateway, name, signal, release, now })] })
}

// The answer's owner, an observer of its one reader (src/reply-stream.js).
function owner(ctx, { request, net, quiet, stall, gateway, name, signal, release, now }) {
  const events = (gateway || stall) && ctx.response.headers.get("content-type")?.includes("text/event-stream") ? gatewayEvents(gateway, engineTokens(ctx.response.headers)) : undefined
  const late = quiet && chunkWaitError(quiet)
  const wait = late ? (until) => timers.setTimeout(quiet, undefined, { signal: until }).then(() => () => ctx.abort(late), () => {}) : undefined
  const started = now()
  // ended: how its lifetime ended ("wall" and "budget": it was hung, "stall": it stalled); timer: its
  // wall clock's; stalled: its stall bound's, from its first output; quiet: an extend reply's no-byte
  // bound's; stalledDue and quietDue: when those two are due by this process's clock (LATE_MS); heard:
  // whether any byte came; output: the outputs its events carried so far and outputAt, when the last
  // came; waiters: the silence waits on it, each called with how its wait ended.
  const state = { ended: undefined, timer: undefined, stalled: undefined, stalledDue: undefined, quiet: undefined, quietDue: undefined, heard: false, output: 0, outputAt: undefined,
    arriving: 0, waiters: new Set() }
  // An extend reply: its session (whose excluded time it is healthy in), when it began, when its wall
  // clock ends and its last byte; the counts its gateway reports are read from the one parse of its
  // events, and quietAt is when its quiet becomes a breach.
  const reply = net ? { net, session: request?.session, started, wallAt: started + (net.wallMs ?? Infinity), byteAt: started,
    get folds() { return events?.state.folds ?? 0 },
    get tokens() { return events?.state.tokens ?? 0 },
    get quietAt() { return quietAt(reply) },
    breach: (at = now()) => state.ended ? undefined : breach(reply, at),
    silent: (until) => silent(reply, state, until, now) } : undefined
  const end = (kind) => {
    if (state.ended) return
    state.ended = kind
    clearTimeout(state.timer)
    clearTimeout(state.stalled)
    clearTimeout(state.quiet)
    release()
    signal?.removeEventListener("abort", aborted)
    for (const waiter of state.waiters) waiter(undefined)
    request?.leave()
  }
  const aborted = () => {
    end("abort")
    ctx.abort(signal.reason)
  }
  // A stalled answer's words: its model, the bound it stalled past and the point it stopped at, unnamed
  // where a name would read to the runtime as a passing failure it sends the request again for.
  const stalled = () => {
    const point = events?.state.point ?? "thinking"
    const seconds = (net ? net.silenceMs : stall) / 1000
    const words = stalledWords(name, seconds, point, Boolean(gateway))
    return retriedWords(words) ? stalledWords(UNNAMED.who, seconds, point.startsWith("writing a call") ? UNNAMED.call : point, Boolean(gateway)) : words
  }
  // Why a hung reply was stopped, past its wall clock or its budget, or a stalled one, in the words of a
  // broken answer, which name no figure the runtime could read as a status it retries (src/engine
  // retriedWords): the wall in hours, minutes and seconds, the budget by name.
  const hung = () => state.ended === "wall" ? new Error(`${GATEWAY_FAILED.broken} (extend_wall): its extend reply ran past the ${spokenSeconds(net.limits.wall)} wall clock its contract grants and the minute of grace, so that reply is lost, and a tool call it had not finished was not run.`)
    : state.ended === "budget" ? new Error(`${GATEWAY_FAILED.broken} (extend_budget): its extend reply thought past its budget and answer reserve with 4096 tokens to spare, so that reply is lost, and a tool call it had not finished was not run.`)
      : state.ended === "stall" ? new Error(stalled()) : undefined
  const hang = (kind) => {
    if (state.ended) return
    end(kind)
    ctx.abort(hung())
  }
  // The stall bound, once the reply's output began: one timer, which an output since it was set moves
  // on to the bound as it is then. However many bytes come, it ends at the bound past the last output.
  // Fired past LATE_MS late, its bound starts again from now.
  const watch = () => {
    if (performance.now() - state.stalledDue > LATE_MS) state.outputAt = now()
    const left = state.outputAt + stall - now()
    if (left <= 0) return hang("stall")
    state.stalledDue = performance.now() + Math.min(left, 2147483647)
    state.stalled = setTimeout(watch, Math.min(left, 2147483647))
    state.stalled.unref?.()
  }
  // An extend reply's no-byte bound: one timer from its response, which a byte since it was set moves on.
  // At the bound its silence waiters act on the quiet; with none, a reply that sent a byte has stalled
  // and ends at once, and one still in its first prefill is left to the provider's own bound until its
  // first byte sets the timer again. It keeps the process alive only while a waiter waits on it. Fired
  // past LATE_MS late, it counts as a byte heard now: the quiet starts again, and the stop is no healthy time.
  const listen = () => {
    if (performance.now() - state.quietDue > LATE_MS) heard(reply, now())
    state.quietDue = undefined
    const left = quietAt(reply) - now()
    if (left > 0) {
      state.quietDue = performance.now() + Math.min(left, 2147483647)
      state.quiet = setTimeout(listen, Math.min(left, 2147483647))
      if (!state.waiters.size) state.quiet.unref?.()
      return
    }
    state.quiet = undefined
    if (state.waiters.size) return [...state.waiters].forEach((waiter) => waiter("silence"))
    if (state.heard) hang("stall")
  }
  request?.answered(reply)
  // The extend reply's own net bounds it from here, not the request's whole bound.
  if (net) release()
  if (net?.wallMs) {
    state.timer = setTimeout(() => hang("wall"), net.wallMs)
    state.timer.unref?.()
  }
  signal?.addEventListener("abort", aborted, { once: true })
  if (reply) listen()
  // A request its caller stopped before its answer arrived has nothing open to hold.
  if (signal?.aborted) aborted()
  return {
    read(batch) {
      if (reply && !ctx.done) heard(reply, now())
      state.heard ||= ctx.chunk?.byteLength > 0
      if (reply && state.quiet === undefined && !state.ended) listen()
      const passed = events ? events.read(batch, ctx) : batch
      if (ctx.done) {
        if (events?.state.failed) throw events.state.failed
        // A gateway ends every inference stream with [DONE] (contract section 3.5): one that closed
        // cleanly once its model's output began, with neither that nor a finish, broke off. A provider
        // whose protocol does not promise it ends at its EOF.
        if (gateway && events && events.state.output && !events.state.terminal && !events.state.finished) throw new Error(BROKEN)
        return passed
      }
      if (stall && events && events.state.output > state.output) {
        const first = state.outputAt === undefined
        state.output = events.state.output
        state.outputAt = now()
        if (first) watch()
      }
      // An event still on its way (a long tool call's one data line, split over many reads on a slow
      // link) is output arriving, however long it takes: its bytes move the bound on, comments do not.
      if (stall && events && state.outputAt !== undefined && events.state.arriving > state.arriving) state.outputAt = now()
      if (events) state.arriving = events.state.arriving
      if (reply && now() > reply.wallAt) hang("wall")
      if (reply && net.tokens && reply.tokens > net.tokens) hang("budget")
      // Past its terminal [DONE] nothing more is timed or credited, and nothing more is read: a gateway
      // may keep its connection open after it, and the runtime's SDK reads on until the body ends, so a
      // wait for the next chunk would turn a finished reply into a reset the runtime sends the whole
      // request again for. The reply's stream ends here and lets its connection go; one whose gateway
      // reported a failure before its [DONE] fails once what came before it went on.
      if (events?.state.terminal && !state.ended) ctx.finish(events.state.failed)
      return passed
    },
    // After output begins the stall bound runs from the last output. When it expires first or at
    // the same time, a competing chunk timeout could discard the stalled call's retry guidance.
    get wait() { return state.outputAt !== undefined && stall <= quiet ? undefined : wait },
    // How the answer fails, however it does: the caller's cancel always wins, then a breach; a gateway's
    // own failure keeps its words, and a broken connection reads as a broken answer.
    error(error) {
      if (signal?.aborted) return signal.reason
      return hung() ?? (!gateway || error === late || error === events?.state.failed || error?.name === "AbortError" ? error : new Error(BROKEN))
    },
    // However the answer ended, its lifetime ends with it: read to its end or its [DONE], failed or cancelled.
    close: (outcome) => end(outcome.done ? events?.state.terminal ? "finished" : "eof" : outcome.error ? signal?.aborted ? "abort" : "error" : "cancel"),
  }
}

// A byte of an extend reply at `at`: its session's excluded time is brought up to it first, so one after
// a quiet past the net starts a new healthy stretch, and the quiet stays charged.
function heard(reply, at) {
  if (reply.session) advance(reply.session, at)
  reply.byteAt = at
}

// When an extend reply's quiet becomes a breach: its last byte's no-byte bound.
const quietAt = (reply) => reply.byteAt + reply.net.silenceMs

// Whether an open extend reply is past its safety net at `at`, as one breach for as long as it lasts:
// { kind, since, why }, or undefined while it holds. A quiet is a breach from its last byte's no-byte
// bound on, known by that last byte until a byte ends it; past the wall clock (before its timer ends the
// reply) it is the wall's from the wall's end, unless a quiet began first. why follows "Stalled turn: "
// or "showed" in what a stopped turn says.
function breach(reply, at) {
  const quiet = quietAt(reply)
  const wall = reply.wallAt
  if (at < quiet && at <= wall) return
  if (quiet <= wall) return { kind: "silence", since: reply.byteAt, why: `no byte from its gateway's extend reply for ${Math.round(reply.net.silenceMs / 1000)} s (the contract's bound for a quiet stream)` }
  return { kind: "wall", since: wall, why: `its gateway's extend reply still running past its ${reply.net.limits.wall.toLocaleString("en-US")} s wall clock and the minute of grace` }
}

// Resolves "silence" once an open extend reply has sent no byte for its no-byte bound (its owner's one
// timer says so, and a wait that begins past the bound resolves at once), or undefined once it ends or
// until aborts first; it leaves no listener behind either way. While it waits, the quiet is its waiter's
// to act on, not a stall the owner ends.
function silent(reply, state, until, now) {
  return new Promise((resolve) => {
    const done = (value) => {
      until?.removeEventListener("abort", stop)
      state.waiters.delete(done)
      if (!state.waiters.size) state.quiet?.unref?.()
      resolve(value)
    }
    const stop = () => done(undefined)
    if (state.ended || until?.aborted) return resolve(undefined)
    if (now() >= quietAt(reply)) return resolve("silence")
    until?.addEventListener("abort", stop, { once: true })
    state.waiters.add(done)
    state.quiet?.ref?.()
  })
}

/**
 * A gateway's event stream, read once as it streams (contract sections 3.4 and 3.5): every whole event
 * goes on, but an in-stream {"error": {"code": "thinking_..."}}, which is held back with the [DONE] after
 * it (the runtime would end the reply on the gateway's words, which no outage wait knows); the closing
 * report passes for the record. state: failed, the stream's failure; terminal, once its [DONE] went by;
 * folds and tokens, the running counts its fold and progress comments report; output, how many events
 * carried model output (OUTPUT) or raised one of those counts or an engine token count (tokens: the
 * response's engine token progress while the gateway holds output back, src/engine-tokens.js);
 * arriving, how many reads brought bytes of a data line still on its way; point, what the model was
 * writing at its last output ("writing a call to write" from the call's first event on, "writing a tool
 * call" while a call's arguments are held before its name came, "writing its answer"), or undefined
 * while it only thought. read(events, ctx) gives the events of a read that go on, comments included
 * (the runtime ignores them).
 */
function gatewayEvents(gateway, tokens) {
  const state = { failed: undefined, terminal: false, finished: false, folds: 0, tokens: 0, output: 0, arriving: 0, valued: false, point: undefined }
  const passes = (event) => {
    if (state.terminal && state.failed) return false
    const counted = state.folds + state.tokens
    const comments = event.lines.filter((line) => line.startsWith(":"))
    for (const report of gateway ? comments.map(thinkingComment).filter(Boolean) : []) {
      if (report.event === "fold" && Number.isSafeInteger(report.n)) state.folds = Math.max(state.folds, report.n)
      if (report.event === "progress" && Number.isSafeInteger(report.folds)) state.folds = Math.max(state.folds, report.folds)
      if (Number.isSafeInteger(report.reasoning_tokens)) state.tokens = Math.max(state.tokens, report.reasoning_tokens)
    }
    const held = tokens ? comments.map((line) => tokens.comment(line)).filter(Boolean) : []
    const data = event.data
    tokens?.event(data)
    if (state.folds + state.tokens > counted || held.length || OUTPUT.test(data)) state.output++
    if (held.some((report) => report.phase === "tool_args_held") && !state.point?.startsWith("writing a call")) state.point = UNNAMED.call
    const call = CALL.exec(data)?.[1]
    if (call) state.point = `writing a call to ${call}`
    if (!call && !state.point && TEXT.test(data)) state.point = "writing its answer"
    if (FINISH.test(data)) state.finished = true
    if (event.done) state.terminal = true
    if (event.done && state.failed) return false
    const code = gateway && data.includes('"error"') ? thinkingCode(event.json) : undefined
    if (!code) return true
    state.failed = new Error(`${GATEWAY_FAILED.broken} (${code}): its thinking continuity failed after the reply began, so that reply is lost, and a tool call it had not finished was not run.`)
    return false
  }
  return {
    state,
    read(events, ctx) {
      // A data line not yet whole that this read added to, once it carries output (ARRIVING; kept for
      // the line, so a long one is not searched again at each read): output on its way. A whole one is
      // judged as the event it ends, so an empty event, however it is split, moves nothing on.
      state.valued = ctx.pending.startsWith("data:") && (ctx.continued && state.valued || ARRIVING.test(ctx.pending))
      // UTF-8 may need several reads before the decoder returns another character. Those bytes
      // still advance a value already known to be nonempty; an empty or unvalued line advances none.
      if (ctx.chunk?.byteLength && state.valued) state.arriving++
      return events.filter(passes)
    },
  }
}

// The gateway's thinking_* code an in-stream error names, in the words gatewayOutage reads; undefined
// for any other event.
function thinkingCode(event) {
  const code = event?.error?.code
  if (typeof code !== "string" || !code.startsWith("thinking_")) return
  // A code whose words the runtime reads as a passing failure (thinking_engine_unavailable) would have it
  // send the request again instead of the turn going on from the broken answer.
  return /^thinking_[a-z_]{1,48}$/.test(code) && !retriedWords(code) ? code : "thinking_failure"
}

function remember(map, session, value) {
  map.delete(session)
  map.set(session, value)
  if (map.size > SESSIONS) map.delete(map.keys().next().value)
}
