import { mock, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { providerTimeouts } from "../src/engine/index.js"
import { generationFetch } from "../src/generation-runtime.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { agentResult, backgroundTools } from "../src/background.js"
import { gatewayOutage } from "../src/gateway-outage.js"
import { connectFetch, releaseLeases } from "../src/nurel-leases.js"
import { GATEWAY_KEY } from "../src/nurel-connect.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { extendClock, extendTimer, openExtend, requestLifetime } from "../src/reply-lifetime.js"
import { observeRequest } from "../src/request-timing.js"
import { REVIEW_STALL_MINUTES, reviewProgress } from "../src/team-review-recovery.js"
import { councilMissionCards } from "../src/ui/council-model.js"
import { missionAgents } from "../src/ui/mission-model.js"
import { noteActivity, turnStall } from "../src/team-watch.js"
import { EXTEND_CONTRACT, extendReply, foldMarker } from "./fixtures/nurel-lease-gateway.js"
import { KEY, changed, gatewayRegistry, thinkingView } from "./fixtures/nurel-gateway.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

// Replies a nurel gateway runs in extend mode, and how every bound on a reply reads them (the inference
// team's contract, evidence/inference/thinking-continuity-v2.md, section 3.4).

const encoder = new TextEncoder()
const EXTEND = { "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
const memory = "[nurel fold 1: earlier reasoning was condensed.]\n\nLet me set up the cases.\n[...]\nSo far case one holds."

// A transport that answers each request with the next scripted reply: its headers, and a body the test
// feeds with push(text) and ends with end(). Aborting the request's signal errors the body, as fetch does.
function scripted() {
  const replies = []
  const transport = async (url, init) => {
    const reply = replies.shift()
    init.signal?.throwIfAborted()
    const body = new ReadableStream({ start(controller) {
      reply.push = (text) => controller.enqueue(encoder.encode(text))
      reply.end = () => controller.close()
      init.signal?.addEventListener("abort", () => controller.error(init.signal.reason), { once: true })
    } }, { highWaterMark: 0 })
    return new Response(body, { headers: { "content-type": "text/event-stream", ...reply.headers } })
  }
  return { transport, next: (headers = {}) => replies[replies.push({ headers }) - 1] }
}

// What a pending read came to by the event loop's next turns: its result, its error's name, or "pending".
const settled = (promise) => Promise.race([promise.then((value) => value, (error) => error.name), new Promise((resolve) => setImmediate(() => setImmediate(() => resolve("pending"))))])

// A registry with one nurel gateway (gw) whose @coder role publishes thinking view (or none).
async function gatewayFiles(t, view) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-bounds-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TEST_KEY", models: {
    coder: { id: "@coder", context: 262144, tools: true, ...view ? { gateway: { role: "coder", thinking: view } } : {} } } } } }))
  return { directory, registry }
}

// Contract section 3.4: a fold's continuation prompt is read with no comment arriving, and the safety
// net is no SSE byte for max(3 × progress_s, 180) s. Runtime 1.19 times its wait between chunks on each
// read of the provider fetch's body (any byte counts), so that wait must cover the net.
test("a gateway's wait between chunks covers its offers' no-byte bound and its whole request their longest wall; its wait for headers, and any other provider's bounds, stay", async () => {
  const slow = await gatewayRegistry(changed({ qwen36: { thinking: thinkingView({ report: { progress_s: 90 } }) } }))
  slow.providers.nurel.timeoutMs = 60000
  assert.deepEqual(buildConfig(slow, "/tmp/registry.json", "/tmp", { [GATEWAY_KEY]: KEY }).provider.nurel.options,
    { baseURL: slow.providers.nurel.baseURL, apiKey: `{env:${GATEWAY_KEY}}`, ...providerTimeouts(60000, 60000 + 3660000, 270000) }, "3 × 90 s between chunks; headers keep the provider's minute")
  // An offer may run extend by its operator's default without publishing a view: the contract's 180 s floor.
  const bare = await gatewayRegistry()
  bare.providers.nurel.timeoutMs = 60000
  assert.deepEqual(providerBounds(bare.providers.nurel), { bound: 60000, whole: 60000, between: 180000 })
  // The defaults are today's: three minutes for each, the wall alone added to the whole request.
  delete bare.providers.nurel.timeoutMs
  assert.deepEqual(providerBounds(bare.providers.nurel), { bound: 180000, whole: 180000, between: 180000 })
  // A hosted server's bound is its wait for headers and between chunks; its whole request has the hour's ceiling.
  assert.deepEqual(providerBounds({ kind: "openai-compatible", timeoutMs: 60000, models: { glm: { id: "glm" } } }), { bound: 60000, whole: 3600000, between: 60000 })
  assert.deepEqual(providerBounds({ kind: "openai-compatible", contextSource: "llama.cpp", timeoutMs: 60000, models: {} }), { bound: 60000, whole: 60000, between: 60000 })
  assert.deepEqual(providerBounds({ kind: "ollama", models: {} }), { bound: 1800000, whole: 1800000, between: 1800000 })
})

