import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { setTimeout } from "node:timers/promises"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { cachedConnect, readConnect } from "../src/nurel-connect.js"
import { onConnectChanged, releaseLeases } from "../src/nurel-leases.js"
import { outageCleared, outageFailed, outageModel, waitForModel } from "../src/model-outage.js"

test("a later state event during an outage refresh is not lost when the configuration revision stays the same", { timeout: 7000 }, async (t) => {
  const gateway = await nurelGateway()
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_OUTAGE_GUARD_KEY", models: {
    coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", serves: "qwen36" } },
  } }
  const env = { NUREL_OUTAGE_GUARD_KEY: gateway.key }
  const controller = new AbortController()
  const events = []
  const seen = Promise.withResolvers()
  const unsubscribe = onConnectChanged(provider, (event) => {
    events.push(event)
    if (events.length === 2) seen.resolve()
  }, env)
  t.after(async () => {
    controller.abort()
    unsubscribe()
    outageCleared("ses_outage_freshness_guard")
    await releaseLeases()
    await gateway.close()
  })
  gateway.state.models.forEach((model) => { model.state = "offline" })
  const old = structuredClone((await readConnect(provider, env)).doc)
  outageFailed("ses_outage_freshness_guard", outageModel("gw/coder", provider), { kind: "engine", code: "upstream_error" }, {}, env)
  const waiting = waitForModel("ses_outage_freshness_guard", {
    env, signal: AbortSignal.any([controller.signal, t.signal, AbortSignal.timeout(4000)]),
  }).then((value) => ({ value }), (error) => ({ error }))
  await until(() => gateway.state.streams.size === 1 && gateway.state.requests.filter((entry) => entry.search === "?view=thinking").length >= 2)
  const held = []
  gateway.connectReply((_entry, response) => held.push(response))
  gateway.emit("connect.changed", { reason: "state" })
  await until(() => held.length === 1)
  const ready = structuredClone(old)
  ready.models.find((model) => model.alias === "qwen36").state = "ready"
  gateway.connectReply((_entry, response) => response.writeHead(200, { "content-type": "application/json", etag: '"state-ready"' }).end(JSON.stringify(ready)))
  // State events can arrive without a configuration revision change. An event
  // arriving during an old read must still cause a fresh read, queued or parallel.
  gateway.emit("connect.changed", { reason: "state" })
  await seen.promise
  held[0].writeHead(200, { "content-type": "application/json", etag: '"state-offline"' }).end(JSON.stringify(old))
  assert.deepEqual(await waiting, { value: "serving" })
  assert.equal(events[0].rev, events[1].rev)
  assert.equal(cachedConnect(provider, env).doc.models.find((model) => model.alias === "qwen36").state, "ready")
  assert.equal(gateway.chats().length, 0)
})

test("an invalid credential cannot join another credential's in-flight connect read", { timeout: 6000 }, async (t) => {
  const gateway = await nurelGateway()
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_OUTAGE_GUARD_KEY" }
  const env = { NUREL_OUTAGE_GUARD_KEY: gateway.key }
  const other = { NUREL_OUTAGE_GUARD_KEY: "fixture-wrong-key" }
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    await gateway.close()
  })
  const initial = await readConnect(provider, env)
  const held = []
  gateway.connectReply((_entry, response) => held.push(response))
  const signal = AbortSignal.any([controller.signal, t.signal, AbortSignal.timeout(3000)])
  const good = readConnect(structuredClone(provider), { ...env }, undefined, { signal }).then((value) => ({ value }), (error) => ({ error }))
  await until(() => held.length === 1)
  await assert.rejects(readConnect(structuredClone(provider), other, undefined, { signal }), { status: 401 })
  assert.equal(cachedConnect(provider, other), undefined)
  assert.equal(held[0].destroyed, false, "the refused read does not cancel the other credential's request")
  held[0].writeHead(200, { "content-type": "application/json", etag: '"valid-person"' }).end(JSON.stringify(initial.doc))
  assert.equal((await good).value.doc.rev, initial.doc.rev)
  assert.equal(cachedConnect(provider, env).doc.rev, initial.doc.rev)
  assert.equal(gateway.chats().length, 0)
})

