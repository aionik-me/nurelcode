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

for (const { incompleteFirst, pairedSubmission } of [{}, { incompleteFirst: true }, { pairedSubmission: true }]) test(`installed production root ${pairedSubmission ? "accepts an ordered native commit and review pair" : incompleteFirst ? "retries an incomplete native repair" : "repairs a real native coder conflict"}, obtains fresh review and merges the checked candidate`, { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: pairedSubmission ? "native-root-commit-pair" : incompleteFirst ? "native-root-marker-retry" : "native-root-conflict", timeout: 115000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q", "-b", "main"])
    await runGit(project, ["config", "user.name", "Fixture"])
    await runGit(project, ["config", "user.email", "fixture@nurel.invalid"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await runGit(project, ["add", "src/api/account.js"])
    await runGit(project, ["commit", "-qm", "base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.team = { ...registry.team, test: "grep -q 'account = 2' src/api/account.js" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    config.plugin.push([new URL("./fixtures/request-fetch-plugin.js", import.meta.url).href, {}])
    config.plugin.unshift([new URL("./fixtures/root-conflict-provider.js", import.meta.url).href, { workspace: project, evidence: directory, incompleteFirst, pairedSubmission }])
    config.agent.title = { disable: true }
    config.agent.nurel.steps = 350
    config.agent.nurel.permission.probe_prepare_conflict = "allow"
    config.agent.nurel.permission.probe_audit_conflict = "allow"
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "Exercise the isolated native root conflict loop"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 105000 })
    const report = JSON.parse(await readFile(path.join(directory, "root-conflict-report.json"), "utf8"))
    assert.equal(report.task.state, "merged")
    assert.ok(report.requests.every((request) => request.inputShape === "Request"), "coordinator, coder and reviewer all reach the wire as Requests")
    assert.equal(report.queue.status, "merged")
    assert.equal(report.cleanup?.status, "done", report.queue.cleanup?.detail)
    assert.equal(report.historyDirectory, project)
    assert.ok(report.checkouts.every(checkout => !checkout.exists), "all merged writer/review directories stay retired after root-scoped history reads")
    assert.equal(report.head, report.task.candidate.commit)
    assert.equal(report.task.sessionID, report.before.sessionID)
    assert.equal(report.task.deadlineAt, report.before.deadlineAt)
    assert.equal(report.task.snapshotDigest, report.before.snapshotDigest)
    assert.equal(report.task.writeEpoch, incompleteFirst ? 2 : 1)
    assert.equal(report.task.counters.reviewRounds, 2)
    assert.equal(report.task.counters.modelRequests, report.requests.filter(request => request.id_slot === 2).length)
    if (pairedSubmission) {
      const pair = report.messages.data.find(message => message.parts.filter(part => part.type === "tool").map(part => part.tool).join(",") === "workflow_task_commit,workflow_review_request")
      assert.ok(pair, "actual native assistant must execute both tools in one ordered step")
      assert.ok(pair.parts.filter(part => part.type === "tool").every(part => part.state.status === "completed"))
    }
    assert.deepEqual(report.admissions.map(admission => admission.payload.kind).sort(), incompleteFirst ? ["conflict", "conflict", "task"] : ["conflict", "task"])
    assert.ok(report.admissions.every(admission => admission.status === "completed" && !admission.completionOutcome))
    assert.equal(report.reviews.length, 2)
    assert.equal(report.checks.length, 2)
    assert.ok(report.checks.every(check => check.status === "passed"))
    const fresh = report.reviews.find(review => review.id === report.task.reviewID)
    const prior = report.reviews.find(review => review.id === report.before.reviewID)
    assert.equal(fresh.reviewer.agent, prior.reviewer.agent)
    assert.equal(fresh.base.commit, report.advanced)
    assert.deepEqual(fresh.candidate, report.task.candidate)
    assert.notDeepEqual(fresh.candidate, report.before.candidate)
    assert.equal(report.content, "export const account = 2\nexport const parallel = true\n")
    assert.deepEqual([...new Set(report.requests.map(request => request.id_slot))].sort(), [0, 1, 2])
    assert.ok(report.requests.some(request => request.id_slot === 2 && JSON.stringify(request.messages).includes("Resolve the private Git rebase conflict")))
    assert.equal(report.operations.length, 1)
    const [operation] = report.operations
    assert.equal(operation.phase, "done")
    assert.equal(operation.core.target.commit, report.advanced)
    assert.equal(operation.core.priorReviewID, prior.id)
    assert.deepEqual(operation.candidate, report.task.candidate)
    const conflicts = report.admissions.filter(admission => admission.payload.kind === "conflict").sort((a, b) => a.payload.writeEpoch - b.payload.writeEpoch)
    const conflict = conflicts.at(-1)
    assert.equal(operation.repair.settlement.admissionID, conflict.id)
    assert.equal(operation.repair.settlement.assistantID, conflict.assistantID)
    if (incompleteFirst) {
      assert.equal(operation.conflictStep, 2)
      assert.equal(operation.repairs.length, 1)
      assert.equal(operation.repairs[0].settlement.admissionID, conflicts[0].id)
      assert.equal(conflicts[1].payload.system, conflicts[0].payload.system)
      assert.match(conflicts[1].payload.parts[0].text, /previous resolution left conflict markers/)
    }
    const rootTools = report.requests.filter(request => request.id_slot === 0).flatMap(request => request.messages.flatMap(message => message.tool_calls?.map(call => call.function.name) ?? []))
    assert.ok(rootTools.includes("workflow_task_integrate"))
    assert.ok(rootTools.includes("workflow_task_status"))
    assert.ok(!rootTools.some(name => ["workflow_task_resume", "workflow_task_review"].includes(name)), "the root loop owns repair dispatch and fresh review without a coordinator repair/review call")
    const repairIndex = report.messages.data.findIndex(message => message.info.id === conflicts[0].messageID)
    assert.ok(repairIndex >= 0)
    const repairTools = report.messages.data.slice(repairIndex + 1).flatMap(message => message.parts.filter(part => part.type === "tool"))
    assert.deepEqual(repairTools.map(part => part.tool), incompleteFirst ? ["read", "write", "read", "write"] : ["read", "write"])
    assert.ok(repairTools.every(part => part.state.status === "completed"))
    const scheduler = await createTeamScheduler({ workspace: project, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }] })
    for (const slot of [0, 1, 2]) assert.equal((await scheduler.inspect(`fixture.invalid:80#${slot}`)).leases.length, 0)
  }))
