import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { saveRegistry } from "../src/registry.js"
import { gatewayMessage, gatewayFailure } from "../src/nurel-connect.js"
import { gatewayFetch } from "../src/model-sync.js"
import { ROOT, KEY, fixture, provider, gatewayRegistry, folder } from "./fixtures/nurel-gateway.js"

test("gateway errors read as what to do, keeping the gateway's own words", async () => {
  const gateway = provider()
  const failure = async (status, name, headers = {}) => gatewayFailure(new Response(JSON.stringify(await fixture(name)), { status, headers }))
  assert.equal(gatewayMessage(await failure(401, "error-401"), gateway),
    `The nurel gateway at ${new URL(ROOT).hostname} refused the key in NUREL_CONNECT_KEY (unauthorized: a valid user key is required). Save your key with nurelcode key set NUREL_CONNECT_KEY, then restart NurelCode.`)
  assert.match(gatewayMessage({ status: 403, code: "forbidden", model: "@main" }, gateway), /does not allow this for your key \(forbidden\).*Trying again will not help/)
  assert.match(gatewayMessage({ ...await failure(404, "error-404-model"), model: "no-such-model" }, gateway), /does not offer no-such-model to you \(model_not_found: model 'no-such-model' not found\)\. NurelCode rereads what it offers; use a role \(@main, @coder, @reviewer\)/)
  const resident = await failure(503, "error-503-not-resident", { "retry-after": "5", "x-nurel-dispatched": "false" })
  assert.deepEqual([resident.retryAfter, resident.dispatched, resident.resident], [5, false, []])
  assert.match(gatewayMessage({ ...resident, model: "deepseek" }, gateway), /^Deepseek is not loaded on the nurel gateway at .* \(not_resident: .*\)\. Loaded: none\. Use a role such as @coder, which the gateway sends to a model that is loaded\.$/)
  assert.match(gatewayMessage({ status: 503, code: "not_resident", resident: ["qwen36", "ornith"], model: "deepseek" }, gateway), /Loaded: qwen36, ornith\. Use a role such as @coder, which the gateway sends to a model that is loaded, or one of those models\./)
  assert.equal(gatewayMessage({ status: 503, code: "queue_timeout", message: "queue full", retryAfter: 3 }, gateway), `The nurel gateway at ${new URL(ROOT).hostname} could not take the request now (queue_timeout: queue full); it asks to wait 3 s before trying again.`)
  assert.match(gatewayMessage({ status: 502, code: "upstream_error", dispatched: true }, gateway), /failed after it received the request \(upstream_error\); no reply came back, so no tool of it ran\.$/)
  assert.match(gatewayMessage({ status: 400, code: "capability", model: "@coder" }, gateway), /No model behind @coder .* can do what this request needs/)
})

test("a gateway error keeps its status, code and the headers retries go by, with a message for the user; an engine's own error is left alone", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, await gatewayRegistry())
  const answers = []
  const request = gatewayFetch(async () => answers.shift(), { registry: filename, provider: "nurel", env: { NUREL_CONNECT_KEY: KEY }, recheck: async () => {} })
  const post = (body) => request(`${ROOT}/v1/chat/completions`, { method: "POST", body: JSON.stringify(body) })
  answers.push(new Response(JSON.stringify(await fixture("error-503-not-resident")), { status: 503, headers: { "content-type": "application/json", "retry-after": "7", "x-nurel-dispatched": "false" } }))
  const failed = await post({ model: "deepseek", messages: [] })
  const body = await failed.json()
  assert.deepEqual([failed.status, failed.headers.get("retry-after"), failed.headers.get("x-nurel-dispatched"), body.error.code, body.error.type, body.resident],
    [503, "7", "false", "not_resident", "server_error", { aliases: [] }])
  assert.match(body.error.message, /^Deepseek is not loaded on the nurel gateway at .*\. Use a role such as @coder/)
  const engine = { error: { code: 500, message: "engine crashed", type: "server_error" } }
  answers.push(new Response(JSON.stringify(engine), { status: 500, headers: { "content-type": "application/json", "x-nurel-dispatched": "true" } }))
  assert.deepEqual(await (await post({ model: "@main", messages: [] })).json(), engine)
  answers.push(new Response(JSON.stringify(await fixture("error-401")), { status: 401, headers: { "content-type": "application/json" } }))
  assert.match((await (await post({ model: "@main", messages: [] })).json()).error.message, /Save your key with nurelcode key set NUREL_CONNECT_KEY, then restart NurelCode\./)
  // The Anthropic shape on /v1/messages keeps its shape.
  answers.push(new Response(JSON.stringify({ type: "error", error: { type: "permission_error", message: "no", code: "forbidden" } }), { status: 403 }))
  const anthropic = await (await request(`${ROOT}/v1/messages`, { method: "POST", body: JSON.stringify({ model: "@main" }) })).json()
  assert.deepEqual([anthropic.type, anthropic.error.type, anthropic.error.code], ["error", "permission_error", "forbidden"])
  assert.match(anthropic.error.message, /does not allow this for your key \(forbidden: no\)/)
})

test("a gateway error's text never reads like a 5xx the runtime would retry: no port, no status, masked numbers", () => {
  const gateway = { kind: "nurel", baseURL: "http://gpu-box:5000/v1", apiKeyEnv: "NUREL_CONNECT_KEY" }
  const text = gatewayMessage({ status: 401, code: "unauthorized", message: "upstream said 503 earlier" }, gateway)
  assert.match(text, /^The nurel gateway at gpu-box refused the key in NUREL_CONNECT_KEY \(unauthorized: upstream said 5xx earlier\)/)
  assert.doesNotMatch(text, /\b5\d\d\b|5000/)
})
