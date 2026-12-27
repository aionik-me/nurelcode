import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { CAPABILITIES, RUNTIME, useRuntime, transcript } from "../src/engine/index.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { historicalHarness } from "./fixtures/historical-harness.js"

const legacy = process.env.NURELCODE_TEST_LEGACY_RUNTIME
const candidate = process.env.NURELCODE_TEST_OPENCODE
const modules = process.env.NURELCODE_TEST_PLUGIN_MODULES

for (const incremental of [false, true]) test(`installed runtime: an upgraded ${incremental ? "incremental" : "original"} session compacts before its first newer-engine normal turn`, {
  skip: !legacy || !candidate || !modules, timeout: 120000,
}, async (t) => {
  const historical = await historicalHarness(process.env.NURELCODE_TEST_LEGACY_WORKFLOW, "1.4.3")
  return withRuntimeFixture({ name: t.name, runtime: legacy, version: "1.4.3", signal: t.signal, timeout: 115000, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
    await writeFile(path.join(project, "evidence.png"), Buffer.from(image.split(",")[1], "base64"))
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.compaction = { auto: false, prune: false }
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-upgrade-compaction", vision: true, context: 524288, contextMode: "manual",
      generation: { reasoningRetention: "all", repetitionGuard: false } })
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const native = path.join(directory, "native-input.jsonl")
    const environment = (compact, newer = false) => {
      const harness = newer ? { buildConfig, privateEnvironment, capabilities: CAPABILITIES } : historical
      const config = harness.buildConfig(registry, filename, project)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      if (harness.capabilities.compactionInput === "serialized") config.compaction.tail_turns = 1
      config.plugin.unshift([new URL("./fixtures/summary-cache-provider.js", import.meta.url).href, { trace, compact }])
      config.plugin.push([new URL("./fixtures/compaction-input.js", import.meta.url).href, { trace: native }])
      return { ...harness.privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    }
    const first = await run(legacy, ["run", "--format", "json", "--agent", "nurel", "-f", "evidence.png", "--", "Original visual finding before the engine upgrade."],
      { cwd: project, env: environment(false) }, { name: "legacy normal", timeout: 20000 })
    const session = first.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(session)
    const turn = (runtime, text, compact = false, attachment = false) => run(runtime,
      ["run", "--format", "json", "--agent", "nurel", "--session", session, ...(attachment ? ["-f", "evidence.png", "--"] : []), text],
      { cwd: project, env: environment(compact, runtime !== legacy) }, { name: `${runtime === legacy ? "legacy" : "candidate"} ${compact ? "summary" : "normal"}`, timeout: 20000 })
    if (incremental) {
      await turn(legacy, "Compact before the upgrade.", true)
      await turn(legacy, "Preserve this later visual finding.", false, true)
    }
    const prefix = async () => {
      const folder = path.join(project, ".nurel/summary-prefixes")
      const files = await readdir(folder)
      assert.equal(files.length, 1)
      return JSON.parse(await readFile(path.join(folder, files[0]), "utf8")).entry
    }
    assert.equal((await prefix()).historyProof, undefined, "the genuine legacy normal never publishes newer-engine wire parity")
    const version = (await run(candidate, ["--version"], {}, { name: "candidate version", timeout: 10000 })).stdout.trim()
    assert.equal(version, RUNTIME.version, "the candidate is the pinned runtime")
    useRuntime(version)
    // Replace only this fixture's dependency links. Both engines share its actual
    // session database, project, prompt prefix and HOME/XDG directories.
    for (const folder of ["config/opencode", "project/.opencode"]) await rm(path.join(directory, folder, "node_modules"))
    await seedRuntimePlugins(directory, [modules], version)
    await turn(candidate, "Compact immediately after the upgrade.", true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    const summary = requests.at(-1)
    assert.equal(requests.length, incremental ? 4 : 2, "no candidate normal turn or hidden provider request bootstraps compaction")
    // The old producer has no completed newer-engine wire proof. Summarize on
    // Native's own serialized request until a normal turn establishes one.
    assert.equal(summary.tools, undefined, "an unproven legacy prefix does not supply the summary's tools")
    assert.notDeepEqual(summary.messages.filter((message) => message.role === "system"), requests.at(-2).messages.filter((message) => message.role === "system"),
      "an unproven legacy prefix does not replace Native's own summary system prompt")
    const conversation = summary.messages.filter((message) => message.role !== "system")
    assert.equal(conversation.length, 1, "the cold summary retains Native's serialized conversation")
    const history = Array.isArray(conversation[0].content) ? conversation[0].content.find((part) => part.type === "text")?.text : conversation[0].content
    assert.match(history, /<conversation>[\s\S]*<\/conversation>/)
    assert.ok(summary.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).some((part) => part.image_url?.url === image),
      "the selected native visual evidence retains its original bytes during bootstrap")
    const text = JSON.stringify(summary.messages)
    assert.match(text, incremental ? /Preserve this later visual finding/ : /Original visual finding before the engine upgrade/)
    if (incremental) assert.match(text, /<prior-summary>.*The review is in progress\. Continue from the preserved findings/s,
      "Native's actual previous summary remains in its incremental instruction")
    assert.equal((await prefix()).historyProof, undefined, "a cold summary does not invent completed-normal parity")
    await turn(candidate, "Continue after the migrated summary.")
    assert.ok((await prefix()).historyProof, "the first completed actual candidate normal establishes its own parity")
    await turn(candidate, "Compact once more with completed candidate parity.", true)
    const final = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(final.length, requests.length + 2)
    const normal = final.at(-2)
    assert.ok(normal.messages.some((message) => message.role === "assistant" && typeof message.content === "string"
      && message.content.startsWith("The review is in progress. Continue from the preserved findings.")), "the completed candidate normal retains the migrated summary")
    // The stored summary includes deterministic anchors in addition to the model's text.
    assert.deepEqual(final.at(-1).messages.slice(0, normal.messages.length), normal.messages,
      "the next summary preserves the entire completed candidate normal prefix, including anchors")
    assert.deepEqual(final.at(-1).tools, normal.tools)
    const generations = (await readFile(native, "utf8")).trim().split("\n").map(JSON.parse).filter((event) => event.hook === "generation")
    assert.equal(generations[incremental ? 3 : 1].agent, transcript.summaryAgent)
  })
})
