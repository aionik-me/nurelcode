import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { readTiming } from "../src/timing-log.js"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { runGit } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const adaptive of [false, true]) test(`installed runtime: focused, deep and plan task effort with adaptive=${adaptive}`, { skip: !executable, timeout: 150000 }, (t) =>
  withRuntimeFixture({ name: "native-profiles", timeout: 145000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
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
    // GLM-5.3 on llama.cpp: levels low, high and max (src/effort-policy.js).
    for (const model of Object.values(registry.providers.lan.models)) model.id = "/weights/GLM-5.3.gguf"
    if (adaptive) registry.providers.lan.models["glm-coder-slot-2"].effort = { levels: ["low", "medium", "high", "max"], prefixChanges: false }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project, {})
    config.plugin.unshift([new URL("./fixtures/profiles-provider.js", import.meta.url).href, { workspace: project, registry: filename, evidence: directory }])
    config.agent.title = { disable: true }
    config.agent.nurel.permission.probe_profiles = "allow"
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "Exercise task profiles"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 135000 })
    const report = JSON.parse(await readFile(path.join(directory, "profiles-report.json"), "utf8"))
    const requests = (await readFile(path.join(directory, "profiles-requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((request) => request.slot === 2)
    const of = (task) => requests.filter((request) => request.task === task)
    // The focused and deep tasks' coder requests: low against max effort, the focused one asking for its
    // thinking and one large file, the deep one for the model's room.
    assert.deepEqual([report.focused.snapshot.work.profile, report.deep.snapshot.work.profile, report.plan.snapshot.work.profile, report.follow.snapshot.work.profile], ["focused", "deep", "deep", "focused"])
    assert.ok(of("MARK-FOCUSED").length && of("MARK-DEEP").length)
    for (const request of of("MARK-FOCUSED")) {
      assert.deepEqual([request.effort, request.templateEffort], ["low", "low"])
      assert.equal(request.maxTokens, 16384 + 32768, "a focused task keeps the coder's usual output")
    }
    const expected = adaptive ? ["low", "high", "max"] : ["max", "max", "max"]
    assert.deepEqual(of("MARK-DEEP").map((item) => item.effort), expected)
    const logged = (await readTiming(project)).filter((item) => item.kind === "model" && item.session === report.deep.sessionID)
    assert.deepEqual(logged.map((item) => item.requestedEffort), expected)
    assert.deepEqual(logged.map((item) => item.effortPhase), adaptive ? ["inspect", "build", "diagnose"] : [undefined, undefined, undefined])
    assert.ok(logged.slice(0, 2).every((item) => item.firstToolMs >= 0))
    for (const request of of("MARK-DEEP")) {
      assert.equal(request.templateEffort, request.effort)
      assert.ok(request.maxTokens > 65536 * 4, `a deep task asks for the model's room, not ${request.maxTokens}`)
    }
    // The plan task: deep, read-only (its edit was refused), its final reply kept as its plan, and the task ended so its coder is free.
    assert.equal(report.plan.snapshot.work.kind, "plan")
    assert.ok(of("MARK-PLAN").every((request) => request.effort === "max"))
    assert.ok(of("MARK-PLAN").some((request) => request.refused), "the plan task's write was refused")
    assert.equal(report.plan.state, "cancelled")
    assert.match(report.plan.lastError, /^Plan delivered/)
    assert.match(report.planRecord.plan, /^PLAN-BODY-7731/)
    assert.ok(report.inbox.messages.some((message) => message.urgent && /^Plan delivered: glm-coder finished plan task/.test(message.body)), "main is told the plan is ready")
    // The follow-up builds from it: focused, with the plan in its assignment, and no work salvaged.
    assert.equal(report.follow.snapshot.work.plan, report.plan.id)
    assert.equal(report.follow.snapshot.work.reason, `it builds one part of plan task ${report.plan.id}`)
    assert.ok(of("MARK-FOLLOW").length && of("MARK-FOLLOW").every((request) => request.plan && request.effort === "low" && request.maxTokens === 16384 + 32768))
    assert.equal(report.salvage, undefined)
    // Each finished task's outcome is recorded once, the plan task's as a delivered plan.
    const outcomes = Object.fromEntries(report.outcomes.map((outcome) => [outcome.taskID, outcome]))
    assert.deepEqual([outcomes[report.plan.id].outcome, outcomes[report.plan.id].success, outcomes[report.plan.id].kind, outcomes[report.plan.id].profile], ["planned", true, "plan", "deep"])
    assert.deepEqual([outcomes[report.focused.id].profile, outcomes[report.focused.id].effort, outcomes[report.focused.id].outcome], ["focused", "low", "cancelled"])
    assert.ok(outcomes[report.deep.id].usage.some((item) => item.role === "coder" && item.output > 0), "its tokens come from the timing log")
  }))
