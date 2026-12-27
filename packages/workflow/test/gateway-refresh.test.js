import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readLockDiagnostics, withLock } from "../src/lock.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { gatewayEvent, recheckModels } from "../src/model-sync.js"
import { cachedConnect, connectCacheWritten, connectRefreshDelay, documentKey, knownRev, readConnect, useConnectCache } from "../src/nurel-connect.js"
import { releaseLeases } from "../src/nurel-leases.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { useRuntime } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

async function fixture(t, ages = [1]) {
  useRuntime("1.19.3")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-refresh-"))
  const gateways = await Promise.all(ages.map((maxAge) => nurelGateway({ maxAge })))
  const plugins = []
  const keys = ages.map(() => `NUREL_REFRESH_${randomUUID().replaceAll("-", "").toUpperCase()}`)
  keys.forEach((name, index) => { assert.equal(process.env[name], undefined); process.env[name] = gateways[index].key })
  t.after(async () => {
    await Promise.all(plugins.map((plugin) => plugin.dispose()))
    await releaseLeases()
    await Promise.all(gateways.map((gateway) => gateway.close()))
    keys.forEach((name) => { delete process.env[name] })
    await rm(directory, { recursive: true, force: true })
    useRuntime(undefined)
  })
  const providers = gateways.map((gateway, index) => ({ kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: keys[index], timeoutMs: 20000 }))
  const registry = await providers.reduce(async (pending, provider, index) => addEndpoint(await pending, { name: `gw${index}`, provider,
    doc: (await readConnect(provider)).doc, ...(index === 0 ? { main: "@main" } : {}),
  }).registry, newRegistry())
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const start = async (options = {}) => {
    const plugin = await modelSyncPlugin({ directory, client: { tui: { showToast: async () => {} } } },
      { registry: filename, workspace: directory, gateways: providers.map((_, index) => `gw${index}`), ...options })
    plugins.push(plugin)
    return plugin
  }
  const reads = (index = 0) => gateways[index].state.requests.filter((entry) => entry.path === "/nurel/v1/connect")
  return { directory, gateways, providers, filename, registry, start, reads }
}

const windowOf = async (filename, provider = "gw0") => (await loadRegistry(filename)).providers[provider].models.main.context
const change = (gateway, window) => {
  gateway.state.rev++
  gateway.state.models.find((model) => model.alias === "pennyroyal").context = { window, max_output: 8192 }
}

test("Connect no-store on 200 and 304 evicts just that document while the active sync still applies it", async (t) => {
  const context = await fixture(t, [30, 30])
  const [provider, other] = context.providers
  const gateway = context.gateways[0]
  const file = path.join(context.directory, "connect-cache.json")
  await useConnectCache(file)
  t.after(() => useConnectCache(undefined))
  const persisted = async () => {
    await connectCacheWritten()
    return JSON.parse(await readFile(file, "utf8")).documents
  }
  const saved = await readConnect(provider)
  assert.ok((await persisted())[documentKey(provider)])
  const headers = { "Cache-Control": "private, no-store" }
  gateway.connectReply((entry, res) => res.writeHead(304, headers).end())
  assert.deepEqual((await readConnect(provider)).doc, saved.doc)
  assert.equal(context.reads().at(-1).headers["if-none-match"], saved.etag)
  assert.equal(cachedConnect(provider), undefined)
  assert.equal((await persisted())[documentKey(provider)], undefined)
  assert.ok((await persisted())[documentKey(other)])

  const doc = structuredClone(saved.doc)
  doc.rev++
  doc.models.find((model) => model.alias === "pennyroyal").context.window = 131072
  gateway.connectReply((entry, res) => res.writeHead(200, { ...headers, etag: '"private"' }).end(JSON.stringify(doc)))
  await recheckModels(context.filename, { gatewaysOnly: true, force: true })
  assert.equal(await windowOf(context.filename), 131072)
  assert.equal(context.reads().at(-1).headers["if-none-match"], undefined)
  assert.equal(cachedConnect(provider), undefined)
  assert.ok(connectRefreshDelay(provider) > 0)
  assert.equal((await persisted())[documentKey(provider)], undefined)
  await useConnectCache(file)
  assert.equal(cachedConnect(provider), undefined)
  await readConnect(provider)
  assert.equal(context.reads().at(-1).headers["if-none-match"], undefined)
  assert.ok((await persisted())[documentKey(provider)])

  gateway.connectReply((entry, res) => res.writeHead(403, headers).end())
  await assert.rejects(readConnect(provider), { status: 403 })
  assert.equal(cachedConnect(provider), undefined)
  assert.equal((await persisted())[documentKey(provider)], undefined)
  assert.ok((await persisted())[documentKey(other)])
})

test("an event just after a completed check waits for a fresh document rather than reusing the cooldown result", { timeout: 7000 }, async (t) => {
  const context = await fixture(t)
  await recheckModels(context.filename, { gatewaysOnly: true, force: true })
  const before = context.reads().length
  change(context.gateways[0], 131072)
  await gatewayEvent(context.filename, { type: "role.changed", rev: 8, role: "main" })
  assert.equal(await windowOf(context.filename), 131072)
  assert.equal(context.reads().length, before + 1)
})

