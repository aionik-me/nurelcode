import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readLockDiagnostics } from "../src/lock.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const scenario of ["document age", "queued events", "owner handoff"]) test(`installed runtime: gateway refresh ${scenario}`, {
  skip: !executable, timeout: 65000,
}, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateways = await Promise.all((scenario === "document age" ? [1, 4] : [60]).map((maxAge) => nurelGateway({ maxAge })))
    const children = []
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"), XDG_STATE_HOME: path.join(context.directory, "state"),
        XDG_CACHE_HOME: path.join(context.directory, "cache"), NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null",
        ...Object.fromEntries(gateways.map((gateway, index) => [`NUREL_REFRESH_${index}_KEY`, gateway.key])),
      }
      const registry = await gateways.reduce(async (pending, gateway, index) => addEndpoint(await pending, { name: `gw${index}`,
        provider: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: `NUREL_REFRESH_${index}_KEY`, timeoutMs: 20000 },
        doc: (await readConnect({ baseURL: `${gateway.url}/v1`, apiKeyEnv: `NUREL_REFRESH_${index}_KEY` }, env)).doc,
        ...(index === 0 ? { main: "@main" } : {}),
      }).registry, newRegistry())
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      config.agent.title = { disable: true }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      const start = async (name) => {
        const port = await freePort()
        const stop = new AbortController()
        const running = context.run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env },
          { name, timeout: 50000, stop: stop.signal }).then((value) => ({ value }), (error) => ({ error }))
        const ended = running.then((outcome) => outcome.error ?? new Error("the owned refresh server exited early"))
        const child = { stop, running, ended, url: `http://127.0.0.1:${port}`, query: `directory=${encodeURIComponent(project)}` }
        children.push(child)
        await until(async () => fetch(`${child.url}/session?${child.query}`, { signal: AbortSignal.timeout(500) })
          .then(async (response) => { await response.body?.cancel(); return response.ok }, () => false), ended)
        return child
      }
      const first = await start("refresh-first")
      const holder = () => readLockDiagnostics(`${filename}.models.lock`).then((diagnostics) => diagnostics.current)
      await until(async () => (await holder())?.released !== true && (await holder())?.pid > 0, first.ended)
      const owner = await holder()
      const reads = (index = 0) => gateways[index].state.requests.filter((entry) => entry.path === "/nurel/v1/connect")
      const window = async () => (await loadRegistry(filename)).providers.gw0.models.main.context
      const change = (size) => {
        gateways[0].state.rev++
        gateways[0].state.models.find((model) => model.alias === "pennyroyal").context.window = size
      }
      if (scenario === "document age") {
        await until(() => reads().length >= 2 && reads(1).length >= 2, first.ended)
        const before = reads().length
        const slow = reads(1).length
        gateways[0].state.maxAge = 2
        change(131072)
        await until(async () => await window() === 131072, first.ended, 1800)
        assert.equal(reads().length, before + 1)
        assert.equal(reads(1).length, slow)
        await timers.setTimeout(1100)
        assert.equal(reads().length, before + 1)
        await until(() => reads().length === before + 2, first.ended, 1800)
        assert.equal(reads().at(-1).headers["if-none-match"], '"r8"')
        await timers.setTimeout(150)
        assert.equal(reads().length, before + 2)
        await until(() => reads(1).length === slow + 1, first.ended, 1800)
      }
      if (scenario === "queued events") {
        const session = await (await fetch(`${first.url}/session?${first.query}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Private refresh event control" }), signal: AbortSignal.timeout(10000) })).json()
        const reply = await (await fetch(`${first.url}/session/${session.id}/message?${first.query}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ agent: "nurel", model: { providerID: "gw0", modelID: "main" }, parts: [{ type: "text", text: "Reply once." }] }),
          signal: AbortSignal.any([t.signal, AbortSignal.timeout(20000)]) })).json()
        assert.equal(reply.info?.error, undefined, JSON.stringify(reply.info?.error))
        await until(() => reads().length >= 2, first.ended)
        await until(() => gateways[0].state.streams.size === 1, first.ended)
        await timers.setTimeout(50)
        const before = reads().length
        change(131072)
        gateways[0].emit("role.changed", { role: "main", context: { window: 131072, max_output: 8192 } })
        await until(async () => await window() === 131072, first.ended, 3000)
        assert.equal(reads().length, before + 1)
        // Get the old document through the fixture before holding the event-triggered read.
        const old = (await readConnect(registry.providers.gw0, env)).doc
        const held = []
        gateways[0].connectReply((_entry, response) => held.push(response))
        gateways[0].emit("connect.changed", { reason: "state" })
        await until(() => held.length === 1, first.ended, 3000)
        const pending = reads().length
        change(65536)
        for (const index of Array.from({ length: 12 }, (_, index) => index)) gateways[0].emit("connect.changed", { reason: `burst-${index}` })
        // Give the real SSE subscriber time to queue its invalidation behind this response.
        await timers.setTimeout(100)
        held[0].writeHead(200, { "content-type": "application/json", etag: '"r8"' }).end(JSON.stringify(old))
        await until(async () => await window() === 65536, first.ended, 3000)
        assert.equal(reads().length, pending + 1)
        assert.equal(reads().at(-1).headers["if-none-match"], '"r8"')
        assert.equal(gateways[0].chats().length, 1, "metadata refresh never runs extra inference")
      }
      if (scenario === "owner handoff") {
        const second = await start("refresh-second")
        const before = reads().length
        await timers.setTimeout(200)
        assert.equal(reads().length, before, "the waiting process does not poll gateway metadata")
        first.stop.abort()
        const outcome = await first.running
        assert.equal(outcome.error, undefined, outcome.error?.message)
        await until(async () => {
          const current = await holder()
          return current?.pid !== owner.pid && current?.pid > 0 && current.released !== true && current.generation > owner.generation
        }, second.ended, 1800)
        await until(() => reads().length > before, second.ended)
        assert.equal(gateways[0].chats().length, 0)
      }
      assert.equal((await holder()).released, undefined)
      t.diagnostic(`Private refresh evidence: ${context.directory}`)
    } finally {
      children.forEach((child) => child.stop.abort())
      const outcomes = await Promise.all(children.map((child) => child.running))
      await writeFile(path.join(context.directory, "refresh-evidence.json"), JSON.stringify({ scenario,
        requests: gateways.map((gateway) => gateway.state.requests.map((entry) => ({ method: entry.method, path: entry.path,
          etag: entry.headers["if-none-match"], agent: entry.headers["x-nurel-agent"], body: entry.body }))),
        children: outcomes.map((outcome) => outcome.error ? { error: outcome.error.message } : { pid: outcome.value.pid, code: outcome.value.code, signal: outcome.value.signal }),
      }, null, 2) + "\n")
      await Promise.all(gateways.map((gateway) => gateway.close()))
      for (const outcome of outcomes) if (outcome.error) throw outcome.error
    }
  })
})

async function until(check, ended, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (true) {
    const result = await Promise.race([Promise.resolve().then(check), ended])
    if (result instanceof Error) throw result
    if (result) return result
    assert.ok(Date.now() < deadline, "the owned runtime did not reach the expected refresh state")
    await timers.setTimeout(25)
  }
}
