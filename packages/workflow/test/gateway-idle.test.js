import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { readConnect } from "../src/nurel-connect.js"
import { agentBudget, connectFetch, onConnectChanged, onRoleChanged, releaseLeases } from "../src/nurel-leases.js"
import { saveRegistry } from "../src/registry.js"
import { useRuntime } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

async function fixture(t) {
  useRuntime("1.19.3")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-idle-"))
  const gateway = await nurelGateway()
  const key = `NUREL_IDLE_${randomUUID().replaceAll("-", "").toUpperCase()}`
  assert.equal(process.env[key], undefined)
  process.env[key] = gateway.key
  const stops = []
  const connections = []
  const plugins = []
  t.after(async () => {
    stops.forEach((stop) => stop())
    await Promise.all(plugins.map((plugin) => plugin.dispose?.()))
    await Promise.all(connections.map((send) => send.release()))
    await releaseLeases()
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
    delete process.env[key]
    useRuntime(undefined)
  })
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: key }
  const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider)).doc, main: "@main" }).registry
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const subscribe = (listener = () => {}, role = false) => {
    const stop = (role ? onRoleChanged : onConnectChanged)(provider, listener)
    stops.push(stop)
    return stop
  }
  const connect = () => {
    const send = connectFetch(fetch, { registry: filename, provider: "gw" })
    connections.push(send)
    return { send, request: async (model = "@main", session = `ses_${key}`, agent = "nurel") => {
      const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", headers: {
        authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-agent": agent,
        ...(session ? { "x-session-affinity": session } : {}),
      }, body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Reply once." }] }) })
      await response.text()
      return response
    } }
  }
  const start = async (child = false) => {
    const plugin = await modelSyncPlugin({ directory: child ? path.join(directory, "child") : directory, client: { tui: { showToast: async () => {} } } },
      { registry: filename, workspace: directory, gateways: ["gw"] })
    plugins.push(plugin)
    return plugin
  }
  const reads = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/events")
  return { directory, filename, gateway, provider, subscribe, connect, start, reads, session: `ses_${key}` }
}

test("the last subscriber closes the stream; another subscriber keeps the same stream alive", async (t) => {
  const context = await fixture(t)
  const seen = []
  const first = context.subscribe()
  const last = context.subscribe((event) => seen.push(event), true)
  await until(() => context.gateway.state.streams.size === 1)
  first()
  context.gateway.emit("role.changed", { role: "main" })
  await until(() => seen.length === 1)
  assert.equal(context.reads().length, 1)
  last()
  await until(() => context.gateway.state.streams.size === 0, 500)
  await timers.setTimeout(1200)
  assert.equal(context.reads().length, 1, "an unused gateway must not reconnect")
})

test("unsubscribing before response headers cancels that event request", async (t) => {
  const context = await fixture(t)
  const held = []
  context.gateway.eventReply((_entry, response) => held.push(response))
  const stop = context.subscribe()
  await until(() => held.length === 1)
  stop()
  await until(() => held[0].destroyed, 500)
  await timers.setTimeout(1200)
  assert.equal(context.reads().length, 1)
})

test("unsubscribing during reconnect backoff cancels the scheduled retry", async (t) => {
  const context = await fixture(t)
  const stop = context.subscribe()
  await until(() => context.gateway.state.streams.size === 1)
  context.gateway.drop()
  await until(() => context.gateway.state.streams.size === 0)
  stop()
  await timers.setTimeout(1300)
  assert.equal(context.reads().length, 1)
})

test("a live agent retains role events after the last metadata subscriber leaves", async (t) => {
  const context = await fixture(t)
  const stop = context.subscribe()
  const agent = context.connect()
  await agent.request()
  await until(() => context.gateway.state.streams.size === 1)
  stop()
  context.gateway.emit("role.changed", { role: "main", to: "swift-small", context: { window: 65536, max_output: 1024 } })
  await until(() => agentBudget(context.session)?.window === 65536)
  assert.equal(context.gateway.state.streams.size, 1)
  await agent.send.release()
  await until(() => context.gateway.state.streams.size === 0, 500)
})

test("releasing one agent keeps another's lease and the shared event stream", async (t) => {
  const context = await fixture(t)
  const first = context.connect()
  const last = context.connect()
  await first.request()
  await last.request("@coder", `${context.session}_other`)
  await until(() => context.gateway.state.streams.size === 1)
  await first.send.release()
  assert.equal(context.gateway.state.leases.size, 1)
  assert.equal(context.gateway.state.streams.size, 1)
  context.gateway.emit("role.changed", { role: "coder", to: "swift-small", context: { window: 65536, max_output: 1024 } })
  await until(() => agentBudget(`${context.session}_other`)?.window === 65536)
  await last.send.release()
  assert.equal(context.gateway.state.leases.size, 0)
  await until(() => context.gateway.state.streams.size === 0, 500)
})