test("a gateway's whole-request bound runs per reply: one its gateway runs in extend gets the wall its contract grants, through a fold's pause past the old bound, and is still stopped past it or once it stalls; any other keeps the bound", async (t) => {
  const files = await gatewayFiles(t)
  const server = scripted()
  const config = { provider: { gw: { options: { fetch: server.transport, ...providerTimeouts(200) }, models: { coder: { id: "@coder" } } } } }
  const sync = await modelSyncPlugin({ directory: path.join(files.directory, "instance"), client: {} }, { registry: files.registry, workspace: files.directory, gateways: ["gw"] })
  await sync.config(config)
  t.after(() => releaseLeases())
  assert.equal(config.provider.gw.options.timeout, false, "the runtime no longer bounds a gateway's whole request")
  assert.deepEqual([config.provider.gw.options.headerTimeout, config.provider.gw.options.chunkTimeout], [200, 200], "its waits for headers and between chunks stay the runtime's")
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const send = () => config.provider.gw.options.fetch("http://127.0.0.1:9/v1/chat/completions", { method: "POST",
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" }, body: JSON.stringify({ model: "@coder", stream: true, messages: [] }) })
  const frame = (delta) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`

  // Any other reply: the bound, from the request's start, as the runtime's own was.
  const plain = server.next()
  const ordinary = (await send()).body.getReader()
  plain.push(frame({ content: "Thinking it over" }))
  assert.equal((await ordinary.read()).done, false)
  const stopped = ordinary.read()
  mock.timers.tick(201)
  assert.equal(await settled(stopped), "TimeoutError")

  // An extend reply (wall 2400 s): a fold pause of nearly three minutes, far past the old bound and within
  // the contract's no-byte bound, and it goes on.
  const reply = extendReply({ folds: [{ memory, after: "So the second case. ", tokens: 61440 }] })
  const extended = server.next(EXTEND)
  const long = (await send()).body.getReader()
  const parts = reply.parts.filter((part) => typeof part === "string")
  const fold = parts.findIndex((part) => part.startsWith(": nurel-thinking"))
  for (const part of parts.slice(0, fold + 1)) extended.push(part)
  const seen = []
  while (!seen.join("").includes('"event":"fold"')) seen.push(new TextDecoder().decode((await long.read()).value))
  mock.timers.tick(170000)
  for (const part of parts.slice(fold + 1)) extended.push(part)
  extended.end()
  for (let chunk = await long.read(); !chunk.done; chunk = await long.read()) seen.push(new TextDecoder().decode(chunk.value))
  assert.equal(seen.join(""), parts.join(""), "the whole reply, byte for byte")

  // An extend reply whose wall neither its contract nor its offer gives (this offer publishes no view):
  // no whole-request bound cuts it while bytes come; the gateway ends it, or its no-byte bound, once it
  // sends nothing for 180 s, ends it as a stalled answer.
  const bare = server.next({ "x-nurel-thinking": "extend" })
  const open = (await send()).body.getReader()
  bare.push(parts[1])
  await open.read()
  for (let minute = 0; minute < 10; minute += 2.5) {
    mock.timers.tick(150000)
    bare.push(": keepalive\n\n")
    assert.equal((await open.read()).done, false, `${minute + 2.5} minutes on, it still streams`)
  }
  const stalled = open.read().then(() => "read", (error) => gatewayOutage(error.message)?.code)
  mock.timers.tick(180000)
  assert.equal(await settled(stalled), "output_stall")

  // The same reply hung, its gateway's keepalives still coming: stopped at its own wall clock and the
  // minute of grace (2460 s from its response), as a broken answer the turn goes on from.
  const hung = server.next(EXTEND)
  const quiet = (await send()).body.getReader()
  hung.push(parts[1])
  await quiet.read()
  for (let at = 0; at < 2400000; at += 150000) {
    mock.timers.tick(150000)
    hung.push(": keepalive\n\n")
    await quiet.read()
  }
  const ended = quiet.read()
  mock.timers.tick(60000 - 1)
  hung.push(parts[2])
  assert.equal((await ended).done, false, "within the bound it streams")
  const after = quiet.read().then(() => "read", (error) => gatewayOutage(error.message)?.code)
  mock.timers.tick(2)
  assert.equal(await settled(after), "extend_wall")
})

// The runtime's wait between chunks sees a comment only if every NurelCode reader in front of it passes
// the comment on by itself, not held until the next event: a fold's comment, then the pause.
test("a comment reaches the runtime's reader on its own through every guard in front of it, so a fold's comment is activity to the runtime's wait between chunks", async () => {
  const server = scripted()
  const send = generationFetch(server.transport, { "gw/coder": { context: 262144, watch: { coordinator: 100000 }, toolMarkup: true } }, { onTiming: () => {} })
  const reply = server.next(EXTEND)
  const response = await send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Go." }] }),
    headers: { "x-nurel-generation": "gw/coder", "x-nurel-agent": "nurel", "content-type": "application/json" } })
  const reader = response.body.getReader()
  reply.push(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { reasoning_content: `${foldMarker(1, memory)}${memory}` }, finish_reason: null }] })}\n\n`)
  await reader.read()
  const comment = `: nurel-thinking {"v":2,"event":"fold","n":1,"reasoning_tokens":61440}\n\n`
  reply.push(comment)
  const read = await Promise.race([reader.read(), delay(2000, { held: true })])
  assert.equal(read.held, undefined, "the comment was held back until the next event")
  assert.equal(new TextDecoder().decode(read.value), comment)
  reply.push(": keepalive\n\n")
  assert.equal(new TextDecoder().decode((await reader.read()).value), ": keepalive\n\n")
  reply.end()
  await reader.cancel()
})

// The whole request path, as the runtime's provider fetch composes it: the generation guards over
// connectFetch. The watchdog reads each attempt's own lifetime by its session.
test("through the whole request path a watched extend reply is deferred to past the role's threshold, stopped only on its lifetime's silence, and its retry is read on its own", async (t) => {
  const files = await gatewayFiles(t, thinkingView())
  const server = scripted()
  const guards = []
  const send = generationFetch(connectFetch(server.transport, { registry: files.registry, provider: "gw" }), { "gw/coder": { context: 262144, watch: { coordinator: 50 }, repetitionGuard: false } },
    { roles: { nurel: "coordinator" }, onGuard: (entry) => guards.push(entry) })
  t.after(() => releaseLeases())
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const frame = (delta) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  const thinking = server.next(EXTEND)
  const retry = server.next({})
  const reader = (await send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Go." }] }),
    headers: { "x-nurel-generation": "gw/coder", "x-nurel-agent": "nurel", "x-session-affinity": "ses_path", "content-type": "application/json" } })).body.getReader()
  const seen = []
  const take = async () => seen.push(new TextDecoder().decode((await reader.read()).value))
  // Far past the role's 50 tokens: an extend reply is its gateway's to bound.
  for (let index = 0; index < 40; index++) {
    thinking.push(frame({ reasoning_content: `Step ${index}: compare file_${index}.js with test_${index}. ` }))
    await take()
  }
  assert.equal(openExtend("ses_path").net.silenceMs, 180000)
  // Then nothing for the contract's 180 s: the watchdog stops it and asks again. Meanwhile the runtime,
  // whose own wait between chunks is as long, hears the watchdog's keepalive comment every 15 s.
  const stopping = (async () => {
    while (!seen.at(-1).includes("asked again")) await take()
  })()
  for (let step = 0; step < 12; step++) {
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve))
    mock.timers.tick(15000)
  }
  await stopping
  assert.match(seen.at(-1), /then nothing from the gateway for 180 s, without an action; asked again/)
  const quiet = seen.slice(40, -1)
  assert.ok(quiet.length >= 11 && quiet.every((text) => /^:[^\n]*\n\n$/.test(text)), `only keepalive comments in the silence, one each 15 s: ${JSON.stringify(quiet)}`)
  retry.push(frame({ content: "Acting." }))
  retry.push(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  retry.end()
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) seen.push(new TextDecoder().decode(chunk.value))
  assert.match(seen.join(""), /Acting\./)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(guards.filter((entry) => entry.guard === "thinking").map((entry) => [entry.outcome, entry.reason]), [["reissued", "silence"]])
  assert.equal(openExtend("ses_path"), undefined, "the stopped attempt's lifetime ended with it; the retry runs in no extend mode")
})

