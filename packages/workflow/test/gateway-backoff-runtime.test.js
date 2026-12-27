import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { buildConfig } from "../src/config.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { runOutcome, transcript } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const scenario of [
  { name: "lease", status: 409, code: "lease_invalid", model: "@main" },
  { name: "role", status: 503, code: "not_resident", model: "swift-small" },
  { name: "busy", status: 503, code: "not_ready", model: "@main" },
  { name: "room", status: 503, code: "queue_capacity", model: "@main" },
// A model the gateway cannot serve hands the request to the role at once (another backend), so
// its Retry-After is neither waited for nor a limit, and there is no wait to cancel. A gateway with
// no room is waited for however long it asks (up to a minute a wait), so it has no limit either.
]) for (const mode of scenario.name === "role" ? ["wait", "limit"] : scenario.name === "room" ? ["wait", "cancel"] : ["wait", "limit", "cancel"]) test(`installed runtime: ${process.env.NURELCODE_TEST_REQUEST_PLUGIN ? "Request" : "URL"} gateway ${scenario.name} backoff ${mode}`, {
  skip: !executable, timeout: 65000,
}, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateway = await nurelGateway()
    const steps = []
    const primary = []
    const observed = { result: undefined, events: [] }
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"),
        XDG_STATE_HOME: path.join(context.directory, "state"), XDG_CACHE_HOME: path.join(context.directory, "cache"),
        NUREL_BACKOFF_FIXTURE_KEY: gateway.key, NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null" }
      const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_BACKOFF_FIXTURE_KEY", timeoutMs: 20000 }
      const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: scenario.model }).registry
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      config.agent.title = { disable: true }
      if (process.env.NURELCODE_TEST_REQUEST_PLUGIN) config.plugin.push([pathToFileURL(process.env.NURELCODE_TEST_REQUEST_PLUGIN).href, {}])
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      const lease = (entry, response) => {
        gateway.leaseReply(lease)
        steps.push({ kind: "lease", at: performance.now(), body: entry.body })
        response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateway.place(entry.body)))
      }
      gateway.leaseReply(lease)
      const respond = (entry, response, refuse) => {
        gateway.reply(respond)
        if (!entry.headers["x-nurel-agent"]?.endsWith("/nurel")) return gateway.answer(entry, response)
        primary.push({ at: performance.now(), agent: entry.headers["x-nurel-agent"], lease: entry.headers["x-nurel-lease"], body: entry.body })
        if (primary.length === 1) {
          steps.push({ kind: "refused", at: performance.now() })
          if (scenario.code === "lease_invalid") gateway.state.leases.delete(entry.headers["x-nurel-lease"])
          // The role is asked at once whatever the wait: a wait under the half-minute limit long enough that
          // honouring it would show (20 s), where the other models wait out their second.
          return refuse(scenario.status, scenario.code, { headers: { "retry-after": mode === "limit" ? "31" : mode === "cancel" ? "2" : scenario.name === "role" ? "20" : "1" } })
        }
        if (primary.length === 2) return gateway.answer(entry, response)
        response.writeHead(400, { "content-type": "application/json", "x-nurel-dispatched": "true" })
          .end(JSON.stringify({ error: { message: "Private fixture stops an extra request", type: "fixture_stop", code: "fixture_stop" } }))
      }
      gateway.reply(respond)
      if (mode === "cancel") {
        observed.result = await cancel(t, { ...context, project, env, steps })
        assert.equal(transcript.failure(observed.result?.info)?.kind, "aborted")
      }
      if (mode !== "cancel") {
        observed.result = await context.run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Reply ok through the private gateway."],
          { cwd: project, env }, { timeout: 35000, anyExit: true })
        observed.events = observed.result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse)
        assert.equal(runOutcome({ code: observed.result.code, events: observed.events }).crashed, false)
      }
      const immediate = scenario.name === "role"
      assert.equal(primary.length, mode === "wait" || immediate ? 2 : 1)
      assert.equal(gateway.chats().filter((entry) => entry.headers["x-nurel-agent"]?.endsWith("/nurel")).length, primary.length)
      const leases = steps.filter((step) => step.kind === "lease" && step.body.agent === primary[0].agent)
      assert.equal(leases.length, (mode === "wait" || immediate) && !["busy", "room"].includes(scenario.name) ? 2 : 1)
      if (mode === "cancel") return
      const error = observed.events.find((event) => event.type === "error")?.error
      if (mode === "limit" && !immediate) {
        assert.equal(error?.data?.statusCode, 400)
        assert.equal(error?.data?.isRetryable, false)
        return
      }
      assert.equal(error, undefined)
      assert.ok(observed.events.some((event) => event.type === "text" && event.part?.text === "ok"))
      const refused = steps.find((step) => step.kind === "refused").at
      assert.ok(immediate ? primary[1].at - refused < 10000 : primary[1].at - refused >= 975, JSON.stringify({ steps, inferenceGap: primary[1].at - refused }))
      assert.ok(immediate || leases.slice(1).every((step) => step.at - refused >= 975), JSON.stringify(steps))
      assert.equal(primary[1].agent, primary[0].agent)
      if (scenario.name === "lease") {
        assert.equal(leases[1].body.resume, primary[0].lease)
        assert.notEqual(primary[1].lease, primary[0].lease)
        assert.deepEqual(primary[1].body, primary[0].body)
      }
      if (scenario.name === "role") {
        assert.equal(primary[1].body.model, "@main")
        assert.deepEqual({ ...primary[1].body, model: primary[0].body.model, max_tokens: primary[0].body.max_tokens }, primary[0].body)
      }
      t.diagnostic(`Private backoff evidence: ${context.directory}`)
    } finally {
      await writeFile(path.join(context.directory, "backoff-evidence.json"), JSON.stringify({ scenario, mode, primary, steps, result: observed.result, events: observed.events }, null, 2) + "\n")
        .finally(() => gateway.close())
    }
  })
})

