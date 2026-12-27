import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { privateEnvironment } from "../src/privacy.js"
import { partID } from "../src/message-parts.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime binds a stable input part before saving and exposes each current assistant at provider dispatch", { skip: !executable, timeout: 30000 }, async (t) => {
  await withRuntimeFixture({ name: "team-native-admission", timeout: 30000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ fixture: { type: "api", key: "fixture" } }))
    const stable = partID()
    const config = {
      model: "fixture/main", small_model: "fixture/main", share: "disabled", autoupdate: false, lsp: false, formatter: false, compaction: { auto: false, prune: false },
      plugin: [[new URL("./fixtures/team-admission-provider.js", import.meta.url).href, { evidence: directory, partID: stable }]],
      provider: { fixture: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://fixture.invalid/v1", apiKey: "fixture" }, models: { main: { name: "Main", tool_call: true, limit: { context: 524288, output: 4096 } }, writer: { name: "Writer", tool_call: true, limit: { context: 524288, output: 4096 } } } } },
      agent: { coordinator: { mode: "primary", model: "fixture/main", permission: { "*": "deny", probe_admission: "allow" } }, writer: { mode: "subagent", model: "fixture/writer", permission: { "*": "deny", probe_step: "allow" } } },
    }
    await run(executable, ["run", "--format", "json", "--agent", "coordinator", "Run admission proof"], { cwd: path.join(directory, "project"), env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } })
    const report = JSON.parse(await readFile(path.join(directory, "admission-report.json"), "utf8"))
    assert.ok(report.firstError, "the injected post-binding failure reached the caller")
    assert.equal(report.captured.partID, stable)
    assert.equal(report.captured.absentBeforeSave, true)
    assert.equal(report.captured.system, "Frozen coder profile")
    assert.deepEqual(report.afterFailure, [], "no native user message exists before the binding hook returns")
    assert.equal(report.retriedError, undefined)
    const users = report.messages.filter((item) => item.info.role === "user")
    assert.equal(users.length, 1)
    assert.equal(users[0].info.id, report.captured.messageID)
    assert.ok(users[0].parts.some((part) => part.id === stable))
    assert.equal(report.observations.length, 2)
    for (const observed of report.observations) {
      assert.equal(observed.latest.length, 1)
      assert.equal(observed.latest[0].info.role, "assistant")
      assert.equal(observed.latest[0].info.parentID, report.captured.messageID)
      assert.equal(observed.latest[0].info.time.completed, undefined)
      assert.ok(observed.system.some((item) => JSON.stringify(item.content).includes("Frozen coder profile")))
    }
    assert.notEqual(report.observations[0].latest[0].info.id, report.observations[1].latest[0].info.id, "each tool continuation has its own request-specific assistant")
  })
})
