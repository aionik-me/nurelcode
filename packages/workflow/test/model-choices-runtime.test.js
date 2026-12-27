import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: team model discovery preserves coder and background-reviewer aliases alongside offered and chat models", {
  skip: !executable, timeout: 60000,
}, (t) => withRuntimeFixture({ name: "coordinator-model-choices", timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid:8080/v1"
  registry.providers.lan.parallelSlots = 3
  registry.providers.lan.models = {
    glm: { id: "local-main", tools: true, slot: 0, context: 32768, contextMode: "manual", output: 4096 },
    worker: { id: "local-worker", tools: true, slot: 1, context: 32768, contextMode: "manual", output: 4096 },
  }
  for (const agent of Object.values(registry.specialists)) agent.enabled = false
  registry.providers.openrouter.models = {
    cloud: { id: "vendor/cloud-lead", tools: true, context: 32768, contextMode: "manual", output: 4096, offered: true },
    chat: { id: "vendor/cloud-chat", tools: true, context: 32768, contextMode: "manual", output: 4096 },
    writer: { id: "vendor/cloud-writer", tools: true, context: 32768, contextMode: "manual", output: 4096 },
    review: { id: "vendor/cloud-review", tools: true, context: 32768, contextMode: "manual", output: 4096 },
  }
  registry.specialists["local-coder"] = { kind: "agent", role: "coder", enabled: true, model: "lan/worker" }
  registry.specialists["cloud-coder"] = { kind: "agent", role: "coder", enabled: true, model: "openrouter/writer" }
  registry.specialists["cloud-review"] = { kind: "agent", role: "reviewer", background: true, enabled: true, model: "openrouter/review" }
  registry.specialists.thinker = { kind: "agent", role: "primary", enabled: true, model: "openrouter/chat" }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const project = path.join(directory, "project")
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    OPENROUTER_API_KEY: "fixture-not-a-real-key", OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
  const config = buildConfig(registry, filename, project, env)
  config.plugin.unshift([new URL("./fixtures/model-list-provider.js", import.meta.url).href, {}])
  const result = await run(executable, ["models"], {
    cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "models", timeout: 30000 })
  const models = result.stdout.trim().split("\n").filter((line) => line.startsWith("lan/") || line.startsWith("openrouter/"))
  assert.ok(models.includes("lan/glm"))
  assert.ok(models.includes("openrouter/cloud"))
  assert.ok(models.includes("openrouter/chat"))
  // The backend inventory also serves native agents. Removing an alias here to hide
  // it in the picker would prevent a same-Instance background reviewer resolving it.
  assert.ok(models.includes("lan/worker"))
  assert.ok(models.includes("openrouter/writer"))
  assert.ok(models.includes("openrouter/review"))
  assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
}))
