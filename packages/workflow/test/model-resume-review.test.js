import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { hookSpec, useRuntime } from "../src/engine/index.js"
import { saveRegistry } from "../src/registry.js"
import { removeLast } from "./fixtures/remove-last.js"

for (const reloaded of [false, true]) test(`model resume lifecycle review: ${reloaded ? "a live instance reload keeps the runtime start" : "a session from before the runtime is noted once"}`, async (t) => {
  useRuntime("1.19.4")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-resume-lifecycle-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  const notices = []
  const input = { directory, client: { tui: { showToast: async (request) => notices.push(request.body.message) } } }
  const options = { workspace: directory, registry: filename }
  const registry = { version: 1, main: "current/main", specialists: {}, providers: {
    old: { kind: "openai-compatible", baseURL: "http://old.invalid/v1", models: { main: { id: "old-main", tools: true } } },
    current: { kind: "openai-compatible", baseURL: "http://current.invalid/v1", models: { main: { id: "current-main", tools: true } } },
  } }
  await saveRegistry(filename, registry)
  const first = reloaded ? await modelSyncPlugin(input, options) : undefined
  const prior = reloaded ? Date.now() : Math.floor(performance.timeOrigin) - 1000
  if (first) await first.dispose()
  await saveRegistry(filename, { ...registry, providers: { current: registry.providers.current } })
  await setTimeout(5)
  const plugin = await modelSyncPlugin(input, options)
  try {
    const output = { messages: [
      { info: { id: "old-turn", role: "user", time: { created: prior }, model: { providerID: "old", modelID: "main" } }, parts: [] },
      { info: { id: "new-turn", role: "user", time: { created: Date.now() }, model: { providerID: "current", modelID: "main" } }, parts: [] },
    ] }
    const before = structuredClone(output)
    await hookSpec(plugin).rewriteHistory({}, output)
    await hookSpec(plugin).rewriteHistory({}, output)
    // showNotice waits 500 ms before delivering a toast; keep an owned timer alive to observe it.
    await setTimeout(600)
    assert.deepEqual(output, before, "The notice never rewrites the request history")
    assert.deepEqual(notices, reloaded ? [] : ["This session last used old/main, which the NurelCode registry no longer has; it continues on current/main."])
  } finally { await plugin.dispose() }
})
