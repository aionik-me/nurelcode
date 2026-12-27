import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as delay } from "node:timers/promises"
import { connectFetch } from "../src/nurel-leases.js"
import { generationFetch } from "../src/generation-runtime.js"
import { gatewayOutage } from "../src/gateway-outage.js"
import { hiddenCalls, noteHiddenCalls, outageCleared, outageFailed, outageModel, replyOutage, takeOutageNote, waitForModel } from "../src/model-outage.js"
import { providerBounds } from "../src/reply-bounds.js"
import { runtimeFetch } from "./fixtures/runtime-provider-fetch.js"
import { retriedAfter } from "./fixtures/runtime-retry.js"

const frame = (delta) => `data: ${JSON.stringify({ id: "direct", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
const CALL = frame({ tool_calls: [{ index: 0, id: "call_partial", type: "function", function: { name: "write", arguments: "" } }] })
const DONE = frame({ content: "Done." }) + "data: [DONE]\n\n"

// Real loopback transport under the pinned runtime's actual provider-fetch/retry windows. Short
// provider bounds stand in for the output-silence bound; a longer native chunk wait stands in for
// the local provider's 30-minute prefill allowance. No runtime process or real provider is started.
async function provider(t, script, kind = "ollama") {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-direct-stall-"))
  const requests = []
  const closes = []
  const timers = new Set()
  const later = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
    timers.add(timer)
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const entry = { url: request.url, headers: request.headers, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined }
    requests.push(entry)
    closes.push(once(response, "close"))
    script(response, entry, later, requests.length)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const model = { kind, ...(kind === "openai-compatible" ? { contextSource: "llama.cpp" } : {}), timeoutMs: 200, models: { local: { id: "local", context: 262144, tools: true } } }
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { direct: model } }))
  const held = []
  const connect = connectFetch(fetch, { registry, provider: "direct", hold: async (session, signal) => { held.push(session); return waitForModel(session, { signal }) } })
  const fetcher = runtimeFetch(connect, { timeout: false, headerTimeout: 2000, chunkTimeout: 1200 })
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await connect.release()
    await rm(directory, { recursive: true, force: true })
  })
  const body = JSON.stringify({ model: "local", stream: true, messages: [{ role: "user", content: "Continue the work." }] })
  const headers = { "content-type": "application/json", "x-nurel-agent": "nurel", "x-nurel-generation": "direct/local", "x-session-affinity": "ses_direct_fixture" }
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`
  return { request: (init = {}) => fetcher(url, { method: "POST", body, headers, ...init }), connect, model, requests, closes, held, url, headers, body }
}

async function readOut(response) {
  try { return { text: await response.text() } }
  catch (error) { return { error, outage: gatewayOutage(error.message) } }
}

test("direct local replies stop a partial tool call at the output-silence bound, as a final model outage rather than a native blind retry", { timeout: 10000 }, async (t) => {
  for (const kind of ["ollama", "openai-compatible"]) await t.test(kind, async (t) => {
    const local = await provider(t, (response) => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(CALL)
    }, kind)
    const ended = await readOut(await local.request())
    assert.deepEqual(ended.outage, { kind: "broken", code: "output_stall", point: "writing a call to write" })
    assert.equal(retriedAfter(ended.error), false)
    assert.doesNotMatch(ended.error.message, /gateway/)
    assert.deepEqual(local.held, ["ses_direct_fixture"])
    assert.equal(local.requests[0].headers["x-nurel-agent"], undefined)
    assert.equal(local.requests.some((request) => /connect|lease/.test(request.url)), false)
    assert.notEqual(await Promise.race([local.closes[0], delay(1000).then(() => undefined)]), undefined, "the server sees the stopped connection close")
  })
})

