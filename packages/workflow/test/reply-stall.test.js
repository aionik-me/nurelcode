import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate, setTimeout as delay } from "node:timers/promises"
import { gatewayOutage } from "../src/gateway-outage.js"
import { generationFetch } from "../src/generation-runtime.js"
import { outageCleared, outageFailed, outageModel, takeOutageNote } from "../src/model-outage.js"
import { connectFetch } from "../src/nurel-leases.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { formatTiming, timingReport } from "../src/timing-log.js"
import { EXTEND_CONTRACT, nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { retriedAfter } from "./fixtures/runtime-retry.js"
import { replyStream } from "../src/reply-stream.js"


const frame = (delta) => `data: ${JSON.stringify({ id: "stall", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
const START = frame({ role: "assistant", content: "" }) + frame({ reasoning_content: "The page needs its full markup." })
  + frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write", arguments: "" } }] })
const ANSWER = frame({ content: "Done." }) + `data: ${JSON.stringify({ id: "stall", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`

// A local SSE server whose one reply the test scripts: script(response) writes it. closed resolves once
// the server sees that reply's connection close.
async function sseServer(t, script) {
  const seen = { closed: undefined }
  const server = createServer((request, response) => {
    seen.closed = once(response, "close").then(() => performance.now())
    request.resume()
    script(response)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)).finally(() => server.closeAllConnections()))
  return { url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, seen }
}

// What reading a body to its end came to: "done", or its error's outage words as gatewayOutage reads them.
async function readOut(body) {
  const reader = body.getReader()
  try {
    for (;;) if ((await reader.read()).done) return { done: true }
  } catch (error) {
    return { error: error.message, outage: gatewayOutage(error.message) }
  }
}

test("an extend reply that streamed a tool call's start and then no byte ends at its no-byte bound, named by its model and the call, and its connection closes", { timeout: 10000 }, async (t) => {
  const stream = { lastAt: 0 }
  const server = await sseServer(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT })
    response.write(START, () => { stream.lastAt = performance.now() })
  })
  const life = requestLifetime(undefined, 60000)
  const response = await fetch(server.url, { method: "POST", body: "{}", signal: life.signal })
  const net = { silenceMs: 300, limits: { budget: 131072, wall: 2400, answer: 32768 }, wallMs: 2460000, tokens: 167936 }
  const ended = await readOut(life.answer(response, { net, gateway: true, name: "qwen36-fold" }).body)
  const waited = performance.now() - stream.lastAt
  assert.deepEqual(ended.outage, { kind: "broken", code: "output_stall", point: "writing a call to write" })
  assert.match(ended.error, /qwen36-fold sent no output for 0 s mid-reply while writing a call to write, so NurelCode stopped it/)
  // The request's 60 s life outlasts the test's own 10 s: half of those bounds the window.
  assert.ok(waited >= 280 && waited < 5000, `ended at its 300 ms no-byte bound past the last byte, not the request's 60 s life: ${Math.round(waited)} ms`)
  const closedAt = await Promise.race([server.seen.closed, delay(1000).then(() => undefined)])
  assert.ok(closedAt !== undefined, "the server sees the stalled reply's connection closed, so it can stop generating")
})

test("a reply slow to send its first byte is no stall: a long prefill keeps the provider's own bound, then streams to its end", { timeout: 10000 }, async (t) => {
  const server = await sseServer(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT })
    // The headers come at once; the first byte only after three no-byte bounds of prefill.
    response.flushHeaders()
    setTimeout(() => response.end(START + ANSWER), 900)
  })
  const life = requestLifetime(undefined, 60000)
  const response = await fetch(server.url, { method: "POST", body: "{}", signal: life.signal })
  const net = { silenceMs: 300, limits: { budget: 131072, wall: 2400, answer: 32768 }, wallMs: 2460000, tokens: 167936 }
  const started = performance.now()
  assert.deepEqual(await readOut(life.answer(response, { net, gateway: true, name: "qwen36-fold" }).body), { done: true })
  assert.ok(performance.now() - started >= 850, "it waited out the whole prefill")
})

