import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, open, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runtimeBytes } from "./test-runtime.js"
import { chunkWaitError, retriedWords } from "../src/engine/index.js"
import { GATEWAY_FAILED, gatewayOutage, spokenSeconds } from "../src/gateway-outage.js"
import { connectFetch, releaseLeases } from "../src/nurel-leases.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { THINKING_ERROR, watchThinking } from "../src/thinking-watch.js"
import { StreamReadError } from "./fixtures/runtime-provider-fetch.js"
import { RUNTIME_RETRY, retriedAfter, retriedAnswer } from "./fixtures/runtime-retry.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

// A failure NurelCode makes final is one the runtime must not send again by itself: a gateway reply that
// broke off, stalled or ran past its contract is continued by model outage (src/model-outage.js), which
// tells the model which calls ran, and the thinking watchdog's report is never asked again. Runtime 1.19.4
// sends a request again for any error whose words read to it as a passing failure: an HTTP status such
// as 500 or 504 anywhere in them (a wall of 1500 s did), a timeout, a lost connection, an overload. Each
// such failure goes through the pinned runtime's own decision here, as its stream or its answer failed.

const encoder = new TextEncoder()
const SSE = { "content-type": "text/event-stream" }
const frame = (delta) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`

const PINNED = runtimeBytes()
test("the runtime's decision these tests ask is the pinned runtime's own code, byte for byte", { skip: !PINNED && "the pinned runtime is not installed (./setup.sh)" }, async () => {
  assert.ok(RUNTIME_RETRY, `no pinned runtime windows for ${process.platform}-${process.arch}`)
  const binary = await open(PINNED)
  try {
    for (const window of RUNTIME_RETRY) {
      const bytes = Buffer.alloc(window.source.length)
      await binary.read(bytes, 0, bytes.length, window.offset)
      assert.equal(bytes.toString("latin1"), window.source, window.name)
    }
  } finally { await binary.close() }
})

test("the runtime sends again what reads to it as a passing failure, and retriedWords reads the same words as it does", () => {
  assert.equal(retriedAfter(chunkWaitError(180000)), true, "a reset, as NurelCode ends a stream past the provider's own wait")
  assert.equal(retriedAfter(new StreamReadError("SSE read timed out")), true, "its own wait between chunks")
  assert.equal(retriedAfter(new DOMException("The operation timed out.", "TimeoutError")), false, "a whole request's bound ends the turn")
  const words = ["ran past the 1500 s wall clock", "thought past 524,288 tokens", "about 5,024 tokens", "HTTP 503", "a 429", "(thinking_engine_unavailable)", "thinking_budget_exhausted",
    "thinking_stream_terminated", "thinking_rate_limit", "thinking_internal_error", "thinking_upstream_overloaded", "read timed out", "socket hang up", "try again later", "currently at capacity",
    "thinking_fold_dispatch", "40 min", "1 h 5 min 24 s", "1.5K", "0.52M", "4096 tokens to spare", "a queue_timeout", ...Object.values(GATEWAY_FAILED)]
  for (const text of words) assert.equal(retriedWords(text), retriedAfter(new Error(text)), text)
})

test("no failure a gateway reply ends on reads as one to send again: broken, stalled, past its wall clock or budget, or its thinking continuity failed", async (t) => {
  // A reply's own timers never keep the process alive; this does while they run.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  // A reply read until it fails: options are its lifetime's (src/reply-lifetime.js), feed what the gateway sends.
  const failure = async (options, feed) => {
    const body = new ReadableStream({ start(controller) {
      feed({ push: (text) => controller.enqueue(encoder.encode(text)), fail: (error) => controller.error(error) })
    } }, { highWaterMark: 0 })
    const reader = requestLifetime(undefined, 60000).answer(new Response(body, { headers: SSE }), { gateway: true, ...options }).body.getReader()
    for (;;) {
      const outcome = await reader.read().then((chunk) => chunk.done ? new Error("the reply ended without failing") : undefined, (error) => error)
      if (outcome) return outcome
    }
  }
  const net = (limits, extra) => ({ silenceMs: 180000, limits: { budget: 131072, answer: 32768, ...limits }, wallMs: 60000, tokens: 167936, ...extra })
  const ended = [
    ["broken", await failure({}, (gateway) => gateway.fail(new Error("socket hang up")))],
    ["output_stall", await failure({ stall: 20 }, (gateway) => gateway.push(frame({ content: "Partly" })))],
    ...await Promise.all([1, 429, 500, 502, 503, 504, 524, 1500, 2400, 3000, 5024, 31440, 86400, 9000000].map(async (wall) =>
      ["extend_wall", await failure({ net: net({ wall }, { wallMs: 5 }) }, () => {})])),
    ...await Promise.all([1500, 5024, 167936, 524288].map(async (tokens) =>
      ["extend_budget", await failure({ net: net({ wall: 2400 }, { tokens }) }, (gateway) => gateway.push(`: nurel-thinking {"v":2,"event":"progress","folds":1,"reasoning_tokens":${tokens + 1}}\n\n`))])),
    // The gateway names its own code; one whose words the runtime would retry is named as no code at all.
    ...await Promise.all([["thinking_fold_dispatch", "thinking_fold_dispatch"], ...["thinking_engine_unavailable", "thinking_budget_exhausted", "thinking_stream_terminated", "thinking_rate_limit",
      "thinking_too_many_requests", "thinking_internal_error", "thinking_upstream_overloaded"].map((code) => [code, "thinking_failure"])].map(async ([sent, named]) =>
      [named, await failure({}, (gateway) => gateway.push(`data: {"error":{"message":"x","type":"server_error","code":"${sent}"}}\n\n: nurel-thinking {"v":2,"event":"end"}\n\ndata: [DONE]\n\n`))])),
  ]
  for (const [code, error] of ended) {
    assert.equal(gatewayOutage(error.message)?.kind, "broken", error.message)
    if (code !== "broken") assert.equal(gatewayOutage(error.message).code, code, error.message)
    assert.equal(retriedAfter(error), false, `the runtime would send it again: ${error.message}`)
  }
})

test("no answer connectFetch makes final reads as one to send again, whatever the gateway's status, code and delivery", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-final-words-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TEST_KEY", models: { main: { id: "@main", context: 524288, tools: true } } } } }))
  const answers = []
  const send = connectFetch(async () => answers.shift()(), { registry, provider: "gw" })
  t.after(() => releaseLeases())
  const request = () => send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@main", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" } })
  const refusal = (status, code, headers) => () => Response.json({ error: { message: "x", type: "server_error", code } }, { status, headers })
  const finals = []
  for (const status of [408, 409, 429, 500, 502, 503, 504]) for (const dispatched of ["false", "true", undefined]) for (const code of ["loading", "upstream_error", "unreachable", "not_loaded", "capability", "made_up"]) {
    // A Retry-After past the longest NurelCode waits out: final at once.
    answers.push(refusal(status, code, { "retry-after": "60", ...dispatched ? { "x-nurel-dispatched": dispatched } : {} }))
    finals.push(await request())
  }
  // Sent again twice, then final.
  answers.push(...[1, 2, 3].map(() => refusal(503, "loading", { "retry-after": "0", "x-nurel-dispatched": "false" })))
  finals.push(await request())
  // No answer at all.
  answers.push(() => { throw new TypeError("fetch failed") })
  finals.push(await request())
  const messages = []
  for (const answer of finals) {
    const body = await answer.text()
    const message = JSON.parse(body).error.message
    messages.push(message)
    assert.equal(answer.status, 400, message)
    assert.ok(gatewayOutage(message), message)
    assert.equal(retriedAnswer({ status: answer.status, message, body }), false, `the runtime would send it again: ${message}`)
    // The thinking watchdog fails a retry the gateway refused in these words (src/thinking-watch.js).
    assert.equal(retriedAfter(new Error(message)), false, message)
  }
  assert.match(messages.at(-2), /\(loading\) after 2 retries; no model received it\.$/)
  assert.equal(gatewayOutage(messages.at(-1)).kind, "unanswered")
})

test("the thinking watchdog's report, final by design, reads as no failure to send again, whatever its limit and count", async () => {
  // A reply that reasons forever: one event per read.
  const forever = (index = { at: 0 }) => new Response(new ReadableStream({
    pull(output) { output.enqueue(encoder.encode(frame({ reasoning_content: `Step ${index.at++}: I could look at file_${index.at}.js and compare it with its test. ` }))) },
  }, { highWaterMark: 0 }), { headers: SSE })
  for (const threshold of [429, 500, 524, 1500, 2500, 4096, 5024, 15000, 50429]) {
    const reported = await replyStream(forever(), { observers: [watchThinking({ threshold, body: { messages: [] }, stop: () => {}, reissue: async () => forever() })] }).text().then(() => undefined, (error) => error)
    assert.ok(reported?.message.startsWith(THINKING_ERROR), `reported at ${threshold}`)
    assert.equal(retriedAfter(reported), false, `the runtime would send it again: ${reported.message}`)
  }
})

// Audit 2026-12-04: "about 12,500 tokens … the server answered HTTP 400" read as a 500 to send again, so
// the runtime sent the original request, the watchdog tripped again, and it looped.
test("the thinking watchdog's failure when its reissue is refused reads as no failure to send again, whatever its count and the server's status", async () => {
  const forever = (index = { at: 0 }) => new Response(new ReadableStream({
    pull(output) { output.enqueue(encoder.encode(frame({ reasoning_content: `Step ${index.at++}: I could look at file_${index.at}.js and compare it with its test. ` }))) },
  }, { highWaterMark: 0 }), { headers: SSE })
  for (const threshold of [429, 1500, 4096, 12500]) for (const status of [400, 404, 413, 422, 429, 500, 502, 503, 504]) {
    const refused = async () => new Response(JSON.stringify({ error: { message: "no" } }), { status, headers: { "content-type": "application/json" } })
    const failed = await replyStream(forever(), { observers: [watchThinking({ threshold, body: { messages: [] }, stop: () => {}, reissue: refused })] }).text().then(() => undefined, (error) => error)
    assert.ok(failed, `reissue refused at ${threshold} with ${status}`)
    assert.equal(retriedAfter(failed), false, `the runtime would send it again: ${failed.message}`)
  }
})

test("a time a final failure names never reads as a status: every second of a day and a half, and on to past 99 days", () => {
  const seconds = [...Array(129601).keys(), ...Array.from({ length: 2000 }, (_, step) => 129601 + step * 4315), 8639999, 8640000, 1e9]
  const read = seconds.filter((value) => retriedAfter(new Error(`its extend reply ran past the ${spokenSeconds(value)} wall clock`)))
  assert.deepEqual(read, [])
  assert.deepEqual([0, 45, 125, 1500, 2400, 3900, 90061, 8640000].map(spokenSeconds), ["0 s", "45 s", "2 min 5 s", "25 min", "40 min", "1 h 5 min", "1 d 1 h 1 min 1 s", "over 99 days"])
})
