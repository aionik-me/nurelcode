import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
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

async function verifyNativeReview(t, { mail = true, verdictReminder = false, reviewRequestLimit, coder = false, repair = false, testRepair = false, preflightRetry = false, expireReview = false, expireAfterVerdict = false, retryExpiredReview = false, singleReviewRound = false, cancelReview = false, cancelCoderFailure = false, rebasedReview = false, rebasedRepair = false, publisherRebase = false, conflictRepair = false, conflictRemove = false, repeatedConflict = false, parallelSubmission = false, stallCoderFinal = false, legacyReview = false, retryInterruptedReview = false, reconcileAtAdmission = false, expectQuarantine = false, restartSettled = false, restartRebase = false } = {}) {
  const streamedRestart = restartSettled && !restartRebase && !verdictReminder
  await withRuntimeFixture({ name: "native-review-driver", timeout: rebasedRepair ? 325000 : conflictRepair || restartSettled ? 180000 : 120000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/.opencode", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q"])
    await git(["config", "user.name", "Native fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    if (conflictRemove) await writeFile(path.join(project, "src/api/retained.js"), "export const retained = true\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const registry = teamRegistry()
    if (reviewRequestLimit !== undefined) registry.specialists["code-review"].modelRequests = reviewRequestLimit
    if (expireReview) registry.specialists["code-review"].timeoutMs = expireAfterVerdict ? 15000 : 8000
    if (cancelReview) registry.specialists["code-review"].timeoutMs = 60000
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.team = { ...registry.team, test: conflictRemove ? "test ! -e src/api/account.js || grep -q 'account = 2' src/api/account.js" : testRepair ? "grep -q 'account = 3' src/api/account.js" : "test -f src/api/account.js", worktreeArtifacts: ["node_modules"] }
    if (singleReviewRound) registry.team.reviewRounds = 1
    // This scenario specifically exercises another native review and repair;
    // restart and parallel scenarios retain the production carry default.
    if (publisherRebase) registry.team.rebaseReview = "always"
    if (streamedRestart) {
      const { gatewayThinkingPolicy, thinkingWatch } = await import("../src/generation.js")
      Object.values(registry.providers.lan.models).forEach((model) => {
        model.generation = { ...model.generation, thinkingTokens: "server" }
        assert.deepEqual(thinkingWatch(registry.providers.lan, model), {})
        assert.equal(gatewayThinkingPolicy(registry.providers.lan, model), undefined)
      })
    }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    // This fixture supplies its own driver/provider wiring. The separate
    // production pipeline fixture covers buildConfig without these overrides.
    config.plugin = config.plugin.filter((entry) => !String(Array.isArray(entry) ? entry[0] : entry).endsWith("/team-plugin.js"))
    if (!mail) config.plugin = config.plugin.filter((entry) => !String(Array.isArray(entry) ? entry[0] : entry).endsWith("/mail-plugin.js"))
    config.plugin.unshift([new URL("./fixtures/review-driver-provider.js", import.meta.url).href, { workspace: project, evidence: directory, registry: filename, mail, verdictReminder, coder, repair, testRepair, preflightRetry, expireReview, expireAfterVerdict, retryExpiredReview, cancelReview, cancelCoderFailure, rebasedReview, rebasedRepair, publisherRebase, conflictRepair, conflictRemove, repeatedConflict, parallelSubmission, stallCoderFinal, legacyReview, retryInterruptedReview, reconcileAtAdmission, streamedRestart }])
    config.agent.nurel.permission.probe_review = "allow"
    if (streamedRestart) {
      config.agent.nurel.permission.probe_resume = "allow"
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
    }
    const environment = () => ({ ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
    const output = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Run native review probe"], { cwd: project, env: environment() },
      { timeout: rebasedRepair ? 300000 : conflictRepair ? 160000 : 100000, ...(streamedRestart ? { anyExit: true, stdout: "file" } : {}) })
    const collection = output.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line))
      .find(event => event.type === "tool_use" && event.part.tool === "probe_review")
    assert.ok(collection, "the native coordinator dispatched its review probe")
    assert.equal(collection.part.state.status, "completed", collection.part.state.error ?? "the native review probe did not complete")
    const { result, report, messages, check, inbox, root, coder: coderReport, repair: repairReport, nativeAborts, expired, lane, cancelled, rebased, interrupted, conflict } = JSON.parse(await readFile(path.join(directory, "review-driver-report.json"), "utf8"))
    if (cancelReview) {
      assert.match(result.error, /cancelled/i)
      assert.equal(report.task.state, "cancelled")
      assert.equal(cancelled.result.coderStop.status, cancelCoderFailure ? "unconfirmed" : "confirmed")
      if (cancelCoderFailure) assert.match(cancelled.result.coderStop.detail, /EIO coder cancellation fixture/)
      assert.equal(cancelled.result.reviewStop.status, "confirmed")
      assert.equal(cancelled.repeated.reviewStop.status, "confirmed")
      assert.equal(cancelled.repeated.coderStop.status, "confirmed")
      assert.equal(cancelled.resume.started, false)
      assert.match(cancelled.resume.reason, /cancelled/)
      assert.ok(cancelled.cancelledAt < cancelled.before.input.deadlineAt)
      assert.equal(report.input.digest, cancelled.before.input.digest)
      assert.equal(report.input.deadlineAt, cancelled.before.input.deadlineAt)
      assert.equal(report.input.status, "bound")
      assert.deepEqual(report.task.candidate, cancelled.before.task.candidate)
      assert.deepEqual(report.task.counters, cancelled.before.task.counters)
      assert.equal(report.record.status, "interrupted")
      assert.equal(report.record.nativeStop.status, "confirmed")
      assert.equal(report.verdict, undefined)
      assert.deepEqual(nativeAborts, [report.review.sessionID])
      assert.ok(!cancelled.nativeStatus.data[report.review.sessionID] || cancelled.nativeStatus.data[report.review.sessionID].type === "idle")
      assert.ok(messages.some((message) => message.info.role === "assistant" && message.info.time?.completed && message.info.error?.name === "MessageAbortedError"))
      assert.equal(cancelled.laneBefore.leases.length, 1)
      assert.equal(cancelled.laneBefore.leases[0].state, "unknown")
      assert.equal(lane.leases.length, 0)
      assert.equal(lane.completed[0].outcome, "stored native state and server slot idle")
      const requests = JSON.parse(await readFile(path.join(directory, `${report.review.id}-requests.json`), "utf8"))
      assert.equal(requests.length, 1)
      assert.equal(requests[0].id_slot, 1)
      assert.equal(root, "export const account = 1\n")
      return
    }
    if (expireReview) {
      assert.match(expired.result.error, /deadline/)
      assert.equal(expired.report.task.state, "waiting-review")
      assert.equal(expired.report.task.phase, "waiting-review")
      assert.equal(expired.report.task.reviewID, null)
      assert.ok(expired.report.task.deadlineAt > Date.now())
      assert.deepEqual(expired.report.task.candidate, expired.report.review.candidate)
      assert.equal(expired.report.record.nativeStop.status, "confirmed")
      assert.equal(expired.report.record.status, "interrupted")
      assert.equal(expired.report.input.status, "bound")
      if (expireAfterVerdict) {
        assert.equal(expired.report.verdict.approved, true)
        assert.deepEqual(expired.timeout.voidedVerdict, { status: "voided",
          digest: createHash("sha256").update(JSON.stringify(expired.report.verdict)).digest("hex"), approved: true,
          createdAt: expired.report.verdict.createdAt, withinDeadline: true, reason: "native-final-unconfirmed-at-deadline" })
        assert.match(expired.report.task.lastError, /approved verdict was voided/)
      } else {
        assert.equal(expired.report.verdict, undefined)
        assert.equal(expired.timeout.voidedVerdict, null)
      }
      assert.equal(expired.timeout.status, "timed-out")
      assert.equal(expired.timeout.inputDigest, expired.report.input.digest)
      assert.deepEqual(nativeAborts, [expired.report.review.sessionID])
      assert.equal(expired.resumes.length, 3)
      // A verdict the timeout voided is refunded as a timeout without one is.
      assert.ok(expired.resumes.every((resumed) => resumed.started === false && /refunded.*fresh review/.test(resumed.reason)))
      assert.equal(reviewRoundsUsed(expired.report.task), 0, "An infrastructure timeout is not a content rejection")
      assert.deepEqual(expired.report.task.reviewRefunds, [expired.report.review.id])
      if (singleReviewRound) assert.equal(expired.report.task.snapshot.team.reviewRounds, 1)
      const requests = JSON.parse(await readFile(path.join(directory, `${expired.report.review.id}-requests.json`), "utf8"))
      assert.equal(requests.length, expireAfterVerdict ? 5 : 1, "the real native reviewer dispatched its stalled provider request")
      assert.equal(requests[0].id_slot, 1)
      assert.equal(root, "export const account = 1\n")
      if (!retryExpiredReview) { assert.equal(check, undefined); return }
      assert.notEqual(report.review.id, expired.report.review.id)
      assert.equal(report.review.round, 2)
      assert.equal(expired.report.review.reviewer.snapshot.bounds.timeoutMs, 8000)
      assert.equal(expired.report.input.deadlineAt, expired.report.input.dispatchedAt + 8000)
      assert.equal(report.review.reviewer.snapshot.bounds.timeoutMs, 60000)
      assert.equal(report.task.counters.reviewRounds, 2)
      assert.equal(report.task.deadlineAt, expired.report.task.deadlineAt)
      assert.equal(report.task.writeEpoch, expired.report.task.writeEpoch)
      assert.deepEqual(report.task.candidate, expired.report.task.candidate)
      assert.equal(lane.leases.length, 0)
      assert.equal(lane.completed.find((entry) => entry.sessionID === expired.report.review.sessionID)?.outcome, "automatic verified native state and server slot idle")
    }
    if (expectQuarantine) {
      assert.match(result.error, /not a completed frozen reviewer turn/)
      assert.equal(report.task.state, "reviewing")
      assert.equal(report.record.status, "interrupted")
      assert.equal(report.input.status, "bound")
      assert.equal(report.input.digest, interrupted.report.input.digest)
      assert.equal(report.input.deadlineAt, interrupted.report.input.deadlineAt)
      assert.equal(lane.leases.length, 1)
      assert.equal(lane.leases[0].state, "unknown")
      assert.equal(lane.leases[0].token, interrupted.lane.leases[0].token)
      assert.equal(lane.queue.length, 0)
      const probes = JSON.parse(await readFile(path.join(directory, `${report.review.id}-settlement-probes.json`), "utf8"))
      assert.ok(probes.some((probe) => probe.status === "busy" && !probe.nativeSettled && probe.serverIdle), "server idle cannot release a lease while this native processor is busy")
      const requests = JSON.parse(await readFile(path.join(directory, `${report.review.id}-requests.json`), "utf8"))
      assert.equal(requests.length, 1, "provider-time-only resume cannot send another request")
      return
    }
    if (verdictReminder === "twice" || reviewRequestLimit === 5) {
      assert.equal(result.error, undefined)
      assert.equal(result.blocked, true)
      assert.equal(report.task.state, "waiting-review")
      assert.equal(report.task.reviewID, null)
      assert.equal(report.task.reviewFailureID, report.review.id)
      assert.deepEqual(report.task.candidate, report.review.candidate)
      assert.equal(report.task.counters.reviewRounds, 1)
      assert.equal(report.input.status, "bound")
      assert.equal(report.reminder.status, reviewRequestLimit === 5 ? "prepared" : "bound")
      assert.equal(report.failure.reason, reviewRequestLimit === 5 ? "missing-verdict-request-budget-exhausted" : "missing-verdict-after-reminder")
      assert.equal(report.verdict, undefined)
      assert.equal(check, undefined)
      assert.equal(messages.filter((message) => message.info.role === "user").length, reviewRequestLimit === 5 ? 1 : 2)
      assert.equal(root, "export const account = 1\n")
      const requests = JSON.parse(await readFile(path.join(directory, "review-driver-requests.json"), "utf8"))
      assert.equal(requests.length, reviewRequestLimit === 5 ? 4 : 5)
      const digest = (value) => createHash("sha256").update(value).digest("hex")
      const job = JSON.parse(await readFile(path.join(project, ".nurel/team/reviewer-jobs", digest(report.review.sessionID), `${digest(report.input.messageID)}.json`), "utf8"))
      assert.equal(job.counters.modelRequests, requests.length)
      if (reviewRequestLimit !== undefined) assert.equal(job.limit, reviewRequestLimit)
      assert.ok(requests.every((request) => request.id_slot === 1))
      return
    }
    assert.equal(result.error, undefined)
    // The withheld coder lets the review fully settle before this later wait.
    // wait then reports idle; the exact stored review/check below proves ready.
    if (stallCoderFinal) assert.deepEqual(result, { idle: true })
    if (!stallCoderFinal) assert.equal(result.state, "ready")
    assert.equal(report.task.state, "ready")
    assert.equal(report.record.status, "idle")
    assert.equal(report.input.status, "completed")
    assert.ok(Number.isSafeInteger(report.input.dispatchedAt))
    assert.ok(report.input.dispatchedAt >= report.input.createdAt)
    assert.equal(report.input.deadlineAt, Math.min(report.task.deadlineAt, report.input.dispatchedAt + report.review.reviewer.snapshot.bounds.timeoutMs))
    assert.equal(report.verdict.approved, true)
    if (retryInterruptedReview) {
      assert.ok(interrupted.result.error)
      assert.equal(interrupted.report.record.nativeStop.status, "confirmed")
      assert.equal(interrupted.lane.leases.length, 1)
      assert.equal(interrupted.lane.leases[0].state, "unknown")
      assert.equal(interrupted.resumed.started, true)
      assert.equal(report.review.sessionID, interrupted.report.review.sessionID)
      assert.equal(report.input.digest, interrupted.report.input.digest)
      assert.equal(report.input.deadlineAt, interrupted.report.input.deadlineAt)
      assert.equal(report.task.counters.reviewRounds, 1)
      assert.equal(lane.leases.length, 0)
      const admissions = JSON.parse(await readFile(path.join(directory, `${report.review.id}-admission-probes.json`), "utf8"))
      assert.equal(admissions.length, 2)
      assert.ok(!admissions[1].status.data[report.review.sessionID] || admissions[1].status.data[report.review.sessionID].type === "idle")
      assert.equal(admissions[1].before.leases.length, 1)
      assert.equal(admissions[1].after.leases.length, 0)
      assert.equal(admissions[1].after.queue.length, 0)
      assert.equal(admissions[1].after.completed.at(-1).outcome, "automatic verified native state and server slot idle")
      const probes = JSON.parse(await readFile(path.join(directory, `${report.review.id}-settlement-probes.json`), "utf8"))
      assert.ok(probes.some((probe) => probe.nativeSettled && probe.serverIdle), "pre-prompt recovery requires both proofs")
    }
    assert.deepEqual(report.verdict.candidate, report.task.candidate)
    assert.equal(check.status, "passed")
    assert.equal(check.verifiedAfter, true)
    assert.deepEqual(check.candidate, report.task.candidate)
    assert.equal(report.review.version, legacyReview ? 1 : 2)
    assert.equal(check.version, legacyReview ? 1 : 2)
    assert.equal(check.reviewHash, legacyReview ? undefined : report.review.identityHash)
    assert.equal(check.baseReceiptID, report.review.baseReceiptID)
    if (legacyReview) assert.equal(Object.hasOwn(report.review, "baseReceiptID"), false)
    if (restartSettled) {
      const options = config.plugin.find(([url]) => url.endsWith("/review-driver-provider.js"))[1]
      options.settledRestart = { taskID: report.task.id, rebase: restartRebase }
      if (streamedRestart) {
        const marker = JSON.parse(await readFile(path.join(directory, "stream-restart-marker.json"), "utf8"))
        assert.equal(output.signal, "SIGKILL")
        assert.equal(marker.pid, output.pid)
        assert.equal(marker.sessionID, report.task.coordinator.sessionID)
        assert.equal(marker.completedTool.state.status, "completed")
        assert.equal(marker.partial.info.time.completed, undefined)
        assert.equal(marker.delta.type, "message.part.delta")
        assert.equal(marker.delta.properties.sessionID, marker.sessionID)
        assert.equal(marker.delta.properties.messageID, marker.partial.info.id)
        assert.equal(marker.delta.properties.field, "text")
        assert.ok(marker.delta.properties.delta.includes("STREAM-RESTART-PARTIAL"))
        assert.ok(marker.partial.parts.some((part) => part.type === "text" && part.id === marker.delta.properties.partID))
        options.streamedRestart = false
        options.streamResume = true
      }
      const resumed = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", report.task.coordinator.sessionID, "Observe and integrate the completed original coder after restart"],
        { cwd: project, env: environment() }, { name: "restart", timeout: 100000 })
      const recovered = JSON.parse(await readFile(path.join(directory, "settled-restart-report.json"), "utf8"))
      assert.notEqual(recovered.pid, recovered.owner.pid)
      assert.deepEqual(recovered.ownerAfter, recovered.owner, "restart observes the idle old record without adopting or renewing it")
      assert.equal(recovered.proof.runnerToken, recovered.owner.token)
      assert.equal(recovered.proof.admissionID, coderReport.admissions[0].id)
      assert.equal(recovered.proof.assistantID, coderReport.admissions[0].assistantID)
      assert.equal(recovered.after.state, "merged")
      assert.equal(recovered.after.sessionID, report.task.sessionID)
      assert.equal(recovered.after.deadlineAt, report.task.deadlineAt)
      assert.deepEqual(recovered.after.snapshot, report.task.snapshot)
      assert.equal(recovered.after.counters.modelRequests, report.task.counters.modelRequests)
      assert.equal(recovered.after.counters.toolCalls, report.task.counters.toolCalls)
      if (verdictReminder) {
        assert.equal(recovered.reviewProof.input.digest, report.input.digest)
        assert.equal(recovered.reviewProof.reminder.digest, report.reminder.digest)
        const receipt = JSON.parse(await readFile(path.join(project, ".nurel/team/cleanup", `${report.task.id}.json`), "utf8"))
        assert.equal(receipt.status, "done")
        assert.ok(receipt.core.observations.some((actor) => actor.id === report.review.id && actor.nativeUserID === report.reminder.messageID))
      }
      if (verdictReminder || restartRebase) {
        assert.equal(recovered.cleanup.status, "done")
        assert.equal(recovered.cleanup.worktrees.length, restartRebase ? 3 : 2)
      }
      assert.equal(await readFile(path.join(project, "src/api/account.js"), "utf8"), "export const account = 2\n")
      assert.equal((await git(["rev-parse", "HEAD"])).stdout.trim(), recovered.after.candidate.commit)
      const requests = JSON.parse(await readFile(path.join(directory, "review-driver-coder-requests.json"), "utf8"))
      assert.equal(requests.length, report.task.counters.modelRequests, "the restart sends no additional coder request")
      if (restartRebase) {
        assert.notEqual(recovered.after.candidate.commit, report.task.candidate.commit)
        assert.equal(recovered.after.reviewID, null)
        assert.equal(recovered.after.approvalID, recovered.carried.approval.id)
        assert.equal(recovered.carried.approval.sourceReviewID, report.review.id)
        assert.deepEqual(recovered.reviewIDs, [`${report.review.id}.json`], "Carry creates no new native review")
        assert.equal(recovered.originalReview.review.id, report.review.id)
        assert.equal(recovered.originalReview.input.digest, report.input.digest)
        assert.equal(recovered.originalReview.input.status, "completed")
        assert.equal(recovered.carried.checks.test.version, 3)
        assert.equal(recovered.carried.checks.test.status, "passed")
        assert.deepEqual(recovered.carried.checks.test.candidate, recovered.after.candidate)
        assert.equal(recovered.after.counters.reviewRounds, report.task.counters.reviewRounds)
        assert.equal(await readFile(path.join(project, "parallel.txt"), "utf8"), "Concurrent main change survives the restart rebase\n")
      } else assert.equal(recovered.after.candidate.commit, report.task.candidate.commit)
      if (streamedRestart) {
        const marker = JSON.parse(await readFile(path.join(directory, "stream-restart-marker.json"), "utf8"))
        const exported = JSON.parse((await run(executable, ["export", marker.sessionID], { cwd: project, env: environment() }, { name: "export resumed streamed session", stdout: "file", timeout: 15000 })).stdout)
        assert.deepEqual(exported.messages.find((message) => message.info.id === marker.partial.info.id).parts, marker.partial.parts, "the interrupted Native part history stays unchanged")
        assert.deepEqual(exported.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool" && part.tool === "probe_review"), [marker.completedTool], "the completed original probe is preserved without a second execution")
        const resumedProbe = exported.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool" && part.tool === "probe_resume")
        assert.equal(resumedProbe.length, 1)
        assert.equal(resumedProbe[0].state.status, "completed")
        assert.notEqual(resumedProbe[0].callID, marker.completedTool.callID)
        assert.deepEqual(exported.messages.find((message) => message.info.id === marker.user.info.id).parts, marker.user.parts, "the original admitted input stays unchanged")
        const finals = resumed.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.type === "text" && event.part.text === "Root fixture finished")
        assert.equal(finals.length, 1, "the continued coordinator finishes once")
        const requestFile = path.join(directory, "root-provider-requests.jsonl")
        const beforeUI = await readFile(requestFile, "utf8")
        const { prepareTui } = await import("../src/tui-config.js")
        const { runtimeEnv } = await import("../src/engine/index.js")
        const { fileURLToPath } = await import("node:url")
        const tui = await prepareTui(registry, {}, true, filename)
        await writeFile(path.join(directory, "reopen-tui.json"), await readFile(tui.tuiConfig))
        await tui.cleanup()
        const env = runtimeEnv({ ...environment(), ...tui.env, NUREL_WORKSPACE: project, TERM: "xterm-256color" },
          { cwd: project, config, tuiConfig: path.join(directory, "reopen-tui.json"), projectConfig: false })
        const driven = await run("python3", ["-I", fileURLToPath(new URL("./fixtures/session-history-ui.py", import.meta.url)), directory, "reopen", "--", executable, "--session", marker.sessionID],
          { cwd: project, env }, { name: "reopened streamed session UI", timeout: 80000, terminal: true, cleanupMs: 10000 })
        await writeFile(path.join(directory, "reopen-ui-steps.jsonl"), driven.stdout)
        const ui = JSON.parse(await readFile(path.join(directory, "ui-result.json"), "utf8"))
        assert.equal(ui.sessionID, marker.sessionID)
        assert.ok(ui.reopened && ui.typed && ui.palette && ui.escFocus)
        assert.equal(JSON.parse(await readFile(path.join(directory, "terminal-exit.json"), "utf8")).exit, 0)
        assert.equal(await readFile(requestFile, "utf8"), beforeUI, "reopening and editing a draft starts no model request")
        const rootRequests = beforeUI.trim().split("\n").map(JSON.parse)
        assert.ok(rootRequests.every((entry) => entry.inferenceHeaders.thinking === null && entry.inferenceHeaders.tokens === null))
        await writeFile(path.join(directory, "stream-restart-observation.json"), JSON.stringify({ marker, recovered, exported, rootRequests, ui }))
        t.diagnostic(JSON.stringify({ gate: "G8", fixture: directory, killedPID: output.pid, resumedPID: resumed.pid, sessionID: marker.sessionID, noAdditionalCoderRequests: true }))
      }
      return
    }
    if (parallelSubmission) {
      const checkpoint = JSON.parse(await readFile(path.join(directory, "parallel-submission-checkpoint.json"), "utf8"))
      assert.equal(checkpoint.state, "running")
      assert.equal(checkpoint.candidate, null)
      assert.equal(report.task.deadlineAt, checkpoint.deadlineAt)
      assert.deepEqual(report.task.snapshot, checkpoint.snapshot)
      assert.equal(report.task.sessionID, checkpoint.sessionID)
      assert.equal(report.task.writeEpoch, 0)
      assert.ok(report.task.candidate.files.length > 0)
      assert.equal(root, "export const account = 1\n")
      assert.equal(await readFile(path.join(report.review.directory, "src/api/account.js"), "utf8"), "export const account = 2\n")
      const coderTools = coderReport.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
      const errors = coderTools.filter((part) => part.state.status === "error")
      assert.equal(errors.length, parallelSubmission === "edit-commit" ? 1 : 2)
      assert.ok(errors.every((part) => /ONLY tool call in its step/.test(part.state.error)))
      assert.equal(coderTools.filter((part) => part.state.status === "completed").length, 5)
      assert.equal(report.task.counters.toolCalls, 5)
      assert.equal(report.task.counters.modelRequests, parallelSubmission === "edit-commit" ? 6 : 7)
      assert.equal(coderReport.admissions.length, 1)
      assert.equal(coderReport.admissions[0].status, "completed")
      return
    }
    if (conflictRepair) {
      assert.equal(conflict.conflicted.phase, "conflict")
      assert.equal(conflict.operation.phase, "done")
      assert.equal(conflict.operation.receiptID, conflict.receipt.id)
      assert.equal(conflict.operation.repair.intentDigest, conflict.intent.digest)
      assert.equal(conflict.receipt.conflictDigest, conflict.intent.payload.conflictDigest)
      assert.equal(conflict.receipt.writeEpoch, repeatedConflict ? 2 : 1)
      assert.equal(report.task.writeEpoch, repeatedConflict ? 2 : 1)
      assert.equal(report.task.counters.reviewRounds, 2)
      assert.equal(report.task.baseCommit, conflict.before.baseCommit)
      assert.equal(report.task.baseTree, conflict.before.baseTree)
      assert.equal(report.task.deadlineAt, conflict.before.deadlineAt)
      assert.deepEqual(report.task.snapshot, conflict.before.snapshot)
      assert.equal(report.task.sessionID, conflict.before.sessionID)
      assert.notEqual(report.review.id, conflict.first.review.id)
      assert.equal(report.review.baseReceiptID, conflict.receipt.id)
      assert.deepEqual(report.review.base, conflict.receipt.toBase)
      assert.equal(root, "// Concurrent change must survive\nexport const account = 4\n")
      if (conflictRemove) {
        await assert.rejects(readFile(path.join(report.task.worktree, "src/api/account.js")), { code: "ENOENT" })
        await assert.rejects(readFile(path.join(report.review.directory, "src/api/account.js")), { code: "ENOENT" })
        assert.deepEqual(report.task.candidate.files, ["src/api/account.js"])
        assert.equal((await git(["diff", "--name-status", conflict.receipt.target.commit, report.task.candidate.commit])).stdout.trim(), "D\tsrc/api/account.js")
        assert.equal((await git(["ls-tree", report.task.candidate.commit, "src/api/account.js"])).stdout, "")
        assert.equal(await readFile(path.join(report.review.directory, "src/api/retained.js"), "utf8"), "export const retained = true\n")
      } else assert.equal(await readFile(path.join(report.review.directory, "node_modules/workspace/api/account.js"), "utf8"), "// Concurrent change must survive\nexport const account = 2\n")
      assert.equal((await git(["rev-parse", "HEAD"])).stdout.trim(), conflict.receipt.target.commit)
      assert.equal((await git(["rev-list", "--parents", "-n", "1", report.task.candidate.commit])).stdout.trim(), `${report.task.candidate.commit} ${conflict.receipt.target.commit}`)
      assert.equal(coderReport.admissions.length, repeatedConflict ? 3 : 2)
      assert.ok(coderReport.admissions.every((admission) => admission.status === "completed"))
      const original = coderReport.admissions.find((admission) => admission.payload.kind === "task")
      const repaired = coderReport.admissions.find((admission) => admission.id === conflict.intent.payload.admissionID)
      assert.equal(repaired.id, conflict.intent.payload.admissionID)
      assert.equal(repaired.payload.system, original.payload.system)
      assert.deepEqual(repaired.payload.model, original.payload.model)
      assert.equal(repaired.payload.sessionID, original.payload.sessionID)
      assert.equal(repaired.payload.writeEpoch, repeatedConflict ? 2 : 1)
      assert.equal(conflict.settlement.admissionID, repaired.id)
      assert.equal(conflict.settlement.assistantID, repaired.assistantID)
      assert.equal(coderReport.runner.record.status, "idle")
      assert.equal(coderReport.runner.record.activeAdmissionID, null)
      assert.equal(report.task.counters.modelRequests, repeatedConflict ? 13 : 8)
      assert.equal(report.task.counters.toolCalls, repeatedConflict ? 10 : 6)
      const coderTools = coderReport.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
      assert.deepEqual(coderTools.map((part) => [part.tool, part.state.status]), [["read", "completed"], ["write", "completed"], ["workflow_task_commit", "completed"],
        ...(repeatedConflict ? [["write", "completed"], ["workflow_task_commit", "completed"]] : []),
        ["workflow_review_request", "completed"], ["read", "completed"], [conflictRemove ? "workflow_conflict_remove" : "write", "completed"],
        ...(repeatedConflict ? [["read", "completed"], ["write", "completed"]] : [])])
      assert.equal(conflict.steps.length, repeatedConflict ? 2 : 1)
      if (repeatedConflict) {
        assert.equal(conflict.operation.repairs.length, 1)
        assert.equal(conflict.operation.repair.previousRepairDigest, conflict.operation.repairs[0].digest)
        assert.notEqual(conflict.steps[0].intent.digest, conflict.steps[1].intent.digest)
        assert.equal(conflict.steps[1].intent.payload.fromEpoch, conflict.steps[0].intent.payload.writeEpoch)
        for (const step of conflict.steps) {
          const input = coderReport.admissions.find((admission) => admission.id === step.intent.payload.admissionID)
          assert.equal(input.payload.system, original.payload.system)
          assert.deepEqual(input.payload.model, original.payload.model)
          assert.equal(input.payload.sessionID, original.payload.sessionID)
        }
      }
      const coderRequests = JSON.parse(await readFile(path.join(directory, "review-driver-coder-requests.json"), "utf8"))
      assert.equal(coderRequests.length, repeatedConflict ? 13 : 8)
      assert.ok(coderRequests.every((request) => request.id_slot === 2))
      const reviewTools = messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
      assert.deepEqual(reviewTools.map((part) => [part.tool, part.state.status]), [...(conflictRemove ? [] : [["read", "completed"]]), ["workflow_review_diff", "completed"], ["workflow_review_diff", "completed"], ["workflow_review_verdict", "completed"]])
      assert.match(JSON.parse(reviewTools[conflictRemove ? 1 : 2].state.output).text, conflictRemove ? /deleted file mode[\s\S]*-export const account = 4/ : /-export const account = 4\n\+export const account = 2/)
      const requests = JSON.parse(await readFile(path.join(directory, "review-driver-requests.json"), "utf8"))
      assert.equal(requests.length, conflictRemove ? 4 : 5)
      assert.ok(requests.every((request) => request.id_slot === 1))
      return
    }
    if (rebasedReview) {
      assert.equal(report.review.baseReceiptID, rebased.receipt.id)
      assert.deepEqual(report.review.base, rebased.receipt.toBase)
      assert.notEqual(report.review.candidate.commit, rebased.prior.candidate.commit)
      assert.equal(report.task.baseCommit, rebased.before.baseCommit)
      assert.equal(report.task.baseTree, rebased.before.baseTree)
      assert.equal(report.task.deadlineAt, rebased.before.deadlineAt)
      assert.deepEqual(report.task.snapshot, rebased.before.snapshot)
      assert.equal(report.task.writeEpoch, rebased.before.writeEpoch)
      assert.equal(report.task.counters.reviewRounds, 2)
      assert.deepEqual(report.task.counters.modelRequests, rebased.before.counters.modelRequests)
      assert.equal(await readFile(path.join(report.review.directory, "parallel.txt"), "utf8"), "Other coder merged this file\n")
    }
    if (rebasedRepair) {
      assert.equal(rebased.settled.review.task.state, "ready")
      assert.equal(rebased.settled.review.input.status, "completed")
      assert.equal(rebased.settled.review.verdict.approved, true)
      assert.equal(rebased.settled.coder.record.status, "idle")
      assert.equal(rebased.settled.coder.record.activeAdmissionID, null)
      assert.equal(report.review.baseReceiptID, rebased.receipt.id)
      assert.equal(repairReport.first.review.baseReceiptID, rebased.receipt.id)
      assert.deepEqual(report.review.base, rebased.receipt.toBase)
      assert.equal(report.task.baseCommit, rebased.before.baseCommit)
      assert.equal(report.task.baseTree, rebased.before.baseTree)
      assert.equal(report.task.deadlineAt, rebased.before.deadlineAt)
      assert.deepEqual(report.task.snapshot, rebased.before.snapshot)
      assert.equal(report.task.counters.reviewRounds, 3)
      assert.equal(await readFile(path.join(report.review.directory, "parallel.txt"), "utf8"), "Other coder merged this file\n")
      if (publisherRebase) {
        assert.equal(rebased.operation.phase, "done")
        assert.equal(rebased.operation.receiptID, rebased.receipt.id)
        assert.deepEqual(rebased.operation.core.priorCandidate, rebased.prior.candidate)
        assert.equal((await git(["rev-parse", `refs/nurel/rebases/${rebased.operation.id}/writer-before`])).stdout.trim(), rebased.receipt.writerBefore.commit)
        assert.equal((await git(["rev-parse", `refs/nurel/rebases/${rebased.operation.id}/writer-after`])).stdout.trim(), rebased.receipt.writerAfter.commit)
      }
    }
    assert.equal(root, "export const account = 1\n")
    assert.equal(await readFile(path.join(report.review.directory, "node_modules/workspace/api/account.js"), "utf8"), `export const account = ${repair ? 3 : 2}\n`)
    assert.equal(messages.filter((message) => message.info.role === "user").length, verdictReminder ? 2 : 1)
    const tools = messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
    assert.deepEqual(tools.map((part) => [part.tool, part.state.status]), [["read", "completed"], ["workflow_review_diff", "completed"], ["workflow_review_diff", "completed"], ...(mail ? [["workflow_inbox", "completed"], ["workflow_message", "completed"]] : []), ["workflow_review_verdict", "completed"]])
    assert.equal(tools[0].state.input.filePath, "node_modules/workspace/api/account.js")
    const comparisons = tools.filter((part) => part.tool === "workflow_review_diff").map((part) => JSON.parse(part.state.output))
    assert.deepEqual(JSON.parse(comparisons[0].text.trim()), { status: "M", path: "src/api/account.js" })
    assert.match(comparisons[1].text, repair ? /-export const account = 1\n\+export const account = 3/ : /-export const account = 1\n\+export const account = 2/)
    assert.deepEqual(report.review.candidate, report.task.candidate)
    for (const page of comparisons) {
      assert.equal(page.reviewID, report.review.id)
      assert.deepEqual(page.base, report.review.base)
      assert.deepEqual(page.candidate, { commit: report.review.candidate.commit, tree: report.review.candidate.tree })
    }
    if (mail) {
      assert.equal(inbox.messages.length, repair ? 2 : 1)
      const notice = inbox.messages.find((message) => message.from.reviewID === report.review.id)
      assert.equal(notice.from.role, "reviewer")
      assert.match(notice.body, /Account value checked/)
      assert.match(tools[0].state.output, /1 new message from coordinator/)
      assert.equal(JSON.parse(tools.find((part) => part.tool === "workflow_inbox").state.output).messages.length, 1)
    }
    const requests = JSON.parse(await readFile(path.join(directory, "review-driver-requests.json"), "utf8"))
    assert.equal(requests.length, (mail ? 7 : 5) + (retryInterruptedReview ? 1 : 0) + (verdictReminder ? 1 : 0))
    if (verdictReminder) {
      assert.equal(report.reminder.status, "bound")
      assert.equal(report.input.messageID, messages.find((message) => message.info.role === "user").info.id)
      assert.notEqual(report.reminder.messageID, report.input.messageID)
      assert.equal(report.verdict.userID, report.input.messageID)
      assert.equal(report.reminder.payload.originalInputDigest, report.input.digest)
      assert.equal(report.reminder.payload.deadlineAt, report.input.deadlineAt)
      assert.equal(report.reminder.payload.system, report.input.payload.system)
      // The live failure: a reviewer turn cut off at its length limit was refused as "not a completed
      // frozen reviewer turn" and left the review interrupted. It is the final the nudge answers.
      if (verdictReminder === "cut") assert.deepEqual(messages.filter((message) => message.info.role === "assistant" && message.info.finish === "length")
        .map((message) => message.info.parentID), [report.input.messageID])
      assert.equal(report.task.counters.reviewRounds, 1)
      const digest = (value) => createHash("sha256").update(value).digest("hex")
      const job = JSON.parse(await readFile(path.join(project, ".nurel/team/reviewer-jobs", digest(report.review.sessionID), `${digest(report.input.messageID)}.json`), "utf8"))
      assert.equal(job.counters.modelRequests, requests.length)
      assert.equal(job.deadlineAt, report.input.deadlineAt)
      if (reviewRequestLimit !== undefined) assert.equal(job.limit, reviewRequestLimit)
    }
    assert.ok(requests.every((request) => request.id_slot === 1))
    assert.ok(requests.every((request) => request.tools.some((tool) => tool.function.name === "workflow_review_verdict")))
    assert.ok(requests.every((request) => !request.tools.some((tool) => ["bash", "edit", "write", "probe_review"].includes(tool.function.name))))
    if (coder) {
      assert.equal(coderReport.result.error, undefined)
      assert.equal(coderReport.admissions.length, repair ? 2 : 1)
      assert.equal(coderReport.admissions[0].status, "completed")
      assert.equal(coderReport.runner.record.activeAdmissionID, null)
      assert.equal(coderReport.runner.record.status, "idle")
      assert.equal(coderReport.runner.record.nextSequence, repair ? 3 : 2)
      const tools = coderReport.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool")
      const expected = [["read", "completed"], ["write", "completed"], ["workflow_task_commit", "completed"], ["workflow_review_request", "completed"]]
      const retried = [expected[0], expected[1], ["workflow_review_request", "error"], ...expected.slice(2)]
      assert.deepEqual(tools.map((part) => [part.tool, part.state.status]), preflightRetry ? retried : repair ? [...expected, ...expected] : expected)
      if (preflightRetry) assert.match(tools[2].state.error, /reviewer/)
      assert.equal(JSON.parse(tools.at(-1).state.output).reviewID, report.review.id)
      const requests = JSON.parse(await readFile(path.join(directory, "review-driver-coder-requests.json"), "utf8"))
      assert.equal(requests.length, preflightRetry ? 6 : repair ? 10 : 5)
      assert.ok(requests.every((request) => request.id_slot === 2))
      assert.equal(report.task.counters.modelRequests, preflightRetry ? 6 : repair ? 10 : 5)
      assert.equal(report.task.counters.toolCalls, repair ? 8 : 4)
      if (stallCoderFinal) {
        assert.equal(coderReport.blockedSettlement.before.task.state, "ready")
        assert.equal(coderReport.blockedSettlement.before.record.status, "active")
        assert.equal(coderReport.blockedSettlement.before.admission.status, "bound")
        assert.match(coderReport.blockedSettlement.detail, /not settled.*local native admission|released ownership/i)
        assert.equal(coderReport.settlement.admissionID, coderReport.admissions[0].id)
        assert.equal(coderReport.settlement.assistantID, coderReport.admissions[0].assistantID)
        assert.equal(coderReport.settlement.sessionID, report.task.sessionID)
        assert.equal(coderReport.settlement.writeEpoch, report.task.writeEpoch)
      }
      if (repair) {
        assert.equal(repairReport.first.input.status, "completed")
        assert.equal(repairReport.first.verdict.approved, testRepair)
        assert.equal(repairReport.fix.payload.source, testRepair ? "test" : "rejection")
        if (testRepair) {
          assert.equal(repairReport.check.status, "failed")
          assert.equal(repairReport.check.verifiedAfter, true)
          assert.equal(repairReport.check.result.passed, false)
          assert.equal(repairReport.check.candidate.commit, repairReport.first.review.candidate.commit)
          assert.match(repairReport.fix.payload.text, /Broker-run exact-candidate check failed/)
        }
        assert.equal(repairReport.fix.status, "admitted")
        assert.equal(repairReport.fix.payload.reviewID, repairReport.first.review.id)
        assert.equal(repairReport.fix.payload.writeEpoch, 1)
        assert.equal(report.task.writeEpoch, 1)
        assert.equal(report.task.counters.reviewRounds, rebasedRepair ? 3 : 2)
        const original = coderReport.admissions.find((admission) => admission.payload.kind === "task")
        const fixed = coderReport.admissions.find((admission) => admission.payload.kind === "fix")
        assert.equal(fixed.status, "completed")
        assert.equal(fixed.id, repairReport.fix.payload.admissionID)
        assert.equal(fixed.payload.system, original.payload.system)
        assert.equal(fixed.payload.writeEpoch, 1)
        assert.equal(fixed.payload.model.providerID, original.payload.model.providerID)
        assert.equal(fixed.payload.model.modelID, original.payload.model.modelID)
        assert.notEqual(report.review.candidate.commit, repairReport.first.review.candidate.commit)
        assert.equal(report.review.candidate.commit, report.task.candidate.commit)
        if (!testRepair && !rebasedRepair) {
          const held = JSON.parse(await readFile(path.join(directory, "fix-before-original-final.json"), "utf8"))
          assert.equal(held.task.state, "fixing")
          assert.equal(held.fix.status, "prepared")
          assert.equal(held.runner.status, "active")
          assert.equal(held.admission.status, "bound")
          assert.equal(held.admission.payload.kind, "task")
          assert.equal(held.admission.payload.writeEpoch, 0)
          assert.equal(held.task.writeEpoch, 1)
        }
      }
    }
  })
}

