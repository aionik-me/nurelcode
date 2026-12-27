import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { gatewayOutage } from "../src/gateway-outage.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { observeRequest } from "../src/request-timing.js"
import { missionAgents, workLine } from "../src/ui/mission-model.js"
import { replyStream } from "../src/reply-stream.js"

// The inference team's contract P1: while a Nurel Connect gateway holds a tool call's arguments (or
// other output) back, no data byte reaches NurelCode, only ": nurel-tokens" comments counting the
// engine's completion tokens. A rising count is the model writing, which the stall bound must not end;
// comments alone, a count that does not rise, a response that never echoed the opt-in, and anything
// past the finish chunk are not. Real loopback HTTP and real timers; 300 ms stands in for the bound.

const frame = (delta, finish = null) => `data: ${JSON.stringify({ id: "held", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const START = frame({ role: "assistant", content: "" }) + frame({ reasoning_content: "The page needs its full markup." })
  + frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write", arguments: "" } }] })
const ARGUMENTS = frame({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ filePath: "page.html", content: "<p>held</p>" }) } }] })
const FINISH = frame({}, "tool_calls")
const tokens = (n, { segment = 0, index = 0, phase = "tool_args_held", v = 1, unit = "engine_completion_tokens" } = {}) =>
  `: nurel-tokens ${JSON.stringify({ v, unit, segment, index, n, phase })}\n\n`
const ECHO = { "x-nurel-tokens": "v=1" }
const BOUND = 300

// A local SSE server whose one reply writes `parts` in order, `gap` ms apart, then ends.
async function heldServer(t, parts, { headers = ECHO, gap = 120 } = {}) {
  const server = createServer(async (request, response) => {
    request.resume()
    response.writeHead(200, { "content-type": "text/event-stream", ...headers })
    response.write(START)
    for (const part of parts) {
      await delay(gap)
      if (response.destroyed) return
      response.write(part)
    }
    response.end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)).finally(() => server.closeAllConnections()))
  return `http://127.0.0.1:${server.address().port}/v1/chat/completions`
}

// A gateway reply read through its lifetime with the stall bound: { done, text } once it ended on its
// own, or its error's outage words as gatewayOutage reads them.
async function readHeld(url) {
  const life = requestLifetime(undefined, 60000)
  const response = await fetch(url, { method: "POST", body: "{}", signal: life.signal })
  const reader = life.answer(response, { stall: BOUND, gateway: true, name: "qwen36-fold" }).body.getReader()
  const decoder = new TextDecoder()
  const read = { text: "" }
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return { done: true, text: read.text }
      read.text += decoder.decode(chunk.value, { stream: true })
    }
  } catch (error) {
    return { outage: gatewayOutage(error.message) }
  }
}