// An extend reply streaming in a session, read as connectFetch reads one (src/reply-lifetime.js) on
// clock.at: push(text) sends bytes, read() takes them in (its last byte is then), end() ends the stream.
function streaming(session, clock, headers = EXTEND) {
  const feed = {}
  const body = new ReadableStream({ start(controller) {
    feed.push = (text) => controller.enqueue(encoder.encode(text))
    feed.end = () => controller.close()
  } }, { highWaterMark: 0 })
  const life = requestLifetime(undefined, undefined, { now: () => clock.at })
  life.sent(session, providerBounds({ kind: "nurel" }))
  const reader = life.answer(new Response(body, { headers: { "content-type": "text/event-stream", ...headers } }), { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
  return { ...feed, read: () => reader.read() }
}

// The session's next request, which ends whatever reply it had open.
const nextRequest = (session, now) => requestLifetime(undefined, undefined, { now }).sent(session, providerBounds({ kind: "nurel" }))

const fold = ': nurel-thinking {"v":2,"event":"fold","n":1,"reasoning_tokens":61440}\n\n'

test("connectFetch knows a gateway's extend reply by its session while it streams, through a fold's pause: its folds and tokens, and nothing once it ends; no other reply, and no outage", async (t) => {
  const files = await gatewayFiles(t, thinkingView())
  const server = scripted()
  const send = connectFetch(server.transport, { registry: files.registry, provider: "gw" })
  t.after(() => releaseLeases())
  const request = (session) => send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json", "x-session-affinity": session } })
  const reply = extendReply({ folds: [{ memory, after: "So the second case. ", tokens: 61440 }] })
  const parts = reply.parts.filter((part) => typeof part === "string")
  const extended = server.next(reply.headers)
  const reader = (await request("ses_extend")).body.getReader()
  for (const part of parts.slice(0, 4)) extended.push(part)
  const seen = []
  while (!seen.join("").includes('"event":"fold"')) seen.push(new TextDecoder().decode((await reader.read()).value))
  const open = openExtend("ses_extend")
  assert.deepEqual([open.folds, open.tokens, open.net.limits], [1, 61440, { budget: 131072, wall: 2400, answer: 32768 }])
  assert.equal(open.net.silenceMs, 180000)
  // The continuation's prompt is read: nothing for a while, then the reply goes on and ends.
  await delay(300)
  for (const part of parts.slice(4)) extended.push(part)
  extended.end()
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) seen.push(new TextDecoder().decode(chunk.value))
  assert.equal(seen.join(""), parts.join(""), "the paused reply arrives whole: a fold's pause is no break")
  assert.equal(gatewayOutage(seen.join("")), undefined)
  assert.equal(openExtend("ses_extend"), undefined, "an ended reply is no longer open")
  // A client that stops a request and drops its stream unread: the reply is no longer open.
  const dropped = server.next(reply.headers)
  const stop = new AbortController()
  await send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }), signal: stop.signal,
    headers: { authorization: "Bearer nk-test", "content-type": "application/json", "x-session-affinity": "ses_dropped" } })
  dropped.push(parts[1])
  assert.ok(openExtend("ses_dropped"))
  stop.abort()
  assert.equal(openExtend("ses_dropped"), undefined, "its request's abort ends it")
  const plain = server.next({ "x-nurel-thinking": "observe" })
  const ordinary = (await request("ses_plain")).body.getReader()
  plain.push("data: {}\n\n")
  await ordinary.read()
  assert.equal(openExtend("ses_plain"), undefined, "a reply in any other mode is not tracked")
  plain.end()
})

