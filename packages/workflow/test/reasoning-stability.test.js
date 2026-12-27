import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import generationPlugin from "../src/generation-plugin.js"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { removeLast } from "./fixtures/remove-last.js"

test("ordinary replay never removes old reasoning when appended history crosses the former cutoff", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-replay-stability-"))
  removeLast(t, workspace)
  const options = { workspace, providers: [], models: { "lan/glm": { context: 10000, reasoningRetention: "all" } } }
  const user = (id) => ({ info: { id, sessionID: "ses_stable", role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ type: "text", text: id }] })
  const assistant = (id, text) => ({ info: { id, sessionID: "ses_stable", role: "assistant" }, parts: [{ type: "reasoning", text }, { type: "text", text: "Visible answer" }] })
  const transform = async (plugin, messages) => {
    const output = { messages: structuredClone(messages) }
    await plugin["experimental.chat.messages.transform"]({}, output)
    return output.messages
  }
  const plugin = await generationPlugin({}, options)
  const original = [user("first"), assistant("reasoning", "Old reasoning. ".repeat(1200)), user("second")]
  const first = await transform(plugin, original)
  assert.deepEqual(first, original)
  const extended = [...original, assistant("more", "New reasoning. ".repeat(1000)), user("third")]
  const next = await transform(plugin, extended)
  assert.deepEqual(next.slice(0, first.length), first, "appending a user turn must not rewrite the cached prefix")
  assert.deepEqual(next, extended)
  const restarted = await generationPlugin({}, options)
  assert.deepEqual(await transform(restarted, extended), extended, "restart retains exactly the same reasoning")
  await assert.rejects(readFile(path.join(workspace, ".nurel/reasoning-cutoffs/ses_stable.json")), { code: "ENOENT" })
})

const executable = process.env.NURELCODE_TEST_OPENCODE
test("installed runtime retains full old reasoning on new user turns and process resume above the old size threshold", { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists = {}
    // Deliberately exercise the ordinary replay hook, independently of when
    // automatic compaction is enabled. No live server or settings are involved.
    registry.compaction = { auto: false, prune: false }
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-replay", context: 65536, contextMode: "manual",
      reasoning: true, interleaved: { field: "reasoning_content" }, generation: { reasoningRetention: "all", repetitionGuard: false } })
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const reasoning = "Reasoning remains byte-identical across turns. ".repeat(3600) + "End."
    const reasoningFile = path.join(directory, "reasoning.txt")
    await writeFile(reasoningFile, reasoning)
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/reasoning-stability-provider.js", import.meta.url).href, { trace, reasoningFile }])
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "First user turn."], { cwd: project, env }, { name: "first", timeout: 20000 })
    const sessionID = first.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(sessionID)
    for (const turn of [2, 3]) await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", sessionID, `User turn ${turn}.`], { cwd: project, env }, { name: `resume-${turn}`, timeout: 15000 })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 3)
    for (const request of requests.slice(1)) {
      const assistant = request.messages.find((message) => message.role === "assistant")
      assert.equal(assistant?.reasoning_content?.length, reasoning.length, "a resumed user turn must preserve all prior reasoning bytes")
      assert.equal(assistant.reasoning_content, reasoning)
    }
    await assert.rejects(readFile(path.join(project, ".nurel/reasoning-cutoffs", `${sessionID}.json`)), { code: "ENOENT" })
  }))
