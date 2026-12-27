import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { setTimeout } from "node:timers/promises"
import v8 from "node:v8"
import vm from "node:vm"
import { releaseRead, timeBound, timedFetch, withTimeout } from "../src/timeout-signal.js"
import { laneSettled } from "../src/team-reminders.js"
import { gatewayHello } from "../src/nurel-connect.js"
import { sendTimeouts } from "../src/engine/index.js"

// Garbage collection on demand, as --expose-gc gives it. The bounds below must hold while it runs
// between creating a signal and its firing: that is when Node 22 collected an AbortSignal.timeout
// joined through AbortSignal.any, and a lookup bounded at 200 ms hung for five minutes.
v8.setFlagsFromString("--expose-gc")
const gc = vm.runInNewContext("gc")
const HALF_HOUR = 30 * 60000

// A server that accepts every request and never answers, or (headers) answers with headers and the
// first part of a body that never ends.
async function silent(t, { headers = false } = {}) {
  const server = createServer((request, response) => {
    if (!headers) return
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  return `http://127.0.0.1:${server.address().port}`
}

// How a call ended while garbage is collected every 20 ms: its error, or pending once it outlived 10 s,
// what a collected bound comes to (it hung for five minutes); a call that ends in half of that ended at
// its own bound. The cap's timer keeps no finished run alive.
async function ending(call) {
  const pressure = setInterval(() => gc(), 20)
  const started = Date.now()
  const outcome = await Promise.race([Promise.resolve().then(call).then(() => ({ answered: true }), (error) => ({ error })),
    setTimeout(10000, { pending: true }, { ref: false })]).finally(() => clearInterval(pressure))
  return { ...outcome, ms: Date.now() - started }
}

// How many of refs still reach their object once garbage has been collected a few times.
async function alive(refs) {
  for (let round = 0; round < 4; round++) {
    await setTimeout(0)
    gc()
  }
  return refs.filter((ref) => ref.deref()).length
}

function timedOut(outcome, name) {
  assert.equal(outcome.error?.name, "TimeoutError", `${name}: ${JSON.stringify(outcome)}`)
  assert.ok(outcome.ms < 5000, `${name}: ended after ${outcome.ms} ms, not left pending`)
}

test("a bound aborts a request to a server that never answers on time, alone, joined, run or as a timed fetch, while garbage is collected", async (t) => {
  const url = await silent(t)
  const lifetime = new AbortController()
  timedOut(await ending(() => fetch(url, { signal: timeBound(200).signal })), "alone")
  timedOut(await ending(() => fetch(url, { signal: AbortSignal.any([lifetime.signal, timeBound(200).signal]) })), "joined")
  timedOut(await ending(() => withTimeout(200, (signal) => fetch(url, { signal }), lifetime.signal)), "run")
  timedOut(await ending(() => timedFetch(fetch, 200, lifetime.signal)(url)), "timed fetch")
})

test("a response whose headers arrive and whose body never ends still ends at its bound, joined with a queue's signal", async (t) => {
  const url = await silent(t, { headers: true })
  const queue = new AbortController()
  // Released only once the body ends: the headers alone release nothing.
  timedOut(await ending(async () => (await timedFetch(fetch, 200, queue.signal)(url)).text()), "timed fetch")
  timedOut(await ending(async () => (await sendTimeouts({ timeout: 200 })(fetch)(url, { signal: queue.signal })).text()), "a provider request's send bound")
})

test("an outer deadline stops a held response body inside a longer fetch bound while garbage is collected", async (t) => {
  const url = await silent(t, { headers: true })
  const queue = new AbortController()
  for (let trial = 0; trial < 4; trial++)
    timedOut(await ending(() => withTimeout(200, async (signal) => (await timedFetch(fetch, 60000, signal)(url)).text(), queue.signal)), `outer deadline trial ${trial + 1}`)
})

test("a held response retains its composed fetch signal until the caller stops it", async (t) => {
  const url = await silent(t, { headers: true })
  const caller = new AbortController()
  const sent = []
  const response = await timedFetch((url, init) => { sent.push(new WeakRef(init.signal)); return fetch(url, init) }, 60000, caller.signal)(url)
  const reading = response.text()
  // Attach the rejection observer before stopping; server cleanup also releases a broken reader.
  const outcome = ending(() => reading)
  const retained = await alive(sent)
  caller.abort(new Error("The fixture caller stopped its body read"))
  const ended = await outcome
  assert.equal(retained, 1, "the response keeps its composed cancellation signal reachable")
  assert.ok(ended.error, "the held body read ends when the caller stops")
  assert.ok(ended.ms < 5000, `the held body ended after ${ended.ms} ms, not left pending`)
})

test("a lane settlement's slot lookup on a server that never answers gives up within its bound while garbage is collected", async (t) => {
  const url = await silent(t)
  const lease = { sessionID: "ses_r", directory: "/work", nativeUserID: "msg_u", nativeAssistantID: "msg_a" }
  const client = { session: { status: async () => ({ data: {} }), message: async () => ({ error: { name: "NotFoundError" }, response: { status: 404 } }) } }
  timedOut(await ending(() => laneSettled(client, { timeoutMs: 200 })({ lane: { baseURL: `${url}/v1`, slot: 1 }, lease })), "lane settlement")
})

test("2,000 operations that finished well inside a 30-minute bound leave none of their bounds alive", async () => {
  // A gateway check (fetch, then read its answer), as a launch makes one for each gateway it knows.
  const hello = { schema: "nurel.connect/v1", gateway: { id: "gw" } }
  const checked = []
  for (let index = 0; index < 2000; index++)
    await gatewayHello("http://gateway.invalid", async (url, init) => { checked.push(new WeakRef(init.signal)); return Response.json(hello) }, HALF_HOUR)
  assert.ok(await alive(checked) <= 20, `${await alive(checked)} of 2000 gateway checks' bounds are alive`)
  // A lookup run under a bound, and a timed fetch read to its end, failed, or answered with no body.
  const runs = []
  for (let index = 0; index < 2000; index++) await withTimeout(HALF_HOUR, async (signal) => { runs.push(new WeakRef(signal)) })
  assert.ok(await alive(runs) <= 20, `${await alive(runs)} of 2000 run bounds are alive`)
  const fetched = []
  const answers = [() => new Response("x".repeat(64)), () => { throw new TypeError("fetch failed") }, () => new Response(null, { status: 204 })]
  for (let index = 0; index < 2000; index++) {
    const response = await timedFetch(async (url, init) => { fetched.push(new WeakRef(init.signal)); return answers[index % 3]() }, HALF_HOUR)("http://fixture.invalid").catch(() => undefined)
    await response?.text()
  }
  assert.ok(await alive(fetched) <= 20, `${await alive(fetched)} of 2000 timed fetches' bounds are alive`)
})

test("a provider request's send bound stays the response's own and is released by its reader, or fires when nobody releases it", async () => {
  const sent = []
  const send = sendTimeouts({ timeout: 300 })(async (url, init) => { sent.push(init.signal); return new Response("answer") })
  const released = await send("http://fixture.invalid")
  const original = await send("http://fixture.invalid")
  assert.equal(await released.text(), "answer")
  releaseRead(released)
  await original.text()
  await setTimeout(450)
  assert.deepEqual(sent.map((signal) => signal.aborted), [false, true], "a released bound never fires; an unreleased one still does")
  assert.equal(sent[1].reason.name, "TimeoutError")
})

test("a caller's abort still ends a joined bound, and a bound past what a timer can hold never fires early", async () => {
  const caller = new AbortController()
  const joined = AbortSignal.any([caller.signal, timeBound(60000).signal])
  caller.abort(new Error("The user stopped it"))
  assert.equal(joined.reason.message, "The user stopped it")
  const far = timeBound(2 ** 40)
  await setTimeout(50)
  assert.equal(far.signal.aborted, false)
  far.clear()
  const near = timeBound(10)
  await setTimeout(50)
  assert.deepEqual([near.signal.aborted, near.signal.reason.name, near.signal.reason.message], [true, "TimeoutError", "The operation was aborted due to timeout"])
  const cleared = timeBound(10)
  cleared.clear()
  await setTimeout(50)
  assert.equal(cleared.signal.aborted, false, "a cleared bound never fires")
})
