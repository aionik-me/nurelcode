import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { buildConfig } from "../src/config.js"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { transcript } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const mode of ["abort", "dispose"]) test(`installed runtime: ${mode} while a gateway lease is pending`, {
  skip: !executable, timeout: 45000,
}, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 40000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateway = await nurelGateway()
    const held = []
    const stop = new AbortController()
    const children = []
    const observed = { reply: undefined, error: undefined, ended: false, actionMs: undefined }
    const resume = () => held.forEach(({ entry, response }) => {
      if (response.destroyed || response.writableEnded) return
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateway.place(entry.body)))
    })
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"), XDG_STATE_HOME: path.join(context.directory, "state"),
        XDG_CACHE_HOME: path.join(context.directory, "cache"), NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null",
        NUREL_CANCEL_KEY: gateway.key,
      }
      const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_CANCEL_KEY" }
      const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
      Object.values(registry.specialists).forEach((specialist) => { specialist.enabled = false })
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      config.agent.title = { disable: true }
      if (process.env.NURELCODE_TEST_REQUEST_PLUGIN) config.plugin.push([pathToFileURL(process.env.NURELCODE_TEST_REQUEST_PLUGIN).href, {}])
      const report = path.join(context.directory, "lease-fetch.jsonl")
      config.plugin.push([new URL("./fixtures/lease-cancel-observer.js", import.meta.url).href, { report }])
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      gateway.leaseReply((entry, response) => held.push({ entry, response }))
      const port = await freePort()
      const running = context.run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env },
        { name: "lease-cancel", timeout: 35000, stop: stop.signal }).then((value) => ({ value }), (error) => ({ error }))
      children.push(running)
      const ended = running.then((outcome) => outcome.error ?? new Error("the owned cancellation server exited early"))
      const url = `http://127.0.0.1:${port}`
      const query = `directory=${encodeURIComponent(project)}`
      await until(async () => fetch(`${url}/session?${query}`, { signal: AbortSignal.timeout(500) })
        .then(async (response) => { await response.body?.cancel(); return response.ok }, () => false), ended)
      const session = await (await fetch(`${url}/session?${query}`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Private lease cancellation" }), signal: AbortSignal.timeout(10000) })).json()
      const pending = fetch(`${url}/session/${session.id}/message?${query}`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "nurel", model: { providerID: "gw", modelID: "main" }, parts: [{ type: "text", text: "Wait for the private lease." }] }), signal: t.signal })
        .then((response) => response.json()).then((reply) => { observed.reply = reply }, (error) => { observed.error = error.message })
        .finally(() => { observed.ended = true })
      await until(() => held.length === 1, ended)
      const started = performance.now()
      const response = await fetch(`${url}/${mode === "abort" ? `session/${session.id}/abort` : "instance/dispose"}?${query}`,
        { method: "POST", signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })
      assert.equal(response.ok, true)
      await response.body?.cancel()
      // The held lease call is answered only once resumed, below, and ends by itself only at its 10 s call
      // bound (src/nurel-leases.js LEASE_CALL_MS): half of that bounds what the cancellation settles.
      await until(() => observed.ended, ended, 5000)
      observed.actionMs = performance.now() - started
      if (mode === "abort") assert.equal(transcript.failure(observed.reply?.info)?.kind, "aborted", JSON.stringify(observed))
      assert.equal(gateway.chats().length, 0)
      const trace = () => readFile(report, "utf8").then((text) => text.trim().split("\n").filter(Boolean).map(JSON.parse))
      await until(async () => (await trace()).some((event) => event.phase === "abort"), ended, 5000)
      await until(async () => (await trace()).some((event) => event.phase === "settled"), ended, 5000)
      observed.inner = await trace()
      const settledMs = observed.inner.find((event) => event.phase === "settled").at - observed.inner.find((event) => event.phase === "abort").at
      assert.ok(settledMs >= 0 && settledMs < 5000, `the provider request settled ${Math.round(settledMs)} ms after its abort, before the lease was answered or its call bound`)
      resume()
      if (mode === "dispose") await until(() => gateway.leaseRequests().some((entry) => entry.method === "DELETE"), ended)
      if (mode === "abort") await until(() => gateway.state.leases.size === 1, ended)
      await pending
      await timers.setTimeout(150)
      assert.equal(gateway.chats().length, 0, "completing a canceled placement cannot start inference")
      if (mode === "dispose") assert.equal(gateway.state.leases.size, 0)
      t.diagnostic(`Private lease cancellation evidence: ${context.directory}`)
    } finally {
      resume()
      stop.abort()
      const outcomes = await Promise.all(children)
      await writeFile(path.join(context.directory, "cancel-evidence.json"), JSON.stringify({ mode, observed,
        requests: gateway.state.requests.map((entry) => ({ method: entry.method, path: entry.path, agent: entry.headers["x-nurel-agent"], lease: entry.headers["x-nurel-lease"] })),
        leasesAtCleanup: gateway.state.leases.size,
        children: outcomes.map((outcome) => outcome.error ? { error: outcome.error.message } : { pid: outcome.value.pid, code: outcome.value.code, signal: outcome.value.signal }),
      }, null, 2) + "\n")
      await gateway.close()
      for (const outcome of outcomes) if (outcome.error) throw outcome.error
    }
  })
})

// By default a cap on a runtime that never gets there, inside its server's 35 s deadline: under a
// release gate's load its first provider request came more than 10 s after the message.
async function until(check, ended, timeout = 20000) {
  const deadline = performance.now() + timeout
  while (true) {
    const result = await Promise.race([Promise.resolve().then(check), ended])
    if (result instanceof Error) throw result
    if (result) return result
    assert.ok(performance.now() < deadline, "the owned runtime did not reach the expected cancellation state")
    await timers.setTimeout(25)
  }
}
