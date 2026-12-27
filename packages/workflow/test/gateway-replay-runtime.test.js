import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import timers from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { beforeConnection, runOutcome } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const scenario of ["ambiguous", "undispatched", "exhausted", "dispatched", "unmarked", "refused", "headers", "cancel"]) test(`installed runtime: ${process.env.NURELCODE_TEST_REQUEST_PLUGIN ? "Request" : "URL"} gateway delivery ${scenario}`, { skip: !executable, timeout: 65000 }, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const gateway = await nurelGateway()
    const primary = []
    const observed = { result: undefined, events: [], headers: false }
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
      await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), OPENCODE_TEST_HOME: path.join(directory, "home"),
        XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"),
        XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file",
        NUREL_REPLAY_FIXTURE_KEY: gateway.key, SHELL: "/bin/sh", ENV: "/dev/null" }
      const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_REPLAY_FIXTURE_KEY", timeoutMs: 20000 }
      const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
      const filename = path.join(directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      const closed = scenario === "refused" ? await nurelGateway() : undefined
      await closed?.close()
      config.plugin.unshift([new URL("./fixtures/replay-observer-plugin.js", import.meta.url).href, { trace: path.join(directory, "raw-fetch.jsonl"),
        pooling: process.env.NURELCODE_TEST_REPLAY_POOLING, refusedURL: closed && `${closed.url}/v1/chat/completions` }])
      config.agent.title = { disable: true }
      if (process.env.NURELCODE_TEST_REQUEST_PLUGIN) config.plugin.push([pathToFileURL(process.env.NURELCODE_TEST_REQUEST_PLUGIN).href, {}])
      if (scenario === "cancel") config.plugin.push([new URL("./fixtures/replay-cancel-plugin.js", import.meta.url).href, {}])
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      const respond = async (entry, response, refuse) => {
        gateway.reply(respond)
        if (!entry.headers["x-nurel-agent"]?.endsWith("/nurel")) {
          return gateway.answer(entry, response)
        }
        primary.push({ bodySHA256: entry.bodySHA256, bodyBytes: entry.bodyBytes, agent: entry.headers["x-nurel-agent"], lease: entry.headers["x-nurel-lease"],
          leaseOwnerMatch: gateway.state.leases.get(entry.headers["x-nurel-lease"])?.agent === entry.headers["x-nurel-agent"], at: entry.at,
          fetchCall: entry.headers["x-nurel-fixture-attempt"], connection: entry.connection, headersSent: response.headersSent, responseBytesSent: 0 })
        if (primary.length > (scenario === "undispatched" ? 2 : scenario === "exhausted" ? 3 : 1)) {
          response.writeHead(400, { "content-type": "application/json", "x-nurel-dispatched": "true" })
            .end(JSON.stringify({ error: { message: "Private fixture stops a duplicate request", type: "fixture_stop", code: "fixture_stop" } }))
          return
        }
        if (scenario === "cancel") return
        if (scenario === "headers") {
          response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true" })
          response.flushHeaders()
          primary.at(-1).headersSent = true
          const deadline = Date.now() + 3000
          while (!observed.headers && Date.now() < deadline) {
            observed.headers = (await readFile(path.join(directory, "raw-fetch.jsonl"), "utf8").catch(() => "")).includes('"type":"response","call":1')
            if (!observed.headers) await timers.setTimeout(10)
          }
          response.destroy()
          return
        }
        // A gateway not ready yet is asked again twice; one with no room (queue_capacity) is waited for
        // for as long as the caller waits, so it never runs out.
        if (scenario === "exhausted" || scenario === "undispatched" && primary.length === 1) {
          return refuse(503, scenario === "exhausted" ? "not_ready" : "queue_capacity", { headers: { "retry-after": "0" } })
        }
        if (["dispatched", "unmarked"].includes(scenario)) {
          response.writeHead(503, { "content-type": "application/json", ...(scenario === "dispatched" ? { "x-nurel-dispatched": "true" } : {}) })
            .end(JSON.stringify({ error: { message: "Service Unavailable", type: "server_error", code: "upstream_error" } }))
          return
        }
        if (scenario !== "ambiguous") return gateway.answer(entry, response)
        if (primary.length === 1) {
          response.destroy()
          return
        }
      }
      gateway.reply(respond)
      observed.result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Reply through the private gateway once."], { cwd: project, env }, { timeout: 35000, anyExit: true })
      observed.events = observed.result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      assert.equal(runOutcome({ code: observed.result.code, events: observed.events }).crashed, false)
      // A refused connection reaches no gateway at all: NurelCode answers it as an unreachable gateway.
      assert.equal(primary.length, scenario === "refused" ? 0 : scenario === "undispatched" ? 2 : scenario === "exhausted" ? 3 : 1, "only an explicit pre-generation refusal permits an accepted body to be sent again")
      assert.equal(gateway.chats().filter((entry) => entry.headers["x-nurel-agent"]?.endsWith("/nurel")).length, primary.length)
      assert.ok(primary.every((entry) => entry.bodyBytes > 0 && entry.leaseOwnerMatch))
      assert.equal(new Set(primary.map((entry) => entry.bodySHA256)).size, Math.min(primary.length, 1))
      assert.equal(new Set(primary.map((entry) => entry.lease)).size, Math.min(primary.length, 1))
      const raw = (await readFile(path.join(directory, "raw-fetch.jsonl"), "utf8")).split("\n").filter(Boolean).map(JSON.parse)
      const calls = raw.filter((entry) => entry.type === "start")
      assert.equal(calls.length, scenario === "refused" ? 1 : primary.length)
      // The measured legacy backend needs a fresh connection for each inference;
      // metadata and the newer backend retain their connection reuse.
      if (calls[0].bun === "1.3.11") {
        assert.ok(calls.every((entry) => entry.keepalive === false))
        assert.ok(primary.every((entry) => !gateway.leaseRequests().some((lease) => lease.method === "POST" && lease.connection === entry.connection)))
      }
      const error = observed.events.find((event) => event.type === "error")?.error
      if (scenario === "refused") {
        assert.ok(raw.some((entry) => entry.type === "error" && beforeConnection(entry)))
        assert.equal(error?.data?.statusCode, 400)
        assert.equal(error?.data?.isRetryable, false)
        assert.equal(JSON.parse(error.data.responseBody).error.code, "nurel_gateway_unreachable")
        assert.match(JSON.stringify(error), /no model received this request/)
        return
      }
      if (scenario === "undispatched") {
        assert.equal(error, undefined)
        assert.ok(observed.events.some((event) => event.type === "text" && event.part?.text === "ok"))
        return
      }
      if (scenario === "headers") {
        assert.equal(observed.headers, true, "fetch returned the headers before the socket was cut")
        assert.match(JSON.stringify(error), /broke off while the model was answering; that reply is lost/)
        return
      }
      if (scenario === "cancel") {
        assert.ok(raw.some((entry) => entry.type === "error" && entry.name === "AbortError"))
        assert.ok(error)
        assert.doesNotMatch(JSON.stringify(error), /nurel_connection_unknown/)
        return
      }
      assert.equal(error?.data?.statusCode, 400)
      assert.equal(error?.data?.isRetryable, false)
      if (scenario === "ambiguous") {
        assert.equal(primary[0].headersSent, false)
        assert.equal(JSON.parse(error.data.responseBody).error.code, "nurel_connection_unknown")
      }
      t.diagnostic(`Private replay evidence: ${directory}`)
    } finally {
      const raw = await readFile(path.join(directory, "raw-fetch.jsonl"), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error })
      await writeFile(path.join(directory, "replay-evidence.json"), JSON.stringify({ primary, requests: gateway.state.requests.map((entry) => ({ method: entry.method, path: entry.path, connection: entry.connection })), raw: raw.split("\n").filter(Boolean).map(JSON.parse), result: observed.result, events: observed.events }, null, 2) + "\n").finally(() => gateway.close())
    }
  })
})
