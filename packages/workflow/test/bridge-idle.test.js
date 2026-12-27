import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout } from "node:timers/promises"
import { EngineError, pluginModules, RUNTIME, runtimePackages, sessionStates } from "../src/engine/index.js"
import bridgePlugin from "../src/bridge-plugin.js"
import { initBridge, readState } from "../src/bridge.js"
import { attachSession } from "../src/team-attach.js"
import { teamStore } from "../src/team-store.js"
import { removeLast } from "./fixtures/remove-last.js"

test("Bridge delivers only after the real SDK returns a valid idle state", async (t) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules, "the pinned runtime's plugin API and SDK must be installed")
  const sdk = path.join(modules, runtimePackages(RUNTIME.version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports["./client"].import)).href)
  for (const scenario of [
    { name: "failed read", status: 503, data: { name: "FixtureUnavailable" } },
    { name: "null response", data: null },
    { name: "array response", data: [] },
    { name: "string response", data: "unavailable" },
    { name: "null state", data: { ses_main: null } },
    { name: "missing state type", data: { ses_main: {} } },
    { name: "unknown state type", data: { ses_main: { type: "unavailable" } } },
    { name: "invalid foreign state", data: { ses_other: { type: "unavailable" } } },
    { name: "busy", data: { ses_main: { type: "busy" } } },
    { name: "retrying", data: { ses_main: { type: "retry", attempt: 1, next: 1000, message: "waiting" } } },
    { name: "explicit idle", data: { ses_main: { type: "idle" } }, delivers: true },
    { name: "absent from a valid active-state list", data: {}, delivers: true },
    { name: "another session is busy", data: { ses_other: { type: "busy" } }, delivers: true },
  ]) await t.test(scenario.name, async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-bridge-idle-")))
    const workspace = path.join(root, "project")
    const exchange = path.join(root, "exchange")
    const cleanup = { hooks: undefined }
    t.after(() => cleanup.hooks?.dispose())
    removeLast(t, root)
    await mkdir(workspace)
    const settings = await initBridge(workspace, { exchange, peers: ["claude"] })
    const store = await teamStore(workspace)
    await store.registerCoordinator({ sessionID: "ses_main", directory: workspace })
    await attachSession(store, "ses_main")
    const prompts = []
    const stored = []
    const requests = []
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, "http://localhost")
      requests.push({ method: request.method, path: url.pathname, directory: url.searchParams.get("directory") })
      response.setHeader("Content-Type", "application/json")
      if (request.method === "GET" && url.pathname === "/session/status") {
        response.statusCode = scenario.status ?? 200
        return response.end(JSON.stringify(scenario.data))
      }
      if (request.method === "GET" && url.pathname.startsWith("/session/ses_main/message"))
        return response.end(JSON.stringify(url.pathname === "/session/ses_main/message" ? stored : stored.find((message) => message.info.id === url.pathname.split("/").at(-1))))
      if (request.method === "POST" && url.pathname === "/session/ses_main/prompt_async") {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const prompt = JSON.parse(Buffer.concat(chunks).toString())
        prompts.push(prompt)
        stored.push({ info: { id: prompt.messageID, sessionID: "ses_main", role: "user" },
          parts: prompt.parts.map((part) => ({ ...part, sessionID: "ses_main", messageID: prompt.messageID })) })
        return response.end("true")
      }
      response.statusCode = 404
      response.end("null")
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
    const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` })
    cleanup.hooks = await bridgePlugin({ directory: workspace, client }, { workspace, intervalMs: 3600000 })
    await writeFile(path.join(exchange, "messages", "0001-claude-to-nurel.md"),
      "from: claude\nto: nurel\nsubject: Fixture request\n\nContinue the private fixture.\n")
    await cleanup.hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
    // Let the real SDK consume the answer; disposal now cancels an unconfirmed admission.
    // Positive cases wait on the actual durable checkpoint rather than the HTTP acceptance.
    if (scenario.delivers) {
      const deadline = Date.now() + 5000
      while (!(await readState(workspace, settings)).delivered) {
        assert.ok(Date.now() < deadline, "the persisted peer message must be checkpointed")
        await setTimeout(5)
      }
    }
    if (!scenario.delivers) await setTimeout(50)
    await cleanup.hooks.dispose()
    assert.equal(requests[0]?.path, "/session/status")
    assert.equal(requests[0]?.directory, workspace)
    assert.equal(prompts.length, scenario.delivers ? 1 : 0, "unknown or unavailable state must leave the peer message queued")
    const state = await readState(workspace, settings)
    assert.equal(state.delivered, scenario.delivers ? 1 : 0)
    assert.deepEqual(state.open, scenario.delivers ? [1] : [])
    if (scenario.delivers) assert.match(prompts[0].parts[0].text, /<bridge-message id="1" from="claude">/)
  })
  for (const phase of ["headers", "body"]) await t.test(`the SDK state read cancels while waiting for ${phase}`, { timeout: 5000 }, async (t) => {
    const arrived = Promise.withResolvers()
    const closed = Promise.withResolvers()
    const controller = new AbortController()
    t.after(() => controller.abort())
    const server = createServer((request, response) => {
      response.once("close", () => closed.resolve())
      if (phase === "body") {
        response.writeHead(200, { "Content-Type": "application/json" })
        response.write("{")
      }
      arrived.resolve(new URL(request.url, "http://localhost"))
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
    const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` })
    const reason = new Error("state reader stopped")
    const result = assert.rejects(sessionStates(client, ["ses_main"], { directory: "/private/state-fixture", signal: controller.signal }),
      (error) => error instanceof EngineError && error.operation === "session.states" && error.code === "aborted" && error.cause === reason)
    const request = await arrived.promise
    assert.equal(request.pathname, "/session/status")
    assert.equal(request.searchParams.get("directory"), "/private/state-fixture")
    controller.abort(reason)
    await result
    await closed.promise
  })
})