test("a reply a gateway role answers in place of an absent model is held to the asked offer's view where its contract names no limits", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-role-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TEST_KEY", models: {
    qwen: { id: "qwen36", context: 262144, tools: true, gateway: { role: "coder", thinking: { progress: 30, defaults: { budget: 65536, wall: 900 }, ceilings: { answer: 16384 } } } } } } } }))
  const replies = [
    () => Response.json({ error: { code: "not_loaded" } }, { status: 503, headers: { "x-nurel-dispatched": "false" } }),
    () => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream", "x-nurel-thinking": "extend" } }),
  ]
  const asked = []
  const send = connectFetch(async (_url, init) => {
    asked.push(JSON.parse(init.body).model)
    return replies.shift()()
  }, { registry, provider: "gw" })
  t.after(() => releaseLeases())
  const response = await send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "qwen36", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json", "x-session-affinity": "ses_role" } })
  assert.deepEqual(asked, ["qwen36", "@main"])
  assert.deepEqual([openExtend("ses_role").net.limits, openExtend("ses_role").net.silenceMs], [{ budget: 65536, wall: 900, answer: 16384 }, 180000])
  await response.body.cancel()
})

test("a coder's turn is never stalled while its gateway's extend reply holds to its contract, through a fold's pause past the stall minutes; past the no-byte bound it is stalled at once", async () => {
  const clock = { at: Date.now() }
  const start = clock.at
  const taskID = `task-${"e".repeat(32)}`
  noteActivity(taskID, "output")
  // The coder's quiet runs on this process's clock; the extend reply's on its own (clock).
  const since = performance.now()
  assert.equal(turnStall(taskID, "ses_none", 1, start + 61000, since + 61000), "no model output or tool activity for 1 min (team stallMinutes)", "without an extend reply, today's minutes")
  const earlier = streaming("ses_coder", clock)
  earlier.push(fold)
  await earlier.read()
  nextRequest("ses_coder")
  assert.equal(openExtend("ses_coder"), undefined, "the session's next request ends whatever reply it had open")
  const reply = streaming("ses_coder", clock)
  reply.push(fold)
  await reply.read()
  // A fold's pause of 150 s, past the minute: the continuation's prompt is still being read.
  assert.equal(turnStall(taskID, "ses_coder", 1, start + 150000, since + 150000), undefined)
  assert.equal(turnStall(taskID, "ses_coder", 1, start + 181000, since + 181000), "no byte from its gateway's extend reply for 180 s (the contract's bound for a quiet stream)")
  // Thirty minutes of thinking with a keepalive every 15 s, the coder quiet all the while: no stall at ten
  // minutes; and so on to its wall clock's end (2400 s and the minute of grace).
  for (let at = start + 15000; at <= start + 2460000; at += 15000) {
    clock.at = at
    reply.push(": keepalive\n\n")
    await reply.read()
  }
  assert.equal(turnStall(taskID, "ses_coder", 10, start + 30 * 60000 + 1000, since + 30 * 60000 + 1000), undefined)
  // Past its wall clock it is hung, by the wall's end, before its timer ends it.
  assert.match(turnStall(taskID, "ses_coder", 10, start + 2460001, since + 2460001), /still running past its 2,400 s wall clock/)
  noteActivity(taskID, "tool-start", "call-1")
  assert.equal(turnStall(taskID, "ses_coder", 10, start + 2460001, since + 2460001), undefined, "a running tool is work, whatever an extend reply said")
  noteActivity(taskID, "tool-end", "call-1")
  // A byte past the wall ends it there as a broken answer the turn goes on from (src/model-outage.js).
  clock.at = start + 2461000
  reply.push(": keepalive\n\n")
  assert.equal(gatewayOutage((await reply.read().catch((error) => error)).message)?.code, "extend_wall")
  assert.equal(openExtend("ses_coder"), undefined)
  const done = streaming("ses_coder", clock)
  done.push("data: [DONE]\n\n")
  await done.read()
  assert.equal(openExtend("ses_coder"), undefined, "its terminal [DONE] ends it, whether or not the stream is read to its end")
  assert.equal(turnStall(taskID, "ses_coder", 10, Date.now() + 9 * 60000, performance.now() + 9 * 60000), undefined)
  assert.match(turnStall(taskID, "ses_coder", 10, Date.now() + 11 * 60000, performance.now() + 11 * 60000), /^no model output or tool activity for 10 min/, "once it ends, the minutes again")
})

// RC-F7: a local server reads a long prompt before its first byte (DeepSeek on llama.cpp takes 10 to 30
// minutes on a large context). The request's own bound allows that (30 minutes, src/reply-bounds.js
// providerBounds), so the stall minutes must not stop it and resend it: that loop never converged.
test("a coder's long first prefill on a local server is no stalled turn while its request's own bound allows it; past that bound it is, unless a tool runs or a request waits for its lane", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-prefill-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { local: { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://127.0.0.1:9/v1",
    models: { deepseek: { id: "deepseek", context: 262144, tools: true } } } } }))
  const server = { sent: Promise.withResolvers(), answer: Promise.withResolvers() }
  const send = connectFetch(async () => { server.sent.resolve(); return server.answer.promise }, { registry, provider: "local" })
  const request = (session) => send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "deepseek", stream: true, messages: [] }),
    headers: { "content-type": "application/json", "x-session-affinity": session } })
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const taskID = `task-${"d".repeat(32)}`
  noteActivity(taskID, "sent")
  // The coder's quiet runs on this process's clock, so many minutes later.
  const minute = 60000
  const stall = (minutes) => turnStall(taskID, "ses_prefill", 10, Date.now(), performance.now() + minutes * minute)
  const replying = request("ses_prefill")
  await server.sent.promise
  mock.timers.tick(11 * minute)
  assert.equal(stall(11), undefined, "eleven minutes into its first prefill, past the ten stall minutes: its request's thirty allow it")
  mock.timers.tick(13 * minute)
  assert.equal(stall(24), undefined)
  // Its server answers, its model begins, then stops: its own lifetime ends it at its stall bound (180 s), and
  // between requests the stall minutes apply again. (Its 30 minutes bound the whole request, answer included.)
  const feed = {}
  server.answer.resolve(new Response(new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(encoder.encode(text)) } }, { highWaterMark: 0 }),
    { headers: { "content-type": "text/event-stream" } }))
  const reader = (await replying).body.getReader()
  feed.push(`data: ${JSON.stringify({ id: "prefill", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning_content: "The plan" }, finish_reason: null }] })}\n\n`)
  await reader.read()
  const stopped = reader.read().then(() => "read", (error) => gatewayOutage(error.message)?.code ?? error.message)
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(2 * minute)
  assert.equal(stall(26), undefined, "answered within its bound, and its model's output stopped for less than its stall bound")
  mock.timers.tick(minute)
  assert.match(await stopped, /output_stall/, "its own lifetime ended it as a stalled answer")
  assert.match(stall(27), /^no model output or tool activity for 10 min/, "between its requests, the stall minutes again")
  // A next request whose server never answers within its bound.
  server.sent = Promise.withResolvers()
  server.answer = Promise.withResolvers()
  void request("ses_prefill").catch(() => undefined)
  await server.sent.promise
  mock.timers.tick(30 * minute)
  assert.equal(stall(57), "no answer from its model server within the 30 min its request allows")
  noteActivity(taskID, "tool-start", "call-1")
  assert.equal(stall(57), undefined, "a running tool is work, whatever its request says")
  noteActivity(taskID, "tool-end", "call-1")
  noteActivity(taskID, "waiting", "lane-1")
  assert.equal(stall(57), undefined, "so is a request waiting for its lane")
  noteActivity(taskID, "dropped", "lane-1")
  server.answer.reject(new Error("given up"))
})

