import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import http from "node:http"
import { once } from "node:events"
import { promisify } from "node:util"
import { eventsOf, replyStream, sseEvents } from "../src/reply-stream.js"
import { connectFetch } from "../src/nurel-leases.js"
import { generationFetch } from "../src/generation-runtime.js"
import { conversationCounts } from "../src/thinking-continuity.js"
import { toolMarkup } from "../src/tool-markup.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const EVENTS = 40
const encoded = (text) => new TextEncoder().encode(text)
const immediate = () => new Promise((resolve) => setImmediate(resolve))
const timeouts = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length

function streamOf(chunks, options = {}) {
  const state = { pulls: 0, reason: undefined, controller: undefined }
  const response = new Response(new ReadableStream({
    start(controller) { state.controller = controller },
    pull(controller) {
      state.pulls += 1
      const chunk = chunks.shift()
      if (chunk !== undefined) return controller.enqueue(encoded(chunk))
      controller.close()
    },
    cancel(reason) { state.reason = reason; if (options.cancelError) throw options.cancelError },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  return { state, response }
}

test("a body with nothing to observe or pace, or none at all, is returned as it is", async () => {
  const stream = new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })
  assert.equal(replyStream(stream, { pace: 0 }), stream, "Node's fetch queues each chunk, so it reads without pacing")
  assert.equal(replyStream(stream, { observers: [() => undefined] }), stream, "an observer that stays out attaches nothing")
  assert.equal(await stream.clone().text(), "data: {}\n\n")
  assert.equal(await stream.text(), "data: {}\n\n")
  const json = new Response("{}", { headers: { "content-type": "application/json" } })
  assert.equal(replyStream(json, { pace: 250 }), json)
  assert.deepEqual(await json.clone().json(), {})
  assert.deepEqual(await json.json(), {})
  const empty = new Response(null, { status: 204, headers: { "content-type": "text/event-stream" } })
  assert.equal(replyStream(empty, { pace: 250 }), empty)
})

test("pacing respects demand, leaves the first read immediate, and cancels its wait and original body", async (t) => {
  const source = streamOf(["data: first\n\n", "data: second\n\n"])
  const reader = replyStream(source.response, { pace: 250 }).body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  const before = timeouts()
  await immediate()
  assert.equal(source.state.pulls, 0, "wrapping and getting a reader do not consume a chunk")
  const first = reader.read()
  assert.equal((await Promise.race([first, immediate().then(() => null)]))?.done, false, "the first read needs no pacing timer")
  await immediate()
  assert.equal(source.state.pulls, 1, "no read-ahead while the consumer is idle")
  const next = reader.read()
  await immediate()
  assert.equal(source.state.pulls, 1, "the second read waits before touching the upstream")
  assert.equal(timeouts(), before + 1)
  const reason = new Error("owned consumer cancellation")
  await reader.cancel(reason)
  assert.equal((await next).done, true)
  assert.equal(source.state.reason, reason)
  assert.equal(timeouts(), before, "cancelling releases the outstanding pacing timer")
  assert.equal(source.response.body.locked, false, "the wrapper releases its owned reader")
})

test("an upstream abort during a pacing wait fails immediately with the same error", async (t) => {
  const source = streamOf(["data: first\n\n"])
  const reader = replyStream(source.response, { pace: 250 }).body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  await reader.read()
  const next = reader.read().then((value) => ({ value }), (error) => ({ error }))
  await immediate()
  const reason = new DOMException("owned upstream abort", "AbortError")
  source.state.controller.error(reason)
  const outcome = await Promise.race([next, immediate().then(() => ({}))])
  assert.equal(outcome.error, reason, "abort must not wait out the pace or substitute its error")
  assert.equal(source.response.body.locked, false)
})

for (const [name, chunks] of [
  ["split marker", ["data: [DO", "NE]\r\n\r\n"]],
  ["trailing comment in the same chunk", ["data:[DONE]\r\n\r\n: heartbeat\r\n\r\n"]],
  ["trailing comment in a later chunk", ["data: [DONE]\n\n", ": heartbeat\n\n"]],
]) test(`every read after a terminal event with a ${name} is immediate`, async (t) => {
  const expected = chunks.join("")
  const source = streamOf([...chunks])
  const reader = replyStream(source.response, { pace: 250 }).body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  const received = [new TextDecoder().decode((await reader.read()).value)]
  assert.match(received[0], /\[DONE\]/, "a read that completes no event reads on")
  for (;;) {
    const next = await Promise.race([reader.read(), immediate().then(() => null)])
    assert.ok(next, "no pacing delay after the terminal event")
    if (next.done) break
    received.push(new TextDecoder().decode(next.value))
  }
  assert.equal(received.join(""), expected, "terminal tracking never consumes or changes bytes")
  assert.equal(source.response.body.locked, false)
})

test("metadata that merely contains the terminal marker does not disable pacing", async (t) => {
  const source = streamOf(["metadata: [DONE]\n\n", "data: more\n\n"])
  const reader = replyStream(source.response, { pace: 250 }).body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  await reader.read()
  const next = reader.read()
  await immediate()
  assert.equal(source.state.pulls, 1, "only a data field at the start of a line can be terminal")
  await reader.cancel()
  await next
})

test("a known upstream close ends immediately without needing a terminal marker", async (t) => {
  const source = streamOf(["data: final\n\n"])
  const reader = replyStream(source.response, { pace: 250 }).body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  await reader.read()
  source.state.controller.close()
  await immediate()
  const ended = reader.read()
  assert.equal((await Promise.race([ended, immediate().then(() => null)]))?.done, true)
  assert.equal(source.response.body.locked, false)
})

test("a failed upstream read preserves its error and releases the reader", async () => {
  const source = streamOf([])
  const reason = new Error("owned read failure")
  source.state.controller.error(reason)
  const reader = replyStream(source.response, { pace: 100 }).body.getReader()
  await assert.rejects(reader.read(), (error) => error === reason)
  assert.equal(source.response.body.locked, false)
})

test("a failed upstream cancellation preserves its error and releases the reader", async () => {
  const reason = new Error("owned cancel failure")
  const source = streamOf([], { cancelError: reason })
  const reader = replyStream(source.response, { pace: 100 }).body.getReader()
  await assert.rejects(reader.cancel("stop"), (error) => error === reason)
  assert.equal(source.state.reason, "stop")
  assert.equal(source.response.body.locked, false)
})

test("cancellation while an upstream read is pending settles that read and preserves the reason", async () => {
  const state = { reason: undefined, pulls: 0 }
  const response = new Response(new ReadableStream({
    pull() { state.pulls += 1 },
    cancel(reason) { state.reason = reason },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  const reader = replyStream(response, { pace: 100 }).body.getReader()
  const pending = reader.read()
  await immediate()
  assert.equal(state.pulls, 1)
  const reason = new Error("owned pending-read cancellation")
  await reader.cancel(reason)
  assert.equal((await pending).done, true)
  assert.equal(state.reason, reason)
  assert.equal(response.body.locked, false)
})

test("an abort while an upstream read is pending keeps the original error when releasing the lock", async () => {
  const state = { controller: undefined }
  const response = new Response(new ReadableStream({ start(controller) { state.controller = controller } }, { highWaterMark: 0 }),
    { headers: { "content-type": "text/event-stream" } })
  const reader = replyStream(response, { pace: 100 }).body.getReader()
  const pending = reader.read()
  const rejected = assert.rejects(pending, (error) => error === reason)
  const reason = new DOMException("owned pending-read abort", "AbortError")
  await immediate()
  state.controller.error(reason)
  await rejected
  assert.equal(response.body.locked, false)
})

test("one read, one decode: a read that completes no event reads on, and every byte comes out as it came", async () => {
  const wire = "\ufeff: hello\r\rdata: {\"a\":\"café\"}\r\n\r\n\n\ndata: line one\ndata: line two\n\ndata: [DONE]\n\ndata: cut"
  const bytes = encoded(wire)
  for (const width of [1, 3, 4096]) {
    const seen = []
    const source = new Response(new ReadableStream({ start(controller) {
      for (let at = 0; at < bytes.length; at += width) controller.enqueue(bytes.slice(at, at + width))
      controller.close()
    } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream", "content-length": String(bytes.length) } })
    const read = replyStream(source, { observers: [() => ({ read: (events) => { seen.push(...events.map((event) => [event.lines, event.data, event.partial])) } })] })
    assert.equal(read.headers.has("content-length"), false)
    assert.deepEqual(new Uint8Array(await read.arrayBuffer()), bytes, `reads of ${width} bytes`)
    assert.deepEqual(seen, [[[": hello"], "", false], [['data: {"a":"café"}'], '{"a":"café"}', false], [["data: line one", "data: line two"], "line one\nline two", false],
      [["data: [DONE]"], "[DONE]", false], [["data: cut"], "cut", true]])
  }
  assert.deepEqual(sseEvents('data: {"n":1}\n\n: c\n\n').map((event) => [event.raw, event.json]), [['data: {"n":1}\n\n', { n: 1 }], [": c\n\n", undefined]])
})

test("an event a provider never ends fails the reply past 8 MiB instead of growing without limit, and its observers hear it", async () => {
  const megabyte = "x".repeat(1024 * 1024)
  const { state, response } = streamOf(["data: ", ...Array(9).fill(megabyte)])
  const closed = []
  const read = replyStream(response, { observers: [() => ({ read: () => {}, close: (outcome) => { closed.push(outcome.error?.message) } })] })
  await assert.rejects(read.text(), /over 8 MiB of one event/)
  assert.ok(state.pulls <= 10, `read ${state.pulls} times`)
  assert.match(closed[0], /over 8 MiB of one event/)
})

test("observers run in order: each sees what the ones before passed on, and a throw fails the stream with its error, which the ones after it may give another for", async () => {
  const heard = []
  const source = streamOf(["data: one\n\n", "data: two\n\n"])
  const abort = new AbortController()
  const read = replyStream(source.response, { abort, observers: [
    () => ({ read: (events) => { heard.push(["first", ...events.map((event) => event.data)]) }, close: (outcome) => { heard.push(["first close", outcome.error.message, outcome.later]) } }),
    () => ({ read: (events) => events.flatMap((event) => event.data === "two" ? (() => { throw new Error("second stopped it") })() : sseEvents(`data: ${event.data}!\n\n`)) }),
    () => ({ read: (events) => { heard.push(["third", ...events.map((event) => event.data)]) }, error: (error) => new Error(`third saw: ${error.message}`) }),
  ] })
  const reader = read.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: one!\n\n")
  await assert.rejects(reader.read(), /^Error: third saw: second stopped it$/)
  assert.deepEqual(heard, [["first", "one"], ["third", "one!"], ["first", "two"], ["first close", "second stopped it", true]])
  assert.equal(source.state.reason.message, "second stopped it", "the upstream is cancelled with the error that failed the stream")
  assert.equal(abort.signal.reason.message, "second stopped it", "the request is aborted at once, before any observer gives another error")
})

test("an observer reads on from another source, and the observers after it start afresh where it begins", async () => {
  const restarts = []
  const first = streamOf(["data: first\n\n", "data: switch\n\n", "data: never\n\n"])
  const second = streamOf(["data: second\n\n"])
  const read = replyStream(first.response, { observers: [
    (ctx) => ({ async read(events) {
      if (!events.some((event) => event.data === "switch")) return
      await ctx.replace(async () => second.response)
      return [...events, ...sseEvents(": mark\n\n")]
    } }),
    (ctx) => ({ restart: () => { restarts.push(ctx.response === second.response); return sseEvents(": fresh\n\n") } }),
  ] })
  assert.equal(await read.text(), "data: first\n\ndata: switch\n\n: mark\n\n: fresh\n\ndata: second\n\n")
  assert.deepEqual(restarts, [true])
  assert.equal(first.state.pulls, 2, "the first source is not read past the switch")
})

// A body whose reads never settle unless it is given chunks: push(text), close(), fail(error), and how
// often it was pulled and cancelled. cancel: what its cancel returns.
function stuck(cancel) {
  const state = { pulls: 0, cancels: [], push: undefined }
  const body = new ReadableStream({
    start(controller) {
      state.push = (text) => controller.enqueue(encoded(text))
      state.close = () => controller.close()
      state.fail = (error) => controller.error(error)
    },
    pull() { state.pulls += 1 },
    cancel(reason) { state.cancels.push(reason); return cancel?.() },
  }, { highWaterMark: 0 })
  return { state, response: new Response(body, { headers: { "content-type": "text/event-stream" } }) }
}

test("one pending read outlives every wait that wins over it, and the loop never spins while it is pending", async () => {
  const source = stuck()
  const waits = { calls: 0 }
  const reader = replyStream(source.response, { observers: [() => ({ wait: async (signal) => {
    waits.calls += 1
    await new Promise((resolve) => setTimeout(resolve, 5))
    return signal.aborted ? undefined : () => sseEvents(": keepalive\n\n")
  } })] }).body.getReader()
  for (let turn = 0; turn < 3; turn++) assert.equal(new TextDecoder().decode((await reader.read()).value), ": keepalive\n\n")
  source.state.push("data: real\n\n")
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: real\n\n")
  assert.equal(source.state.pulls, 1, "one upstream read served every keepalive and then the chunk")
  assert.ok(waits.calls <= 5, `a wait per pull, never a loop: ${waits.calls}`)
  await reader.cancel()
})

test("a wait that brings nothing, or no events, waits again only once another read is pending", async () => {
  const source = stuck()
  const waits = { calls: 0, empty: 0 }
  const reader = replyStream(source.response, { observers: [() => ({ wait: () => { waits.calls += 1 } }),
    () => ({ wait: async () => () => { waits.empty += 1; return [] } })] }).body.getReader()
  const read = reader.read()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual([waits.calls, waits.empty], [1, 1], "neither rearmed while the same read was pending")
  source.state.push("data: one\n\n")
  assert.equal(new TextDecoder().decode((await read).value), "data: one\n\n")
  const next = reader.read()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(waits.calls, 2, "the next read has its own wait")
  await reader.cancel()
  await next
})

test("only the wait that wins acts: another settling in the same turn is given up without running", async () => {
  const source = stuck()
  const ran = []
  const reader = replyStream(source.response, { observers: [
    () => ({ wait: async () => () => { ran.push("first"); return sseEvents(": first\n\n") } }),
    () => ({ wait: async () => () => { ran.push("second"); return sseEvents(": second\n\n") } }),
  ] }).body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), ": first\n\n")
  assert.deepEqual(ran, ["first"])
  await reader.cancel()
})

test("a wait that throws, at once or later, fails the stream as a read hook's throw does, and every losing wait is given up", async () => {
  for (const wait of [async () => { throw new Error("wait broke") }, () => { throw new Error("wait broke") }]) {
    const source = stuck()
    const heard = []
    const loser = {}
    const abort = new AbortController()
    const read = replyStream(source.response, { abort, observers: [
      () => ({ close: (outcome) => { heard.push(`before: ${outcome.error.message}`) } }),
      () => ({ wait }),
      () => ({ wait: (signal) => { loser.signal = signal; return new Promise(() => {}) }, error: (error) => { heard.push(`after: ${error.message}`) } }),
    ] })
    await assert.rejects(read.body.getReader().read(), /^Error: wait broke$/)
    assert.deepEqual(heard, ["before: wait broke", "after: wait broke"])
    assert.equal(loser.signal.aborted, true, "the losing wait was given up")
    assert.equal(source.state.cancels[0].message, "wait broke", "the upstream is cancelled")
    assert.equal(abort.signal.aborted, true)
  }
})

test("a stop never waits for an upstream whose cancel never settles: the request is aborted and the error delivered at once, and no timer stays", async () => {
  const before = timeouts()
  const cancelled = stuck(() => new Promise(() => {}))
  const abort = new AbortController()
  const reader = replyStream(cancelled.response, { abort, observers: [() => ({})] }).body.getReader()
  const pending = reader.read()
  const cancelling = reader.cancel(new Error("user stopped"))
  assert.equal(abort.signal.reason?.message, "user stopped", "aborted before anything is waited for")
  assert.equal((await pending).done, true)
  await cancelling
  assert.equal(cancelled.state.cancels[0].message, "user stopped")
  assert.equal(timeouts(), before, "nothing is left waiting on the upstream")
  const failing = stuck(() => new Promise(() => {}))
  const failed = new AbortController()
  const read = replyStream(failing.response, { abort: failed, observers: [() => ({ read: () => { throw new Error("guard stopped it") } })] }).body.getReader()
  failing.state.push("data: x\n\n")
  await assert.rejects(read.read(), /^Error: guard stopped it$/)
  assert.equal(failed.signal.reason?.message, "guard stopped it")
})

test("a close hook that throws neither stops the other hooks nor the upstream's cleanup", async () => {
  const source = stuck()
  const heard = []
  const reader = replyStream(source.response, { observers: [
    () => ({ close: () => { throw new Error("hook broke") } }),
    () => ({ close: (outcome) => { heard.push(outcome.reason) } }),
  ] }).body.getReader()
  await reader.cancel("stop")
  assert.deepEqual(heard, ["stop"])
  assert.deepEqual(source.state.cancels, ["stop"])
  assert.equal(source.response.body.locked, false)
})

test("a reply is decoded once however many readers it passes: a reader further on takes the events of each chunk as they are", async () => {
  const wire = `: hello\r\n\r\ndata: {"choices":[{"delta":{"content":"one"}}]}\n\ndata: [DONE]\n\n`
  const network = []
  const generation = []
  const source = streamOf([wire.slice(0, 20), wire.slice(20)])
  const first = replyStream(source.response, { observers: [() => ({ read: (events) => { network.push(...events) } })] })
  // A wrapper between the two readers that hands the same body on, as promptRetry does.
  const handed = new Response(first.body, { headers: first.headers })
  const text = await replyStream(handed, { observers: [() => ({ read: (events) => { generation.push(...events) } })] }).text()
  assert.equal(text, wire)
  assert.equal(generation.length, 3)
  assert.ok(generation.every((event, index) => event === network[index]), "the same event objects: one decode, one JSON parse")
  assert.equal(generation[1].json, network[1].json)
})

test("through connectFetch and generationFetch a normal reply passes one decoder: the generation reader takes the network reader's events as they are", async () => {
  const wire = [`data: {"id":"c","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n`,
    `data: {"id":"c","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`]
  const expected = wire.join("")
  const network = async () => new Response(new ReadableStream({ pull(controller) {
    const next = wire.shift()
    if (next === undefined) return controller.close()
    controller.enqueue(encoded(next))
  } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  const connect = connectFetch(network, { provider: "plain" })
  // What the network reader passed on, seen through a tee, which hands both branches the same chunks.
  const passed = []
  const send = generationFetch(async (url, init) => {
    const answer = await connect(url, init)
    const [read, copy] = answer.body.tee()
    void (async () => { for await (const chunk of copy) passed.push(chunk) })()
    return new Response(read, answer)
  }, { "plain/m": {} }, { onTiming: () => {} })
  const response = await send("http://fixture.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "plain/m", "x-nurel-agent": "nurel" },
    body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "Hi" }] }) })
  const shown = []
  for await (const chunk of response.body) shown.push(chunk)
  assert.equal(shown.map((chunk) => new TextDecoder().decode(chunk)).join(""), expected)
  const decodedByNetwork = passed.flatMap((chunk) => eventsOf(chunk) ?? [])
  const reachedRuntime = shown.flatMap((chunk) => eventsOf(chunk) ?? [])
  assert.equal(reachedRuntime.length, 3)
  assert.ok(reachedRuntime.every((event) => decodedByNetwork.includes(event)), "every event the runtime got is the one the network reader decoded")
})

test("a replaced attempt's read, end or failure that comes with the replacement is dropped, and the new attempt is read on its own", async (t) => {
  for (const [name, late] of [["data", (state) => state.push("data: late\n\n")], ["end", (state) => state.close()], ["failure", (state) => state.fail(new Error("old broke"))]]) await t.test(name, async () => {
    const old = stuck()
    const next = streamOf(["data: new\n\n"])
    const restarted = []
    const fired = { done: false }
    const read = replyStream(old.response, { observers: [
      (ctx) => ({ wait: async () => fired.done ? undefined : () => {
        fired.done = true
        late(old.state)
        return ctx.replace(async () => next.response).then(() => sseEvents(": mark\n\n", true))
      } }),
      (ctx) => ({ restart: () => { restarted.push(ctx.response === next.response) } }),
    ] })
    assert.equal(await read.text(), ": mark\n\ndata: new\n\n")
    assert.deepEqual(restarted, [true])
  })
})

test("each attempt is counted by its own mode: a plain one then an extend one, and an extend one then a plain one", async () => {
  const usage = { prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 40 }, nurel_thinking: { mode: "extend", folds: 1, reasoning_tokens: { generated: 40 } } }
  const reply = (mode) => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream", "x-nurel-thinking": mode } })
  for (const [first, second] of [["guard", "extend"], ["extend", "guard"]]) {
    const asked = { done: false }
    const read = replyStream(reply(first), { observers: [
      (ctx) => ({ async read(events) {
        if (asked.done || !events.some((event) => event.done)) return
        asked.done = true
        await ctx.replace(async () => reply(second))
        return events.filter((event) => !event.done)
      } }),
      conversationCounts({ keepsReasoning: false, retried: true }),
    ] })
    const shown = (await read.text()).split("\n\n").filter((block) => block.startsWith("data: {")).map((block) => JSON.parse(block.slice(6)).usage.completion_tokens)
    assert.deepEqual(shown, first === "extend" ? [10, 50] : [50, 10], `${first} then ${second}`)
  }
})

test("delayed one-byte reads, comment-only reads and a [DONE] the body ends on without a blank line go on whole and once, every pull bringing something", async () => {
  const wire = `: ping\n\n: ping\n\ndata: {"choices":[{"delta":{"content":"é𝄞"}}]}\r\n\r\ndata: [DONE]`
  const pieces = Array.from(encoded(wire), (byte) => Uint8Array.of(byte))
  const source = new Response(new ReadableStream({ async pull(controller) {
    const next = pieces.shift()
    if (!next) return controller.close()
    await new Promise((resolve) => setTimeout(resolve, 1))
    controller.enqueue(next)
  } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  const seen = []
  const reader = replyStream(source, { observers: [() => ({ read: (events) => { seen.push(...events) } })] }).body.getReader()
  const out = []
  for (let read = await reader.read(); !read.done; read = await reader.read()) out.push(new TextDecoder().decode(read.value))
  assert.equal(out.join(""), wire)
  assert.ok(out.every(Boolean), "no pull came back empty")
  assert.deepEqual(seen.map((event) => [event.done, event.partial]), [[false, false], [false, false], [false, false], [true, true]])
})

test("an optional observer that fails detaches and the reply goes on as it came; a rewriter gives back what it held, once", async () => {
  const wire = `data: {"choices":[{"delta":{"content":"one"}}]}\n\n`
  const reads = { count: 0 }
  const timed = await replyStream(streamOf([wire, wire, "data: [DONE]\n\n"]).response, { observers: [() => ({ optional: true, read: () => {
    reads.count += 1
    if (reads.count === 2) throw new Error("metrics broke")
  } })] }).text()
  assert.equal(timed, `${wire}${wire}data: [DONE]\n\n`)
  assert.equal(reads.count, 2, "detached once it failed")
  // Tool markup holding a final block when its outcome callback fails: the block goes on as written.
  const block = 'I will read it.\n<tool_call>{"name":"read","arguments":{}}</tool_call>'
  const text = (content, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`
  const shown = await replyStream(streamOf([text(block.slice(0, 20)), text(block.slice(20)), `${text("", "stop")}data: [DONE]\n\n`]).response,
    { observers: [toolMarkup({ offered: new Map([["read", { type: "object" }]]), model: "qwen", onOutcome: () => { throw new Error("log broke") } })] }).text()
  const choices = shown.split("\n\n").filter((block) => block.startsWith("data: {")).map((block) => JSON.parse(block.slice(6)).choices[0])
  assert.equal(choices.map((choice) => choice.delta.content ?? "").join(""), block, "every character once, none lost")
  assert.equal(choices.at(-1).finish_reason, "stop")
  assert.ok(!shown.includes("tool_calls"))
})

test("a new attempt's first read is not paced, and a body that is no event stream goes on chunk by chunk, byte for byte", async () => {
  const first = streamOf(["data: switch\n\n"])
  const second = streamOf(["data: new\n\ndata: [DONE]\n\n"])
  // A pace no read on this path waits out: a new attempt's first read held to it would take 20 s.
  const pace = 20000
  const read = replyStream(first.response, { pace, observers: [(ctx) => ({ read: async (events) => {
    if (events.some((event) => event.data === "switch")) await ctx.replace(async () => second.response)
  } })] })
  const started = performance.now()
  assert.equal(await read.text(), "data: switch\n\ndata: new\n\ndata: [DONE]\n\n")
  assert.ok(performance.now() - started < pace / 2, `the new attempt began at once, not at its ${pace} ms pace: ${Math.round(performance.now() - started)} ms`)
  const sent = encoded('{"a":"\u00e9"}')
  const json = replyStream(new Response(new ReadableStream({ start(controller) { controller.enqueue(sent); controller.close() } }), { headers: { "content-type": "application/json" } }),
    { observers: [() => ({ read: () => {} })] })
  const chunks = []
  for await (const chunk of json.body) chunks.push(chunk)
  assert.deepEqual(chunks, [sent])
  assert.equal(chunks[0], sent, "the same bytes, untouched")
})

test("every end, a successful one too, reaches each observer's close exactly once; only a failure or a cancel aborts the request", async (t) => {
  const run = async (chunks, end) => {
    const closes = []
    const abort = new AbortController()
    const source = streamOf(chunks)
    const read = replyStream(source.response, { abort, observers: [
      (ctx) => ({ read: (events) => {
        if (end === "finish" && events.some((event) => event.done)) ctx.finish()
        if (end === "failure" && events.some((event) => event.data === "bad")) throw new Error("guard stopped it")
      }, close: (outcome) => { closes.push(outcome) } }),
      () => ({ close: (outcome) => { closes.push(outcome) } }),
    ] })
    const reader = read.body.getReader()
    const seen = []
    for (;;) {
      const next = await reader.read().catch((error) => ({ error }))
      if (next.error || next.done) break
      seen.push(closes.length)
      if (end === "cancel") {
        await reader.cancel("stop")
        break
      }
    }
    return { closes, aborted: abort.signal.aborted, seen }
  }
  await t.test("EOF", async () => {
    const ended = await run(["data: one\n\n", "data: two"], "eof")
    assert.deepEqual(ended.closes, [{ done: true }, { done: true }])
    assert.equal(ended.aborted, false)
    assert.deepEqual(ended.seen, [0, 2], "the observers heard the end before the runtime got the last chunk")
  })
  await t.test("finish", async () => {
    const ended = await run(["data: one\n\ndata: [DONE]\n\n", ": after\n\n"], "finish")
    assert.deepEqual(ended.closes, [{ done: true }, { done: true }])
    assert.equal(ended.aborted, false)
    assert.deepEqual(ended.seen, [2])
  })
  await t.test("failure", async () => {
    const ended = await run(["data: one\n\n", "data: bad\n\n"], "failure")
    assert.deepEqual(ended.closes.map((outcome) => [outcome.error.message, outcome.later]), [["guard stopped it", false], ["guard stopped it", false]])
    assert.equal(ended.aborted, true)
  })
  await t.test("cancel", async () => {
    const ended = await run(["data: one\n\n", "data: two\n\n"], "cancel")
    assert.deepEqual(ended.closes, [{ reason: "stop" }, { reason: "stop" }])
    assert.equal(ended.aborted, true)
  })
})

test("the runtime's fetch reads a paced event stream in a few reads, every byte in order, through the provider wrapper too, ends at once after [DONE], and a cancel reaches the server", { skip: !executable, timeout: 60000 }, async (t) => {
  const closedEarly = []
  const server = http.createServer((request, response) => {
    if (request.url.startsWith("/json/")) {
      response.writeHead(Number(request.url.slice("/json/".length)), { "content-type": "application/json" })
      return response.end(JSON.stringify({ error: "Private JSON refusal" }))
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (request.url === "/short") return response.end(`data: {"n":0}\n\ndata: [DONE]\n\n`)
    if (request.url === "/cancel") {
      response.on("close", () => closedEarly.push(1))
      return response.write(`data: {"n":0}\n\n`)
    }
    const state = { sent: 0 }
    // Keep one 160 ms timeline even when the runner is descheduled between
    // callbacks. A fixed interval per token compounds every scheduling delay.
    const started = performance.now()
    const timer = setInterval(() => {
      const due = Math.min(EVENTS, Math.floor((performance.now() - started) / 4))
      while (state.sent < due) response.write(`data: {"n":${state.sent++}}\n\n`)
      if (state.sent === EVENTS) {
        clearInterval(timer)
        response.end("data: [DONE]\n\n")
      }
    }, 4)
    response.on("close", () => {
      clearInterval(timer)
      if (!response.writableEnded) closedEarly.push(state.sent)
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const { stdout } = await promisify(execFile)(executable, [new URL("./fixtures/reply-stream-probe.js", import.meta.url).pathname, `http://127.0.0.1:${server.address().port}/`],
    { env: { ...process.env, BUN_BE_BUN: "1" }, timeout: 50000 })
  const result = JSON.parse(stdout)
  const expected = Array.from({ length: EVENTS }, (_, n) => `data: {"n":${n}}\n\n`).join("") + "data: [DONE]\n\n"
  assert.ok(result.bun, "the probe ran in the runtime's Bun")
  assert.deepEqual(result.json, [400, 503].flatMap((status) => ["direct", "connected"].map((route) => ({
    route, status, cloned: { error: "Private JSON refusal" }, body: { error: "Private JSON refusal" },
  }))), "a pass-through error body stays clonable and readable in the runtime's Bun")
  assert.equal(result.direct.join(""), expected)
  assert.equal(result.paced.join(""), expected, "pacing keeps every byte, in order")
  // 40 events over about 160 ms read at most every 50 ms: a handful of reads, where a direct read
  // takes one per event the network delivered on its own.
  assert.ok(result.paced.length <= 8, `paced reads: ${result.paced.length}`)
  assert.ok(result.paced.length < result.direct.length, `paced ${result.paced.length} vs direct ${result.direct.length}`)
  assert.equal(result.connected.join(""), expected)
  assert.ok(result.connected.length <= 12, `every provider's model stream is paced where it first leaves the network: ${result.connected.length} reads`)
  assert.equal(result.first, `data: {"n":0}\n\n`, "the first read is not held back")
  assert.equal(result.finished.join(""), `data: {"n":0}\n\ndata: [DONE]\n\n`)
  assert.ok(result.finishMs < 700, `a finished stream ends without waiting out its 1000 ms pace: ${Math.round(result.finishMs)} ms`)
  for (let tries = 0; tries < 50 && !closedEarly.length; tries++) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(closedEarly.length, 1, "cancelling the paced body closed the request")
  assert.ok(closedEarly[0] < EVENTS)
})
