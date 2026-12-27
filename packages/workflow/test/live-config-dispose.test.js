import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import liveConfigPlugin from "../src/live-config-plugin.js"
import { LIVE_VARIABLE, liveFiles, readRunning, requestReload } from "../src/live-config.js"
import { saveRegistry } from "../src/registry.js"

test("disposing a live configuration while its idle check waits leaves the reload request for the next Instance", { timeout: 5000 }, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-live-dispose-"))
  const folder = path.join(workspace, "live")
  const entered = Promise.withResolvers()
  const status = Promise.withResolvers()
  const previous = process.env[LIVE_VARIABLE]
  const state = { hooks: undefined, statuses: 0, disposals: 0 }
  t.after(async () => {
    status.resolve({ data: {} })
    await state.hooks?.dispose()
    if (previous === undefined) delete process.env[LIVE_VARIABLE]
    if (previous !== undefined) process.env[LIVE_VARIABLE] = previous
    await rm(workspace, { recursive: true, force: true })
  })
  await mkdir(folder)
  const registry = path.join(workspace, "registry.json")
  // An obsolete check reaching rebuild would publish this error; it cannot reach keys or providers.
  await writeFile(registry, JSON.stringify({ version: 2 }))
  process.env[LIVE_VARIABLE] = folder
  state.hooks = await liveConfigPlugin({ directory: workspace, client: {
    session: { status: async () => { state.statuses++; entered.resolve(); return status.promise } },
    instance: { dispose: async () => { state.disposals++; return { data: true } } },
  } }, { workspace, registry, roster: { coordinator: {}, specialists: [] } })
  const startup = Date.now() + 1000
  while (!await readRunning(folder) && Date.now() < startup) await setTimeout(10)
  assert.ok(await readRunning(folder), "the initial running marker is written before disposal")
  await requestReload(folder)
  const checking = new AbortController()
  await Promise.race([entered.promise, setTimeout(2000, undefined, { signal: checking.signal })
    .then(() => assert.fail("the reload watcher did not begin its idle check"))]).finally(() => checking.abort())
  await state.hooks.dispose()
  status.resolve({ data: {} })
  // Observe the late continuation through the same filesystem path used by the real reload watcher.
  const deadline = Date.now() + 1000
  while (existsSync(liveFiles(folder).reload) && !(await readRunning(folder))?.problem && Date.now() < deadline) await setTimeout(10)
  assert.ok(existsSync(liveFiles(folder).reload), "a disposed watcher must not consume the pending reload")
  assert.equal((await readRunning(folder))?.problem, undefined, "the old watcher must not publish a rebuild result")
  assert.equal(state.disposals, 0, "the old watcher must not request another Instance disposal")
  assert.equal(state.statuses, 1, "disposing stops later timer checks")
})

test("a turn submitted while a reload's configuration is built keeps the Instance and its configuration, and the reload goes once nothing runs", { timeout: 20000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-live-turn-")))
  const folder = path.join(workspace, "live")
  const previous = { [LIVE_VARIABLE]: process.env[LIVE_VARIABLE], OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT, NUREL_TURN_KEY: process.env.NUREL_TURN_KEY }
  const state = { hooks: undefined, statuses: 0, disposals: 0, finished: false }
  t.after(async () => {
    await state.hooks?.dispose()
    Object.entries(previous).forEach(([key, value]) => {
      if (value === undefined) { delete process.env[key]; return }
      process.env[key] = value
    })
    await rm(workspace, { recursive: true, force: true })
  })
  await mkdir(folder)
  process.env.NUREL_TURN_KEY = "turn-key"
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, { version: 1, main: "local/main", providers: {
    local: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_TURN_KEY", models: { main: { id: "main", name: "Main", tools: true, context: 131072, outputMode: "server" } } },
  }, specialists: {} })
  const running = JSON.stringify({ model: "old/model" })
  process.env.OPENCODE_CONFIG_CONTENT = running
  process.env[LIVE_VARIABLE] = folder
  // A turn begins during the rebuild. Keep it busy through the next poll so
  // the assertions observe the deferred reload regardless of the rebuild time.
  state.hooks = await liveConfigPlugin({ directory: workspace, client: {
    session: { status: async () => { state.statuses++; return { data: state.statuses > 1 && !state.finished ? { ses_turn: { type: "busy" } } : {} } } },
    instance: { dispose: async () => { state.disposals++; return { data: true } } },
  } }, { workspace, registry, roster: { coordinator: {}, specialists: [] } })
  await requestReload(folder)
  const deadline = Date.now() + 7000
  while (state.statuses < 3 && Date.now() < deadline) await setTimeout(10)
  assert.ok(state.statuses >= 3, "the watcher checked the pending reload again while the turn was busy")
  assert.ok(existsSync(liveFiles(folder).reload), "the request is still pending")
  assert.equal(state.disposals, 0, "the turn is not ended")
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT, running, "the process keeps the configuration its root Instance runs")
  state.finished = true
  const served = Date.now() + 7000
  while (!state.disposals && Date.now() < served) await setTimeout(20)
  assert.equal(state.disposals, 1, "once nothing runs, a later check serves the reload: the watcher did not stop")
  assert.notEqual(process.env.OPENCODE_CONFIG_CONTENT, running)
})
