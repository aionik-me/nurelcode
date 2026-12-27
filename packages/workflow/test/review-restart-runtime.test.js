import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { teamRegistry } from "./fixtures/team-registry.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { privateEnvironment } from "../src/privacy.js"
import { buildConfig } from "../src/config.js"
import { reviewRoundsUsed } from "../src/team-review-refunds.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

// The live failure: NurelCode was killed (an update) while a review was being admitted. Its claim
// stayed active under the dead process, the task read reviewing for hours, and nothing resumed or
// reported it. Run 1 dies by SIGKILL at that exact point; run 2 is a new root that must recover it.
async function verifyOrphanedReview(t, recovery) {
  await withRuntimeFixture({ name: "native-review-restart", timeout: 170000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/.opencode", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q"])
    await git(["config", "user.name", "Native fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.team = { ...registry.team, test: "test -f src/api/account.js", worktreeArtifacts: ["node_modules"] }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    config.plugin = config.plugin.filter((entry) => !/\/(team|mail)-plugin\.js$/.test(String(Array.isArray(entry) ? entry[0] : entry)))
    const options = { workspace: project, evidence: directory, registry: filename, mail: false, orphanReview: "kill" }
    config.plugin.unshift([new URL("./fixtures/review-driver-provider.js", import.meta.url).href, options])
    config.agent.nurel.permission.probe_review = "allow"
    const env = () => ({ ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
    const killed = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Run native review probe"], { cwd: project, env: env() }, { name: "killed", timeout: 60000, anyExit: true })
    assert.notEqual(killed.code, 0, "the first NurelCode process died before its review finished")
    const marker = JSON.parse(await readFile(path.join(directory, "orphan-review-marker.json"), "utf8"))
    assert.equal(marker.pid, killed.pid)
    options.orphanReview = recovery
    const restarted = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Recover reviews after restart"], { cwd: project, env: env() }, { name: "restarted", timeout: 100000 })
    const probe = restarted.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.type === "tool_use" && event.part.tool === "probe_review")
    assert.equal(probe?.part.state.status, "completed", probe?.part.state.error ?? "the new root did not run its recovery probe")
    const { before, recovery: kind, resumed, first, fresh, result, report, original, ownerAlive, pid } = JSON.parse(await readFile(path.join(directory, "orphan-review-report.json"), "utf8"))
    // What the live store showed: the dead process's claim still active, its input admitted but
    // never dispatched, the task reviewing.
    assert.notEqual(pid, marker.pid)
    assert.equal(ownerAlive, false)
    assert.equal(before.record.status, "active")
    assert.equal(before.record.pid, marker.pid)
    assert.equal(before.input.stage, "planning")
    assert.equal(before.input.status, "admitted")
    assert.equal(before.input.dispatchedAt, null)
    assert.equal(before.task.state, "reviewing")
    assert.equal(kind, "orphaned")
    assert.equal(resumed.started, true)
    assert.equal(result.error, undefined, result.error)
    assert.equal(report.task.state, "ready")
    assert.equal(report.verdict.approved, true)
    assert.equal(report.input.status, "completed")
    assert.equal(reviewRoundsUsed(report.task), 0, "recovering a restart never charges a content round")
    if (recovery === "resume") {
      // Its setup window was still open: the same review resumed with its original input.
      assert.equal(report.review.id, marker.reviewID)
      assert.equal(report.input.id, before.input.id)
      assert.equal(report.input.payload.parts[0].id, before.input.payload.parts[0].id)
      assert.equal(report.review.sessionID, before.review.sessionID)
      assert.equal(report.task.counters.reviewRounds, 1)
      assert.equal(fresh, null)
      return
    }
    // Hours later the attempt could not start any more: retired as infrastructure with its round
    // refunded, then a fresh review of the same candidate by the same reviewer.
    assert.equal(first.refunded, true, first.error)
    assert.equal(original.refund.reason, "interrupted")
    assert.equal(original.infrastructure.evidence.source, "before-dispatch")
    assert.equal(original.record.nativeStop.status, "confirmed")
    assert.notEqual(fresh.reviewID, marker.reviewID)
    assert.equal(report.review.reviewer.agent, before.review.reviewer.agent)
    assert.deepEqual(report.review.candidate, before.review.candidate)
    assert.equal(report.task.counters.reviewRounds, 2)
    assert.deepEqual(report.task.reviewRefunds, [marker.reviewID])
    assert.equal(report.task.deadlineAt, before.task.deadlineAt)
  })
}

test("installed runtime: a review whose NurelCode process was killed during admission resumes in the new root", { skip: !executable, timeout: 180000 }, (t) => verifyOrphanedReview(t, "resume"))
test("installed runtime: a killed review found after its setup window is refunded and reviewed afresh by the new root", { skip: !executable, timeout: 180000 }, (t) => verifyOrphanedReview(t, "retire"))