test("a tool stall whose model or tool name needs generic error words still advises smaller calls after its one retry", { timeout: 10000 }, async (t) => {
  for (const [name, tool] of [["model-500", "write"], ["qwen36-fold", "server_error"]]) await t.test(`${name}/${tool}`, async (t) => {
    const server = await sseServer(t, (response) => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool, arguments: "" } }] }))
    })
    const session = `ses_generic_stall_${tool}`
    t.after(() => outageCleared(session))
    const model = { reference: `fixture/${tool}`, name }
    for (const attempt of [1, 2]) {
      const life = requestLifetime(undefined, 60000)
      t.after(() => life.end())
      const response = await fetch(server.url, { method: "POST", body: "{}", signal: life.signal })
      const ended = await readOut(life.answer(response, { gateway: true, name,
        net: { silenceMs: 150, limits: { budget: 131072, wall: 2400, answer: 32768 }, wallMs: 2460000, tokens: 167936 } }).body)
      assert.deepEqual(ended.outage, { kind: "broken", code: "output_stall", point: "writing a tool call" })
      assert.equal(retriedAfter(new Error(ended.error)), false, "the native runtime cannot replay the generic error")
      assert.notEqual(await Promise.race([server.seen.closed, delay(1000).then(() => undefined)]), undefined, "the stalled HTTP reply closes")
      assert.equal(outageFailed(session, model, ended.outage).repeated, attempt === 2)
      if (attempt === 1) assert.equal(takeOutageNote(session), undefined, "the first failure keeps its single unmodified retry")
    }
    const advice = takeOutageNote(session)
    assert.match(advice, /writing a tool call/)
    assert.match(advice, /content in smaller parts/)
    assert.doesNotMatch(advice, /Think briefly/)
    assert.equal(takeOutageNote(session), undefined, "the recovery advice is consumed once")
  })
})

test("a reply that stalls twice at the same call is tried once as it was, then its next request carries the advice to write in smaller parts", { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-stall-twice-"))
  const gateway = await nurelGateway()
  const streams = []
  t.after(async () => {
    outageCleared("ses_stall_twice")
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  // The bound is also the wait for a reply's first byte: at 400 ms, and once at 2.5 s in a full run on a
  // loaded machine, a try had no answer yet and ended as unanswered instead of stalled. Each stall waits
  // the bound out, so the test takes twice it.
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_STALL_KEY", timeoutMs: 10000, models: { main: { id: "@main", context: 524288, tools: true } } }
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: provider } }))
  const connect = connectFetch(fetch, { registry, provider: "gw", env: { NUREL_STALL_KEY: gateway.key }, whole: 60000 })
  t.after(() => connect.release())
  // The production stack: the generation runtime's fetch over the gateway's, its guards heard as the
  // timing log keeps them.
  const guards = []
  const send = generationFetch(connect, { "gw/main": { context: 524288 } }, { onTiming: () => {}, onGuard: (entry) => guards.push({ kind: "guard", at: Date.now(), ms: 0, ...entry }) })
  const stall = (_entry, response) => {
    streams.push(once(response, "close"))
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen36-fold" })
    response.write(START)
  }
  gateway.reply(stall)
  gateway.reply(stall)
  const body = JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "Write the landing page." }] })
  const request = () => send(`${gateway.url}/v1/chat/completions`, { method: "POST", body,
    headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-generation": "gw/main", "x-nurel-agent": "nurel", "x-session-affinity": "ses_stall_twice" } })
  const model = outageModel("gw/main", provider)
  // Each failed try goes to model outage as the reply's stored error reaches it (src/cut-off-plugin.js).
  const first = await readOut((await request()).body)
  assert.equal(first.outage.point, "writing a call to write")
  assert.equal(outageFailed("ses_stall_twice", model, first.outage).repeated, false, "a first stall is tried once more as it was")
  const second = await readOut((await request()).body)
  assert.equal(second.outage?.point, "writing a call to write", `the second try stalled too: ${JSON.stringify(second)}`)
  assert.equal(outageFailed("ses_stall_twice", model, second.outage).repeated, true, "the same point again")
  assert.deepEqual(await readOut((await request()).body), { done: true })
  await Promise.all(streams)
  const chats = gateway.chats()
  assert.equal(chats.length, 3)
  assert.deepEqual(chats[1].body.messages, chats[0].body.messages, "the one retry went as it was")
  assert.notDeepEqual(chats[2].body.messages, chats[0].body.messages, "no third try went as it was")
  assert.match(JSON.stringify(chats[2].body.messages.at(-1)), /stopped sending output mid-reply twice in a row while writing a call to write.*smaller parts/)
  // nurelcode timing counts both stalls for the model.
  await delay(50)
  assert.deepEqual(guards.map((entry) => `${entry.guard}:${entry.outcome}`), ["stall:stopped", "stall:stopped"])
  assert.match(formatTiming(timingReport([{ kind: "model", at: Date.now(), agent: "nurel", reference: "gw/main", ms: 1 }, ...guards.map((entry) => ({ ...entry, agent: "nurel" }))])),
    /gw\/main.*: 2 stopped after sending no output mid-reply for the stall bound \(the turn went on\)/)
})