test("one shared gateway event reads each credential's document once and resumes only its serving waiters", { timeout: 7000 }, async (t) => {
  const state = { ready: false, requests: [], streams: new Set() }
  const keys = ["fixture-person-first", "fixture-person-second"]
  const server = createServer((request, response) => {
    state.requests.push({ url: request.url, authorization: request.headers.authorization })
    if (!keys.some((key) => request.headers.authorization === `Bearer ${key}`))
      return response.writeHead(401).end()
    if (request.url === "/nurel/v1/events") {
      response.writeHead(200, { "content-type": "text/event-stream" }).write(": connected\n\n")
      state.streams.add(response)
      response.once("close", () => state.streams.delete(response))
      return
    }
    if (request.url !== "/nurel/v1/connect?view=thinking") return response.writeHead(404).end()
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      schema: "nurel.connect/v1", rev: 7, roles: { coder: ["qwen36"] }, models: [{
        alias: "qwen36", roles: ["coder"], state: state.ready && request.headers.authorization === `Bearer ${keys[0]}` ? "ready" : "offline",
        context: { window: 262144, max_output: 16384 }, caps: { tools: true },
      }],
    }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const provider = { kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: "NUREL_EVENT_PERSON_KEY", models: {
    coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", serves: "qwen36" } },
  } }
  const envs = keys.map((key) => ({ NUREL_EVENT_PERSON_KEY: key }))
  const controllers = Array.from({ length: 4 }, () => new AbortController())
  const sessions = controllers.map((_, index) => `ses_event_key_${index}`)
  const seen = []
  // Same gateway/key-variable binding, distinct credential values. The actual
  // stream dispatches the same event object to both identities' listeners.
  const unsubscribe = envs.map((env) => onConnectChanged(provider, (event) => seen.push(event), env))
  t.after(async () => {
    controllers.forEach((controller) => controller.abort())
    unsubscribe.forEach((stop) => stop())
    sessions.forEach(outageCleared)
    await releaseLeases()
    state.streams.forEach((stream) => stream.destroy())
    server.closeAllConnections()
    server.close()
    await once(server, "close")
  })
  await Promise.all(envs.map((env) => readConnect(provider, env)))
  const ended = []
  const waiting = sessions.map((session, index) => {
    const env = envs[index < 2 ? 0 : 1]
    outageFailed(session, outageModel("gw/coder", structuredClone(provider)), { kind: "engine", code: "upstream_error" }, {}, env)
    return waitForModel(session, { env: { ...env }, signal: AbortSignal.any([controllers[index].signal, t.signal, AbortSignal.timeout(4000)]) })
      .then((value) => (ended[index] = { value }), (error) => (ended[index] = { error }))
  })
  const reads = (key) => state.requests.filter((entry) => entry.url === "/nurel/v1/connect?view=thinking" && entry.authorization === `Bearer ${key}`).length
  await until(() => state.streams.size === 1 && keys.every((key) => reads(key) >= 2))
  await setTimeout(30)
  const before = keys.map(reads)
  state.ready = true
  state.streams.forEach((stream) => stream.write('id: credential-fixture:1\nevent: connect.changed\ndata: {"type":"connect.changed","rev":7,"reason":"state"}\n\n'))
  assert.deepEqual(await Promise.all(waiting.slice(0, 2)), [{ value: "serving" }, { value: "serving" }])
  assert.equal(seen.length, 2)
  assert.equal(seen[0], seen[1], "both identities receive the exact same event object")
  console.log(JSON.stringify({ identities: 2, waiters: 4, sameEventObject: seen[0] === seen[1], eventReadsByIdentity: keys.map((key, index) => reads(key) - before[index]) }))
  assert.deepEqual(keys.map((key, index) => reads(key) - before[index]), [1, 1], "one event reads once per credential identity")
  assert.equal(cachedConnect(provider, envs[1]).doc.models[0].state, "offline")
  assert.equal(ended[2], undefined)
  assert.equal(ended[3], undefined)
  controllers.slice(2).forEach((controller) => controller.abort(new Error("second identity cancelled")))
  assert.deepEqual((await Promise.all(waiting.slice(2))).map((outcome) => outcome.error?.message), Array(2).fill("second identity cancelled"))
  assert.equal(state.requests.filter((entry) => entry.url.includes("completions")).length, 0)
})

async function until(condition) {
  const end = Date.now() + 2000
  while (!condition() && Date.now() < end) await setTimeout(10)
  assert.ok(condition(), "The private HTTP/SSE fixture reached the synchronization point")
}