test("installed runtime: exact readonly review publishes its verdict and reaches ready after broker checks", { skip: !executable, timeout: 120000 }, verifyNativeReview)
test("installed runtime: a fresh rebased review uses its captured base through diff, verdict and broker checks", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, rebasedReview: true }))
test("installed runtime: rebased rejection repairs in the same native coder and receives a fresh base-bound review", { skip: !executable, timeout: 330000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, repair: true, rebasedRepair: true }))
test("installed runtime: ready review cannot prove coder settlement before its withheld native final", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, stallCoderFinal: true }))
test("installed runtime: the root publisher rebases a settled approved coder before fresh native review and repair", { skip: !executable, timeout: 330000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, repair: true, rebasedRepair: true, publisherRebase: true }))
test("installed runtime: the original native coder resolves a real private Git conflict before fresh independent review and checks", { skip: !executable, timeout: 180000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, conflictRepair: true }))

test("installed runtime: a ready coder from an exited process integrates after coordinator session resume", { skip: !executable, timeout: 180000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, restartSettled: true }))

test("installed runtime: a ready coder from an exited process carries approval, checks and integrates after resume", { skip: !executable, timeout: 180000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, restartSettled: true, restartRebase: true }))

test("installed runtime: the original coder removes a recorded conflicted file before fresh deletion review and checks", { skip: !executable, timeout: 180000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, conflictRepair: true, conflictRemove: true }))

