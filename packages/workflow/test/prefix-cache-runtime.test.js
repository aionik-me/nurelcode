import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { readCacheLog } from "../src/prefix-trace.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// The installed runtime with NurelCode's plugins against a fixture provider that records every
// request body exactly as it would reach the server.
async function session(directory, configure) {
  for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  const trace = path.join(directory, "requests.jsonl")
  const filename = path.join(directory, "registry.json")
  const environment = async (change) => {
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists = {}
    delete registry.compaction
    Object.assign(registry.providers.lan.models.glm, { id: "qwen36", context: 65536, contextMode: "manual", reasoning: true, generation: { repetitionGuard: false } })
    configure(registry)
    change?.(registry)
    await saveRegistry(filename, registry)
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/prefix-cache-provider.js", import.meta.url).href, { trace }])
    return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
  }
  return { project, environment, requests: async () => (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse),
    wire: async () => (await readFile(`${trace}.wire.jsonl`, "utf8")).trim().split("\n").map(JSON.parse) }
}

const sessionOf = (result) => result.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID

test("installed runtime: a new user turn sends earlier reasoning back and asks the template to keep it", { skip: !executable, timeout: 90000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 90000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    const fixture = await session(directory, () => {})
    const env = await fixture.environment()
    assert.equal(JSON.parse(env.OPENCODE_CONFIG_CONTENT).compaction.prune, false, "old tool results are never pruned by default")
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "First turn."], { cwd: fixture.project, env }, { name: "first", timeout: 30000 })
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", sessionOf(first), "Second turn."], { cwd: fixture.project, env }, { name: "second", timeout: 30000 })
    const [opening, turn] = await fixture.requests()
    for (const request of [opening, turn]) assert.deepEqual(request.chat_template_kwargs, { preserve_thinking: true, clear_thinking: false })
    const earlier = turn.messages.find((message) => message.role === "assistant")
    assert.equal(earlier.reasoning_content, "Reasoning for turn 1.", "the reply before the new user message keeps its reasoning")
    assert.deepEqual(turn.messages.slice(0, opening.messages.length), opening.messages)
    assert.deepEqual(turn.tools, opening.tools)
    const wire = await fixture.wire()
    assert.equal(wire.length, 2)
    assert.ok(wire.every((row) => row.requestBodyBytes > 0 && row.assetSchemaContributionJSONBytes === 0))
    assert.deepEqual(wire.map((row) => row.assetToolNames), [[], []], "solo's actual requests carry none of the three team asset tools")
    t.diagnostic(JSON.stringify({ gate: "asset-schema-wire-v1", profile: "main-solo", requests: wire.length, firstRequest: wire[0], tokenCount: null }))
  }))

test("installed runtime: a session resumed after the registry changed keeps its system prompt and tools, and is told what changed", { skip: !executable, timeout: 90000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 90000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    const fixture = await session(directory, (registry) => {
      registry.specialists["code-review"] = { kind: "agent", enabled: true, model: "lan/glm", description: "Review changes for correctness.", steps: 8 }
    })
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "First turn."], { cwd: fixture.project, env: await fixture.environment() }, { name: "first", timeout: 30000 })
    // What a user does between two launches: tag a model's strengths and reword an agent. Both
    // reach the coordinator's prompt and the task tool's agent list.
    const changed = await fixture.environment((registry) => {
      registry.providers.lan.models.glm.strengths = ["review"]
      registry.specialists["code-review"].description = "Review diffs; report defects with file and line."
    })
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", sessionOf(first), "Second turn."], { cwd: fixture.project, env: changed }, { name: "resumed", timeout: 30000 })
    const [opening, resumed] = await fixture.requests()
    assert.equal(resumed.messages[0].content, opening.messages[0].content, "the system prompt is byte-identical after the restart")
    assert.deepEqual(resumed.tools, opening.tools, "so are the tools, in order and wording")
    assert.deepEqual(resumed.messages.slice(0, opening.messages.length), opening.messages)
    const note = resumed.messages.at(-1)
    assert.equal(note.role, "user")
    assert.match(note.content, /^\W*Second turn\.\W*\n\n<system-reminder>\nYour instructions changed after this conversation began/, "the note joins the resumed user message")
    assert.match(note.content, /The task tool's description is now:[\s\S]*report defects with file and line/)
    const entries = await readCacheLog(fixture.project)
    assert.deepEqual(entries.map((entry) => [entry.cause, entry.resumed === true]), [["new-session", false], ["none", true]])
  }))