test("keepalives and empty role events preserve initial prefill, while comments cannot keep a started reply alive", { timeout: 10000 }, async (t) => {
  const prefill = await provider(t, (response, _entry, later) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(frame({ role: "assistant", content: "" }))
    for (const ms of [100, 200, 300, 400]) later(() => response.write(": keepalive\n\n"), ms)
    later(() => response.end(DONE), 550)
  })
  assert.match((await readOut(await prefill.request())).text, /Done/)
  const progress = { sent: 0 }
  const stalled = await provider(t, (response, _entry, later) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-thinking": "extend" })
    response.write(frame({ reasoning_content: "Planning the next step." }))
    // A direct server's Nurel-looking progress claims have no Connect authority.
    for (const n of [1, 2, 3, 4]) later(() => {
      if (response.destroyed) return
      progress.sent++
      response.write(`: keepalive\n\n: nurel-thinking {"v":2,"event":"progress","folds":${n},"reasoning_tokens":${n * 1000}}\n\n`)
    }, n * 80)
  })
  assert.deepEqual((await readOut(await stalled.request())).outage, { kind: "broken", code: "output_stall", point: "thinking" })
  assert.ok(progress.sent < 4, "the rising comments did not renew the output bound")
})

test("unsolicited gateway token progress from a direct provider neither renews its output bound nor shows held output", { timeout: 10000 }, async (t) => {
  for (const kind of ["ollama", "openai-compatible"]) await t.test(kind, async (t) => {
    const local = await provider(t, (response, _entry, later) => {
      response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-tokens": "v=1" })
      response.write(CALL)
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) later(() => {
        if (!response.destroyed) response.write(`: nurel-tokens ${JSON.stringify({ v: 1, unit: "engine_completion_tokens", phase: "tool_args_held", segment: 0, index: 0, n: n * 100 })}\n\n`)
      }, n * 75)
      later(() => { if (!response.destroyed) response.end(DONE) }, 675)
    }, kind)
    const live = []
    const send = generationFetch(local.connect, { "direct/local": { context: 262144 } }, { onTiming: () => {}, onLive: (record) => live.push(record) })
    const ended = await readOut(await send(local.url, { method: "POST", body: local.body, headers: local.headers, signal: AbortSignal.timeout(2000) }))
    assert.deepEqual({ outage: ended.outage, optedIn: local.requests[0].headers["x-nurel-tokens"] !== undefined, held: live.some((record) => record.live?.held) },
      { outage: { kind: "broken", code: "output_stall", point: "writing a call to write" }, optedIn: false, held: false })
  })
})

test("actual output renews a direct reply, and DONE closes it without waiting for the server to close", { timeout: 10000 }, async (t) => {
  const local = await provider(t, (response, _entry, later) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(frame({ content: "One." }))
    for (const n of [1, 2, 3, 4]) later(() => response.write(frame({ content: `Step ${n}.` })), n * 100)
    later(() => response.write(DONE), 500)
  })
  const ended = await readOut(await local.request())
  assert.match(ended.text, /Step 4/)
  assert.match(ended.text, /\[DONE\]/)
  assert.notEqual(await Promise.race([local.closes[0], delay(1000).then(() => undefined)]), undefined)
})

test("caller cancellation keeps its original reason and closes the direct stream", { timeout: 10000 }, async (t) => {
  const local = await provider(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(CALL)
  })
  const controller = new AbortController()
  const response = await local.request({ signal: controller.signal })
  const ended = readOut(response)
  const reason = new Error("the caller ended this fixture")
  controller.abort(reason)
  assert.equal((await ended).error, reason)
  assert.notEqual(await Promise.race([local.closes[0], delay(1000).then(() => undefined)]), undefined)
})

test("unsafe direct model and tool names preserve native finality and smaller-call advice", { timeout: 10000 }, async (t) => {
  const local = await provider(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(CALL.replace('"write"', '"server_error"'))
  })
  const ended = await readOut(await local.request({ body: JSON.stringify({ ...JSON.parse(local.body), model: "model-503" }) }))
  assert.deepEqual(ended.outage, { kind: "broken", code: "output_stall", point: "writing a tool call" })
  assert.equal(retriedAfter(ended.error), false)
  assert.doesNotMatch(ended.error.message, /gateway|server_error|503/)
})

