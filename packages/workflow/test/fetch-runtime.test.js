import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { transcript } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

async function fixture(t, asRequest, work) {
  await withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateway = await nurelGateway()
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"),
        XDG_STATE_HOME: path.join(context.directory, "state"), XDG_CACHE_HOME: path.join(context.directory, "cache"),
        NUREL_FETCH_FIXTURE_KEY: gateway.key, NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null" }
      const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_FETCH_FIXTURE_KEY", timeoutMs: 20000 }
      const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: "@coder" }).registry
      registry.providers.gw.models.coder.generation = { maxOutputTokens: 100000 }
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      if (asRequest) config.plugin.push([new URL("./fixtures/request-fetch-plugin.js", import.meta.url).href, {}])
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      await work({ ...context, project, env, gateway })
      t.diagnostic(`Private fetch evidence: ${context.directory}`)
    } finally {
      await writeFile(path.join(context.directory, "requests.jsonl"), gateway.state.requests.map((entry) => JSON.stringify({
        method: entry.method, path: entry.path, agent: entry.headers["x-nurel-agent"], lease: entry.headers["x-nurel-lease"], body: entry.body,
      })).join("\n") + "\n").finally(() => gateway.close())
    }
  })
}

for (const asRequest of [false, true]) test(`installed runtime: ${asRequest ? "Request" : "URL"} inference preserves agent identity, leases and gateway caps`, {
  skip: !executable, timeout: 65000,
}, (t) => fixture(t, asRequest, async ({ run, project, env, gateway }) => {
  const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Reply ok through the private fixture."], { cwd: project, env }, { timeout: 35000 })
  assert.match(result.stdout, /"text":"ok"/)
  const main = gateway.chats().filter((entry) => entry.headers["x-nurel-agent"]?.endsWith("/nurel"))
  assert.equal(main.length, 1, "the coordinator dispatches once")
  assert.equal(main[0].body.model, "@coder")
  assert.equal(main[0].body.max_tokens, 32768)
  assert.ok(main[0].headers["x-nurel-lease"])
  assert.equal(gateway.leaseRequests().filter((entry) => entry.method === "POST" && entry.path === "/nurel/v1/leases" && entry.body.agent === main[0].headers["x-nurel-agent"]).length, 1)
}))

test("installed runtime: aborting Request inference closes its accepted stream without replay", { skip: !executable, timeout: 65000 }, (t) => fixture(t, true, async ({ run, project, env, gateway }) => {
  const port = await freePort()
  const stop = new AbortController()
  const running = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: "request-server", timeout: 50000, stop: stop.signal })
    .then((value) => ({ value }), (error) => ({ error }))
  const ended = running.then((outcome) => outcome.error ?? new Error("the server exited before the fetch check finished"))
  const url = `http://127.0.0.1:${port}`
  const held = { response: undefined }
  const hold = (entry, response) => {
    if (!entry.headers["x-nurel-agent"]?.endsWith("/nurel")) {
      gateway.reply(hold)
      return gateway.answer(entry, response)
    }
    held.response = response
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen36" })
    response.write(": waiting\n\n")
  }
  try {
    await until(async () => fetch(`${url}/session?directory=${encodeURIComponent(project)}`, { signal: AbortSignal.timeout(500) })
      .then(async (response) => { await response.body?.cancel(); return response.ok }, () => false), ended)
    const session = await (await fetch(`${url}/session?directory=${encodeURIComponent(project)}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Private Request cancellation" }), signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })).json()
    gateway.reply(hold)
    const pending = fetch(`${url}/session/${session.id}/message?directory=${encodeURIComponent(project)}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "nurel", parts: [{ type: "text", text: "Hold this private answer until it is aborted." }] }), signal: t.signal })
      .then((response) => response.json()).then((value) => ({ value }), (error) => ({ error }))
    await until(() => held.response, ended)
    const aborted = await fetch(`${url}/session/${session.id}/abort?directory=${encodeURIComponent(project)}`, { method: "POST", signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })
    assert.equal(aborted.ok, true)
    await aborted.body?.cancel()
    await until(() => held.response.destroyed, ended)
    const outcome = await pending
    assert.ifError(outcome.error)
    assert.equal(transcript.failure(outcome.value?.info)?.kind, "aborted")
    assert.equal(gateway.chats().filter((entry) => entry.headers["x-nurel-agent"]?.endsWith("/nurel")).length, 1)
  } finally {
    stop.abort()
    const outcome = await running
    if (outcome.error) throw outcome.error
  }
}))

async function until(check, ended) {
  const deadline = Date.now() + 10000
  while (true) {
    const result = await Promise.race([Promise.resolve().then(check), ended])
    if (result instanceof Error) throw result
    if (result) return result
    assert.ok(Date.now() < deadline, "the owned runtime did not reach the expected fetch state")
    await setTimeout(25)
  }
}