test("an auxiliary connection with no lease closes its event stream when released", async (t) => {
  const context = await fixture(t)
  const agent = context.connect()
  await agent.request("@main", context.session, "title")
  await until(() => context.gateway.state.streams.size === 1)
  assert.equal(context.gateway.state.leases.size, 0)
  await agent.send.release()
  await until(() => context.gateway.state.streams.size === 0, 500)
})

test("a role event during the first lease-less budget lookup survives the old document", async (t) => {
  const context = await fixture(t)
  const held = []
  context.gateway.connectReply((_entry, response) => held.push(response))
  context.gateway.leaseReply((_entry, _response, refuse) => refuse(429, "lease_limit"))
  const agent = context.connect()
  await agent.request()
  await until(() => held.length === 1 && context.gateway.state.streams.size === 1)
  await agent.request("@coder")
  context.gateway.emit("role.changed", { role: "coder", to: "swift-small", context: { window: 65536, max_output: 1024 } })
  await until(() => agentBudget(context.session)?.window === 65536)
  held[0].writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: context.gateway.state.models }))
  await timers.setTimeout(100)
  assert.equal(agentBudget(context.session).requested, "@coder")
  assert.equal(agentBudget(context.session).window, 65536)
  assert.equal(context.reads().length, 1)
})

test("a lease-less model switch keeps one stream until the connection is released", async (t) => {
  const context = await fixture(t)
  context.gateway.leaseReply((_entry, _response, refuse) => refuse(429, "lease_limit"))
  const agent = context.connect()
  await agent.request()
  await until(() => context.gateway.state.streams.size === 1)
  await agent.request("@coder")
  context.gateway.emit("role.changed", { role: "coder", to: "swift-small", context: { window: 65536, max_output: 1024 } })
  await until(() => agentBudget(context.session)?.window === 65536)
  assert.equal(context.reads().length, 1)
  await agent.send.release()
  await until(() => context.gateway.state.streams.size === 0, 500)
})

test("the real root plugin closes its unused event stream on disposal", async (t) => {
  const context = await fixture(t)
  const plugin = await context.start()
  await until(() => context.gateway.state.streams.size === 1)
  await plugin.dispose()
  await until(() => context.gateway.state.streams.size === 0, 500)
  await timers.setTimeout(1200)
  assert.equal(context.reads().length, 1)
})

test("a fresh subscription resumes the cursor without leaving an unused stream open", async (t) => {
  const context = await fixture(t)
  const seen = []
  const first = context.subscribe((event) => seen.push(event))
  await until(() => context.gateway.state.streams.size === 1)
  const before = context.gateway.emit("connect.changed", { reason: "state" })
  await until(() => seen.length === 1)
  first()
  await until(() => context.gateway.state.streams.size === 0, 500)
  context.gateway.emit("connect.changed", { reason: "state" })
  const last = context.subscribe((event) => seen.push(event))
  await until(() => seen.length === 2)
  assert.equal(context.reads().length, 2)
  assert.equal(context.reads().at(-1).headers["last-event-id"], before.id)
  last()
  await until(() => context.gateway.state.streams.size === 0, 500)
})

for (const shared of [false, true]) test(`a child plugin releases its connection${shared ? " while another agent keeps running" : " and unused stream"}`, async (t) => {
  const context = await fixture(t)
  const other = shared ? context.connect() : undefined
  if (other) await other.request()
  const child = await context.start(true)
  const config = { provider: { gw: { models: { main: { id: "@main" } }, options: {} } } }
  await child.config(config)
  const response = await config.provider.gw.options.fetch(`${context.gateway.url}/v1/chat/completions`, { method: "POST", headers: {
    authorization: `Bearer ${context.gateway.key}`, "content-type": "application/json", "x-nurel-agent": "nurel", "x-session-affinity": `${context.session}_child`,
  }, body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "Reply once." }] }) })
  await response.text()
  await until(() => context.gateway.state.streams.size === 1)
  assert.equal(context.gateway.state.leases.size, shared ? 2 : 1)
  await child.dispose?.()
  assert.equal(context.gateway.state.leases.size, shared ? 1 : 0)
  if (shared) {
    assert.equal(context.gateway.state.streams.size, 1)
    context.gateway.emit("role.changed", { role: "main", to: "swift-small", context: { window: 65536, max_output: 1024 } })
    await until(() => agentBudget(context.session)?.window === 65536)
    await other.send.release()
  }
  await until(() => context.gateway.state.streams.size === 0, 500)
})

async function until(check, timeout = 3000) {
  const end = performance.now() + timeout
  while (!await check()) {
    assert.ok(performance.now() < end, "the real gateway lifecycle did not settle within its bound")
    await timers.setTimeout(10)
  }
}