test("installed runtime: successive Git conflicts get distinct repairs in the same native coder before fresh review", { skip: !executable, timeout: 180000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, conflictRepair: true, repeatedConflict: true }))
test("installed runtime: a stored legacy assignment-base review retains its original identity and completes", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, legacyReview: true }))
test("installed runtime: isolated review driver also works without the mail plugin", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false }))
test("installed runtime: a native coder commits and queues its own exact review before finishing", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { coder: true }))
test("installed runtime: refused review preflight leaves a native coder able to commit and retry", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { coder: true, preflightRetry: true }))
test("installed runtime: rejection automatically fixes in the same coder session and receives a fresh exact review", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { coder: true, repair: true }))
test("installed runtime: a verified failed broker check fixes and re-reviews the new exact candidate", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { coder: true, repair: true, testRepair: true }))
test("installed runtime: an expired native review round aborts once and cannot implicitly resume", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, expireReview: true }))
test("installed runtime: an approved tool verdict is explicitly voided when the native final stalls past deadline", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, expireReview: true, expireAfterVerdict: true }))
test("installed runtime: an explicit new request reviews the same candidate after a timed-out round", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, expireReview: true, retryExpiredReview: true }))
test("installed runtime: a sole review allowance survives infrastructure timeout and permits an explicit fresh review", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, expireReview: true, singleReviewRound: true, retryExpiredReview: true }))
test("installed runtime: coordinator cancellation stops the original reviewer before deadline without a new input", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, cancelReview: true }))
test("installed runtime: an interrupted review resumes its own quarantined lane at native admission", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, retryInterruptedReview: true, reconcileAtAdmission: true }))
test("installed runtime: provider-time-only resume keeps its own unknown lease quarantined while native is busy", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, retryInterruptedReview: true, expectQuarantine: true }))

