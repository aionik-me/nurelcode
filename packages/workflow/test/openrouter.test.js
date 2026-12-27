import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { accountLine, accountProblem, creditFetch, readAccount } from "../src/openrouter.js"
import { saveKey, savedMessage } from "../src/ui/key-model.js"
import { connectFetch } from "../src/nurel-leases.js"
import { providerBounds } from "../src/reply-bounds.js"
import { providerTimeouts } from "../src/engine/index.js"
import { doctor } from "../src/endpoints.js"
import { connectAgents, connectionAgents, connectionServers } from "../src/connector.js"
import { connectionRecord } from "../src/connect-status.js"
import { providerStatus } from "../src/providers-view.js"
import { RUNTIME } from "../src/engine/index.js"
import { runtimeFetch } from "./fixtures/runtime-provider-fetch.js"

const KEY = "sk-or-fixture-key"
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// A loopback stand-in for OpenRouter's API: route(request, response, body) answers each request, and
// requests lists what it was asked (no key is ever kept, only whether one came).
async function openrouter(t, route) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    requests.push({ method: request.method, path: request.url, keyed: request.headers.authorization === `Bearer ${KEY}`, body })
    if (request.headers.authorization !== `Bearer ${KEY}`) return response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "No auth credentials found", code: 401 } }))
    route(request, response, body)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return { baseURL: `http://127.0.0.1:${server.address().port}/api/v1`, requests }
}

const account = (data, credits) => (request, response) => {
  if (request.url === "/api/v1/key") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }))
  if (request.url === "/api/v1/credits" && credits) return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: credits }))
  if (request.url === "/api/v1/credits") return response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Only management keys", code: 403 } }))
  if (request.url === "/api/v1/models") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "vendor/cloud" }] }))
  response.writeHead(404).end()
}

test("a key is checked against OpenRouter's account for it, not the public model list, and its credit is read", async (t) => {
  const api = await openrouter(t, account({ label: "sk-or-v1-abc...", limit: 10, limit_remaining: 2.5, usage: 7.5, is_free_tier: false }, { total_credits: 20, total_usage: 15.8 }))
  const provider = { kind: "openrouter", baseURL: api.baseURL, apiKeyEnv: "OPENROUTER_API_KEY", models: {} }
  const read = await readAccount(provider, { OPENROUTER_API_KEY: KEY })
  assert.deepEqual(read, { label: "sk-or-v1-abc...", limit: 10, remaining: 2.5, usage: 7.5, freeTier: false, credits: 4.2 })
  assert.equal(accountLine(read), "$4.20 credit · key limit $10.00, $2.50 left")
  assert.equal(accountProblem("openrouter", read), undefined)
  assert.match(accountProblem("openrouter", { ...read, credits: 0 }), /credit is used up .* add credit at https:\/\/openrouter.ai\/settings\/credits/)
  assert.match(accountProblem("openrouter", { ...read, credits: undefined, remaining: 0 }), /reached its spending limit/)
  assert.deepEqual(api.requests.map((request) => [request.method, request.path]), [["GET", "/api/v1/key"], ["GET", "/api/v1/credits"]], "account metadata only, never a prompt")
  // The set key dialog: a wrong key is refused and not saved; the right one is saved with the account's words.
  const saved = new Map()
  const store = { where: "the fixture store", set: async (name, value) => { saved.set(name, value) } }
  const target = { name: "OPENROUTER_API_KEY", label: "OpenRouter", provider }
  const check = (checked, env) => readAccount(checked, env)
  assert.match((await saveKey(target, "sk-or-wrong", { env: {}, store, check })).refused, /OpenRouter refused this key/)
  assert.equal(saved.size, 0)
  const result = await saveKey(target, ` ${KEY}\n`, { env: {}, store, check })
  assert.equal(saved.get("OPENROUTER_API_KEY"), KEY)
  assert.match(savedMessage(target, result), /OpenRouter accepts it \(\$4\.20 credit · key limit \$10\.00, \$2\.50 left\)/)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY))
  // Without a management key the balance is unknown, and the key's own limit is what is shown.
  const plain = await openrouter(t, account({ label: "x", limit: null, limit_remaining: null, usage: 3.1, is_free_tier: true }))
  assert.equal(accountLine(await readAccount({ ...provider, baseURL: plain.baseURL }, { OPENROUTER_API_KEY: KEY })), "$3.10 used, no key limit · free tier")
})

