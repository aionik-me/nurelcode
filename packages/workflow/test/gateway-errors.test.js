import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { gatewayFailure, gatewayMessage, readRoles } from "../src/nurel-connect.js"
import { connectFetch, gatewayRefusal, releaseLeases } from "../src/nurel-leases.js"
import { saveRegistry } from "../src/registry.js"
import { KEY, gatewayRegistry, run } from "./fixtures/nurel-gateway.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

async function errors(t) {
  const replies = []
  const server = createServer((_request, response) => {
    const reply = replies.shift()
    response.writeHead(reply?.status ?? 503, { "content-type": "application/json", ...reply?.headers })
      .end(JSON.stringify({ error: { code: reply?.status === 502 ? "upstream_error" : "queue_timeout", message: "Private gateway unavailable", type: "server_error" } }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const provider = { kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: "NUREL_ERROR_KEY" }
  const get = async (headers = {}, status) => {
    replies.push({ headers, status })
    return fetch(`${provider.baseURL}/failure`)
  }
  return { provider, replies, get }
}

for (const value of [undefined, "", "garbage"]) test(`a ${value === undefined ? "missing" : value === "" ? "blank" : "malformed"} retry hint stays absent`, async (t) => {
  const context = await errors(t)
  const failure = await gatewayFailure(await context.get(value === undefined ? {} : { "retry-after": value }))
  assert.equal(Object.hasOwn(failure, "retryAfter"), false)
  assert.doesNotMatch(gatewayMessage(failure, context.provider), /asks to wait/)
})

test("numeric retry hints preserve zero and fractions, and HTTP dates describe their remaining delay", async (t) => {
  const context = await errors(t)
  for (const value of ["0", "0.25", "3"]) assert.equal((await gatewayFailure(await context.get({ "retry-after": value }))).retryAfter, Number(value))
  const future = new Date(Date.now() + 5000).toUTCString()
  const read = await gatewayFailure(await context.get({ "retry-after": future }))
  assert.ok(read.retryAfter > 3 && read.retryAfter <= 5, JSON.stringify(read))
  assert.equal((await gatewayFailure(await context.get({ "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT" }))).retryAfter, 0)
})

for (const value of [undefined, "", "False", "0", "false, true", "true,false", "TRUE"]) test(`dispatch marker ${JSON.stringify(value) ?? "missing"} provides no dispatch proof`, async (t) => {
  const context = await errors(t)
  const failure = await gatewayFailure(await context.get(value === undefined ? {} : { "x-nurel-dispatched": value }))
  assert.equal(Object.hasOwn(failure, "dispatched"), false)
})

test("the two exact dispatch markers retain their distinct evidence", async (t) => {
  const context = await errors(t)
  for (const value of ["true", "false"]) assert.equal((await gatewayFailure(await context.get({ "x-nurel-dispatched": value }))).dispatched, value === "true")
})

test("502 messages distinguish confirmed dispatch, refusal and missing evidence", async (t) => {
  const context = await errors(t)
  const unknown = gatewayMessage(await gatewayFailure(await context.get({}, 502)), context.provider)
  assert.match(unknown, /cannot confirm whether a model received/)
  assert.doesNotMatch(unknown, /failed after it received|no model received/)
  const refused = gatewayMessage(await gatewayFailure(await context.get({ "x-nurel-dispatched": "false" }, 502)), context.provider)
  assert.match(refused, /no model received/)
  assert.doesNotMatch(refused, /failed after it received/)
  assert.match(gatewayMessage(await gatewayFailure(await context.get({ "x-nurel-dispatched": "true" }, 502)), context.provider), /failed after it received/)
})

test("the real roles CLI does not invent an immediate retry instruction", async (t) => {
  const context = await errors(t)
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-error-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  const registry = await gatewayRegistry()
  registry.providers.nurel = { ...registry.providers.nurel, baseURL: context.provider.baseURL, apiKeyEnv: context.provider.apiKeyEnv }
  await saveRegistry(filename, registry)
  context.replies.push({})
  const result = await run(["--registry", filename, "connect", "roles"], { cwd: directory, env: { NUREL_ERROR_KEY: KEY, XDG_CONFIG_HOME: path.join(directory, "config") } })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /could not take the request now/)
  assert.doesNotMatch(result.stderr, /asks to wait|nk-test/)
  context.replies.push({})
  await assert.rejects(readRoles(context.provider, { NUREL_ERROR_KEY: KEY }), (error) => !/asks to wait/.test(error.message))
})

for (const marker of [undefined, "False", "0", "false,true", "true", "false"]) test(`final inference diagnostics retain dispatch evidence ${JSON.stringify(marker) ?? "missing"}`, async (t) => {
  const gateway = await nurelGateway()
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-error-final-"))
  const filename = path.join(directory, "registry.json")
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  await saveRegistry(filename, registry)
  const send = connectFetch(fetch, { registry: filename, provider: "nurel", env: { NUREL_CONNECT_KEY: gateway.key } })
  t.after(async () => { await send.release(); await releaseLeases(); await gateway.close(); await rm(directory, { recursive: true, force: true }) })
  gateway.reply((_entry, response) => response.writeHead(503, { "content-type": "application/json", "retry-after": marker === "false" ? "31" : "0",
    ...(marker === undefined ? {} : { "x-nurel-dispatched": marker }),
  }).end(JSON.stringify({ error: { code: "loading", message: "Private failure" } })))
  const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.key}`, "x-session-affinity": "ses_errors" },
    body: JSON.stringify({ model: "@main", messages: [{ role: "user", content: "Reply once." }], stream: true }) })
  const message = (await response.json()).error.message
  assert.equal(gateway.chats().length, 1)
  assert.equal(response.status, 400)
  assert.equal(gatewayRefusal(response), marker === "false")
  if (marker === "false") return assert.match(message, /no model received/)
  if (marker === "true") return assert.match(message, /reached a model/)
  assert.match(message, /cannot confirm whether a model received/)
  assert.doesNotMatch(message, /request reached a model|no model received/)
})
