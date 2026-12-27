import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { connectAgents, connectionAgents, connectionFile, connectionPublisher, connectionServers, watchConnections } from "../src/connector.js"
import { connectionRecord } from "../src/connect-status.js"
import { providerProbe, providerStatus } from "../src/providers-view.js"
import { keyStore } from "../src/keys.js"
import { keyIssues, missionLog, providerLine } from "../src/ui/mission-model.js"
import { saveKey, savedMessage } from "../src/ui/key-model.js"
import { RUNTIME } from "../src/engine/index.js"
import { KEY, fakeGateway, folder, gatewayRegistry } from "./fixtures/nurel-gateway.js"

// Set key (src/ui/key-dialog.jsx, src/ui/key-model.js): a gateway whose key this machine lacks is a
// missing key wherever providers show; the key typed into set key is checked, saved in a private key
// store and taken up by the launch's checks once the store changed, never shown or written anywhere else.

const until = async (condition, label, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("set key keeps a gateway's HTTP 403 refusal out of the key store and never announces a saved key", async (t) => {
  const directory = await folder(t)
  const server = createServer((request, response) => {
    response.writeHead(403, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ error: { code: "forbidden", message: "This key lacks the requested scope" } }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve))
    server.closeAllConnections()
    await closed
  })
  const provider = { kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: "FORBIDDEN_KEY", models: {} }
  const env = { XDG_CONFIG_HOME: directory, NURELCODE_KEY_STORE: "file" }
  const result = await saveKey({ name: "FORBIDDEN_KEY", label: "Private gateway", provider }, "dummy-forbidden", { env,
    saved: async () => assert.fail("a refused key cannot be announced as saved") })
  assert.match(result.refused, /^Private gateway refused this key, so nothing was saved\./)
  assert.equal(result.problem, undefined)
  assert.equal(await keyStore({ env }).get("FORBIDDEN_KEY"), undefined)
})