// The provider fetch an OpenRouter model's requests go through in the runtime: the runtime's own
// bounds (runtimeFetch) over NurelCode's lifetime owner (connectFetch) over the credit note.
async function chain(t, route, { timeoutMs = 1500, ceiling } = {}) {
  const api = await openrouter(t, route)
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-openrouter-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const provider = { kind: "openrouter", baseURL: api.baseURL, apiKeyEnv: "OPENROUTER_API_KEY", timeoutMs, models: { cloud: { id: "vendor/cloud", tools: true, context: 131072 } } }
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { openrouter: provider } }))
  const connect = connectFetch(creditFetch(fetch, "openrouter"), { registry, provider: "openrouter" })
  t.after(() => connect.release())
  const bounds = providerBounds(provider, ceiling)
  const send = runtimeFetch(connect, providerTimeouts(bounds.bound, bounds.whole, bounds.between))
  return { api, send: () => send(`${api.baseURL}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", "x-session-affinity": "ses_openrouter_fixture" },
    body: JSON.stringify({ model: "vendor/cloud", stream: true, messages: [{ role: "user", content: "Hello" }] }) }) }
}

const frame = (value) => `data: ${JSON.stringify(value)}\n\n`
const chunk = (delta, finish = null) => frame({ id: "gen-1", object: "chat.completion.chunk", model: "vendor/cloud", choices: [{ index: 0, delta, finish_reason: finish }] })

test("OpenRouter's refusals and stream shapes through the provider fetch: 402 says what to do, 429 and a mid-stream error pass, keep-alive comments hold a reply", { timeout: 20000 }, async (t) => {
  await t.test("402 insufficient credit", async (t) => {
    const route = (request, response) => response.writeHead(402, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message: "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 1200.", code: 402 } }))
    const answer = await (await chain(t, route)).send()
    assert.equal(answer.status, 402)
    const message = (await answer.json()).error.message
    assert.match(message, /OpenRouter refused the request for want of credit \(402: This request requires more credits/)
    assert.match(message, /add credit at https:\/\/openrouter\.ai\/settings\/credits/)
    assert.match(message, /nurelcode generation set openrouter\/ALIAS --max-output TOKENS/)
  })
  await t.test("429 rate limited", async (t) => {
    const body = { error: { message: "Rate limit exceeded: free-models-per-min", code: 429, metadata: { headers: { "X-RateLimit-Reset": "1796350868000" } } } }
    const answer = await (await chain(t, (request, response) => response.writeHead(429, { "content-type": "application/json", "retry-after": "7" }).end(JSON.stringify(body)))).send()
    assert.equal(answer.status, 429, "the runtime sees the status it retries")
    assert.equal(answer.headers.get("retry-after"), "7")
    assert.deepEqual(await answer.json(), body, "a refusal other than 402 passes unchanged")
  })
  await t.test("an error chunk after the reply began", async (t) => {
    const route = (request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(chunk({ role: "assistant", content: "Partial" }))
      response.end(frame({ id: "gen-1", object: "chat.completion.chunk", error: { code: 502, message: "Provider disconnected" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }) + "data: [DONE]\n\n")
    }
    const text = await (await (await chain(t, route)).send()).text()
    assert.match(text, /"content":"Partial"/)
    assert.match(text, /"error":\{"code":502,"message":"Provider disconnected"\}/, "the error event reaches the SDK, which ends the reply with it")
  })
  await t.test("keep-alive comments before the first token", async (t) => {
    const route = (request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      // OpenRouter's processing comments come while the upstream provider thinks.
      const beats = [200, 400, 600, 800, 1000]
      beats.forEach((ms) => setTimeout(() => response.destroyed || response.write(": OPENROUTER PROCESSING\n\n"), ms))
      setTimeout(() => response.destroyed || response.end(chunk({ content: "Done." }, "stop") + "data: [DONE]\n\n"), 1200)
    }
    const text = await (await (await chain(t, route)).send()).text()
    assert.match(text, /OPENROUTER PROCESSING/)
    assert.match(text, /Done\./)
  })
})

test("a launch's own checks probe only servers the user runs; a hosted API is probed only on request", async (t) => {
  const api = await openrouter(t, (request, response) => {
    if (request.url === "/api/v1/models") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "vendor/cloud" }] }))
    response.writeHead(200, { "content-type": "text/event-stream" }).end(chunk({ content: "no marker" }, "stop") + "data: [DONE]\n\n")
  })
  const registry = structuredClone(example)
  registry.providers.openrouter = { ...registry.providers.openrouter, baseURL: api.baseURL, models: { cloud: { id: "vendor/cloud", tools: true, context: 131072, contextMode: "manual", output: 8192 } } }
  registry.main = "openrouter/cloud"
  const env = { OPENROUTER_API_KEY: KEY }
  const unmetered = await doctor(registry, "unmetered", env)
  assert.deepEqual(unmetered.map((item) => [item.model, item.ok, item.streaming]), [["openrouter/cloud", true, undefined]])
  assert.deepEqual(api.requests.map((request) => request.path), ["/api/v1/models"], "no chat request was billed")
  const probed = await doctor(registry, true, env)
  assert.equal(probed[0].ok, false, "an explicit --probe sends the chat probe")
  assert.ok(api.requests.some((request) => request.path === "/api/v1/chat/completions"))
})

test("a launch checks OpenRouter by the key's account: the server is ready with its credit, and a used-up account is a launch note", async (t) => {
  const api = await openrouter(t, account({ label: "x", limit: null, limit_remaining: null, usage: 20, is_free_tier: false }, { total_credits: 20, total_usage: 20 }))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-openrouter-launch-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const executable = path.join(directory, "runtime.cjs")
  await writeFile(executable, `#!${process.execPath}\nconsole.log("${RUNTIME.version}")\n`, { mode: 0o700 })
  const filename = path.join(directory, "workflow.json")
  const data = structuredClone(example)
  data.providers = { openrouter: { ...data.providers.openrouter, baseURL: api.baseURL, models: { cloud: { id: "vendor/cloud", name: "Cloud", tools: true, context: 131072, contextMode: "manual", output: 8192 } } } }
  data.main = "openrouter/cloud"
  data.council = { members: {}, settings: {} }
  await writeFile(filename, JSON.stringify(data))
  const host = new URL(api.baseURL).host
  assert.deepEqual(connectionServers(data, {}), [{ host, checked: false }], "without its key OpenRouter is not checked")
  const env = { OPENROUTER_API_KEY: KEY }
  const record = connectionRecord(connectionAgents(data), { servers: connectionServers(data, env) })
  assert.equal(record.servers[host].state, "connecting")
  const published = []
  await connectAgents({ registry: data, record, publish: (current) => { published.push(structuredClone(current)) }, filename, executable, env, transport: fetch, signal: new AbortController().signal, intervalMs: 1 })
  assert.equal(record.servers[host].state, "ready")
  assert.deepEqual(record.servers[host].account, { label: "x", limit: null, remaining: null, usage: 20, freeTier: false, credits: 0 })
  assert.equal(record.agents.nurel.state, "ready")
  assert.ok(JSON.stringify(record.warnings ?? published.at(-1)).includes("OpenRouter credit is used up"), "the launch says the account cannot pay")
  const [row] = providerStatus({ providers: data.providers, connections: record.servers, now: Date.now() })
  assert.equal(row.state, "ready")
  assert.equal(accountLine(row.account), "$0.00 credit · $20.00 used, no key limit")
  assert.ok(api.requests.every((request) => request.method === "GET"), "only metadata was read")
})