test("a wall clock set forward during a first prefill spends none of its request's bound, which runs on timers as the runtime's own", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-clock-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { local: { kind: "ollama", baseURL: "http://127.0.0.1:9/v1", models: { qwen: { id: "qwen", context: 131072, tools: true } } } } }))
  const sent = Promise.withResolvers()
  const answer = Promise.withResolvers()
  const send = connectFetch(async () => { sent.resolve(); return answer.promise }, { registry, provider: "local" })
  // Timers alone: the wall clock moves on its own.
  mock.timers.enable({ apis: ["setTimeout"] })
  t.after(() => mock.timers.reset())
  const taskID = `task-${"c".repeat(32)}`
  noteActivity(taskID, "sent")
  const minute = 60000
  void send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "qwen", stream: true, messages: [] }),
    headers: { "content-type": "application/json", "x-session-affinity": "ses_clock" } }).catch(() => undefined)
  await sent.promise
  mock.timers.tick(5 * minute)
  const jumped = Date.now() + 120 * minute
  t.mock.method(Date, "now", () => jumped)
  assert.equal(turnStall(taskID, "ses_clock", 10, Date.now(), performance.now() + 15 * minute), undefined, "a wall clock two hours ahead is no time its request spent")
  mock.timers.tick(25 * minute)
  assert.equal(turnStall(taskID, "ses_clock", 10, Date.now(), performance.now() + 30 * minute), "no answer from its model server within the 30 min its request allows")
  answer.reject(new Error("given up"))
})

test("the review watchdog takes a reviewer's healthy extend reply for progress past its stall minutes, and calls one past its contract stalled at once", async () => {
  const minute = 60000
  const stall = REVIEW_STALL_MINUTES * minute
  const t0 = Date.now()
  const source = { task: { state: "reviewing", phase: "reviewing", revision: 43 }, review: { createdAt: t0 - minute, sessionID: "ses_review" },
    record: { token: "f309", status: "active", claimedAt: t0 - minute }, input: { stage: "frozen", status: "bound", messageID: "msg_1", createdAt: t0, dispatchedAt: t0 } }
  const first = reviewProgress(undefined, source, 1, t0 + minute, stall)
  assert.equal(reviewProgress(first, source, 1, t0 + 25 * minute, stall).stalled, true, "without one, 20 quiet minutes are a stall")
  const clock = { at: t0 + 2 * minute }
  const reply = streaming("ses_review", clock)
  for (let at = clock.at; at <= t0 + 25 * minute; at += 15000) {
    clock.at = at
    reply.push(": keepalive\n\n")
    await reply.read()
  }
  const thinking = reviewProgress(first, source, 1, t0 + 25 * minute, stall, openExtend("ses_review"))
  assert.deepEqual([thinking.stalled, thinking.since], [false, t0 + 25 * minute], "23 minutes into one reply, the review is at work")
  const hung = reviewProgress(thinking, source, 1, t0 + 29 * minute, stall, openExtend("ses_review"))
  assert.deepEqual([hung.stalled, hung.since], [true, t0 + 25 * minute])
  assert.match(hung.why, /^no byte from its gateway's extend reply for 180 s/)
  reply.end()
  await reply.read()
})

test("a background agent's time leaves out a healthy extend reply its gateway thinks through, and counts again once it ends", async () => {
  const state = { created: 0, aborts: [], replies: new Map() }
  const fixture = backgroundTools({ directory: "/fixture", client: { session: {
    create: async () => ({ data: { id: `child-${++state.created}` } }),
    prompt: ({ path }) => state.replies.get(path.id)(),
    abort: async ({ path }) => { state.aborts.push(path.id); return {} },
    status: async () => ({ data: {} }),
  } } }, { agents: { "code-review": { model: "gw/reviewer", destination: "http://gateway.invalid/v1", timeoutMs: 150 } } })
  const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
  const clock = { at: Date.now() }
  // child-1 thinks in one extend reply for 600 ms, four times its 150 ms, then answers.
  state.replies.set("child-1", async () => {
    clock.at = Date.now()
    const reply = streaming("child-1", clock)
    for (let beat = 0; beat < 12; beat++) {
      clock.at = Date.now()
      reply.push(": keepalive\n\n")
      await reply.read()
      await delay(50)
    }
    reply.push("data: [DONE]\n\n")
    await reply.read()
    return { data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Findings: none." }] } }
  })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review." }, context)
  const collected = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, context))
  assert.deepEqual([collected.status, collected.findings, state.aborts], ["done", "Findings: none.", []])
  // child-2 runs no extend reply and never answers: stopped at its 150 ms, as before.
  state.replies.set("child-2", () => new Promise(() => {}))
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again." }, context)
  await delay(400)
  assert.deepEqual(state.aborts, ["child-2"])
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-2" }, context), /Background agent timed out/)
})