test("a gateway whose key is missing offers set key; the key typed there is checked, saved and taken up by the running checks without a restart, and never shown", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const data = await gatewayRegistry()
  data.providers.nurel.baseURL = `${gateway.url}/v1`
  const filename = path.join(directory, "workflow.json")
  await writeFile(filename, JSON.stringify(data))
  const executable = path.join(directory, "runtime.cjs")
  await writeFile(executable, `#!${process.execPath}\nconsole.log("${RUNTIME.version}")\n`, { mode: 0o700 })
  // This process's key store is a private folder's file; the key is in no environment.
  const env = { XDG_CONFIG_HOME: directory, NURELCODE_KEY_STORE: "file" }
  const file = await connectionFile(directory)
  const publish = connectionPublisher(file)
  const record = connectionRecord(connectionAgents(data), { servers: connectionServers(data) })
  const stop = new AbortController()
  t.after(() => stop.abort())
  await connectAgents({ registry: data, record, publish, filename, executable, env, transport: fetch, signal: stop.signal, intervalMs: 1 })
  const host = new URL(gateway.url).host
  assert.equal(record.servers[host].state, "unreachable")
  assert.match(record.servers[host].reason, /Missing NUREL_CONNECT_KEY/)

  // Every view of the providers names the key and, over ssh, the machine it is missing on.
  const missing = providerStatus({ providers: data.providers, connections: record.servers, machine: "ada@linuxbox" })[0]
  assert.equal(missing.missingKey, "NUREL_CONNECT_KEY")
  assert.equal(missing.error, "Missing NUREL_CONNECT_KEY on ada@linuxbox")
  assert.deepEqual(providerLine(missing), { word: "needs key", tone: "error", detail: "Missing NUREL_CONNECT_KEY on ada@linuxbox · k sets it" })
  assert.equal(missionLog({ events: [], looks: {}, providers: [missing] })[0].text, "nurel: Missing NUREL_CONNECT_KEY on ada@linuxbox · k sets it")
  assert.deepEqual(keyIssues([missing]), [{ name: "NUREL_CONNECT_KEY", ids: ["nurel"], labels: "nurel", text: "Missing NUREL_CONNECT_KEY on ada@linuxbox" }])
  assert.equal(providerStatus({ providers: data.providers, connections: record.servers })[0].error, "Missing NUREL_CONNECT_KEY", "on the user's own machine, no machine is named")
  // The UI's own probe of the gateway says the same.
  const probed = await providerProbe({ providers: data.providers, env })
  assert.match(probed.health.nurel.error, /Missing NUREL_CONNECT_KEY/)

  const watching = watchConnections({ registry: data, record, publish, filename, workspace: directory, signal: stop.signal, env, transport: fetch, watchMs: 10,
    firstMs: 600000, maxMs: 600000, healthyMs: 600000, intervalMs: 1 })
  const target = { name: "NUREL_CONNECT_KEY", label: "nurel", provider: data.providers.nurel, machine: "ada@linuxbox" }
  const store = keyStore({ env })
  const told = []
  const saved = async (name) => { told.push(name) }
  // A key the gateway refuses is not saved, and the dialog asks again.
  const refused = await saveKey(target, "nk-not-the-key", { env, saved })
  assert.match(refused.refused, /^nurel refused this key, so nothing was saved\./)
  assert.equal(await store.get("NUREL_CONNECT_KEY"), undefined)
  assert.deepEqual(told, [])

  // The right one, pasted with its line end, is checked, saved and the view that saved it is told.
  const result = await saveKey(target, `${KEY}\n`, { env, saved })
  assert.deepEqual(result, { where: path.join(directory, "nurelcode", "keys.json"), models: result.models })
  assert.ok(result.models > 0)
  assert.equal(await store.get("NUREL_CONNECT_KEY"), KEY)
  assert.equal(env.NUREL_CONNECT_KEY, undefined, "the key stays out of the environment its terminals inherit")
  assert.deepEqual(told, ["NUREL_CONNECT_KEY"])
  const message = savedMessage(target, result)
  assert.match(message, /^Saved NUREL_CONNECT_KEY in .*keys\.json on ada@linuxbox\. nurel accepts it \(\d+ models\)\. The checks use it now, and agents once nothing runs; no restart needed\.$/)

  // The key store changed: with no recheck due for ten minutes, the running checks ask the gateway again with it.
  await until(() => record.servers[host].state === "ready", "the gateway is checked again with the saved key")
  assert.equal(env.NUREL_CONNECT_KEY, undefined, "taking it up gives the environment its terminals inherit nothing")
  const ready = providerStatus({ providers: data.providers, connections: record.servers, machine: "ada@linuxbox" })[0]
  assert.equal(ready.missingKey, undefined)
  assert.deepEqual(keyIssues([ready]), [], "set key is offered only while a key is missing")
  // The UI's own probe, in this process, has it at its next request too.
  assert.equal((await providerProbe({ providers: data.providers, env })).health.nurel.health, "up")
  assert.ok(gateway.seen.some((request) => request.authorization === `Bearer ${KEY}`))

  // The key is in nothing written or shown: the record, the key file (sealed), the toasts.
  await publish(record)
  for (const text of [await readFile(file, "utf8"), await readFile(path.join(directory, "nurelcode", "keys.json"), "utf8"), message, refused.refused, JSON.stringify(record)])
    assert.ok(!text.includes(KEY), "the key never appears")
  stop.abort()
  await watching
})

test("a key whose check the user cancelled is not saved, whatever the provider answers", async (t) => {
  const directory = await folder(t)
  const env = { XDG_CONFIG_HOME: directory, NURELCODE_KEY_STORE: "file" }
  const store = keyStore({ env })
  const target = { name: "LATE_KEY", label: "Private gateway", provider: { kind: "nurel" } }
  // Esc while the provider checks the key.
  const state = { open: true }
  const check = async () => { state.open = false; return [{ id: "a-model" }] }
  const result = await saveKey(target, "nk-accepted", { env, store, check, cancelled: () => !state.open, saved: async () => assert.fail("nothing was saved") })
  assert.deepEqual(result, { cancelled: true })
  assert.equal(await store.get("LATE_KEY"), undefined)
})

test("set key is offered only for a missing key: another failure of a keyed server is just unreachable", () => {
  const providers = { lan: { kind: "openai-compatible", baseURL: "http://lan.invalid:8080/v1", apiKeyEnv: "LAN_KEY", models: {} } }
  const down = providerStatus({ providers, connections: { "lan.invalid:8080": { state: "unreachable", reason: "Cannot reach http://lan.invalid:8080/v1/models: ECONNREFUSED", checked: 1 } } })[0]
  assert.equal(down.missingKey, undefined)
  assert.deepEqual(keyIssues([down]), [])
  assert.equal(providerLine(down).word, "unreachable")
  // Two providers on one key are one issue.
  const keyed = providerStatus({ providers: { ...providers, lan2: { ...providers.lan, baseURL: "http://lan2.invalid:8080/v1" } },
    connections: Object.fromEntries(["lan.invalid:8080", "lan2.invalid:8080"].map((host) => [host, { state: "unreachable", reason: "Missing LAN_KEY: save it with nurelcode key set LAN_KEY, or export it", checked: 1 }])) })
  assert.deepEqual(keyIssues(keyed), [{ name: "LAN_KEY", ids: ["lan", "lan2"], labels: "lan, lan2", text: "Missing LAN_KEY" }])
})

