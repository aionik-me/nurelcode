import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { nativeEnvironment } from "../src/cache-layout.js"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { readRuntimeDrift } from "../src/runtime-drift.js"
import { transcript } from "../src/engine/index.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

// The runtime the canary runs: NURELCODE_TEST_OPENCODE (a candidate), else the private runtime setup
// installed. Without either it skips.
const PINNED = fileURLToPath(new URL("../../../.nurel/runtime/node_modules/opencode-ai/bin/opencode.exe", import.meta.url))
const executable = process.env.NURELCODE_TEST_OPENCODE ?? (existsSync(PINNED) ? PINNED : undefined)

// The strings NurelCode matches in the runtime's own output, which a runtime release can change with
// nothing failing loudly (src/engine/v1/server.js MEASURED): its summary template and serialized
// history, which the checkpoint, the anchor block and the shrink ladder read, and the environment block
// the cache layout moves. One automatic compaction on scripted inference, no model.
test("runtime canary: a real summary request carries NurelCode's checkpoint and a conversation it reads, and the environment block is found", { skip: !executable && "no runtime is installed (./setup.sh)", timeout: 240000 }, (t) =>
  withRuntimeFixture({ name: "runtime-canary", timeout: 235000, signal: t.signal, runtime: executable, version: null }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const file = path.join(project, "canary.txt")
    await writeFile(file, "CANARY_EVIDENCE: the summary must see this read.\n")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.compaction = { auto: true, prune: false, reserved: 104858 }
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.providers.lan.models.glm = { id: "canary-fixture", tools: true, context: 524288, contextMode: "manual", output: 4096, generation: { repetitionGuard: false } }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/runtime-canary-provider.js", import.meta.url).href, { trace, file }])
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Run the canary: read canary.txt."], { cwd: project, env },
      { name: "canary run", timeout: 200000, anyExit: true, stdout: "file" })
    const entries = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const requests = entries.filter((entry) => entry.kind === "request")
    assert.deepEqual(requests.map((request) => request.reused ? "cache-reuse" : request.summary ? "plain" : request.step), [1, "cache-reuse", "plain", 2],
      `one automatic summary between the steps, its plain request after the refused cache-reuse form (exit ${result.code})`)
    // In both forms the runtime's section template was recognised and replaced by NurelCode's checkpoint.
    for (const form of requests.filter((request) => request.summary)) {
      assert.match(form.text, /## Primary request and intent\n[\s\S]*## Critical context\n[\s\S]*Never call a tool/)
      assert.doesNotMatch(form.text, /<template>/)
    }
    const summary = requests.find((request) => request.summary && !request.reused).text
    // Its history is serialized in an envelope and with entry labels NurelCode reads.
    const conversation = transcript.conversationEntries(summary)
    assert.ok(conversation, "the serialized conversation is found")
    assert.ok(conversation.entries.some((entry) => entry.startsWith("[User]: ") && entry.includes("Run the canary")), "the user's entry")
    assert.ok(conversation.entries.some((entry) => entry.startsWith("[Assistant tool call]: read(")), "the tool call's entry")
    assert.ok(conversation.entries.some((entry) => entry.startsWith("[Tool result]: ") && entry.includes("CANARY_EVIDENCE")), "the tool result's entry")
    assert.deepEqual(await readRuntimeDrift(project), [], "no runtime change was recorded")
    // The runtime's environment block, before the cache layout moved it, is the one NurelCode moves.
    const system = entries.find((entry) => entry.kind === "system" && entry.text?.includes("You are powered by the model named"))
    assert.ok(system, "the runtime's system prompt was seen")
    assert.ok(nativeEnvironment(system.text, system), `the environment block matches for ${system.directory} in ${system.worktree}`)
  }))