test("an agent card says how far its gateway's extend reply has thought, through a fold's quiet pause, while the contract allows the quiet", async (t) => {
  const records = []
  // The reply as its lifetime holds it (the offer's 90 s progress period), observed as the timing record reads it.
  const observe = (headers) => {
    const feed = {}
    const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(encoder.encode(text)) } }, { highWaterMark: 0 })
    const life = requestLifetime()
    life.sent("ses_main", providerBounds({ kind: "nurel" }))
    const owned = life.answer(new Response(body, { headers: { "content-type": "text/event-stream", ...headers } }), { net: extendNet(new Headers(headers), undefined, 90), gateway: true })
    const reader = replyStream(owned, { observers: [observeRequest({ sessionID: "ses_main", agent: "nurel", reference: "gw/main" }, performance.now(), { onTiming: () => {}, onLive: (record) => records.push(record), lifetime: () => openExtend("ses_main") })] }).body.getReader()
    return async (text) => {
      feed.push(text)
      await reader.read()
    }
  }
  const send = observe(EXTEND)
  await send(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { reasoning_content: "Let me set up the cases." }, finish_reason: null }] })}\n\n`)
  await send(': nurel-thinking {"v":2,"event":"progress","t":15.1,"segment":0,"folds":0,"reasoning_tokens":900}\n\n')
  assert.deepEqual(records.at(-1).live.thinking, { folds: 0, tokens: 900, quietMs: 270000 }, "the offer's 90 s progress period gives 270 s of allowed quiet")
  await send(fold.replace('"n":1', '"n":2'))
  const record = records.at(-1)
  assert.deepEqual(record.live.thinking, { folds: 2, tokens: 61440, quietMs: 270000 })
  const status = { main: { id: "nurel", model: "GLM", destination: "gw", status: "running", enabled: true, kind: "agent" }, specialists: [] }
  const card = (timing) => missionAgents({ status, parts: { nurel: { type: "reasoning" } }, timings: { nurel: timing } })[0].statusText
  assert.equal(card(record), "thinking (gateway extend · fold 2 · 60K tokens)")
  // The continuation's prompt is read with nothing sent: 200 s later the card says the same.
  assert.equal(card({ ...record, live: { ...record.live, at: Date.now() - 200000 } }), "thinking (gateway extend · fold 2 · 60K tokens)")
  assert.equal(card({ ...record, live: { ...record.live, at: Date.now() - 271000 } }), "thinking", "past the contract's quiet, no longer")
  assert.equal(card(undefined), "thinking", "any other reply: thinking, as before")
  assert.equal(card(records[0]), "thinking (gateway extend · 900 tokens)", "before its first fold")
  const council = councilMissionCards([{ name: "sir", enabled: true, activity: "thinking", status: "thinking", stateColor: "primary", model: "gw/main" }],
    { live: { sir: { part: { type: "reasoning" }, timing: record } } })
  assert.equal(council[0].statusText, "thinking · thinking (gateway extend · fold 2 · 60K tokens)")
  // Through the generation plugin's fetch over connectFetch, the offer's progress period comes from the
  // serving offer's thinking view, which the reply's lifetime reads.
  const files = await gatewayFiles(t, { progress: 90 })
  const server = scripted()
  const live = []
  const send2 = generationFetch(connectFetch(server.transport, { registry: files.registry, provider: "gw" }), { "gw/coder": { context: 262144 } }, { onTiming: () => {}, onLive: (entry) => live.push(entry) })
  t.after(() => releaseLeases())
  const reply = server.next(EXTEND)
  const reader = (await send2("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Go." }] }),
    headers: { "x-nurel-generation": "gw/coder", "x-nurel-agent": "nurel", "x-session-affinity": "ses_live", "content-type": "application/json" } })).body.getReader()
  reply.push(fold)
  await reader.read()
  assert.deepEqual(live.at(-1).live.thinking, { folds: 1, tokens: 61440, quietMs: 270000 })
  reply.end()
  await reader.cancel()
  // A reply in any other mode carries no extend progress, comments or not.
  const before = records.length
  const plain = observe({ "x-nurel-thinking": "observe" })
  await plain(': nurel-thinking {"v":2,"event":"progress","folds":0,"reasoning_tokens":900}\n\n')
  assert.equal(records.length, before)
})

test("a work clock leaves out the time an extend reply holds to its contract, a fold's pause included, and counts again from a breach or once the session moves on", async () => {
  const clock = { at: 1000000 }
  const now = () => clock.at
  const counted = extendClock("ses_clock", { now })
  clock.at += 10000
  const reply = streaming("ses_clock", clock)
  reply.push(fold)
  await reply.read()
  // A fold's pause of 150 s, then a byte: none of it counts.
  clock.at += 150000
  reply.push(": keepalive\n\n")
  await reply.read()
  assert.equal(counted(), 10000, "only the 10 s before the reply")
  // Then nothing at all for 300 s: healthy for 180 s after its last byte, hung after that.
  clock.at += 300000
  assert.equal(counted(), 10000 + 120000)
  // The session's next request ends the reply where it stood; its healthy time stays left out.
  nextRequest("ses_clock", now)
  assert.equal(openExtend("ses_clock"), undefined)
  clock.at += 5000
  assert.equal(counted(), 10000 + 120000 + 5000)
  // Work begun earlier counts from then.
  assert.equal(extendClock("ses_other", { now, since: clock.at - 7000 })(), 7000)
  assert.equal(await extendTimer("ses_other", Number.NaN), true, "a limit that is no number is spent at once, not timed every millisecond")
})

test("a byte after a quiet past the net starts a new healthy run, and never gives back the time the quiet charged", async () => {
  const clock = { at: 5000000 }
  const now = () => clock.at
  const start = clock.at
  const counted = extendClock("ses_late", { now })
  const reply = streaming("ses_late", clock)
  reply.push(fold)
  await reply.read()
  clock.at = start + 190000
  assert.equal(counted(), 10000, "healthy for 180 s after its last byte, charged after that")
  clock.at = start + 195000
  reply.push(": keepalive\n\n")
  await reply.read()
  assert.equal(counted(), 15000, "the quiet from 180 s to 195 s stays charged")
  clock.at = start + 255000
  reply.push(": keepalive\n\n")
  await reply.read()
  assert.equal(counted(), 15000, "healthy again from the late byte on")
  reply.push("data: [DONE]\n\n")
  await reply.read()
  clock.at = start + 265000
  assert.equal(counted(), 25000, "once it ended, the same runs, then the time after it")
})

test("a clock made again for the same work, as a council turn's recovery makes one, leaves out the healthy time since that work began", async () => {
  const clock = { at: 9000000 }
  const now = () => clock.at
  const start = clock.at
  // An earlier turn's reply, before this work began, is none of its time.
  const earlier = streaming("ses_recover", clock)
  earlier.push(fold)
  await earlier.read()
  clock.at = start + 1000
  earlier.push("data: [DONE]\n\n")
  await earlier.read()
  const since = start + 2000
  clock.at = since
  const reply = streaming("ses_recover", clock)
  for (let at = since + 15000; at <= since + 300000; at += 15000) {
    clock.at = at
    reply.push(": keepalive\n\n")
    await reply.read()
  }
  assert.equal(extendClock("ses_recover", { now, since })(), 0, "five minutes of one healthy reply are not charged again")
  clock.at = since + 310000
  reply.push("data: [DONE]\n\n")
  await reply.read()
  clock.at = since + 320000
  assert.equal(extendClock("ses_recover", { now, since })(), 10000, "the time after it ended counts")
})

// T03 (evidence/release-attribution/extend-stall-review): one continuing wall or budget breach took a new
// recovery key with each byte.
test("a reply past its wall clock keeps one breach start until the first byte past it ends it, and one past its budget ends in the same read: the review watchdog's key never moves", async () => {
  const minute = 60000
  const stall = REVIEW_STALL_MINUTES * minute
  const t0 = Date.now()
  const source = { task: { state: "reviewing", phase: "reviewing", revision: 7 }, review: { createdAt: t0 - minute, sessionID: "ses_wall" },
    record: { token: "a1b2", status: "active", claimedAt: t0 - minute }, input: { stage: "frozen", status: "bound", messageID: "msg_1", createdAt: t0, dispatchedAt: t0 } }
  const key = (seen) => `stall:review:${seen.since}`
  const clock = { at: t0 }
  const reply = streaming("ses_wall", clock)
  for (let at = t0 + 15000; at <= t0 + 2460000; at += 15000) {
    clock.at = at
    reply.push(": keepalive\n\n")
    await reply.read()
  }
  const first = reviewProgress(undefined, source, 1, t0 + 2460001, stall, openExtend("ses_wall"))
  const second = reviewProgress(first, source, 1, t0 + 2470000, stall, openExtend("ses_wall"))
  assert.deepEqual([first.stalled, second.stalled, first.since, second.since], [true, true, t0 + 2460000, t0 + 2460000], "the wall clock's end, both times")
  assert.match(second.why, /still running past its 2,400 s wall clock/)
  // The next byte ends it as hung; the review keeps the same start, so it is restarted once.
  clock.at = t0 + 2475000
  reply.push(": keepalive\n\n")
  assert.equal(gatewayOutage((await reply.read().catch((error) => error)).message)?.code, "extend_wall")
  const after = reviewProgress(second, source, 1, clock.at, stall, openExtend("ses_wall"))
  assert.equal(key(after), key(first))
  // Past its budget by the gateway's count: ended in the read that brought the count.
  const budget = { at: t0 }
  const thinking = streaming("ses_budget", budget)
  budget.at = t0 + 60000
  thinking.push(': nurel-thinking {"v":2,"event":"progress","folds":1,"reasoning_tokens":170000}\n\n')
  assert.equal(gatewayOutage((await thinking.read().catch((error) => error)).message)?.code, "extend_budget")
  assert.equal(openExtend("ses_budget"), undefined, "no open reply is left for a later byte to move")
})

test("a request's whole bound ends with its answer on every path: a non-inference body read to its end, a lost connection made final, a throw before sending", async (t) => {
  const files = await gatewayFiles(t)
  const signals = []
  const replies = []
  const transport = async (url, init) => {
    signals.push(init.signal)
    return replies.shift()()
  }
  const failing = { hold: false }
  const send = connectFetch(transport, { registry: files.registry, provider: "gw", whole: 200, hold: async (session, signal) => {
    signals.push(signal)
    if (failing.hold) throw new Error("the wait for the model was stopped")
  } })
  t.after(() => releaseLeases())
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const aborted = () => signals.map((signal) => signal.aborted)
  // A non-inference request, its body read to its end: the bound goes with it.
  replies.push(() => Response.json({ object: "list", data: [] }))
  assert.deepEqual(await (await send("http://127.0.0.1:9/v1/models", { method: "GET", headers: { authorization: "Bearer nk-test" } })).json(), { object: "list", data: [] })
  mock.timers.tick(1000)
  assert.deepEqual(aborted(), [false], "no late abort after its body ended")
  // A connection lost while the reply was on its way becomes a final refusal: the bound goes at once.
  signals.length = 0
  replies.push(() => { throw new Error("socket hang up") })
  const lost = await send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" } })
  assert.equal(lost.status, 400)
  mock.timers.tick(1000)
  assert.deepEqual(aborted(), [false, false])
  // A throw before the request goes (here the outage wait): the same.
  signals.length = 0
  failing.hold = true
  await assert.rejects(send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" } }), /the wait for the model was stopped/)
  mock.timers.tick(1000)
  assert.deepEqual(aborted(), [false])
  // While a non-inference body is still being read, the bound holds.
  signals.length = 0
  failing.hold = false
  replies.push(() => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } }))
  await send("http://127.0.0.1:9/v1/models", { method: "GET", headers: { authorization: "Bearer nk-test" } })
  mock.timers.tick(201)
  assert.deepEqual(aborted(), [true], "an unfinished body is still bounded")
})

test("a non-extend reply keeps its provider's own wait between chunks where the runtime's was raised for extend replies; an extend reply waits through its fold", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-quiet-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  // 20 s between chunks of its own; its offer's view raises the runtime's wait to 180 s for extend replies.
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TEST_KEY", timeoutMs: 20000, models: {
    coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", thinking: thinkingView() } } } } } }))
  const server = scripted()
  const send = connectFetch(server.transport, { registry, provider: "gw" })
  t.after(() => releaseLeases())
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const request = () => send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" } })
  const plain = server.next({ "x-nurel-thinking": "observe" })
  const ordinary = (await request()).body.getReader()
  plain.push("data: {}\n\n")
  await ordinary.read()
  const waiting = ordinary.read().then(() => "read", (error) => error.code)
  // The read begins on the next turn; then 20 s pass with nothing.
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(20001)
  assert.equal(await settled(waiting), "ECONNRESET", "ended as the runtime ends a stream past its wait, which it retries")
  const extended = server.next(EXTEND)
  const long = (await request()).body.getReader()
  extended.push(fold)
  await long.read()
  const next = long.read()
  mock.timers.tick(100000)
  extended.push(": keepalive\n\n")
  assert.equal((await next).done, false, "100 s into a fold's pause it still streams")
  extended.end()
})

test("a gateway reply under the 30-minute bound connect gives waits that long for its first output, and once it began answering ends 180 s past its last output as a stalled answer", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-stall-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TEST_KEY", timeoutMs: 1800000, models: {
    main: { id: "@main", context: 524288, tools: true } } } } }))
  const server = scripted()
  // The whole bound the launch gives this provider: its own 30 minutes, with no thinking view to add a wall.
  const send = connectFetch(server.transport, { registry, provider: "gw", whole: 1800000 })
  t.after(() => releaseLeases())
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const data = (delta) => `data: ${JSON.stringify({ id: "stall", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  const ending = (read) => read.then((chunk) => chunk.done ? "done" : "read", (error) => gatewayOutage(error.message)?.code ?? error.code ?? error.message)
  // A plain relay, as the user's gateway answered main: no thinking mode.
  const reply = server.next({ "x-nurel-model": "deepseek" })
  const reader = (await send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@main", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" } })).body.getReader()
  reply.push(data({ role: "assistant", content: "" }))
  await reader.read()
  const prefill = reader.read()
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(600000)
  assert.equal(await settled(prefill), "pending", "ten quiet minutes before its first output: a long first prefill still waits")
  reply.push(data({ reasoning_content: "The plan needs one more milestone." }))
  assert.equal((await prefill).done, false)
  reply.push(data({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "workflow_plan_revise", arguments: "" } }] }))
  await reader.read()
  const stalled = ending(reader.read())
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(179999)
  assert.equal(await settled(stalled), "pending")
  mock.timers.tick(1)
  assert.equal(await settled(stalled), "output_stall", "180 s past its last output, not 30 minutes: a stalled answer the turn goes on from")
})

