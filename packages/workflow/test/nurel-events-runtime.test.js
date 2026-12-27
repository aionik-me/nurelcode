import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime keeps one gateway event stream, reconnects with its cursor and stops after forbidden", { skip: !executable, timeout: 65000 }, async (t) => {
  const { freePort, withRuntimeFixture, seedRuntimePlugins } = await import("./fixtures/runtime-process.js")
  const { buildConfig } = await import("../src/config.js")
  const { newRegistry, addEndpoint } = await import("../src/endpoint-setup.js")
  const { readConnect } = await import("../src/nurel-connect.js")
  const { CAPABILITIES } = await import("../src/engine/index.js")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  await withRuntimeFixture({ name: "gateway-native-events", timeout: 60000, signal: t.signal, runtime: executable,
    keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      NURELCODE_KEY_STORE: "file", NUREL_EVENT_FIXTURE_KEY: gateway.key, SHELL: "/bin/sh", ENV: "/dev/null" })
    const provider = { kind: "nurel", baseURL: gateway.url + "/v1", apiKeyEnv: "NUREL_EVENT_FIXTURE_KEY", timeoutMs: 10000, gateway: { id: "test", name: "nurel (test)" } }
    const registry = addEndpoint(await newRegistry(), { name: "nurel", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(buildConfig(registry, filename, path.join(directory, "project"), env))
    const port = await freePort()
    const stop = new AbortController()
    const server = { result: undefined, error: undefined }
    const running = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: path.join(directory, "project"), env },
      { name: "events-server", timeout: 50000, stop: stop.signal }).then((result) => { server.result = result }, (error) => { server.error = error })
    const requests = () => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/events")
    const until = async (condition) => {
      const deadline = Date.now() + 8000
      while (!await condition()) {
        if (server.error) throw server.error
        assert.ok(!server.result && Date.now() < deadline, "The owned runtime did not reach the expected gateway state")
        await setTimeout(25)
      }
    }
    try {
      await until(async () => {
        const response = await fetch("http://127.0.0.1:" + port + "/session?directory=" + encodeURIComponent(path.join(directory, "project")),
          { signal: AbortSignal.timeout(500) }).catch(() => undefined)
        if (response?.ok) {
          assert.deepEqual(await response.json(), [])
          return true
        }
        await response?.body?.cancel()
        return false
      })
      await until(() => gateway.state.streams.size > 0)
      await setTimeout(2500)
      // Bun's request emits close while its response is still streaming. Following that
      // event would open another connection every second without closing earlier ones.
      assert.equal(gateway.state.streams.size, 1, "A healthy response remains the only event stream")
      assert.equal(requests().length, 1)
      const reads = gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect").length
      const cursor = gateway.emit("connect.changed", { reason: "state" }).id
      await until(() => gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect").length > reads)
      // End the response normally, then fail its replacement before headers. Both
      // paths must reconnect once and keep the cursor, without parallel streams.
      gateway.eventReply((_entry, response) => response.destroy())
      gateway.state.streams.forEach((response) => response.end())
      await until(() => requests().length === 3 && gateway.state.streams.size === 1)
      assert.equal(requests().at(-1).headers["last-event-id"], cursor)
      await setTimeout(1200)
      assert.equal(requests().length, 3, "The replacement response stays open")
      gateway.drop()
      await until(() => requests().length === 4 && gateway.state.streams.size === 1)
      assert.equal(requests().at(-1).headers["last-event-id"], cursor)
      await setTimeout(1200)
      assert.equal(requests().length, 4)
      gateway.eventReply((_entry, _response, refuse) => refuse(403, "suspended"))
      gateway.drop()
      await until(() => requests().length === 5 && gateway.state.streams.size === 0)
      await setTimeout(2200)
      assert.equal(requests().length, 5, "A rescoped key stops reconnecting")
      const metadata = gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect")
      assert.ok(metadata.length >= 2, "the controller reads the document and the runtime refreshes it")
      assert.ok(metadata.every((entry) => typeof entry.headers["x-nurel-agent"] === "string" && entry.headers["x-nurel-agent"].length > 0 && entry.headers["x-nurel-agent"].length <= 128),
        "authenticated metadata from the controller and runtime names its agent")
      assert.ok(new Set(metadata.map((entry) => entry.headers["x-nurel-agent"])).size >= 2, "the controller and runtime have distinct identities")
      assert.equal(gateway.chats().length, 0)
      assert.equal(gateway.leaseRequests().length, 0)
      t.diagnostic(JSON.stringify({ runtime: CAPABILITIES.version, eventRequests: requests().length, cursor, directory }))
    } finally {
      stop.abort()
      await running
      await writeFile(path.join(directory, "gateway-events.json"), JSON.stringify({
        requests: requests().map((entry) => ({ method: entry.method, path: entry.path, agent: entry.headers["x-nurel-agent"], cursor: entry.headers["last-event-id"] })),
        metadata: gateway.state.requests.filter((entry) => entry.path === "/nurel/v1/connect")
          .map((entry) => ({ method: entry.method, path: entry.path, agent: entry.headers["x-nurel-agent"] })),
        streamsAfterStop: gateway.state.streams.size, inferences: gateway.chats().length, leaseCalls: gateway.leaseRequests().length,
      }, null, 2) + "\n")
    }
    if (server.error) throw server.error
  })
})