test("a gateway holding a call's arguments, its engine's count rising past the stall bound, is no stall: the call arrives and the reply ends on its own", { timeout: 10000 }, async (t) => {
  const rising = Array.from({ length: 8 }, (_, at) => tokens(400 * (at + 1)))
  const started = performance.now()
  const read = await readHeld(await heldServer(t, [...rising, ARGUMENTS + FINISH + "data: [DONE]\n\n"]))
  assert.equal(read.outage, undefined, JSON.stringify(read.outage))
  assert.ok(performance.now() - started > 3 * BOUND, "the held arguments took far longer than the bound")
  assert.match(read.text, /"arguments":"\{\\"filePath\\":\\"page.html\\"/, "the call's arguments reached the runtime")
  assert.equal(read.text.match(/^: nurel-tokens /gm)?.length, 8, "every comment goes on to the runtime, which ignores comments")
})

test("comments alone are no output: a count that does not rise, one the response never echoed the opt-in for, or one the contract does not define ends as a stalled answer", { timeout: 20000 }, async (t) => {
  const rising = (options) => Array.from({ length: 8 }, (_, at) => tokens(400 * (at + 1), options))
  const cases = {
    "a count that stays": [Array.from({ length: 8 }, () => tokens(400)), ECHO],
    "no echo of the opt-in": [rising(), {}],
    "another version echoed": [rising(), { "x-nurel-tokens": "v=2" }],
    "another version reported": [rising({ v: 2 }), ECHO],
    "an unknown unit": [rising({ unit: "tokens" }), ECHO],
    "an unknown phase": [rising({ phase: "prefill" }), ECHO],
    "malformed JSON": [Array.from({ length: 8 }, (_, at) => `: nurel-tokens {"v":1,"n":${400 * (at + 1)}\n\n`), ECHO],
  }
  for (const [name, [parts, headers]] of Object.entries(cases)) await t.test(name, async (t) => {
    const read = await readHeld(await heldServer(t, [...parts, ARGUMENTS + FINISH + "data: [DONE]\n\n"], { headers }))
    assert.deepEqual(read.outage, { kind: "broken", code: "output_stall", point: "writing a call to write" })
  })
})

test("a new segment's count rises from its own start, while past the finish chunk no count is output", { timeout: 10000 }, async (t) => {
  // Each segment is a new engine request: its count starts below the last one's and is never summed.
  const segments = [...[1, 2, 3, 4].map((at) => tokens(5000 * at)), ...[1, 2, 3, 4].map((at) => tokens(10 * at, { segment: 1 }))]
  assert.equal((await readHeld(await heldServer(t, [...segments, ARGUMENTS + FINISH + "data: [DONE]\n\n"]))).done, true)
  const after = Array.from({ length: 8 }, (_, at) => tokens(400 * (at + 1)))
  const read = await readHeld(await heldServer(t, [ARGUMENTS + FINISH, ...after, "data: [DONE]\n\n"]))
  assert.equal(read.outage?.code, "output_stall", "comments after the finish chunk keep nothing alive")
})

test("a held call whose name has not come yet stalls as writing a tool call, the words that ask for smaller parts", { timeout: 10000 }, async (t) => {
  const server = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { "content-type": "text/event-stream", ...ECHO })
    response.write(frame({ reasoning_content: "Writing the page." }) + tokens(50, { phase: "tool_args_held" }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)).finally(() => server.closeAllConnections()))
  const read = await readHeld(`http://127.0.0.1:${server.address().port}/v1/chat/completions`)
  assert.deepEqual(read.outage, { kind: "broken", code: "output_stall", point: "writing a tool call" })
})

test("an agent card shows how far its engine got while the gateway holds its output back, and leaves it once output flows", async () => {
  const records = []
  const encoder = new TextEncoder()
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(encoder.encode(text)) } }, { highWaterMark: 0 })
  // The reply as its lifetime holds it, observed as the timing record reads it, a second apart per read.
  const owned = requestLifetime().answer(new Response(body, { headers: { "content-type": "text/event-stream", ...ECHO } }), { gateway: true })
  const clock = { at: 0 }
  const reader = replyStream(owned, { observers: [observeRequest({ sessionID: "ses_main", agent: "nurel", reference: "gw/main" }, 0, { now: () => clock.at += 1000, onTiming: () => {}, onLive: (record) => records.push(record) })] }).body.getReader()
  const send = async (text) => {
    feed.push(text)
    await reader.read()
  }
  const status = { main: { id: "nurel", model: "GLM", destination: "gw", status: "running", enabled: true, kind: "agent" }, specialists: [] }
  const card = (timing) => missionAgents({ status, parts: { nurel: { type: "reasoning" } }, timings: { nurel: timing } })[0]
  await send(START)
  await send(tokens(12340))
  assert.deepEqual(records.at(-1).live.held, { phase: "tool_args_held", n: 12340, tool: "write" })
  assert.equal(card(records.at(-1)).held, "writing write · 12.1K tok")
  assert.deepEqual(workLine(card(records.at(-1))), { text: "writing write · 12.1K tok", tone: "text", meter: "sweep" })
  await send(tokens(12000))
  assert.equal(records.at(-1).live.held.n, 12340, "a count that falls back is no progress")
  await send(tokens(3, { segment: 1, phase: "output_held" }))
  assert.equal(card(records.at(-1)).held, "writing · 3 tok", "a new segment's own count, other output held")
  await send(ARGUMENTS)
  assert.equal(records.at(-1).live.held, undefined, "output that flows again ends what was held")
  assert.equal(card(records.at(-1)).held, undefined)
  assert.equal(card({ ...records.at(-1), live: { at: Date.now(), held: { phase: "tool_args_held", n: 99 } } }).held, "writing a call · 99 tok", "a call not named yet")
  assert.equal(missionAgents({ status: { ...status, main: { ...status.main, status: "idle" } }, timings: { nurel: { live: { at: Date.now(), held: { phase: "output_held", n: 9 } } } } })[0].held,
    undefined, "an agent not generating shows nothing held")
  await send(FINISH)
  await send(tokens(20000))
  assert.equal(records.at(-1).live.held, undefined, "past the finish chunk no count is shown")
})
