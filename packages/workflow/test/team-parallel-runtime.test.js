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
import { isTeamWake } from "./fixtures/team-wake.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed native parallel coders reject/repair, auto-merge, carry approval after rebase and retire every checkout without leaked leases", { skip: !executable, timeout: 420000 }, t =>
  withRuntimeFixture({ name: "native-parallel-team", timeout: 415000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api", "project/test"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q", "-b", "main"])
    await runGit(project, ["config", "user.name", "Fixture"])
    await runGit(project, ["config", "user.email", "fixture@nurel.invalid"])
    await writeFile(path.join(project, "package.json"), '{"type":"module"}\n')
    await writeFile(path.join(project, "src/api/base.js"), "export const base = true\n")
    await runGit(project, ["add", "package.json", "src"])
    await runGit(project, ["commit", "-qm", "parallel base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists["coder-a"] = { ...registry.specialists["glm-coder"] }
    registry.specialists["coder-b"] = { ...registry.specialists["glm-coder"] }
    delete registry.specialists["glm-coder"]
    registry.team = { ...registry.team, test: "node --test", merge: "auto" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    config.plugin.push([new URL("./fixtures/parallel-team-provider.js", import.meta.url).href, { workspace: project, evidence: directory }])
    config.agent.title = { disable: true }
    config.agent.nurel.steps = 100
    const output = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Collect the isolated parallel native team"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 400000 })
    const collection = output.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line))
      .find(event => event.type === "tool_use" && event.part.tool === "workflow_agent_result" && event.part.state.input.task_id === "parallel-native-probe")
    assert.ok(collection, "the native supervisor dispatched its collection tool")
    assert.equal(collection.part.state.status, "completed", collection.part.state.error ?? "the native collection tool did not complete")
    const report = JSON.parse(await readFile(path.join(directory, "parallel-team-report.json"), "utf8"))
    assert.equal(report.tasks.length, 2)
    for (const actor of ["coder-a", "coder-b", "reviewer"]) {
      const requests = report.requests.filter(request => request.actor === actor)
      assert.ok(requests.length > 0)
      assert.ok(requests.every(request => !request.environmentInSystem && request.environmentInUser), `${actor} Instance applies the root cache-layout fetch wrapper after frozen provider configuration`)
    }
    assert.ok(report.tasks.every(task => task.state === "merged" && task.phase === "ended"))
    assert.equal(new Set(report.overlap.map(actor => actor.sessionID)).size, 2)
    assert.equal(new Set(report.overlap.map(actor => actor.directory)).size, 2)
    assert.equal(new Set(report.overlap.map(actor => actor.base)).size, 1)
    assert.ok(report.overlap.every(actor => actor.runner === "active" && actor.native === "busy"), "both original native coder engines overlap, including a scheduler wait on shared slot 2")
    const alpha = report.tasks.find(task => task.agent === "coder-a")
    const beta = report.tasks.find(task => task.agent === "coder-b")
    assert.equal(alpha.counters.reviewRounds, 2)
    assert.equal(beta.counters.reviewRounds, 1, "the default clean-patch carry starts no new native review")
    assert.equal(alpha.writeEpoch, 1)
    assert.equal(beta.writeEpoch, 0, "a clean broker rebase never grants the coder another write epoch")
    const alphaAdmissions = report.admissions.find(item => item.taskID === alpha.id).records
    assert.deepEqual(alphaAdmissions.map(input => input.payload.kind).sort(), ["fix", "task"])
    assert.ok(alphaAdmissions.every(input => input.status === "completed" && input.payload.sessionID === alpha.sessionID))
    // A team mail wake is delivery, not work: when the coordinator's message lands after coder-b's turn
    // has ended (timing under load), the root wakes it once to read its inbox. Only work turns count here.
    const betaAdmissions = report.admissions.find(item => item.taskID === beta.id).records
    const betaWork = betaAdmissions.filter(input => input.payload.kind !== "mail")
    assert.equal(betaWork.length, 1, "the clean private rebase and carried approval need no additional coder work turn")
    assert.ok(betaAdmissions.every(input => input.status === "completed"), "any mail wake was delivered and completed")
    assert.equal(betaWork[0].payload.kind, "task")
    assert.equal(report.verdicts.filter(verdict => !verdict.approved).length, 1)
    assert.ok(report.inputs.every(input => input.status === "completed"))
    assert.equal(report.reviews.length, 3)
    assert.equal(report.checks.filter(check => check?.status === "passed" && check.verifiedAfter).length, 3)
    const betaReviews = report.reviews.filter(review => review.taskID === beta.id).sort((a, b) => a.round - b.round)
    assert.equal(betaReviews.length, 1)
    assert.equal(report.approvals.length, 1)
    const approval = report.approvals[0]
    assert.equal(approval.id, beta.approvalID)
    assert.equal(beta.reviewID, null)
    assert.equal(approval.sourceReviewID, betaReviews[0].id)
    assert.deepEqual(approval.oldCandidate, betaReviews[0].candidate)
    assert.equal(approval.base.commit, alpha.candidate.commit)
    assert.deepEqual(approval.candidate, beta.candidate)
    const carriedCheck = report.checks.find(check => check?.approvalID === approval.id)
    assert.equal(carriedCheck.version, 3)
    assert.equal(carriedCheck.status, "passed")
    assert.deepEqual(carriedCheck.candidate, beta.candidate)
    assert.equal(report.operations.length, 1)
    assert.equal(report.operations[0].phase, "done")
    assert.equal(report.operations[0].core.taskID, beta.id)
    assert.equal(report.operations[0].core.target.commit, alpha.candidate.commit)
    assert.equal(report.head, beta.candidate.commit)
    assert.equal(report.alpha, "export const alpha = 2\n")
    assert.equal(report.beta, "export const beta = 3\n")
    assert.ok(report.queue.every(request => request.status === "merged" && request.cleanup?.status === "done"))
    assert.equal(report.cleanup.length, 2)
    assert.ok(report.cleanup.every(receipt => receipt.status === "done"))
    assert.equal(report.checkouts.length, 6)
    assert.ok(report.checkouts.every(checkout => !checkout.exists), "root-scoped terminal history reads never recreate retired writer/review directories")
    assert.ok(report.messages.every(item => !item.response.error && item.response.data.length))
    assert.equal(report.coordinatorFinal.sessionID, report.coordinator)
    assert.equal(report.coordinatorFinal.finish, "stop")
    assert.ok(!report.coordinatorStatus.data[report.coordinator] || report.coordinatorStatus.data[report.coordinator].type === "idle")
    const coordinatorRequests = report.requests.filter(request => request.actor === "coordinator")
    const initial = coordinatorRequests.filter(request => !isTeamWake(request.user))
    assert.equal(initial.length, 3)
    assert.deepEqual(initial.at(-1).tools, ["workflow_task_start", "workflow_task_start"], "the idle native coordinator never polls, integrates, resumes or requests fresh reviews")
    const wakes = coordinatorRequests.filter(request => isTeamWake(request.user))
    assert.ok(wakes.length >= 2, "a real native wake includes an inbox read and a final reply")
    assert.ok(wakes.every(request => request.tools.slice(2).every(tool => tool === "workflow_inbox")))
    assert.equal(report.mergeNotices.length, 2)
    assert.ok(report.mergeNotices.every(notice => notice.messageID && report.tasks.some(task => task.id === notice.taskID && notice.body.includes(task.candidate.commit))))
    assert.deepEqual([...new Set(report.requests.map(request => request.slot))].sort(), [0, 1, 2])
    const scheduler = await createTeamScheduler({ workspace: project, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }] })
    for (const slot of [0, 1, 2]) {
      const lane = await scheduler.inspect(`fixture.invalid:80#${slot}`)
      assert.equal(lane.leases.length, 0, `slot ${slot} released every model generation`)
      assert.ok(lane.completed.length > 0)
    }
    assert.equal((await runGit(project, ["status", "--porcelain", "--untracked-files=no"])).toString().trim(), "")
  }))
