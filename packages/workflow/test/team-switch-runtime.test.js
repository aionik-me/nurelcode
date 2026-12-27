import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { configureSlots } from "../src/slots.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

test("installed runtime: one coding-team session switches local to OpenRouter and back using native model selection", { skip: !executable, timeout: 90000 }, (t) =>
  withRuntimeFixture({ name: "team-model-switch", timeout: 90000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const local = structuredClone(example)
    local.providers.lan.baseURL = "http://fixture.invalid:8080/v1"
    local.providers.lan.models.glm = { id: "local-main", tools: true, context: 32768, contextMode: "manual", output: 8192 }
    local.specialists.coder = { kind: "agent", role: "coder", enabled: false, model: null, profile: "Isolated fixture coder" }
    const registry = configureSlots(local, "coder", { slots: 3, "agent-slot": 1 })
    const remote = "vendor/cloud-with/slashes:free"
    registry.providers.openrouter.models.cloud = { id: remote, tools: true, context: 32768, contextMode: "manual", output: 8192, offered: true }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENROUTER_API_KEY: "fixture-not-a-real-key", OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
    const trace = path.join(directory, "requests.jsonl")
    const project = path.join(directory, "project")
    const config = buildConfig(registry, filename, project, env)
    config.plugin.unshift([new URL("./fixtures/team-switch-provider.js", import.meta.url).href, { trace }])
    const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Switch the coordinator twice"],
      { cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: "switch", timeout: 45000 })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((request) => request.tools?.length)
    assert.deepEqual(requests.map((request) => [request.model, request.slot ?? null]), [["local-main", 0], [remote, null], ["local-main", 0]])
    assert.ok(requests.every((request) => request.tools.includes("workflow_task_start")), "the coordinator keeps team delegation tools after each switch")
    assert.ok(requests.every((request) => request.internalHeaders.length === 0), "real team scheduling consumes its identity headers before transport")
    const store = await teamStore(project)
    const lanes = await store.records("lanes").list()
    const completed = await Promise.all(lanes.map((name) => store.records("lanes").read(name)))
    assert.deepEqual(completed.map((lane) => [lane.key, lane.completed.length]).sort(), [["fixture.invalid:8080#0", 2], ["openrouter.ai:443", 1]])
    assert.equal(new Set(completed.flatMap((lane) => lane.completed.map((entry) => entry.sessionID))).size, 1, "all three provider turns belong to one native session")
    assert.match(result.stdout, /Coordinator switched cloud and back/)
    assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
  }))
