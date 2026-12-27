import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { setTimeout } from "node:timers/promises"
import { readConnect } from "../src/nurel-connect.js"
import { releaseLeases } from "../src/nurel-leases.js"
import { OUTAGE, outageCleared, outageFailed, outageModel, waitForModel } from "../src/model-outage.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

for (const phase of ["initial", "due"]) for (const ending of ["stop", "abort", "stop error"]) test(`an outage ${ending} interrupts a held ${phase} metadata read`, { timeout: 6000 }, async (t) => {
  const gateway = await nurelGateway()
  const controller = new AbortController()
  const session = `ses_stop_read_${phase}_${ending}`
  const held = Promise.withResolvers()
  const state = { end: false }
  t.after(async () => {
    controller.abort()
    outageCleared(session)
    await releaseLeases()
    await gateway.close()
  })
  gateway.state.models.forEach((model) => { model.state = "offline" })
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_STOP_READ_KEY", models: { coder: { id: "@coder" } } }
  const env = { NUREL_STOP_READ_KEY: gateway.key }
  await readConnect(provider, env)
  // The due case lets the initial read finish, then holds the refresh at the retry time.
  if (phase === "due") gateway.connectReply((_entry, response) => response.writeHead(304).end())
  gateway.connectReply((_entry, response) => held.resolve(response))
  outageFailed(session, outageModel("gw/coder", provider), { kind: "engine", code: "upstream_error" }, {}, env,
    Date.now() - (phase === "due" ? OUTAGE.firstMs - 150 : 0))
  const reason = new Error(ending === "abort" ? "The user pressed Escape" : "The stop check failed")
  const waiting = waitForModel(session, { env, signal: AbortSignal.any([controller.signal, t.signal]), stop: () => {
    if (state.end && ending === "stop error") throw reason
    return state.end && ending === "stop"
  } }).then((value) => ({ value }), (error) => ({ error }))
  const response = await Promise.race([held.promise, waiting.then((result) => assert.fail(`Wait ended before the metadata read: ${JSON.stringify(result)}`))])
  const closed = once(response, "close")
  state.end = true
  if (ending === "abort") controller.abort(reason)
  // The one-second stop polling must continue while HTTP is pending, before its eight-second bound.
  const result = await Promise.race([waiting, setTimeout(1800).then(() => "still waiting")])
  assert.notEqual(result, "still waiting", "the wait ends without needing the held HTTP response")
  if (ending === "stop") assert.deepEqual(result, { value: "stopped" })
  if (ending !== "stop") assert.equal(result.error, reason)
  assert.equal(await Promise.race([closed.then(() => true), setTimeout(300).then(() => false)]), true,
    "the wait cancels its own pending metadata request")
  assert.equal(gateway.chats().length, 0)
})

for (const outcome of ["resolves", "rejects"]) test(`Escape does not wait for a pending asynchronous outage stop check that later ${outcome}`, { timeout: 6000 }, async (t) => {
  const gateway = await nurelGateway()
  const controller = new AbortController()
  const held = Promise.withResolvers()
  const checking = Promise.withResolvers()
  const session = "ses_async_outage_stop"
  t.after(async () => {
    checking.resolve(false)
    controller.abort()
    outageCleared(session)
    await releaseLeases()
    await gateway.close()
  })
  gateway.state.models.forEach((model) => { model.state = "offline" })
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_ASYNC_STOP_KEY", models: { coder: { id: "@coder" } } }
  const env = { NUREL_ASYNC_STOP_KEY: gateway.key }
  await readConnect(provider, env)
  gateway.connectReply((_entry, response) => held.resolve(response))
  outageFailed(session, outageModel("gw/coder", provider), { kind: "engine", code: "upstream_error" }, {}, env)
  const waiting = waitForModel(session, { env, signal: AbortSignal.any([controller.signal, t.signal]), stop: () => checking.promise })
    .then((value) => ({ value }), (error) => ({ error }))
  await held.promise
  const reason = new Error("The user pressed Escape while the pause state was loading")
  controller.abort(reason)
  const result = await Promise.race([waiting, setTimeout(300).then(() => "still waiting")])
  if (outcome === "resolves") checking.resolve(false)
  if (outcome === "rejects") checking.reject(new Error("The pause-state read failed after Escape"))
  await waiting
  await setTimeout(0)
  assert.deepEqual(result, { error: reason }, "Escape settles before the caller's pending stop check")
  assert.equal(gateway.chats().length, 0)
})
