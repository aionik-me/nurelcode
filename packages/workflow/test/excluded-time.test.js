import { test } from "node:test"
import assert from "node:assert/strict"
import { extendClock, extendWithin, heldFrom, heldRun, requestLifetime } from "../src/reply-lifetime.js"

// A session's excluded time (src/reply-lifetime.js): what its clocks and credits leave out is the union
// of the time any of its waits for room was under way and the time its extend replies were healthy (from
// each byte, the reply's start included, to that byte's quiet bound, cut at the reply's wall clock and its
// end). Random interleavings of waits, replies, bytes, quiets past the bound and walls, on an injected
// clock and the real lifetime, are checked against that union computed from the event log by brute force.

const SILENCE = 600000
const ORIGIN = 1_000_000
// Times read again exactly: the newest events', well inside the newest points the session keeps exact.
const RECENT = 400

// A deterministic generator (mulberry32): the same seed, the same run.
function generator(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    const mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    const more = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((more ^ (more >>> 14)) >>> 0) / 4294967296
  }
}

// The excluded union by brute force at `now`: sorted, merged intervals, with the covered time before each.
function union(world, now) {
  const intervals = [
    ...world.holds.map((hold) => [hold.start, hold.end ?? now]),
    ...world.replies.flatMap((reply) => [reply.start, ...reply.bytes].map((byte) => [byte, Math.min(byte + SILENCE, reply.wall, reply.end ?? now)])),
  ].filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0])
  const merged = intervals.reduce((list, [start, end]) => {
    const last = list.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else list.push([start, end])
    return list
  }, [])
  const before = [0]
  for (const [start, end] of merged) before.push(before.at(-1) + end - start)
  // The covered time up to x: the intervals that begin before it, the last one cut at x.
  const upTo = (x) => {
    let low = 0
    let high = merged.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (merged[middle][0] < x) low = middle + 1
      else high = middle
    }
    return low === 0 ? 0 : before[low - 1] + Math.min(x, merged[low - 1][1]) - merged[low - 1][0]
  }
  return (from, to) => upTo(to) - upTo(from)
}

// A session the run drives: its log (holds, replies), what is open now, and its clocks.
function world(session) {
  return { session, holds: [], replies: [], open: new Map(), reply: undefined, clocks: [], events: [] }
}

const encoder = new TextEncoder()

async function act(world, action, clock, random) {
  const now = () => clock.at
  const at = clock.at
  world.events.push(at)
  if (action === "open") {
    const feed = {}
    const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(encoder.encode(text)) } }, { highWaterMark: 0 })
    const life = requestLifetime(undefined, undefined, { now })
    const old = world.reply
    if (old) old.entry.end = at
    // The session's next request takes over from the one it had open.
    life.sent(world.session, { bound: SILENCE, whole: SILENCE })
    const wallMs = Math.round(SILENCE / 2 + random * SILENCE * 4)
    const reader = life.answer(new Response(body), { net: { silenceMs: SILENCE, wallMs, limits: { budget: 1, wall: wallMs / 1000, answer: 1 }, tokens: 0 } }).body.getReader()
    const entry = { start: at, bytes: [], end: undefined, wall: at + wallMs }
    world.replies.push(entry)
    world.reply = { feed, reader, entry }
    if (old) await old.reader.cancel()
    return
  }
  if (action === "byte" && world.reply) {
    world.reply.entry.bytes.push(at)
    world.reply.feed.push(": keepalive\n\n")
    // A byte past the wall clock ends the reply there as hung.
    if (await world.reply.reader.read().then(() => false, () => true)) {
      world.reply.entry.end = at
      world.reply = undefined
    }
    return
  }
  if (action === "close" && world.reply) {
    world.reply.entry.end = at
    await world.reply.reader.cancel()
    world.reply = undefined
    return
  }
  if (action === "hold" && world.open.size < 3) {
    const hold = {}
    const entry = { start: at, end: undefined }
    world.holds.push(entry)
    world.open.set(hold, entry)
    heldFrom(world.session, at, hold)
    return
  }
  if (action === "release" && world.open.size) {
    const [hold, entry] = [...world.open][Math.floor(random * world.open.size)]
    world.open.delete(hold)
    entry.end = at
    heldRun(world.session, entry.start, at, hold)
    return
  }
  if (action === "waited") {
    // A wait already over, with no heldFrom before it: what of it lies before the session's last event
    // counts only from there. It began after anything was read: one reported late adds to times
    // already read, as it should.
    const start = at - Math.round(random * Math.min(50000, at - clock.checked))
    world.holds.push({ start: Math.max(start, world.events.at(-2) ?? start), end: at })
    heldRun(world.session, start, at)
    return
  }
  world.events.pop()
}

