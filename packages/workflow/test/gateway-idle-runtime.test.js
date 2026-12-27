import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const scenario of ["healthy", "before headers", "reconnect backoff", "child"]) test(`installed runtime: dispose gateway events ${scenario}`, {
  skip: !executable, timeout: 45000,
}, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 40000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateway = await nurelGateway()
    const held = []
    const stop = new AbortController()
    const children = []
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"), XDG_STATE_HOME: path.join(context.directory, "state"),
        XDG_CACHE_HOME: path.join(context.directory, "cache"), NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null",
        NUREL_IDLE_KEY: gateway.key,
      }
      const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_IDLE_KEY" }
      const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
      // A standalone session can open a child directory without a coding team/worktree.
      if (scenario === "child") Object.values(registry.specialists).forEach((specialist) => { specialist.enabled = false })
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      config.agent.title = { disable: true }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      const working = scenario === "child" ? path.join(project, "child") : project
      await mkdir(working, { recursive: true })
      if (scenario === "before headers") gateway.eventReply((_entry, response) => held.push(response))
      const port = await freePort()
      const running = context.run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: working, env },
        { name: "idle-events", timeout: 35000, stop: stop.signal }).then((value) => ({ value }), (error) => ({ error }))
      children.push(running)
      const ended = running.then((outcome) => outcome.error ?? new Error("the owned event server exited early"))
      const url = `http://127.0.0.1:${port}`
      const query = `directory=${encodeURIComponent(working)}`
      const initialize = async () => {
        await until(async () => fetch(`${url}/session?${query}`, { signal: AbortSignal.timeout(500) })
          .then(async (response) => { await response.body?.cancel(); return response.ok }, () => false), ended)
      }
      const dispose = async () => {
        const response = await fetch(`${url}/instance/dispose?${query}`, { method: "POST", signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })
        assert.equal(response.status, 200)
        assert.equal(await response.json(), true)
      }
      const requests = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/events")
      await initialize()
      if (scenario === "child") {
        const session = await (await fetch(`${url}/session?${query}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Private child cleanup control" }), signal: AbortSignal.timeout(10000) })).json()
        const reply = await (await fetch(`${url}/session/${session.id}/message?${query}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ agent: "nurel", model: { providerID: "gw", modelID: "main" }, parts: [{ type: "text", text: "Reply once." }] }),
          signal: AbortSignal.any([t.signal, AbortSignal.timeout(15000)]) })).json()
        assert.equal(reply.info?.error, undefined, JSON.stringify(reply.info?.error))
        await until(() => gateway.state.leases.size === 1 && gateway.state.streams.size === 1, ended)
        await dispose()
        await until(() => gateway.state.leases.size === 0 && gateway.state.streams.size === 0, ended, 700)
        await timers.setTimeout(1300)
        assert.equal(requests().length, 1)
        assert.equal(gateway.chats().length, 1)
        assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "DELETE").length, 1)
        t.diagnostic(`Private child disposal evidence: ${context.directory}`)
        return
      }
      if (scenario === "before headers") await until(() => held.length === 1, ended)
      if (scenario !== "before headers") await until(() => gateway.state.streams.size === 1, ended)
      const reads = gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect").length
      const cursor = scenario === "before headers" ? undefined : gateway.emit("connect.changed", { reason: "state" }).id
      if (cursor) await until(() => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect").length > reads, ended)
      if (scenario === "reconnect backoff") {
        gateway.drop()
        await until(() => gateway.state.streams.size === 0, ended)
      }
      const before = requests().length
      await dispose()
      await until(() => gateway.state.streams.size === 0 && (held.length === 0 || held[0].destroyed), ended, 700)
      await timers.setTimeout(1300)
      assert.equal(requests().length, before, "a disposed Instance cannot reconnect its unused event stream")
      await initialize()
      await until(() => requests().length === before + 1 && gateway.state.streams.size === 1, ended)
      assert.equal(requests().at(-1).headers["last-event-id"], cursor)
      await dispose()
      await until(() => gateway.state.streams.size === 0, ended, 700)
      assert.equal(gateway.chats().length, 0)
      assert.equal(gateway.leaseRequests().length, 0)
      t.diagnostic(`Private event disposal evidence: ${context.directory}`)
    } finally {
      stop.abort()
      const outcomes = await Promise.all(children)
      await writeFile(path.join(context.directory, "idle-evidence.json"), JSON.stringify({ scenario,
        requests: gateway.state.requests.map((entry) => ({ method: entry.method, path: entry.path, cursor: entry.headers["last-event-id"], agent: entry.headers["x-nurel-agent"] })),
        streamsAtCleanup: gateway.state.streams.size, heldRequestsClosed: held.map((response) => response.destroyed),
        children: outcomes.map((outcome) => outcome.error ? { error: outcome.error.message } : { pid: outcome.value.pid, code: outcome.value.code, signal: outcome.value.signal }),
      }, null, 2) + "\n")
      await gateway.close()
      for (const outcome of outcomes) if (outcome.error) throw outcome.error
    }
  })
})

async function until(check, ended, timeout = 10000) {
  const deadline = performance.now() + timeout
  while (true) {
    const result = await Promise.race([Promise.resolve().then(check), ended])
    if (result instanceof Error) throw result
    if (result) return result
    assert.ok(performance.now() < deadline, "the owned runtime did not reach the expected event lifecycle state")
    await timers.setTimeout(25)
  }
}
