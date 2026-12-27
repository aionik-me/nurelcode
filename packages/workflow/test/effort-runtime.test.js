import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { doctor } from "../src/endpoints.js"
import { recordEffort, effortReport } from "../src/effort.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

for (const family of ["ollama", "deepseek", "glm"]) test(`installed runtime: ${family} effort levels reach the compatible SDK unchanged`,
  { skip: !executable, timeout: 180000 }, (t) => withRuntimeFixture({ name: `${family}-effort-wire`, timeout: 180000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const initial = structuredClone(example)
    initial.main = family === "ollama" ? "ollama/glimmer" : "lan/glm"
    initial.providers.ollama.baseURL = "http://effort-fixture.invalid/v1"
    initial.providers.lan.baseURL = "http://effort-fixture.invalid/v1"
    const levels = family === "ollama" ? ["none", "low", "medium", "high", "max", "default"]
      : family === "deepseek" ? ["off", "high", "max", "default"] : ["low", "high", "max", "default"]
    // Fresh Ollama setup has no hand-written profile or reasoning:true hint.
    initial.providers.ollama.models.glimmer = { id: "muse-glimmer:latest", tools: true, context: 32768, contextMode: "manual", output: 8192,
      body: { reasoning_effort: "none" } }
    initial.providers.lan.models.glm = { id: family === "deepseek" ? "deepseek-v4.1-flash" : "GLM-5.3-Flash", tools: true,
      context: 32768, contextMode: "manual", output: 8192,
      body: { cache_prompt: true, chat_template_kwargs: { preserve_thinking: true, thinking: false, enable_thinking: false } } }
    const discovered = family === "ollama" ? await doctor(initial, false, {}, async (url) => {
      if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "muse-glimmer:latest" }] })
      assert.ok(url.endsWith("/api/show"))
      return Response.json({ capabilities: ["completion", "tools", "thinking"], thinking: { values: [false, "low", "medium", "high", "max"], default: "high" } })
    }) : []
    const registry = recordEffort(initial, discovered.filter((item) => item.effort))
    if (family === "ollama") {
      assert.deepEqual(registry.providers.ollama.models.glimmer.effort.levels, levels.filter((level) => level !== "default"))
      assert.equal(registry.providers.ollama.models.glimmer.effort.source, "ollama")
      assert.equal(effortReport(registry, "main")[0].effective, "default (model none)")
    }
    const filename = path.join(directory, "registry.json")
    const trace = path.join(directory, "requests.jsonl")
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
    for (const level of levels) {
      registry.effort = { nurel: level }
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, path.join(directory, "project"), env)
      config.plugin.unshift([new URL("./fixtures/effort-provider.js", import.meta.url).href, { trace, level }])
      const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Confirm the effort wire"],
        { cwd: path.join(directory, "project"), env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: level, timeout: 25000 })
      const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.level === level && item.body.tools?.length)
      assert.ok(requests.length, `No native model request for ${family}/${level}`)
      for (const item of requests) {
        assert.equal(item.url, "http://effort-fixture.invalid/v1/chat/completions")
        assert.equal(item.body.model, family === "ollama" ? "muse-glimmer:latest" : initial.providers.lan.models.glm.id)
        assert.equal(item.body.max_tokens, 8192)
        if (family === "ollama") assert.equal(item.body.reasoning_effort, level === "default" ? "none" : level)
        if (family === "glm") {
          assert.equal(item.body.reasoning_effort, level === "default" ? undefined : level)
          assert.equal(item.body.chat_template_kwargs.reasoning_effort, level === "default" ? undefined : level)
        }
        if (family === "deepseek") {
          const enabled = level === "high" || level === "max"
          assert.equal(item.body.chat_template_kwargs.thinking, enabled)
          assert.equal(item.body.chat_template_kwargs.enable_thinking, enabled)
          assert.equal(item.body.chat_template_kwargs.reasoning_effort, level === "max" ? "max" : undefined)
          assert.equal(item.body.reasoning_effort, undefined)
        }
        if (family !== "ollama") {
          assert.equal(item.body.cache_prompt, true)
          assert.equal(item.body.chat_template_kwargs.preserve_thinking, true)
        }
      }
      assert.match(result.stdout, /Effort wire verified/)
      assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
    }
  }))