test("events during an old HTTP read coalesce into one later read", { timeout: 7000 }, async (t) => {
  const context = await fixture(t)
  const held = []
  const snapshot = (await readConnect(context.providers[0])).doc
  context.gateways[0].connectReply((_entry, response) => held.push(response))
  const pending = recheckModels(context.filename, { gatewaysOnly: true, force: true })
  await until(() => held.length === 1)
  change(context.gateways[0], 131072)
  const events = Array.from({ length: 12 }, () => gatewayEvent(context.filename, { type: "connect.changed", rev: 8 }))
  const before = context.reads().length
  held[0].writeHead(200, { "content-type": "application/json", etag: '"r7"' }).end(JSON.stringify(snapshot))
  await Promise.all([pending, ...events])
  assert.equal(await windowOf(context.filename), 131072)
  assert.equal(context.reads().length, before + 1, "the event burst needs exactly one follow-up GET")
  assert.equal(context.reads().at(-1).headers["if-none-match"], '"r7"')
})

test("the actual root owner honors each advertised age and reschedules after a 200 or 304", { timeout: 10000 }, async (t) => {
  const context = await fixture(t, [1, 4])
  await context.start()
  await until(async () => (await readLockDiagnostics(`${context.filename}.models.lock`)).current?.pid === process.pid)
  const before = context.reads().length
  const slow = context.reads(1).length
  context.gateways[0].state.maxAge = 2
  change(context.gateways[0], 131072)
  await until(async () => await windowOf(context.filename) === 131072, 1800)
  assert.equal(context.reads().length, before + 1)
  assert.equal(context.reads(1).length, slow, "the slower gateway is still fresh")
  await timers.setTimeout(1100)
  assert.equal(context.reads().length, before + 1, "the new two-second age replaces the original one-second cadence")
  await until(() => context.reads().length === before + 2, 1800)
  await timers.setTimeout(150)
  assert.equal(context.reads().length, before + 2, "304 renews freshness without an immediate extra read")
  assert.equal(context.reads().at(-1).headers["if-none-match"], '"r8"')
  await until(() => context.reads(1).length === slow + 1, 1500)
})

test("disposing the root cancels its held metadata request and releases ownership", { timeout: 6000 }, async (t) => {
  const context = await fixture(t)
  const held = []
  context.gateways[0].connectReply((_entry, response) => held.push(response))
  const plugin = await context.start({ gatewayIntervalMs: 25 })
  await until(() => held.length === 1)
  await plugin.dispose()
  await until(() => held[0].destroyed, 1200)
  assert.equal(await withLock(`${context.filename}.models.lock`, () => "released", { timeoutMs: 100 }), "released")
  const before = context.reads().length
  context.gateways[0].emit("connect.changed", { reason: "state" })
  await timers.setTimeout(100)
  assert.equal(context.reads().length, before)
})

test("a waiting root takes over promptly after the old refresh owner disposes", { timeout: 6000 }, async (t) => {
  const context = await fixture(t)
  const first = await context.start()
  await until(async () => (await readLockDiagnostics(`${context.filename}.models.lock`)).current?.pid === process.pid)
  const before = (await readLockDiagnostics(`${context.filename}.models.lock`)).current.generation
  await context.start()
  await first.dispose()
  await until(async () => {
    const holder = (await readLockDiagnostics(`${context.filename}.models.lock`)).current
    return holder?.pid === process.pid && holder.released !== true && holder.generation > before
  }, 1800)
  await assert.rejects(withLock(`${context.filename}.models.lock`, () => {}, { timeoutMs: 0 }), (error) => error.code === "NUREL_LOCK_TIMEOUT")
})

test("a slow general scan cannot write an older gateway document over a newer gateway-only scan", { timeout: 7000 }, async (t) => {
  const context = await fixture(t)
  const held = []
  const server = createServer((request, response) => { held.push(response) })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  context.registry.providers.slow = { kind: "openai-compatible", baseURL: `http://127.0.0.1:${server.address().port}/v1`, models: { wide: { id: "wide", context: 65536, tools: true } } }
  await saveRegistry(context.filename, context.registry)
  // The older scan must have a real change to apply, so it reaches the registry lock.
  change(context.gateways[0], 262144)
  const before = context.reads().length
  const pending = recheckModels(context.filename)
  await until(() => held.length > 0 && context.reads().length > before)
  // The old metadata response completes while the unrelated listing stays held.
  await timers.setTimeout(50)
  change(context.gateways[0], 131072)
  await gatewayEvent(context.filename, { type: "connect.changed", rev: 8 })
  assert.equal(await windowOf(context.filename), 131072)
  held.forEach((response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "wide" }] })))
  await pending
  assert.equal(await windowOf(context.filename), 131072)
})