// Every property at clock.at.
function check(world, clock, random) {
  const now = clock.at
  clock.checked = now
  const covered = union(world, now)
  const label = `${world.session} at ${now - ORIGIN}`
  for (const one of world.clocks) {
    const value = one.read()
    // (1) a clock counts its time less the excluded union since its start.
    assert.equal(value, now - one.since - covered(one.since, now), `${label}: clock from ${one.since - ORIGIN}`)
    // (2), (3) it never goes back, and never runs faster than time.
    if (one.last) {
      assert.ok(value >= one.last.value && value - one.last.value <= now - one.last.at, `${label}: clock steps`)
    }
    one.last = { value, at: now }
    // (7) a clock made again later for the same start reads the same.
    for (const again of one.again) assert.equal(again(), value, `${label}: a clock made again`)
  }
  // Credits read at recent times are exact, and E over the whole history is monotonic, never faster than time.
  for (const x of [now, ...world.events.slice(-RECENT).filter(() => random() < 0.05)]) {
    assert.equal(extendWithin(world.session, ORIGIN, x), covered(ORIGIN, x), `${label}: credit to ${x - ORIGIN}`)
  }
  const samples = Array.from({ length: 12 }, () => ORIGIN + Math.round(random() * (now - ORIGIN))).sort((a, b) => a - b)
  samples.reduce((previous, x) => {
    const value = extendWithin(world.session, ORIGIN, x)
    assert.ok(value >= previous.value && value - previous.value <= x - previous.x, `${label}: E from ${previous.x - ORIGIN} to ${x - ORIGIN}`)
    return { x, value }
  }, { x: ORIGIN, value: 0 })
  // (4) credits add up.
  const [a, b, c] = samples.filter((x, index) => index % 4 === 0)
  if (a < b && b < c) assert.equal(extendWithin(world.session, a, b) + extendWithin(world.session, b, c), extendWithin(world.session, a, c), `${label}: credits add up`)
}

// A random run: `steps` actions on `worlds` in lockstep (the same actions on each), after `prefix` of
// unrelated history on the first alone, all of it over before the run.
async function run({ seed, steps, prefix, weights, every }) {
  const random = generator(seed)
  // checked: when anything was last read.
  const clock = { at: ORIGIN, checked: ORIGIN }
  const sessions = [world(`ses_excluded_${seed}`), world(`ses_excluded_${seed}_fresh`)]
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0)
  const pick = () => {
    let target = random() * total
    return Object.entries(weights).find(([, weight]) => (target -= weight) < 0)[0]
  }
  const step = () => {
    const kind = random()
    // Mostly short steps, some at the same instant, some past the quiet bound.
    clock.at += kind < 0.1 ? 0 : kind < 0.85 ? Math.round(random() * 60000) : Math.round(random() * SILENCE * 2)
  }
  for (let index = 0; index < prefix; index++) {
    step()
    await act(sessions[0], pick(), clock, random())
  }
  for (const hold of [...sessions[0].open.keys()]) await act(sessions[0], "release", clock, 0)
  if (sessions[0].reply) await act(sessions[0], "close", clock, 0)
  clock.at += 1
  const t0 = clock.at
  for (const one of sessions) one.clocks.push({ since: t0, read: extendClock(one.session, { now: () => clock.at }), again: [] })
  for (let index = 0; index < steps; index++) {
    step()
    const action = pick()
    const value = random()
    if (action === "clock") {
      clock.checked = clock.at
      const since = sessions[1].events.slice(-50)[Math.floor(random() * Math.min(50, sessions[1].events.length))] ?? clock.at
      for (const one of sessions) {
        one.clocks.push({ since: clock.at, read: extendClock(one.session, { now: () => clock.at }), again: [] })
        // A clock made again for one that began a little earlier, as a recovery makes it.
        const earlier = one.clocks.find((made) => made.since === since)
        if (earlier) earlier.again.push(extendClock(one.session, { now: () => clock.at, since }))
        if (!earlier) one.clocks.push({ since, read: extendClock(one.session, { now: () => clock.at, since }), again: [] })
      }
    }
    // (6) a byte never changes what was excluded up to its time.
    const before = action === "byte" && sessions[0].reply ? sessions.map((one) => [clock.at, ...one.events.slice(-RECENT)].map((x) => extendWithin(one.session, ORIGIN, x))) : undefined
    for (const one of sessions) await act(one, action, clock, value)
    if (before) sessions.forEach((one, index) => assert.deepEqual([clock.at, ...one.events.slice(-RECENT - 1, -1)].map((x) => extendWithin(one.session, ORIGIN, x)), before[index], `a byte at ${clock.at - ORIGIN}`))
    if (index % every === 0 || index === steps - 1) {
      for (const one of sessions) check(one, clock, random)
      // (5) unrelated history before a clock's start changes nothing.
      assert.equal(sessions[0].clocks[0].read(), sessions[1].clocks[0].read(), "history before the start")
    }
  }
  for (const one of sessions) {
    for (const hold of [...one.open.keys()]) await act(one, "release", clock, 0)
    if (one.reply) await act(one, "close", clock, 0)
    check(one, clock, random)
  }
  return sessions[1]
}

test("excluded time is the union of waits for room and healthy extend replies, read exactly by every clock: a small mixed run", async () => {
  const done = await run({ seed: 7, steps: 1500, prefix: 300, every: 1,
    weights: { open: 3, byte: 12, close: 2, hold: 3, release: 3, waited: 2, clock: 1 } })
  assert.ok(done.replies.length > 64, `${done.replies.length} replies`)
})

test("excluded time past thousands of waits and replies: clocks stay exact and old points thin without going back", { timeout: 120000 }, async () => {
  const done = await run({ seed: 20261204, steps: 12000, prefix: 500, every: 9,
    weights: { open: 1.5, byte: 5, close: 0.7, hold: 7, release: 7, waited: 6, clock: 0.2 } })
  assert.ok(done.replies.length > 64, `${done.replies.length} replies`)
  assert.ok(done.holds.length > 4096, `${done.holds.length} waits`)
})