test("a direct outage wait can be cancelled before dispatch without contacting any server", { timeout: 10000 }, async (t) => {
  const local = await provider(t, (response) => response.end(DONE))
  const session = "ses_direct_fixture"
  t.after(() => outageCleared(session))
  outageFailed(session, outageModel("direct/local", local.model), { kind: "broken", code: "output_stall", point: "thinking" })
  const caller = new AbortController()
  const reason = new Error("the caller stopped waiting")
  const request = local.request({ signal: caller.signal })
  const timer = setTimeout(() => caller.abort(reason), 50)
  t.after(() => clearTimeout(timer))
  await assert.rejects(request, (error) => error === reason)
  assert.deepEqual(local.requests, [])
  assert.deepEqual(local.held, [session])
})

test("JSON replies, model listings and HTTP refusals pass through the direct wrapper", { timeout: 10000 }, async (t) => {
  const local = await provider(t, (response, entry) => {
    response.writeHead(entry.body?.model === "refused" ? 400 : 200, { "content-type": "application/json" })
    response.end(JSON.stringify({ result: entry.url }))
  })
  assert.deepEqual(await (await local.request()).json(), { result: "/v1/chat/completions" })
  assert.equal((await local.request({ body: JSON.stringify({ model: "refused" }) })).status, 400)
  assert.deepEqual(await (await local.connect(local.url.replace("chat/completions", "models"), { headers: local.headers })).json(), { result: "/v1/models" })
  assert.equal(local.held.length, 2, "listings do not hold for model outages")
})

test("two direct stalls use the existing outage owner and carry recovery advice plus already-run calls on the next request", { timeout: 10000 }, async (t) => {
  const local = await provider(t, (response, _entry, _later, n) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (n < 3) return response.write(CALL)
    response.end(DONE)
  })
  const session = "ses_direct_recovery"
  t.after(() => outageCleared(session))
  const send = generationFetch(local.connect, { "direct/local": { context: 262144 } }, { onTiming: () => {} })
  const request = () => send(local.url, { method: "POST", body: local.body, headers: { ...local.headers, "x-session-affinity": session }, signal: AbortSignal.timeout(1200) })
  const model = outageModel("direct/local", local.model)
  assert.equal(model.provider, undefined, "a direct model needs no Connect document")
  const first = await readOut(await request())
  assert.equal(first.outage?.code, "output_stall")
  // The already-run call belongs to the failed reply, which the native transcript omits on retry.
  const stored = { role: "assistant", providerID: "direct", modelID: "local", error: { name: "UnknownError", data: { message: first.error.message } } }
  assert.deepEqual(replyOutage(stored), first.outage)
  const calls = hiddenCalls([{ info: { role: "user" }, parts: [{ type: "text", text: "Continue." }] }, { info: stored, parts: [
    { type: "tool", tool: "write", callID: "call_done", state: { status: "completed", input: { filePath: "src/ready.js" }, output: "written", time: { start: 1, end: 2 } } },
    { type: "tool", tool: "write", callID: "call_partial", state: { status: "pending", input: {} } },
  ] }])
  assert.deepEqual(calls, ["write src/ready.js"])
  const one = outageFailed(session, model, first.outage, {}, {}, Date.now() - 6000)
  assert.equal(one.repeated, false)
  assert.equal(await waitForModel(session, { model: model.reference }), "due")
  const second = await readOut(await request())
  assert.deepEqual(local.requests[1].body.messages, local.requests[0].body.messages, "the first retry retains its input")
  assert.equal(outageFailed(session, model, second.outage, {}, {}, Date.now() - 11000).repeated, true)
  noteHiddenCalls(session, calls)
  assert.match((await readOut(await request())).text, /Done/)
  const note = local.requests[2].body.messages.at(-1).content
  assert.match(note, /smaller parts/)
  assert.match(note, /write src\/ready.js.*Check what they did before running any of them again/)
  assert.doesNotMatch(note, /gateway/)
  assert.equal(takeOutageNote(session), undefined)
})

test("direct defaults retain the long local prefill allowance", () => {
  assert.deepEqual(providerBounds({ kind: "ollama" }), { bound: 1800000, whole: 1800000, between: 1800000 })
  assert.equal(providerBounds({ kind: "openai-compatible", contextSource: "llama.cpp" }).between, 1800000)
})
