import { test } from "node:test"
import assert from "node:assert/strict"
import { capacityReader, capacitySummary } from "../src/connect-capacity.js"
import { cachedConnect, readConnect } from "../src/nurel-connect.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

const offer = { mode: "shadow", in_use: 1, waiting: 0, background_starts: 2, reason: "reserve" }

test("coalesces roles and aliases, isolates discovery and tolerates missing or broken telemetry", async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const provider = { baseURL: gateway.url + "/v1", apiKeyEnv: "TEST_KEY" }
  const env = { TEST_KEY: gateway.key }
  const discovery = await readConnect(provider, env)
  const model = gateway.state.models[0]
  model.capacity = offer
  gateway.state.models[1].capacity = offer
  let time = 0
  const read = capacityReader({ env, now: () => time })
  const controller = new AbortController()
  const cancelled = read(provider, "@coder", controller.signal)
  const pending = Promise.all(["@coder", "@reviewer", model.alias].map((id) => read(provider, id)))
  controller.abort()
  await assert.rejects(cancelled, /abort/i)
  const replies = await pending
  assert.ok(replies.every((item) => item.starts === 2 && item.view === replies[0].view))
  assert.equal(await read(provider, gateway.state.models[2].alias), undefined)
  const views = () => gateway.state.requests.filter((entry) => entry.search === "?view=capacity")
  assert.equal(views().length, 1)
  assert.equal(views()[0].headers["if-none-match"], undefined)
  assert.equal(cachedConnect(provider, env), discovery)
  assert.equal(discovery.doc.models[0].capacity, undefined)
  for (const capacity of [undefined, {}, { ...offer, background_starts: -1 }, { ...offer, mode: "future" }]) {
    model.capacity = capacity
    time += 5000
    assert.equal(await read(provider, "@coder"), undefined)
  }
  model.capacity = offer
  time += 5000
  gateway.connectReply((entry, response) => response.destroy())
  assert.equal(await read(provider, "@coder"), undefined)
  time += 4999
  assert.equal(await read(provider, "@coder"), undefined)
  time++
  assert.equal((await read(provider, "@coder")).starts, 2)
  env.TEST_KEY = "expired"
  assert.equal(await read(provider, "@coder"), undefined)
  assert.equal(views().length, 8)
})

test("24 simulated hours of capacity changes never accumulate starts or poll for each worker", async () => {
  const provider = { baseURL: "https://example.invalid/v1", apiKeyEnv: "TEST_KEY" }
  let time = 0
  let reads = 0
  const read = capacityReader({ env: { TEST_KEY: "test" }, now: () => time, transport: async () => {
    reads++
    return Response.json({ schema: "nurel.connect/v1", roles: { creative: ["a"] }, models: [
      { alias: "a", state: "ready", capacity: { ...offer, background_starts: reads % 3 } },
    ] })
  } })
  for (let wave = 1; wave <= 17280; wave++) {
    const hint = await read(provider, "@creative")
    assert.equal(hint.starts, wave % 3)
    assert.equal(hint.view.spent, 0)
    hint.view.spent = hint.starts
    time += 4999
    assert.equal((await read(provider, "a")).view, hint.view)
    time++
  }
  assert.equal(reads, 17280)
})

test("a stalled body times out and restarting the reader discards both failures and spent starts", { timeout: 10000 }, async (t) => {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const provider = { baseURL: gateway.url, apiKeyEnv: "TEST_KEY" }
  const options = { env: { TEST_KEY: gateway.key } }
  gateway.connectReply((entry, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.write("{")
  })
  const read = capacityReader(options)
  assert.equal(await read(provider, "@coder"), undefined)
  gateway.state.models[0].capacity = offer
  const first = await capacityReader(options)(provider, "@coder")
  first.view.spent = 2
  gateway.state.models[0].capacity = { ...offer, background_starts: 0 }
  const fresh = await capacityReader(options)(provider, "@coder")
  assert.equal(fresh.starts, 0)
  assert.equal(fresh.view.spent, 0)
})

test("only explicit backend IDs split allowances, including after partial telemetry or role changes", async () => {
  const provider = { baseURL: "https://example.invalid/v1", apiKeyEnv: "TEST_KEY" }
  let time = 0
  const models = ["a", "a", "b"].map((backend_id, i) => ({ alias: "m" + i, state: "ready", capacity: { ...offer, backend_id } }))
  const roles = { coder: ["m0"], creative: ["m1"], reviewer: ["m2"] }
  const read = capacityReader({ env: { TEST_KEY: "test" }, now: () => time, transport: async () => Response.json({ schema: "nurel.connect/v1", roles, models }) })
  const first = await read(provider, "@coder")
  first.view.spent++
  assert.equal((await read(provider, "@creative")).view, first.view)
  assert.equal((await read(provider, "m2")).view.spent, 0)
  roles.coder = ["m2"]
  time += 5000
  assert.equal((await read(provider, "@coder")).view.backend, "b")
  delete models[0].capacity.backend_id
  time += 5000
  assert.equal((await read(provider, "m1")).view, (await read(provider, "m2")).view)
})

test("capacity separates prompt processing from queueing and keeps old reports compatible", () => {
  const summary = (prefill_p50_ms) => capacitySummary("test", { models: [{ alias: "a", state: "ready",
    capacity: { ...offer, queue_p95_ms: 0, prefill_p50_ms, backend_id: "opaque-group" } }] })
  assert.match(summary(29895), /queue p95 0 ms.*prompt processing p50 29895 ms/)
  assert.doesNotMatch(summary(29895), /opaque-group/)
  for (const missing of [undefined, null, -1, "100"]) assert.doesNotMatch(summary(missing), /prompt processing/)
})