test("a process started without the key in its environment, as nurelcode remote's host and attached UI are, reads it from the key file: the gateway reads reachable and nothing says Missing", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const data = await gatewayRegistry()
  data.providers.nurel.baseURL = `${gateway.url}/v1`
  const filename = path.join(directory, "workflow.json")
  await writeFile(filename, JSON.stringify(data))
  const executable = path.join(directory, "runtime.cjs")
  await writeFile(executable, `#!${process.execPath}\nconsole.log("${RUNTIME.version}")\n`, { mode: 0o700 })
  // Saved before the host started; neither the host's launcher nor the attached UI has it in its environment.
  const env = { XDG_CONFIG_HOME: directory, NURELCODE_KEY_STORE: "file" }
  await keyStore({ env }).set("NUREL_CONNECT_KEY", KEY)
  // The attached UI's own probe.
  const probe = await providerProbe({ providers: data.providers, env })
  assert.equal(probe.health.nurel.health, "up")
  // The host launcher's checks.
  const record = connectionRecord(connectionAgents(data), { servers: connectionServers(data) })
  await connectAgents({ registry: data, record, publish: () => {}, filename, executable, env, transport: fetch, signal: new AbortController().signal, intervalMs: 1 })
  assert.equal(record.servers[new URL(gateway.url).host].state, "ready")
  const status = providerStatus({ providers: data.providers, health: probe.health, connections: record.servers, machine: "ada@linuxbox" })[0]
  assert.equal(status.state, "ready")
  assert.deepEqual([status.error, status.missingKey], [undefined, undefined])
  assert.doesNotMatch(JSON.stringify(status) + JSON.stringify(record), /Missing/)
  assert.deepEqual(keyIssues([status]), [])
  assert.equal(env.NUREL_CONNECT_KEY, undefined)
})

test("the server's own successful requests keep a provider ready while a check here fails only for want of its key; a real failure after them still shows", () => {
  const now = 10_000_000
  const providers = { nurel: { kind: "nurel", baseURL: "http://gateway.invalid:8088/v1", apiKeyEnv: "NUREL_CONNECT_KEY", models: {} } }
  const keyless = { nurel: { baseURL: providers.nurel.baseURL, checkedAt: now - 1000, health: "down", error: "Missing NUREL_CONNECT_KEY: save it with nurelcode key set NUREL_CONNECT_KEY, or export it" } }
  const answered = (at, status = 200) => ({ timings: [{ reference: "nurel/main", status, endedAt: at }] })
  const served = providerStatus({ providers, health: keyless, usage: answered(now - 120000), now })[0]
  assert.deepEqual([served.state, served.health, served.error, served.missingKey], ["ready", "up", undefined, undefined])
  assert.equal(served.note, "a check here has no NUREL_CONNECT_KEY; the server's requests succeed")
  assert.deepEqual(providerLine(served), { word: "ready", tone: "success", detail: "models 0 ready · a check here has no NUREL_CONNECT_KEY; the server's requests succeed" })
  assert.deepEqual(keyIssues([served]), [], "no set key while the server has the key")
  assert.deepEqual(missionLog({ events: [], looks: {}, providers: [served] }), [], "and nothing in the log")
  // Nothing answered lately, or only refused: the key is missing for this check, and set key is offered.
  for (const usage of [{}, answered(now - 11 * 60000), answered(now - 60000, 401)])
    assert.equal(providerStatus({ providers, health: keyless, usage, now })[0].missingKey, "NUREL_CONNECT_KEY", JSON.stringify(usage))
  // Another failure counts unless the server got an answer after it.
  const down = { nurel: { ...keyless.nurel, error: "ECONNREFUSED" } }
  assert.equal(providerStatus({ providers, health: down, usage: answered(now - 2000), now })[0].state, "unreachable")
  assert.equal(providerStatus({ providers, health: down, usage: answered(now - 500), now })[0].state, "ready")
})
