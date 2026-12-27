import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { getEventListeners } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { connectFetch, releaseLeases } from "../src/nurel-leases.js"
import { saveRegistry } from "../src/registry.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-lease-cancel-"))
  const gateway = await nurelGateway()
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: `NUREL_CANCEL_${randomUUID().replaceAll("-", "").toUpperCase()}` }
  const env = { [provider.apiKeyEnv]: gateway.key }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry)
  const send = connectFetch(fetch, { registry: filename, provider: "gw", env })
  const held = []
  const pending = []
  const resume = () => held.forEach(({ entry, response }) => {
    if (response.destroyed || response.writableEnded) return
    response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateway.place(entry.body)))
  })
  t.after(async () => {
    resume()
    await Promise.allSettled(pending)
    await send.release()
    await releaseLeases()
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  const hold = () => gateway.leaseReply((entry, response) => held.push({ entry, response }))
  const request = (signal) => {
    const response = send(`${gateway.url}/v1/chat/completions`, { method: "POST", signal, headers: {
      authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-agent": "nurel", "x-session-affinity": "ses_cancel",
    }, body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "Reply once." }] }) })
      .then(async (response) => { await response.text(); return response })
    response.catch(() => {})
    pending.push(response)
    return response
  }
  const leases = () => gateway.leaseRequests().filter((entry) => entry.method === "POST" && entry.path === "/nurel/v1/leases")
  return { gateway, send, hold, held, resume, request, leases }
}

async function settled(promise) {
  return Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), timers.setTimeout(500).then(() => ({ waiting: true }))])
}

test("an already canceled call starts no gateway events, lease or inference", async (t) => {
  const context = await fixture(t)
  const reason = new DOMException("Private canceled turn", "AbortError")
  await assert.rejects(context.request(AbortSignal.abort(reason)), (error) => error === reason)
  assert.equal(context.leases().length, 0)
  assert.equal(context.gateway.chats().length, 0)
  assert.equal(context.gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/events").length, 0)
})

test("canceling while a lease is being placed ends the caller promptly and cleanup returns a late lease", async (t) => {
  const context = await fixture(t)
  context.hold()
  const stop = new AbortController()
  const pending = context.request(stop.signal)
  await until(() => context.held.length === 1)
  const reason = new DOMException("Private canceled turn", "AbortError")
  stop.abort(reason)
  assert.equal((await settled(pending)).error, reason)
  assert.equal(getEventListeners(stop.signal, "abort").length, 0)
  assert.equal(context.gateway.chats().length, 0)
  await context.send.release()
  context.resume()
  await until(() => context.gateway.leaseRequests().some((entry) => entry.method === "DELETE"))
  assert.equal(context.gateway.state.leases.size, 0)
  assert.equal(context.gateway.chats().length, 0)
})

test("canceling one caller keeps a shared lease placement alive for the other", async (t) => {
  const context = await fixture(t)
  context.hold()
  const stop = new AbortController()
  const canceled = context.request(stop.signal)
  await until(() => context.held.length === 1)
  const other = context.request()
  await timers.setTimeout(25)
  const reason = new DOMException("Private canceled caller", "AbortError")
  stop.abort(reason)
  assert.equal((await settled(canceled)).error, reason)
  assert.equal(context.leases().length, 1)
  context.resume()
  assert.equal((await other).status, 200)
  assert.equal(context.gateway.chats().length, 1)
  assert.equal(context.gateway.state.leases.size, 1)
})

test("a canceled turn can reuse the background lease on its next turn while its connection stays alive", async (t) => {
  const context = await fixture(t)
  context.hold()
  const stop = new AbortController()
  const pending = context.request(stop.signal)
  await until(() => context.held.length === 1)
  stop.abort(new DOMException("Private canceled turn", "AbortError"))
  assert.equal((await settled(pending)).error?.name, "AbortError")
  context.resume()
  await until(() => context.gateway.state.leases.size === 1)
  assert.equal((await context.request()).status, 200)
  assert.equal(context.leases().length, 1)
  assert.equal(context.gateway.chats().length, 1)
})

test("canceling and releasing a connection prevents its pending lease request from dispatching inference", async (t) => {
  const context = await fixture(t)
  context.hold()
  const stop = new AbortController()
  const pending = context.request(stop.signal)
  await until(() => context.held.length === 1)
  stop.abort()
  await context.send.release()
  assert.equal((await settled(pending)).error?.name, "AbortError")
  context.resume()
  await until(() => context.gateway.leaseRequests().some((entry) => entry.method === "DELETE"))
  assert.equal(context.gateway.chats().length, 0)
  assert.equal(context.gateway.state.leases.size, 0)
})

test("a later call can reuse a released connection without the old placement replacing its lease", async (t) => {
  const context = await fixture(t)
  context.hold()
  const stop = new AbortController()
  const pending = context.request(stop.signal)
  await until(() => context.held.length === 1)
  stop.abort()
  await context.send.release()
  assert.equal((await settled(pending)).error?.name, "AbortError")
  assert.equal((await context.request()).status, 200)
  const current = [...context.gateway.state.leases.keys()][0]
  context.resume()
  await until(() => context.gateway.leaseRequests().some((entry) => entry.method === "DELETE"))
  assert.deepEqual([...context.gateway.state.leases.keys()], [current])
  assert.equal(context.gateway.chats().length, 1)
  assert.equal(context.gateway.chats()[0].headers["x-nurel-lease"], current)
})

async function until(check, timeout = 3000) {
  const end = performance.now() + timeout
  while (!await check()) {
    assert.ok(performance.now() < end, "the private lease state did not arrive within its bound")
    await timers.setTimeout(10)
  }
}