test("a tool call's one long event, split over many slow reads, is output still arriving: it streams to its end and is no stall; comments alone are", { timeout: 15000 }, async (t) => {
  // A slow link (ZeroTier) and a gateway that sends a big write's arguments as one event: its data line
  // comes in pieces, each sooner than the bound, the whole far later than it.
  const big = frame({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ filePath: "page.html", content: "<p>x</p>".repeat(20000) }) } }] })
  const pieces = Array.from({ length: 12 }, (_, at) => big.slice(Math.floor(at * big.length / 12), Math.floor((at + 1) * big.length / 12)))
  const net = { silenceMs: 300, limits: { budget: 131072, wall: 2400, answer: 32768 }, wallMs: 2460000, tokens: 167936 }
  const slow = await sseServer(t, async (response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT })
    response.write(START)
    for (const piece of pieces) {
      await delay(150)
      response.write(piece)
    }
    response.end(ANSWER)
  })
  const life = requestLifetime(undefined, 60000)
  const started = performance.now()
  const done = await readOut(life.answer(await fetch(slow.url, { method: "POST", body: "{}", signal: life.signal }), { net, gateway: true, name: "qwen36-fold" }).body)
  assert.deepEqual(done, { done: true }, "the whole call arrived and the reply ended on its own")
  assert.ok(performance.now() - started > 1500, "it took far longer than the bound, in pieces each within it")
  // A gateway that sends only keepalive comments after the call began has stopped writing it.
  const idle = await sseServer(t, async (response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT })
    response.write(START)
    for (let at = 0; at < 12 && !response.destroyed; at++) {
      await delay(150)
      response.write(": keepalive\n\n")
    }
  })
  const quiet = requestLifetime(undefined, 60000)
  const ended = await readOut(quiet.answer(await fetch(idle.url, { method: "POST", body: "{}", signal: quiet.signal }), { net, gateway: true, name: "qwen36-fold" }).body)
  assert.equal(ended.outage?.code, "output_stall", "comments move no output on")
})

test("empty events split over reads move no output on: a reply that sends only those after its output stalls", { timeout: 10000 }, async (t) => {
  const empty = frame({ content: "" })
  const server = await sseServer(t, async (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(START)
    for (let at = 0; at < 24 && !response.destroyed; at++) {
      await delay(40)
      response.write(at % 2 ? empty.slice(empty.indexOf('"content":"') + 11) : empty.slice(0, empty.indexOf('"content":"') + 11))
    }
    if (!response.destroyed) response.end("data: [DONE]\n\n")
  })
  const life = requestLifetime(undefined, 60000)
  const ended = await readOut(life.answer(await fetch(server.url, { method: "POST", body: "{}", signal: life.signal }), { stall: 250, gateway: true, name: "qwen36" }).body)
  assert.equal(ended.outage?.code, "output_stall")
})

