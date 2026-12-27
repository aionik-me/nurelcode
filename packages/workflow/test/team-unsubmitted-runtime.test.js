import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { runGit } from "../src/team-worktree.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const destination of ["lan", "openrouter"]) test(`installed production plugins report the ${destination} coder's unsubmitted final without failing or replaying it`, { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: "native-unsubmitted", timeout: 55000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q"])
    await runGit(project, ["config", "user.name", "Fixture"])
    await runGit(project, ["config", "user.email", "fixture@nurel.invalid"])
    await writeFile(path.join(project, "src/index.js"), "export const value = 1\n")
    await runGit(project, ["add", "src/index.js"])
    await runGit(project, ["commit", "-qm", "base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    if (destination === "openrouter") {
      registry.providers.openrouter.models.writer = { id: "vendor/private-writer", tools: true, context: 32768, contextMode: "manual", output: 4096 }
      registry.specialists["glm-coder"].model = "openrouter/writer"
    }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project, { OPENROUTER_API_KEY: "fixture-not-a-real-key" })
    config.plugin.unshift([new URL("./fixtures/unsubmitted-provider.js", import.meta.url).href, { workspace: project, registry: filename, evidence: directory }])
    config.agent.title = { disable: true }
    config.agent.nurel.permission.probe_unsubmitted = "allow"
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "Exercise an unfinished coding turn"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENROUTER_API_KEY: "fixture-not-a-real-key", OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 45000 })
    const report = JSON.parse(await readFile(path.join(directory, "unsubmitted-report.json"), "utf8"))
    assert.equal(report.result.error, undefined)
    assert.equal(report.status.state, "running")
    assert.equal(report.status.candidate, null)
    assert.equal(report.status.reviewID, null)
    assert.equal(report.status.counters.modelRequests, 1)
    assert.equal(report.runner.record.status, "idle")
    assert.equal(report.runner.record.nextSequence, 2)
    assert.equal(report.completed.completionOutcome, "unsubmitted")
    assert.equal(report.latest.data[0].info.id, report.completed.assistantID)
    assert.equal(report.latest.data[0].info.finish, "stop")
    assert.equal(report.inbox.messages.length, 1)
    assert.equal(report.inbox.messages[0].intent, "finding")
    assert.match(report.inbox.messages[0].body, /glm-coder.*without submitting/)
    assert.match(report.inbox.messages[0].body, /questions|Resume/)
    const scheduler = await createTeamScheduler({ workspace: project, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }] })
    const lane = await scheduler.inspect(destination === "openrouter" ? "openrouter.ai:443" : "fixture.invalid:80#2")
    assert.equal(lane.leases.length, 0, "unfinished task status holds no inference slot after its actual final")
    assert.equal(lane.completed.length, 1)
    const requests = (await readFile(path.join(directory, "unsubmitted-requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.ok(requests.every((request) => Object.keys(request.attribution).length === 0))
    assert.ok(requests.every((request) => request.internalHeaders.length === 0))
    if (destination === "openrouter") assert.ok(requests.some((request) => request.model === "vendor/private-writer" && request.authorized), "The frozen cloud writer must reach its native authenticated SDK request")
  }))
