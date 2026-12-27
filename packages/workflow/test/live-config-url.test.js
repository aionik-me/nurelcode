import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { once } from "node:events"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { saveRegistry } from "../src/registry.js"
import { LIVE_VARIABLE, readRunning, requestReload } from "../src/live-config.js"
import { useRuntime } from "../src/engine/index.js"

for (const suffix of ["", "?review=one/two", "#review=one/two", "?review=one%2Ftwo"]) test(`a live reload replaces its own plugins and preserves foreign plugins with module URL ${suffix || "without a suffix"}`, async (t) => {
  useRuntime("1.19.4")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-live-url-")))
  const previous = { [LIVE_VARIABLE]: process.env[LIVE_VARIABLE], OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT }
  const state = { requests: 0, disposed: 0, hooks: undefined }
  const server = createServer((request, response) => { state.requests++; response.writeHead(503).end() })
  t.after(async () => {
    await state.hooks?.dispose()
    server.close()
    await once(server, "close")
    Object.entries(previous).forEach(([key, value]) => {
      if (value === undefined) { delete process.env[key]; return }
      process.env[key] = value
    })
    await rm(workspace, { recursive: true, force: true })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, { version: 1, main: "fixture/main", specialists: {}, providers: {
    fixture: { kind: "openai-compatible", baseURL: `http://127.0.0.1:${server.address().port}/v1`,
      models: { main: { id: "fixture", tools: true, context: 32768, outputMode: "server" } } },
  } })
  const folder = path.join(workspace, "live")
  await mkdir(folder)
  process.env[LIVE_VARIABLE] = folder
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ plugin: [
    ["file:///private/nurel-fixture-foreign.mjs", { privateForeign: true }],
    [new URL("../src/effort-plugin.js", import.meta.url).href, { privateOld: true }],
  ] })
  const client = { session: { status: async () => ({ data: {} }) }, instance: {
    dispose: async () => { state.disposed++; return { data: true } },
  } }
  const plugin = (await import(new URL("../src/live-config-plugin.js", import.meta.url).href + suffix)).default
  state.hooks = await plugin({ directory: workspace, client }, { workspace, registry, roster: { coordinator: {}, specialists: [] } })
  await requestReload(folder)
  const deadline = Date.now() + 7000
  while (!state.disposed && !(await readRunning(folder))?.problem && Date.now() < deadline) await setTimeout(25)
  assert.equal(state.disposed, 1, (await readRunning(folder))?.problem ?? "the actual reload route was reached")
  const next = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
  assert.equal(next.plugin.filter((entry) => Array.isArray(entry) && entry[1]?.privateForeign).length, 1, "the foreign entry is preserved once")
  assert.equal(state.requests, 0, "a cached reload never contacts the provider fixture")
  assert.equal(next.plugin.filter((entry) => Array.isArray(entry) && entry[1]?.privateOld).length, 0, "the old own-plugin entry is replaced")
})
