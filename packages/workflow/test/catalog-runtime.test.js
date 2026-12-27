import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import path from "node:path"
import { readCatalog, importCatalogModel, updateRouting } from "../src/catalog.js"
import { buildConfig } from "../src/config.js"
import { selectModel } from "../src/agents.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

for (const mode of ["offered", "main", "reviewer", "team-main", "no-credit"]) test(`installed runtime: catalog import works as ${mode} using the native OpenRouter provider`, { skip: !executable, timeout: 90000 }, (t) =>
  withRuntimeFixture({ name: `catalog-${mode}`, timeout: 90000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const remote = "vendor/model-with/slashes:free"
    const [row] = await readCatalog(undefined, async () => Response.json({ data: [{ id: remote, name: "Cloud fixture", context_length: 131072,
      pricing: { prompt: "0.000001", completion: "0.000002" }, supported_parameters: ["tools", "reasoning"],
      reasoning: { supported_efforts: ["high", "low"], default_effort: "low", mandatory: true },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, top_provider: { max_completion_tokens: 8192 } }] }))
    const local = structuredClone(example)
    local.providers.lan.models.glm = { id: "local-main", tools: true, context: 32768, contextMode: "manual", output: 8192 }
    local.providers.lan.baseURL = "http://fixture.invalid/v1"
    // Provider routing on the provider and the model, and fallbacks, as nurelcode routing set saves them.
    const registry = updateRouting(updateRouting(importCatalogModel(local, "openrouter", row, "cloud", { offered: true }), "openrouter", { "data-collection": "deny", zdr: "on" }),
      "openrouter/cloud", { order: "anthropic,deepinfra", "allow-fallbacks": "off", "provider-sort": "throughput", "max-price": "prompt=3,completion=15", fallbacks: "vendor/fallback-model" })
    if (mode.endsWith("main")) Object.assign(registry, selectModel(registry, "openrouter/cloud"), { effort: { nurel: "high" } })
    if (mode === "team-main") {
      registry.providers.worker = { kind: "openai-compatible", baseURL: "http://fixture.invalid:8081/v1", models: { coder: { id: "local-coder", tools: true, context: 32768, contextMode: "manual", output: 8192 } } }
      registry.specialists.coder = { kind: "agent", role: "coder", enabled: true, model: "worker/coder", profile: "Fixture coder" }
    }
    if (mode === "reviewer") {
      registry.specialists["code-review"].enabled = true
      registry.specialists["code-review"].model = "openrouter/cloud"
      registry.effort = { "code-review": "high" }
    }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENROUTER_API_KEY: "fixture-not-a-real-key", OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
    const trace = path.join(directory, "requests.jsonl")
    const config = buildConfig(registry, filename, path.join(directory, "project"), env)
    config.plugin.unshift([new URL("./fixtures/catalog-provider.js", import.meta.url).href, { trace, remote, refuse: mode === "no-credit" }])
    const args = ["run", "--format", "json", "--agent", "nurel", ...(["offered", "no-credit"].includes(mode) ? ["--model", "openrouter/cloud"] : []), "--", "Check the fixture"]
    const result = await run(executable, args, { cwd: path.join(directory, "project"), env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: mode, timeout: 45000, ...(mode === "no-credit" ? { anyExit: true } : {}) })
    if (mode === "no-credit") {
      // The runtime shows OpenRouter's reason with what to do, and sends the refused request once.
      assert.match(result.stdout + result.stderr, /OpenRouter refused the request for want of credit \(402: This request requires more credits/)
      assert.match(result.stdout + result.stderr, /openrouter\.ai\/settings\/credits/)
      assert.equal((await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((request) => request.tools?.length).length, 1, "a 402 is not retried")
      return
    }
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((request) => request.tools?.length)
    assert.deepEqual(requests.map((request) => request.model), mode === "reviewer" ? ["local-main", remote, "local-main"] : [remote])
    const cloud = requests.find((request) => request.model === remote)
    assert.equal(cloud.url, "https://openrouter.ai/api/v1/chat/completions")
    assert.equal(cloud.authorized, true)
    assert.deepEqual(cloud.attribution, {}, "Private requests must not advertise the upstream app to OpenRouter")
    assert.ok(cloud.tools.includes("read"))
    if (mode === "team-main") assert.ok(cloud.tools.includes("workflow_task_start"), "the cloud coordinator receives the existing team delegation tools")
    assert.equal(cloud.max_tokens, 8192)
    assert.deepEqual(cloud.provider, { data_collection: "deny", zdr: true, order: ["anthropic", "deepinfra"], allow_fallbacks: false, sort: "throughput", max_price: { prompt: 3, completion: 15 } },
      "the native OpenRouter SDK sends the routing as the request's provider object")
    assert.deepEqual(cloud.models, [remote, "vendor/fallback-model"])
    if (mode !== "offered") assert.equal(cloud.reasoning.effort, "high")
    assert.match(result.stdout, /Cloud model checked|Cloud reviewer completed/)
    // The runtime prices each reply from the cost catalog import saved: 10 prompt and 3 completion tokens.
    const costs = result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).map((event) => event.part?.cost).filter((cost) => cost > 0)
    if (mode !== "reviewer") assert.ok(costs.some((cost) => Math.abs(cost - 0.000016) < 1e-12), `a priced reply: ${JSON.stringify(costs)}`)
    assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
  }))