test("installed runtime: coder cleanup failure still stops its independent reviewer and records both outcomes", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, cancelReview: true, cancelCoderFailure: true }))

for (const parallelSubmission of ["edit-commit", "submit-commit"]) test(`installed runtime: parallel ${parallelSubmission} is refused and the same coder recovers with sequential tools`, { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, parallelSubmission }))

test("installed runtime: text-only verdict gets one same-session reminder charged to its original job", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, verdictReminder: true }))

test("installed runtime: one remaining provider request blocks before sending a verdict reminder", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, verdictReminder: true, reviewRequestLimit: 5 }))

test("installed runtime: exactly two remaining provider requests finish the verdict and native final", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, verdictReminder: true, reviewRequestLimit: 6 }))

test("installed runtime: a reviewer final cut off at its length limit gets its verdict nudge and completes", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, verdictReminder: "cut" }))

test("installed runtime: two text-only verdicts block the exact candidate without approval or tests", { skip: !executable, timeout: 120000 }, (t) => verifyNativeReview(t, { mail: false, verdictReminder: "twice" }))

test("installed runtime: a reminder review survives process restart, approval carry, merge and native cleanup", { skip: !executable, timeout: 180000 }, (t) => verifyNativeReview(t, { mail: false, coder: true, verdictReminder: true, restartSettled: true, restartRebase: true }))
