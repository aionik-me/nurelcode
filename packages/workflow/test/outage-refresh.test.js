import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { readConnect } from "../src/nurel-connect.js"
import { releaseLeases } from "../src/nurel-leases.js"
import { outageCleared, outageFailed, outageModel, outageWait, waitForModel } from "../src/model-outage.js"

test("one gateway event refreshes equivalent outage waiters once while a cancelled waiter leaves the others serving", { timeout: 120000 }, async (t) => {
  const gateway = await nurelGateway()
  const controllers = Array.from({ length: 8 }, () => new AbortController())
  const sessions = controllers.map((_, index) => `ses_refresh_${index}`)
  t.after(async () => {
    controllers.forEach((controller) => controller.abort())
    sessions.forEach(outageCleared)
    await releaseLeases()
    await gateway.close()
  })
  const until = async (condition) => {
    const end = Date.now() + 60000
    while (!condition() && Date.now() < end) await setTimeout(10)
    assert.ok(condition(), "The local gateway reached the synchronization point")
  }
  gateway.state.models.forEach((model) => { model.state = "offline" })
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_REFRESH_TEST_KEY", models: {
    coder: { id: "@coder", context: 262144, tools: true, gateway: { role: "coder", serves: "qwen36" } },
  } }
  const env = { NUREL_REFRESH_TEST_KEY: gateway.key }
  const initial = await readConnect(provider, env)
  const reads = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect" && entry.search === "?view=thinking").length
  // Equivalent configuration values, not one shared provider/env object, identify these waits. Each
  // failure is dated ten minutes on (its clock), so that no wait reaches its own next try (5 s after
  // it) however long a loaded machine takes here: only the event reads the gateway again.
  const waiting = sessions.map((session, index) => {
    outageFailed(session, outageModel("gw/coder", structuredClone(provider)), { kind: "engine", code: "upstream_error" }, {}, { ...env }, Date.now() + 600000)
    return waitForModel(session, { env: { ...env }, signal: AbortSignal.any([controllers[index].signal, t.signal, AbortSignal.timeout(90000)]) })
      .then((value) => ({ value }), (error) => ({ error }))
  })
  // Initial reads may also be shared; synchronize subscriptions without prescribing their count, and
  // count from once each waiting session has its first read back (a read sets whether the gateway was
  // reachable), so that no first read still on its way is counted as the event's.
  await until(() => gateway.state.streams.size === 1 && sessions.every((session) => outageWait(session).unreachable !== undefined))
  const before = reads()
  const held = { responses: [], released: false }
  gateway.state.models.find((model) => model.alias === "qwen36").state = "ready"
  gateway.state.rev++
  const doc = { ...initial.doc, rev: gateway.state.rev, models: gateway.state.models }
  const answer = (response) => {
    if (!response.destroyed) response.writeHead(200, { "content-type": "application/json", etag: gateway.state.etag() }).end(JSON.stringify(doc))
  }
  Array.from({ length: 16 }).forEach(() => gateway.connectReply((entry, response) => {
    if (entry.search !== "?view=thinking" || held.released) return answer(response)
    held.responses.push(response)
  }))
  gateway.emit("connect.changed", { reason: "state" })
  await until(() => held.responses.length > 0)
  controllers[0].abort(new Error("this waiter was cancelled"))
  // The cancelled waiter has ended before the held reads are answered.
  await waiting[0]
  held.released = true
  held.responses.forEach(answer)
  const ended = await Promise.all(waiting)
  assert.equal(ended[0].error?.message, "this waiter was cancelled")
  assert.deepEqual(ended.slice(1).map((result) => result.value), Array(7).fill("serving"))
  assert.equal(gateway.chats().length, 0, "No inference is needed to refresh model availability")
  console.log(JSON.stringify({ waiters: 8, cancelled: 1, serving: 7, oneEventThinkingReads: reads() - before }))
  assert.equal(reads() - before, 1, "One shared gateway event fetches its thinking-view document once, not once per waiting session")
})
