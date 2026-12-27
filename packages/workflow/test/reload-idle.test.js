import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { pluginModules, RUNTIME, runtimePackages } from "../src/engine/index.js"
import { instanceWorking } from "../src/live-config.js"
import { removeLast } from "./fixtures/remove-last.js"

test("agent changes wait until the real SDK establishes that every session is idle", async (t) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules, "the pinned runtime's plugin API and SDK must be installed")
  const sdk = path.join(modules, runtimePackages(RUNTIME.version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports["./client"].import)).href)
  for (const scenario of [
    { name: "failed read", status: 503, data: { name: "FixtureUnavailable" } },
    { name: "null response", data: null },
    { name: "empty array", data: [] },
    { name: "array of idle entries", data: [{ type: "idle" }] },
    { name: "number response", data: 1 },
    { name: "boolean response", data: true },
    { name: "string response", data: "unavailable" },
    { name: "null state", data: { ses_main: null } },
    { name: "busy", data: { ses_main: { type: "busy" } } },
    { name: "retrying", data: { ses_main: { type: "retry", attempt: 1, next: 1000, message: "waiting" } } },
    { name: "explicit idle", data: { ses_main: { type: "idle" } }, idle: true },
    { name: "valid empty active-state list", data: {}, idle: true },
    { name: "mixed idle and busy", data: { ses_main: { type: "idle" }, ses_other: { type: "busy" } } },
  ]) await t.test(scenario.name, async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-reload-idle-")))
    removeLast(t, root)
    const workspace = path.join(root, "project")
    await mkdir(workspace)
    const requests = []
    const server = createServer((request, response) => {
      requests.push(new URL(request.url, "http://localhost"))
      response.writeHead(scenario.status ?? 200, { "Content-Type": "application/json" })
      response.end(JSON.stringify(scenario.data))
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
    const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` })
    assert.equal(await instanceWorking({ directory: workspace, client }, workspace), !scenario.idle,
      "an unknown status must keep a reload waiting")
    assert.equal(requests.length, 1)
    assert.equal(requests[0].pathname, "/session/status")
    assert.equal(requests[0].searchParams.get("directory"), workspace)
  })
})