test("an older HTTP response cannot replace the latest cached document or its freshness", async (t) => {
  const context = await fixture(t, [4])
  const old = (await readConnect(context.providers[0])).doc
  const held = []
  context.gateways[0].connectReply((_entry, response) => held.push(response))
  const pending = readConnect(context.providers[0])
  await until(() => held.length === 1)
  change(context.gateways[0], 131072)
  const fresh = await readConnect(context.providers[0])
  held[0].writeHead(200, { "content-type": "application/json", etag: '"r7"' }).end(JSON.stringify(old))
  assert.equal(await pending, fresh)
  assert.equal(cachedConnect(context.providers[0]), fresh)
  assert.equal(knownRev(context.providers[0]), 8)
  assert.ok(connectRefreshDelay(context.providers[0]) > 3500)
})

test("failed periodic reads back off, then a 304 restores the document's advertised cadence", { timeout: 10000 }, async (t) => {
  const context = await fixture(t)
  const failures = []
  for (const index of [0, 1]) context.gateways[0].connectReply((_entry, response) => {
    failures.push(performance.now())
    response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "not_ready" } }))
  })
  const before = context.reads().length
  await context.start()
  await until(() => failures.length === 2, 2800)
  assert.ok(failures[1] - failures[0] >= 950, "a failed due document must not spin")
  await timers.setTimeout(1100)
  assert.equal(context.reads().length, before + 2, "the second failure waits two seconds")
  await until(() => context.reads().length === before + 3, 1600)
  await until(() => connectRefreshDelay(context.providers[0]) > 500)
  const read = cachedConnect(context.providers[0])
  await until(() => context.reads().length === before + 4, 1500)
  assert.equal(cachedConnect(context.providers[0]), read, "304 retains the same cached document")
  assert.equal(knownRev(context.providers[0]), 7)
})

test("disposing before ownership finishes acquiring cannot strand the models lock", async (t) => {
  const context = await fixture(t)
  const plugin = await context.start()
  await plugin.dispose()
  assert.equal(await withLock(`${context.filename}.models.lock`, () => "free", { timeoutMs: 200 }), "free")
  const before = context.reads().length
  await timers.setTimeout(100)
  assert.equal(context.reads().length, before)
})

test("disposing one root does not cancel a refresh another caller joined", async (t) => {
  const context = await fixture(t)
  const held = []
  context.gateways[0].connectReply((_entry, response) => held.push(response))
  const plugin = await context.start({ gatewayIntervalMs: 25 })
  await until(() => held.length === 1)
  const joined = recheckModels(context.filename, { gatewaysOnly: true, refresh: true })
  await plugin.dispose()
  assert.equal(held[0].destroyed, false)
  const doc = structuredClone(cachedConnect(context.providers[0]).doc)
  doc.rev++
  doc.models.find((model) => model.alias === "pennyroyal").context.window = 131072
  held[0].writeHead(200, { "content-type": "application/json", etag: '"r8"' }).end(JSON.stringify(doc))
  assert.equal((await joined).error, undefined)
  assert.equal(await windowOf(context.filename), 131072)
})

test("a canceled queued invalidation makes no request after the current read finishes", async (t) => {
  const context = await fixture(t)
  const held = []
  const doc = cachedConnect(context.providers[0]).doc
  context.gateways[0].connectReply((_entry, response) => held.push(response))
  const pending = recheckModels(context.filename, { gatewaysOnly: true, force: true })
  await until(() => held.length === 1)
  const stop = new AbortController()
  const queued = gatewayEvent(context.filename, { type: "connect.changed" }, { signal: stop.signal })
  stop.abort()
  assert.ok((await queued).error)
  const before = context.reads().length
  held[0].writeHead(200, { "content-type": "application/json", etag: '"r7"' }).end(JSON.stringify(doc))
  await pending
  await timers.setTimeout(100)
  assert.equal(context.reads().length, before)
})

test("a scan cannot apply a document after its credential binding changes", async (t) => {
  const context = await fixture(t)
  const held = []
  const doc = structuredClone(cachedConnect(context.providers[0]).doc)
  doc.rev++
  doc.models.find((model) => model.alias === "pennyroyal").context.window = 131072
  context.gateways[0].connectReply((_entry, response) => held.push(response))
  const pending = recheckModels(context.filename, { gatewaysOnly: true, force: true })
  await until(() => held.length === 1)
  process.env[context.providers[0].apiKeyEnv] = "nk-different-person"
  held[0].writeHead(200, { "content-type": "application/json", etag: '"r8"' }).end(JSON.stringify(doc))
  await pending
  assert.equal(await windowOf(context.filename), 524288)
})

test("a connect read retains the key binding captured when the caller starts it", async (t) => {
  const context = await fixture(t)
  change(context.gateways[0], 131072)
  const pending = readConnect(context.providers[0])
  process.env[context.providers[0].apiKeyEnv] = "nk-different-person"
  const fresh = await pending
  assert.equal(fresh.doc.rev, 8)
  assert.equal(cachedConnect(context.providers[0]), undefined)
  assert.equal(cachedConnect(context.providers[0], { [context.providers[0].apiKeyEnv]: context.gateways[0].key }), fresh)
})

async function until(check, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!await check()) {
    assert.ok(Date.now() < deadline, "the real refresh state did not arrive within its bound")
    await timers.setTimeout(10)
  }
}