test("a valued tool event keeps arriving while UTF-8 is split across slow one-byte reads", { timeout: 15000 }, async (t) => {
  // A completed character is not the unit of transport progress: these bytes each arrive before
  // the stall bound, but the decoder needs four reads to finish the character after the initial x.
  const big = frame({ tool_calls: [{ index: 0, function: { arguments: "x𝄞" } }] })
  const bytes = Buffer.from(big)
  const at = bytes.indexOf(Buffer.from("𝄞"))
  const pieces = [bytes.subarray(0, at), ...Array.from({ length: 4 }, (_, index) => bytes.subarray(at + index, at + index + 1)), bytes.subarray(at + 4)]
  // The stall bound is 25 ms on an injected clock: once the last bytes are read (their reads settle
  // before an immediate), 12 ms pass before each next byte, so the character takes 48. The test waits
  // longer than the bound after the clock moves, so the bound's timer looks at the clock before each
  // next byte, however late a loaded machine runs either timer.
  for (const gateway of [false, true]) await t.test(gateway ? "gateway" : "direct", async (t) => {
    const clock = { at: 0 }
    const feed = {}
    const body = new ReadableStream({ start(controller) { feed.controller = controller } }, { highWaterMark: 0 })
    const life = requestLifetime(undefined, 60000, { now: () => clock.at })
    t.after(() => life.end())
    const text = life.answer(new Response(body, { headers: { "content-type": "text/event-stream" } }), { stall: 25, gateway }).text()
    feed.controller.enqueue(Buffer.from(START))
    for (const piece of pieces) {
      await setImmediate()
      clock.at += 12
      await delay(40)
      feed.controller.enqueue(piece)
    }
    feed.controller.enqueue(Buffer.from("data: [DONE]\n\n"))
    feed.controller.close()
    assert.equal(await text, `${START}${big}data: [DONE]\n\n`)
  })
})

test("an extend reply's usage counter reads on through a long event's pieces, so the reply is not left waiting", { timeout: 10000 }, async () => {
  const { conversationCounts } = await import("../src/thinking-continuity.js")
  const big = frame({ tool_calls: [{ index: 0, function: { arguments: "y".repeat(200000) } }] })
  const pieces = [START, ...Array.from({ length: 6 }, (_, at) => big.slice(Math.floor(at * big.length / 6), Math.floor((at + 1) * big.length / 6))), "data: [DONE]\n\n"]
  const encoder = new TextEncoder()
  const body = new ReadableStream({ async pull(controller) {
    if (!pieces.length) return controller.close()
    await delay(20)
    controller.enqueue(encoder.encode(pieces.shift()))
  } })
  const response = new Response(body, { headers: { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT } })
  const read = await readOut(replyStream(response, { observers: [conversationCounts({ keepsReasoning: true })] }).body)
  assert.deepEqual(read, { done: true })
})

