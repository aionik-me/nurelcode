import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { saveRegistry } from "../src/registry.js"
import { LIVE_VARIABLE, liveFiles, readRunning, requestReload } from "../src/live-config.js"
import { useRuntime } from "../src/engine/index.js"
import liveConfigPlugin from "../src/live-config-plugin.js"

// A gateway's model goes busy and ready again many times a minute, and model sync saves each: the
// runtime started again for that alone would drop the terminal UI to its loading screen for a redraw.
test("a gateway model going busy or ready reloads nothing; a change the runtime runs on still reloads it", async (t) => {
  useRuntime("1.19.4")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-live-steady-")))
  const previous = { [LIVE_VARIABLE]: process.env[LIVE_VARIABLE], OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT, NUREL_STEADY_KEY: process.env.NUREL_STEADY_KEY }
  const state = { disposed: 0, hooks: [] }
  t.after(async () => {
    await Promise.all(state.hooks.map((hooks) => hooks.dispose()))
    Object.entries(previous).forEach(([key, value]) => {
      if (value === undefined) { delete process.env[key]; return }
      process.env[key] = value
    })
    await rm(workspace, { recursive: true, force: true })
  })
  process.env.NUREL_STEADY_KEY = "steady-key"
  const registry = path.join(workspace, "registry.json")
  // A team: its plugin's lanes and reviewers copy each model's record, gateway state and all.
  const save = (gateway, context = 131072, levels = ["low", "high"]) => saveRegistry(registry, { version: 1, main: "gw/main", providers: {
    gw: { kind: "nurel", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "NUREL_STEADY_KEY", models: {
      creative: { id: "@creative", name: "Creative", context: 131072, tools: true, outputMode: "server", effort: { levels, recommended: "high" },
        gateway: { role: "creative", serves: "art", streams: 1, state: "ready" } },
      main: { id: "@main", name: "@main · deepseek", tools: true, context, outputMode: "server", gateway: { role: "main", serves: "deepseek", streams: 3, ...gateway } },
      coder: { id: "@coder", name: "@coder · deepseek", tools: true, context: 131072, outputMode: "server", gateway: { role: "coder", serves: "deepseek", streams: 3, ...gateway } },
      reviewer: { id: "@reviewer", name: "@reviewer · deepseek", tools: true, context: 131072, outputMode: "server", gateway: { role: "reviewer", serves: "deepseek", streams: 3, ...gateway } } } },
  }, specialists: {
    coder: { kind: "agent", role: "coder", enabled: true, model: "gw/coder", description: "Coder", profile: "General implementation" },
    "code-review": { kind: "agent", role: "reviewer", enabled: true, model: "gw/reviewer", description: "Reviews code changes", prompt: "Review the change." },
  } })
  const folder = path.join(workspace, "live")
  await mkdir(folder)
  process.env[LIVE_VARIABLE] = folder
  delete process.env.OPENCODE_CONFIG_CONTENT
  const client = { session: { status: async () => ({ data: {} }) }, instance: { dispose: async () => { state.disposed++; return { data: true } } } }
  // The plugin takes the request before rebuilding. Completion is either a disposal
  // or a fresh running record confirming the current instance can stay.
  const waitForResult = async (before) => {
    const deadline = Date.now() + 7000
    while (Date.now() < deadline) {
      const running = await readRunning(folder)
      assert.equal(running?.problem, undefined)
      if (running || state.disposed !== before) return state.disposed - before
      await setTimeout(25)
    }
    assert.fail("The runtime neither reloaded nor published its running configuration")
  }
  const reload = async () => {
    // Only an actual reload starts another watcher. Wait out its initial publication.
    if (state.hooks.length === state.disposed) {
      await rm(liveFiles(folder).running, { force: true })
      state.hooks.push(await liveConfigPlugin({ directory: workspace, client }, { workspace, registry, roster: { coordinator: {}, specialists: [] } }))
      assert.equal(await waitForResult(state.disposed), 0)
    }
    await rm(liveFiles(folder).running)
    const before = state.disposed
    await requestReload(folder)
    const count = await waitForResult(before)
    assert.ok(!existsSync(liveFiles(folder).reload), "the request was consumed")
    return count
  }
  await save({ state: "ready" })
  assert.equal(await reload(), 1, "the first configuration is taken up")
  await save({ state: "busy" })
  assert.equal(await reload(), 0, "busy alone changes nothing the runtime runs on")
  await save({ state: "loading" })
  assert.equal(await reload(), 0)
  await save({ state: "ready", images: "other" })
  assert.equal(await reload(), 0, "nor does whether the model answering takes images, which follows the states")
  await save({ state: "ready" }, 131072, ["low", "high", "max"])
  assert.equal(await reload(), 0, "new effort levels on an unrelated gateway model leave the session open")
  await save({ state: "ready" }, 262144)
  assert.equal(await reload(), 1, "a context the runtime compacts by reloads it")
})