// A hosted provider's bound is the wait for headers and between chunks; only a ceiling bounds the whole
// request. Its bound here is 500 ms and the ceiling 4 s (in place of the 3 minutes and the hour), so
// a reply streaming for 1.5 s ran past the whole-request bound it used to have.
test("a hosted provider's healthy reply streams past its bound; a stalled one still ends at it", { timeout: 20000 }, async (t) => {
  const fast = { timeoutMs: 500, ceiling: 4000 }
  assert.deepEqual(providerBounds({ kind: "openrouter", timeoutMs: 300 }, 4000), { bound: 300, whole: 4000, between: 300 })
  assert.deepEqual(providerBounds({ kind: "openrouter", timeoutMs: 300000, models: {} }), { bound: 300000, whole: 3600000, between: 300000 }, "OpenRouter's default bound no longer caps a reply")
  assert.deepEqual(providerBounds({ kind: "ollama" }), { bound: 1800000, whole: 1800000, between: 1800000 }, "a local server keeps its prefill bound")
  const steady = (frames, every) => (request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    frames.forEach((text, index) => setTimeout(() => response.destroyed || response.write(text), index * every))
    setTimeout(() => response.destroyed || response.end(chunk({}, "stop") + "data: [DONE]\n\n"), frames.length * every)
  }
  await t.test("text streaming for five times the bound", async (t) => {
    const text = await (await (await chain(t, steady(Array.from({ length: 15 }, (_, n) => chunk({ content: `part ${n}. ` })), 100), fast)).send()).text()
    assert.match(text, /part 14\./)
    assert.match(text, /\[DONE\]/)
  })
  await t.test("a long tool call's arguments, as many events", async (t) => {
    const call = chunk({ tool_calls: [{ index: 0, id: "call_write", type: "function", function: { name: "write", arguments: "" } }] })
    const parts = Array.from({ length: 14 }, (_, n) => chunk({ tool_calls: [{ index: 0, function: { arguments: n === 0 ? '{"content":"' : "x".repeat(200) } }] }))
    const text = await (await (await chain(t, steady([call, ...parts, chunk({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] })], 100), fast)).send()).text()
    assert.equal((text.match(/xxxx/g) ?? []).length, 13 * 50)
  })
  await t.test("one large tool-call event whose bytes arrive slowly", async (t) => {
    // The bytes of one data line still on its way are progress, though no whole event has come yet: a
    // comment goes on each second they keep arriving (src/reply-stream.js ARRIVING), within this 1.5 s
    // bound, for a line that takes 3.75 s.
    const line = chunk({ tool_calls: [{ index: 0, id: "call_write", type: "function", function: { name: "write", arguments: JSON.stringify({ content: "y".repeat(3000) }) } }] })
    const pieces = Array.from({ length: 15 }, (_, n) => line.slice(n * Math.ceil(line.length / 15), (n + 1) * Math.ceil(line.length / 15)))
    const text = await (await (await chain(t, steady([chunk({ role: "assistant", content: "" }), ...pieces], 250), { timeoutMs: 1500, ceiling: 8000 })).send()).text()
    assert.ok(text.includes("y".repeat(3000)))
    assert.match(text, /: nurel-arriving/, "the runtime saw the bytes arrive")
  })
  await t.test("a reply that stops sending", async (t) => {
    const stalled = (request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write(chunk({ content: "Started" }))
    }
    const started = Date.now()
    await assert.rejects((await (await chain(t, stalled, fast)).send()).text())
    assert.ok(Date.now() - started < 2000, `ended by the wait between chunks, not the ceiling (${Date.now() - started} ms)`)
  })
})