// Contract section 3.4: past wall + 60 s, or past budget + answer + 4096 tokens, the reply is hung.
test("an extend reply's own contract bounds it from its response: wall 300 under a view ceiling of 3600 ends at 360 s, and a count past its budget ends it at once, each as a broken answer the turn goes on from", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-reply-net-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TEST_KEY", timeoutMs: 120000, models: {
    coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", thinking: thinkingView() } } } } } }))
  const server = scripted()
  // The whole bound the launch gave this provider: its 120 s and the view's 3600 s ceiling with the minute of grace.
  const send = connectFetch(server.transport, { registry, provider: "gw", whole: 120000 + 3660000 })
  t.after(() => releaseLeases())
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  const request = () => send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }),
    headers: { authorization: "Bearer nk-test", "content-type": "application/json" } })
  const ending = (read) => read.then(() => "read", (error) => gatewayOutage(error.message)?.code ?? error.message)
  const short = server.next({ "x-nurel-thinking": "extend", "x-nurel-thinking-contract": "v=2; mode=extend; scope=answer; budget=131072; folds=3; wall=300; loop=tolerant; answer=32768" })
  const reader = (await request()).body.getReader()
  short.push(fold)
  await reader.read()
  for (let at = 15000; at < 360000; at += 15000) {
    mock.timers.tick(15000)
    short.push(": keepalive\n\n")
    assert.equal((await reader.read()).done, false)
  }
  const last = ending(reader.read())
  mock.timers.tick(15000)
  assert.equal(await settled(last), "extend_wall", "360 s from its response: its wall and the minute of grace, not the view's ceiling or the provider's bound")
  // Past budget + answer + 4096 tokens (131072 + 32768 + 4096) by the gateway's own count.
  const thinking = server.next(EXTEND)
  const over = (await request()).body.getReader()
  thinking.push(': nurel-thinking {"v":2,"event":"progress","folds":1,"reasoning_tokens":167936}\n\n')
  assert.equal((await over.read()).done, false, "at the net, still healthy")
  const past = ending(over.read())
  thinking.push(': nurel-thinking {"v":2,"event":"progress","folds":1,"reasoning_tokens":167937}\n\n')
  assert.equal(await settled(past), "extend_budget")
})