// Use the runtime's actual session abort API while its provider is waiting. The
// gateway's first refusal is observed before the cancellation is requested.
async function cancel(t, context) {
  const port = await freePort()
  const stop = new AbortController()
  const running = context.run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: context.project, env: context.env },
    { name: "backoff-server", timeout: 50000, stop: stop.signal }).then((value) => ({ value }), (error) => ({ error }))
  const ended = running.then((outcome) => outcome.error ?? new Error("the server exited before the backoff check finished"))
  const url = `http://127.0.0.1:${port}`
  const directory = `directory=${encodeURIComponent(context.project)}`
  try {
    await until(async () => fetch(`${url}/session?${directory}`, { signal: AbortSignal.timeout(500) })
      .then(async (response) => { await response.body?.cancel(); return response.ok }, () => false), ended)
    const session = await (await fetch(`${url}/session?${directory}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Private gateway backoff cancellation" }), signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })).json()
    const pending = fetch(`${url}/session/${session.id}/message?${directory}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "nurel", parts: [{ type: "text", text: "Wait for the private gateway." }] }), signal: t.signal })
      .then((response) => response.json()).then((value) => ({ value }), (error) => ({ error }))
    await until(() => context.steps.some((step) => step.kind === "refused"), ended)
    await timers.setTimeout(100)
    const response = await fetch(`${url}/session/${session.id}/abort?${directory}`, { method: "POST", signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })
    assert.equal(response.ok, true)
    await response.body?.cancel()
    const outcome = await Promise.race([pending, ended.then((error) => ({ error }))])
    assert.ifError(outcome.error)
    return outcome.value
  } finally {
    stop.abort()
    const outcome = await running
    if (outcome.error) throw outcome.error
  }
}

// A cap on a runtime that never gets there, well inside its server's 50 s deadline: under a release
// gate's load its first provider request came more than 10 s after the message.
async function until(check, ended) {
  const deadline = Date.now() + 30000
  while (true) {
    const result = await Promise.race([Promise.resolve().then(check), ended])
    if (result instanceof Error) throw result
    if (result) return result
    assert.ok(Date.now() < deadline, "the owned runtime did not reach the expected backoff state")
    await timers.setTimeout(25)
  }
}