test("a big tool call's one event, however the network splits it, reaches the runtime whole through the production chain, plain and extend", { timeout: 600000 }, async (t) => {
  // The inference team's acceptance (R1, 2026-10-29): connectFetch → generationFetch → paced body →
  // reply lifetime, with the reads a slow link gives a 20-60 KB arguments event. The transport below
  // stands in for the network: it hands the gateway's bytes over in the reads each case names.
  // The 1-byte cases are tens of thousands of reads through the whole chain, seconds of processor
  // time that a machine giving this process a sliver of a core stretches past a minute: the test's
  // and the request's whole bounds only stop a hang here, and are far past any run that ends.
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-split-chain-"))
  const gateway = await nurelGateway()
  t.after(async () => {
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  const content = Array.from({ length: 900 }, (_, line) => `<p data-line="${line}">"quoted" & split</p>`).join("\n")
  const args = JSON.stringify({ filePath: "page.html", content })
  const big = frame({ tool_calls: [{ index: 0, function: { arguments: args } }] })
  assert.ok(big.length > 30000 && big.length < 61440, `a 20-60 KB event: ${big.length}`)
  const head = Buffer.byteLength(START)
  const size = Buffer.byteLength(big)
  const cases = {
    "27,000 bytes then the rest": [[head, 0], [head + 27000, 0]],
    "3 pieces more than 100 ms apart": [[head, 0], [head + Math.floor(size / 3), 120], [head + Math.floor(2 * size / 3), 120], [head + size, 120]],
    "1-byte reads": [[head, 0], ...Array.from({ length: size }, (_, at) => [head + at + 1, 0])],
  }
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_SPLIT_KEY", timeoutMs: 400, models: { main: { id: "@main", context: 524288, tools: true } } }
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: provider } }))
  for (const mode of ["plain", "extend"]) for (const [name, cuts] of Object.entries(cases)) await t.test(`${mode}: ${name}`, { timeout: 300000 }, async (t) => {
    const network = async (url, init) => {
      const response = await fetch(url, init)
      if (!response.headers.get("content-type")?.includes("text/event-stream")) return response
      const whole = new Uint8Array(await response.arrayBuffer())
      const reads = [...cuts, [whole.length, 0]].map(([end, wait], at, all) => ({ bytes: whole.subarray(at ? all[at - 1][0] : 0, end), wait }))
      // Taken by position: shifting the 1-byte case's tens of thousands of reads off the front moves
      // the rest each time, which made the case quadratic in the event's size.
      const taken = { count: 0 }
      return new Response(new ReadableStream({ async pull(controller) {
        const next = reads[taken.count++]
        if (!next) return controller.close()
        if (next.wait) await delay(next.wait)
        controller.enqueue(next.bytes)
      } }, { highWaterMark: 0 }), response)
    }
    const connect = connectFetch(network, { registry, provider: "gw", env: { NUREL_SPLIT_KEY: gateway.key }, whole: 600000 })
    t.after(() => connect.release())
    const send = generationFetch(connect, { "gw/main": { context: 524288 } }, { onTiming: () => {}, onGuard: () => {} })
    gateway.reply((_entry, response) => {
      response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen36-fold",
        ...mode === "extend" ? { "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT } : {} })
      response.end(START + big + `data: ${JSON.stringify({ id: "stall", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`)
    })
    const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST",
      body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "Write the landing page." }] }),
      headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-generation": "gw/main", "x-nurel-agent": "nurel", "x-session-affinity": `ses_split_${mode}` } })
    const text = await response.text()
    const events = text.split(/\r?\n/).filter((line) => line.startsWith("data:") && !line.includes("[DONE]")).map((line) => JSON.parse(line.slice(5)))
    const calls = events.flatMap((event) => event.choices?.flatMap((choice) => choice.delta?.tool_calls ?? []) ?? [])
    assert.equal(calls[0]?.function?.name, "write")
    assert.equal(calls.map((call) => call.function?.arguments ?? "").join(""), args, "the call's arguments arrived whole")
    assert.ok(events.some((event) => event.choices?.[0]?.finish_reason === "tool_calls"), "and the reply finished as a tool call")
    assert.match(text, /data: \[DONE\]/)
  })
})

// OpenRouter streams a model's encrypted reasoning as reasoning_details blocks of type
// reasoning.encrypted, their content under "data": model output, though no text or reasoning field
// carries it. A hosted reply that wrote text and then reasoned so past its stall bound was ended as
// stalled. The stall bound here is 1 ms on an injected clock; the test's own later timer fires only
// after the bound's, so each step is judged once the bound's timer had its turn.
test("a hosted reply's encrypted reasoning details are output: reasoning so past its stall bound is no stall", async () => {
  const clock = { at: 0 }
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.controller = controller } }, { highWaterMark: 0 })
  const reader = requestLifetime(undefined, 60000, { now: () => clock.at }).answer(new Response(body, { headers: { "content-type": "text/event-stream" } }), { stall: 1 }).body.getReader()
  const push = (text) => {
    feed.controller.enqueue(new TextEncoder().encode(text))
    return reader.read()
  }
  await push(frame({ content: "Let me think about that." }))
  for (let step = 1; step <= 5; step++) {
    clock.at = step * 100
    await push(frame({ reasoning_details: [{ type: "reasoning.encrypted", id: "rs_1", format: "openai-responses-v1", index: 0, data: "gAAAAABo".repeat(step) }] }))
    await delay(5)
  }
  assert.equal((await push(frame({ content: " Done." }))).done, false, "still streaming")
  await reader.cancel()
})
