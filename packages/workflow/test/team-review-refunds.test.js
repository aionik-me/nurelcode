import { test } from "node:test"
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { createReviewRunner } from "../src/team-review-runner.js"
import { createReviewAdmissions } from "../src/team-review-admission.js"
import { teamStore } from "../src/team-store.js"
import { bindReviewInput, reviewToolEvidence } from "../src/team-review-input.js"
import { reviewTask } from "./fixtures/review-task.js"
import { CONTINUE_TEXT } from "../src/team-lineage.js"
import { readReviewTimeout } from "../src/team-review-record.js"
import { reviewRoundsUsed } from "../src/team-review-refunds.js"
import { notifyRefundedReview, startFreshReview } from "../src/team-reminders.js"
import { readTeamLog } from "../src/team-log.js"
import { readInbox } from "../src/team-mail.js"
import { readTeamView, teamTaskLabel, formatTeamTask } from "../src/team-view.js"
import { commandResult } from "./fixtures/command-result.js"
import { gitBinary } from "../src/git-binary.js"
import { chmod, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { scheduler } from "node:timers/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { readConnect } from "../src/nurel-connect.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { attachSession } from "../src/team-attach.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t, mode, { busyAfterError = false, loseFailureResponse = false, reviewTimeoutMs, taskTimeoutMs, request, batch, goal } = {}) {
  const setup = await reviewTask(t, { reviewRounds: 1, reviewTimeoutMs, taskTimeoutMs, request, batch, goal })
  const native = { sessions: [], messages: [], prompts: 0, creates: 0, busy: false }
  const client = { session: {
    async list(request) { return { data: native.sessions.filter((session) => session.directory === request.query.directory) } },
    async get(request) { return { data: native.sessions.find((session) => session.id === request.path.id) } },
    async status() { return { data: native.busy ? { [native.busySessionID]: { type: "busy" } } : {} } },
    async abort() { native.busy = false; return { data: true } },
    async create(request) {
      native.creates++
      if (mode === "create-refusal" && native.creates === 1) return { error: { status: 429 }, response: { status: 429 } }
      const session = { id: `ses_review_${native.sessions.length + 1}`, directory: request.query.directory, ...request.body }
      native.sessions.push(session)
      return { data: session }
    },
    async messages(request) {
      const messages = native.messages.filter((message) => message.info.sessionID === request.path.id)
      return { data: request.query.limit ? messages.slice(-request.query.limit) : messages }
    },
    async prompt(request) {
      native.prompts++
      const output = { message: { id: request.body.messageID ?? `msg_user_${native.prompts}`, role: "user", sessionID: request.path.id,
        model: request.body.model, system: request.body.system }, parts: request.body.parts }
      await bindReviewInput({ store: setup.store, reviewRunner: runner.execution, directory: request.query.directory },
        { sessionID: request.path.id, agent: request.body.agent, model: request.body.model }, output)
      if (!native.messages.some((message) => message.info.id === output.message.id)) native.messages.push({ info: output.message, parts: output.parts })
      const info = { id: `msg_assistant_${native.prompts}`, role: "assistant", sessionID: request.path.id, parentID: output.message.id,
        agent: request.body.agent, providerID: request.body.model.providerID, modelID: request.body.model.modelID, time: {} }
      if (mode === "timeout" && native.prompts === 1) {
        native.busy = true
        native.busySessionID = request.path.id
        return new Promise(() => {})
      }
      if (mode === "transport" && native.prompts === 1) throw Object.assign(new Error("Connection reset"), { code: "ECONNRESET" })
      if (["compacted", "compacted-continuation"].includes(mode) && native.prompts === 1) {
        native.messages.push({ info: { id: "msg_compaction", role: "user", sessionID: request.path.id }, parts: [{ type: "compaction", auto: true }] })
        const summary = { info: { ...info, id: "msg_summary", parentID: "msg_compaction", agent: "compaction", mode: "compaction", summary: true,
          time: { completed: Date.now() }, finish: "stop" }, parts: [{ type: "text", text: "The candidate looked correct; record approval." }] }
        native.messages.push(summary)
        if (mode === "compacted") return { data: summary }
        native.messages.push({ info: { id: "msg_continued", role: "user", sessionID: request.path.id },
          parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] })
        const pending = { ...info, id: "msg_after_compaction", parentID: "msg_continued" }
        native.messages.push({ info: pending, parts: [{ type: "tool", tool: "workflow_review_verdict", callID: "call_compacted", state: { status: "running" } }] })
        const actor = await setup.store.actor({ sessionID: request.path.id, directory: request.query.directory })
        await assert.rejects(reviewToolEvidence({ reviewRunner: runner.execution, client }, actor,
          { tool: "workflow_review_verdict", callID: "call_compacted" }), /compact/i, "a summarized continuation cannot approve the candidate")
        const final = { info: { ...pending, id: "msg_compacted_final", time: { completed: Date.now() }, finish: "stop" }, parts: [{ type: "text", text: "Approval withheld" }] }
        native.messages.push(final)
        return { data: final }
      }
      if (mode === "offline" && native.prompts === 1) {
        await native.onRefusal?.(info)
        const error = { name: "APIError", data: { statusCode: 400,
          message: "NurelCode: the nurel gateway could not take this request (unreachable, flashnext) after 2 retries; no model received it." } }
        const final = { info: { ...info, time: { completed: Date.now() }, error }, parts: [] }
        native.messages.push(final)
        return { data: final }
      }
      if (["infrastructure", "aborted", "content-refusal"].includes(mode) && native.prompts === 1 || mode === "reminder-infrastructure" && native.prompts === 2) {
        native.busy = busyAfterError
        native.busySessionID = request.path.id
        const error = mode === "aborted" ? { name: "MessageAbortedError", data: { message: "Request aborted" } }
          : { name: "APIError", data: { message: mode === "content-refusal" ? "Content refused" : "Upstream unavailable",
            statusCode: mode === "content-refusal" ? 400 : 503, isRetryable: true, ...(mode === "content-refusal" ? { code: "content_filter" } : {}) } }
        const final = { info: { ...info, time: { completed: Date.now() }, error }, parts: [] }
        native.messages.push(final)
        if (loseFailureResponse) throw new Error("The failure was persisted but its transport response was lost")
        return { data: final }
      }
      if (mode !== "missing-verdict" && !(mode === "reminder-infrastructure" && native.prompts === 1)) {
        const callID = `call_verdict_${native.prompts}`
        native.messages.push({ info, parts: [{ type: "tool", tool: "workflow_review_verdict", callID, state: { status: "running" } }] })
        const actor = await setup.store.actor({ sessionID: request.path.id, directory: request.query.directory })
        const evidence = await reviewToolEvidence({ reviewRunner: runner.execution, client }, actor, { tool: "workflow_review_verdict", callID })
        await runner.execution.verdict(actor, evidence, { approved: mode !== "rejection", findings: mode === "rejection" ? "Ownership check missing" : "No findings" })
      }
      if (mode === "verdict-timeout") {
        native.busy = true
        native.busySessionID = request.path.id
        return new Promise(() => {})
      }
      const final = { info: { ...info, id: `msg_final_${native.prompts}`, time: { completed: Date.now() }, finish: "stop" },
        parts: [{ type: "text", text: "Review finished" }] }
      native.messages.push(final)
      if (mode === "transport-after-final") throw Object.assign(new Error("Final persisted before connection reset"), { code: "ECONNRESET" })
      return { data: final }
    },
  } }
  const runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry, run: async () => commandResult(),
    discoveryFetch: async () => assert.fail("the manual-context fixture must not contact a provider"), env: {} })
  return { ...setup, runner, native, client, input: { taskID: setup.task.id, reviewer: "code-review" } }
}

test("a stopped infrastructure failure refunds its round once and retries with a fresh exact review identity", async (t) => {
  const setup = await fixture(t, "infrastructure")
  const before = await setup.store.task(setup.task.id)
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const interrupted = await setup.store.task(setup.task.id)
  assert.equal(interrupted.reviewID, null, "a confirmed infrastructure-ended attempt must not be adopted as the next review")
  assert.deepEqual(interrupted.reviewRefunds, [first.reviewID])
  assert.equal(interrupted.counters.reviewRounds, 1, "attempt identity never decreases or gets reused")
  assert.deepEqual(interrupted.candidate, before.candidate)
  assert.equal(interrupted.deadlineAt, before.deadlineAt)
  const second = await setup.runner.request(setup.coordinator, setup.input)
  assert.notEqual(second.reviewID, first.reviewID)
  assert.equal((await setup.runner.wait(second.reviewID)).state, "ready")
  const after = await setup.store.task(setup.task.id)
  assert.equal(after.counters.reviewRounds, 2)
  assert.deepEqual(after.reviewRefunds, [first.reviewID])
  assert.equal(after.snapshot.team.reviewRounds, 1)
  const old = await setup.runner.execution.inspect(first.reviewID)
  const current = await setup.runner.execution.inspect(second.reviewID)
  assert.equal(old.review.round, 1)
  assert.equal(current.review.round, 2)
  assert.equal(old.verdict, undefined)
  assert.equal(current.verdict.approved, true)
  assert.deepEqual(current.review.candidate, before.candidate)
  assert.equal((await setup.store.records("review-refunds").list()).length, 1)
  assert.equal((await setup.runner.request(setup.coordinator, setup.input)).reviewID, second.reviewID)
  assert.deepEqual((await setup.store.task(setup.task.id)).reviewRefunds, [first.reviewID])
})

// A review checkout that could not be made (here git refuses the first worktree add, as a full disk
// or a held lock would) leaves a creation-failure record, and every later attempt of that review was
// refused for good. The attempt ends as infrastructure before its reviewer was prompted: its round is
// refunded and the root's fresh review, in a checkout of its own, approves the candidate.
test("a review whose checkout could not be created is refunded and a fresh review in a new checkout settles it", async (t) => {
  const setup = await fixture(t, "approve", { request: false })
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-checkout-")))
  removeLast(t, folder)
  const fake = path.join(folder, "git")
  const refused = path.join(folder, "refused")
  await writeFile(fake, `#!/bin/sh\ncase "$*" in\n  *"worktree add --detach"*) if [ ! -e ${JSON.stringify(refused)} ]; then : > ${JSON.stringify(refused)}; echo "fatal: could not create work tree dir" >&2; exit 128; fi ;;\nesac\nexec ${JSON.stringify(gitBinary())} "$@"\n`)
  await chmod(fake, 0o755)
  const prior = process.env.NUREL_GIT
  process.env.NUREL_GIT = fake
  t.after(() => prior === undefined ? delete process.env.NUREL_GIT : process.env.NUREL_GIT = prior)
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  assert.ok(await setup.store.records("review-creation-failures").read(`${first.reviewID}.json`), "the failed creation stays on record")
  const retired = await setup.store.task(setup.task.id)
  assert.deepEqual([retired.state, retired.reviewID, retired.reviewRefunds], ["waiting-review", null, [first.reviewID]])
  assert.equal(reviewRoundsUsed(retired), 0, "the failed checkout costs the coder no review round")
  assert.equal(setup.native.prompts, 0, "its reviewer was never prompted")
  const fresh = await startFreshReview({ store: setup.store, reviews: setup.runner, directory: setup.workspace }, retired)
  assert.notEqual(fresh.reviewID, first.reviewID)
  assert.equal((await setup.runner.wait(fresh.reviewID)).state, "ready")
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.detail?.includes(`Review ${first.reviewID} ended without a verdict (checkout); the root started fresh review ${fresh.reviewID}`)))
})

test("a substantive rejected verdict stays charged and receives no infrastructure refund", async (t) => {
  const setup = await fixture(t, "rejection")
  const review = await setup.runner.request(setup.coordinator, setup.input)
  assert.equal((await setup.runner.wait(review.reviewID)).state, "rejected")
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.counters.reviewRounds, 1)
  assert.deepEqual(task.reviewRefunds ?? [], [])
  assert.deepEqual(await setup.store.records("review-refunds").list(), [])
})

test("a reviewer that omits its verdict remains blocked without consuming a content rejection", async (t) => {
  const setup = await fixture(t, "missing-verdict")
  const review = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(review.reviewID)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.reviewID, null)
  assert.equal(task.counters.reviewRounds, 1)
  assert.deepEqual(task.reviewRefunds ?? [], [])
  assert.deepEqual(await setup.store.records("review-refunds").list(), [])
  assert.equal(reviewRoundsUsed(task), 0)
  const next = await setup.admissions.request(setup.coordinator, setup.input)
  assert.notEqual(next.id, review.reviewID)
  assert.equal(next.round, 2)
})

test("an infrastructure refund waits for confirmed native stop and survives explicit recovery without replay", async (t) => {
  const setup = await fixture(t, "infrastructure", { busyAfterError: true })
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const pending = await setup.runner.execution.inspect(first.reviewID)
  assert.equal(pending.record.nativeStop.status, "unconfirmed")
  assert.equal(pending.record.status, "active")
  assert.equal(pending.task.reviewID, first.reviewID)
  assert.deepEqual(pending.task.reviewRefunds ?? [], [])
  assert.deepEqual(await setup.store.records("review-refunds").list(), [])
  setup.native.busy = false
  assert.equal((await setup.runner.resume(setup.coordinator, first.reviewID)).started, true)
  await setup.runner.wait(first.reviewID)
  const recovered = await setup.store.task(setup.task.id)
  assert.equal(recovered.reviewID, null, "confirmed recovery retires the failed attempt instead of replaying its model input")
  assert.deepEqual(recovered.reviewRefunds, [first.reviewID])
  assert.equal(setup.native.prompts, 1)
  const next = await setup.runner.request(setup.coordinator, setup.input)
  assert.notEqual(next.reviewID, first.reviewID)
  assert.equal((await setup.runner.wait(next.reviewID)).state, "ready")
  assert.deepEqual((await setup.store.task(setup.task.id)).reviewRefunds, [first.reviewID])
})

test("recovery finds the original stored aborted turn before replaying a failed review", async (t) => {
  const setup = await fixture(t, "aborted", { loseFailureResponse: true })
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  assert.equal((await setup.store.task(setup.task.id)).reviewID, first.reviewID)
  assert.deepEqual(await setup.store.records("review-refunds").list(), [])
  assert.equal((await setup.runner.resume(setup.coordinator, first.reviewID)).started, true)
  await setup.runner.wait(first.reviewID)
  const recovered = await setup.store.task(setup.task.id)
  assert.equal(recovered.reviewID, null, "the stored aborted turn retires the old review before another prompt")
  assert.equal(setup.native.prompts, 1)
  assert.deepEqual(recovered.reviewRefunds, [first.reviewID])
  const next = await setup.runner.request(setup.coordinator, setup.input)
  assert.notEqual(next.reviewID, first.reviewID)
  assert.equal((await setup.runner.wait(next.reviewID)).state, "ready")
})

test("a content refusal is not an infrastructure refund even if marked retryable", async (t) => {
  const setup = await fixture(t, "content-refusal")
  const review = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(review.reviewID)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.reviewID, review.reviewID)
  assert.equal(task.counters.reviewRounds, 1)
  assert.deepEqual(task.reviewRefunds ?? [], [])
  assert.deepEqual(await setup.store.records("review-refunds").list(), [])
  assert.equal((await setup.runner.request(setup.coordinator, setup.input)).reviewID, review.reviewID)
})

for (const mode of ["create-refusal", "transport", "compacted", "compacted-continuation", "timeout"]) test(`a ${mode} review failure without verdict refunds only after retirement and permits a fresh review`, async (t) => {
  const setup = await fixture(t, mode, mode === "timeout" ? { reviewTimeoutMs: 500 } : {})
  const before = await setup.store.task(setup.task.id)
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const retired = await setup.runner.execution.inspect(first.reviewID)
  assert.equal(retired.task.reviewID, null, "the verified infrastructure-ended attempt must retire")
  assert.deepEqual(retired.task.reviewRefunds, [first.reviewID])
  assert.equal(retired.verdict, undefined)
  assert.equal(retired.input?.status === "completed", false)
  assert.deepEqual(retired.task.candidate, before.candidate)
  assert.equal(retired.task.deadlineAt, before.deadlineAt)
  if (mode === "timeout") {
    const timeout = await readReviewTimeout(setup.store, first.reviewID)
    assert.equal(timeout.voidedVerdict, null)
    assert.ok(timeout.stopAt >= timeout.deadlineAt)
    // Only the first review must time out; the fresh admission needs room to finish under load.
    setup.registry.specialists["code-review"].timeoutMs = 10000
  }
  const next = await setup.runner.request(setup.coordinator, setup.input)
  assert.notEqual(next.reviewID, first.reviewID)
  assert.equal((await setup.runner.wait(next.reviewID)).state, "ready")
  assert.equal((await setup.store.task(setup.task.id)).deadlineAt, before.deadlineAt)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 2)
})

test("recovery adopts a published refund before task metadata replacement exactly once", async (t) => {
  const setup = await fixture(t, "infrastructure", { busyAfterError: true })
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const tasks = setup.store.records("tasks")
  const before = await tasks.read(`${setup.task.id}.json`)
  setup.native.busy = false
  await setup.runner.resume(setup.coordinator, first.reviewID)
  await setup.runner.wait(first.reviewID)
  const refund = await setup.store.records("review-refunds").read(`${first.reviewID}.json`)
  // Reconstruct the exact receipt-published/task-not-updated crash boundary.
  await tasks.write(`${setup.task.id}.json`, before)
  await assert.rejects(setup.runner.request(setup.coordinator, setup.input), /finish refund settlement/)
  assert.equal((await setup.runner.resume(setup.coordinator, first.reviewID)).started, true)
  await setup.runner.wait(first.reviewID)
  const after = await setup.store.task(setup.task.id)
  assert.deepEqual(after.reviewRefunds, [first.reviewID])
  assert.equal(after.counters.reviewRounds, before.counters.reviewRounds)
  assert.deepEqual(await setup.store.records("review-refunds").read(`${first.reviewID}.json`), refund)
  assert.equal((await setup.store.records("review-refunds").list()).length, 1)
  assert.equal(setup.native.prompts, 1)
  assert.equal((await setup.runner.resume(setup.coordinator, first.reviewID)).started, false)
})

// A verdict whose native final NurelCode could not verify before the deadline is voided. That is
// NurelCode's verification failing, not the reviewer's verdict, so its round is refunded as a timeout's
// without a verdict is, and the root's fresh review follows; the verdict and its void stay on record.
test("a timeout that voids an unconfirmed verdict refunds its round, keeps the void on record and gets a fresh review", async (t) => {
  const setup = await fixture(t, "verdict-timeout", { reviewTimeoutMs: 3000 })
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const task = await setup.store.task(setup.task.id)
  const timeout = await readReviewTimeout(setup.store, first.reviewID)
  const refund = await setup.store.records("review-refunds").read(`${first.reviewID}.json`)
  assert.deepEqual([task.state, task.reviewID, task.reviewTimeoutID, task.reviewRefunds, reviewRoundsUsed(task)], ["waiting-review", null, first.reviewID, [first.reviewID], 0])
  assert.deepEqual([refund.reason, refund.round], ["timeout", 1])
  assert.deepEqual([timeout.voidedVerdict.approved, timeout.voidedVerdict.reason], [true, "native-final-unconfirmed-at-deadline"], "the timeout receipt keeps the void and its reason")
  assert.equal((await setup.runner.execution.inspect(first.reviewID)).verdict.approved, true, "the reviewer's verdict stays as it was recorded")
  assert.match(task.lastError, new RegExp(`^Review ${first.reviewID} reached its deadline \\(\\d+ s, the reviewer's --timeout-ms\\) and its approved verdict was voided because its native final was not verified before the deadline; its round was refunded\\. Next: request a fresh review`))
  await notifyRefundedReview(setup.store, task)
  assert.match((await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages[0].body,
    /reached its deadline, and its approved verdict was voided because its native final was not verified before the deadline\. Its round was refunded after retirement\./)
  const fresh = await startFreshReview({ store: setup.store, reviews: setup.runner, directory: setup.workspace }, await setup.store.task(setup.task.id))
  assert.notEqual(fresh.reviewID, first.reviewID)
  assert.ok((await readTeamLog(setup.store.directory, { task: setup.task.id })).some((row) => row.detail === `Review ${first.reviewID} timed out and its approved verdict was voided (its native final was not verified before the deadline); the root started fresh review ${fresh.reviewID} by code-review of the same candidate. No review round was charged.`))
  await setup.runner.wait(fresh.reviewID)
  const after = await setup.store.task(setup.task.id)
  assert.deepEqual([after.counters.reviewRounds, after.reviewRefunds, reviewRoundsUsed(after)], [2, [first.reviewID, fresh.reviewID], 0], "a second void is refunded too")
})

test("a lost successful response recovers the original verdict and stays charged", async (t) => {
  const setup = await fixture(t, "transport-after-final")
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  assert.deepEqual(await setup.store.records("review-refunds").list(), [])
  await setup.runner.resume(setup.coordinator, first.reviewID)
  assert.equal((await setup.runner.wait(first.reviewID)).state, "ready")
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.counters.reviewRounds, 1)
  assert.deepEqual(task.reviewRefunds ?? [], [])
  assert.equal(setup.native.prompts, 1)
})

test("an infrastructure refund never renews the whole task deadline", async (t) => {
  // The task deadline comes before the review's; both leave room to prepare the review checkout on a busy machine.
  const setup = await fixture(t, "timeout", { taskTimeoutMs: 45000, reviewTimeoutMs: 90000 })
  const before = await setup.store.task(setup.task.id)
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const after = await setup.store.task(setup.task.id)
  assert.equal(after.state, "timed-out")
  assert.equal(after.deadlineAt, before.deadlineAt)
  // Whether the hung review is refunded before the task deadline ends it depends on which timer
  // fires first; a refund, if recorded, names this review and still renews nothing.
  assert.ok(after.reviewRefunds === undefined || isDeepStrictEqual(after.reviewRefunds, [first.reviewID]), JSON.stringify(after.reviewRefunds))
  await assert.rejects(setup.runner.request(setup.coordinator, setup.input), /deadline|submitted exact task candidate/)
  // On a busy machine the deadline can pass before the review is sent; never more than one prompt.
  assert.ok(setup.native.prompts <= 1, String(setup.native.prompts))
})

test("a forged refund index without a matching immutable receipt cannot grant extra budget", async (t) => {
  const setup = await fixture(t, "infrastructure")
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const tasks = setup.store.records("tasks")
  const before = await tasks.read(`${setup.task.id}.json`)
  await tasks.write(`${setup.task.id}.json`, { ...before, reviewRefunds: [`review-${"a".repeat(32)}`] })
  await assert.rejects(setup.store.task(setup.task.id), /refund|review identity|admission/i)
})

test("an infrastructure-ended verdict reminder retires the original review without another charged round", async (t) => {
  const setup = await fixture(t, "reminder-infrastructure")
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.reviewID, null)
  assert.deepEqual(task.reviewRefunds, [first.reviewID])
  assert.equal(setup.native.prompts, 2)
  const next = await setup.runner.request(setup.coordinator, setup.input)
  assert.notEqual(next.reviewID, first.reviewID)
  assert.equal((await setup.runner.wait(next.reviewID)).state, "ready")
  assert.equal(setup.native.prompts, 3)
})

test("a refunded review publishes one distinct durable notice and truthful remaining budget", async (t) => {
  const setup = await fixture(t, "infrastructure")
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const task = await setup.store.task(setup.task.id)
  await Promise.all([notifyRefundedReview(setup.store, task), notifyRefundedReview(setup.store, task)])
  await notifyRefundedReview(setup.store, task)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.match(inbox.messages[0].body, /round was refunded after retirement/)
  assert.match(inbox.messages[0].body, /Request a fresh review/)
  assert.ok(inbox.messages[0].body.includes(`Saved work: branch ${task.branch}, 1 commit ahead of base; 0 uncommitted files.`))
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })
  const row = view.tasks.find((row) => row.id === task.id)
  assert.match(teamTaskLabel(row), / · blocked$/)
  assert.deepEqual(row.reviewBudget, { used: 0, limit: 1, refunded: 1 })
  assert.equal(row.reviewRefund.id, first.reviewID)
  assert.match(formatTeamTask(row), /Content rejections: 0\/1/)
})

test("a stale refund notice cannot publish after a fresh review has adopted the candidate", async (t) => {
  const setup = await fixture(t, "infrastructure")
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const stale = await setup.store.task(setup.task.id)
  const next = await setup.admissions.request(setup.coordinator, setup.input)
  assert.notEqual(next.id, first.reviewID)
  await notifyRefundedReview(setup.store, stale)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 0)
})


test("warm task refund evidence still refuses a changed immutable receipt", async (t) => {
  const setup = await fixture(t, "infrastructure")
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const task = await setup.store.task(setup.task.id)
  assert.deepEqual(task.reviewRefunds, [first.reviewID])
  await setup.store.task(setup.task.id)
  const records = setup.store.records("review-refunds")
  const refund = await records.read(`${first.reviewID}.json`)
  await records.write(`${first.reviewID}.json`, { ...refund, infrastructureDigest: "0".repeat(64) })
  await assert.rejects(setup.store.task(setup.task.id), /damaged.*refund/i)
})

test("L61 #3: refunded review with disabled prior reviewer retries on an enabled backup and routes to direct gate when none is enabled", async (t) => {
  const setup = await fixture(t, "infrastructure")
  setup.registry.specialists["backup-review"] = { ...structuredClone(setup.registry.specialists["code-review"]), description: "Backup reviewer" }
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const retired = await setup.store.task(setup.task.id)
  assert.deepEqual([retired.state, retired.reviewID, retired.reviewRefunds], ["waiting-review", null, [first.reviewID]])

  // Disable the prior reviewer; automatic retry must select the enabled backup with placement.
  setup.registry.specialists["code-review"].enabled = false
  const fresh = await startFreshReview({ store: setup.store, reviews: setup.runner, directory: setup.workspace }, retired)
  assert.equal(fresh.error, undefined, `unexpected error: ${fresh.error?.message}`)
  assert.notEqual(fresh.reviewID, first.reviewID)
  const inspected = await setup.runner.execution.inspect(fresh.reviewID)
  assert.equal(inspected.review.reviewer.agent, "backup-review")
  assert.equal((await setup.runner.wait(fresh.reviewID)).state, "ready")
  const settled = await setup.store.task(setup.task.id)
  assert.equal(settled.counters.reviewRounds, 2)
  assert.deepEqual(settled.reviewRefunds, [first.reviewID])
  assert.equal(reviewRoundsUsed(settled), 0)

  // Empty reviewer roster after refund: automatic retry routes to direct merge gate cleanly.
  const empty = await fixture(t, "infrastructure")
  const r1 = await empty.runner.request(empty.coordinator, empty.input)
  await empty.runner.wait(r1.reviewID)
  const waiting = await empty.store.task(empty.task.id)
  empty.registry.specialists["code-review"].enabled = false
  const direct = await startFreshReview({ store: empty.store, reviews: empty.runner, directory: empty.workspace }, waiting)
  assert.equal(direct.error, undefined, `unexpected direct error: ${direct.error?.message}`)
  assert.equal(direct.skippedReview, true)
  assert.ok(direct.approvalID)
  assert.equal((await empty.runner.wait(direct.approvalID)).state, "ready")
  assert.equal(reviewRoundsUsed(await empty.store.task(empty.task.id)), 0)
})

test("L61 #3: concurrent auto fresh review and explicit named retry across two store instances publish one active review and keep content rounds exact", async (t) => {
  const setup = await fixture(t, "infrastructure")
  setup.registry.specialists["backup-review"] = { ...structuredClone(setup.registry.specialists["code-review"]), description: "Backup reviewer" }
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const retired = await setup.store.task(setup.task.id)
  setup.registry.specialists["code-review"].enabled = false

  const secondStore = await teamStore(setup.workspace)
  const secondAdmissions = createReviewAdmissions({ store: secondStore, readRegistry: async () => setup.registry,
    discoveryFetch: async () => assert.fail("manual-context fixture must not contact a provider"), env: {} })
  const [auto, named] = await Promise.all([
    startFreshReview({ store: setup.store, reviews: setup.runner, directory: setup.workspace }, retired),
    secondAdmissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "backup-review", place: true }),
  ])
  assert.equal(auto.error, undefined, `auto retry failed: ${auto.error?.message}`)
  assert.equal(auto.reviewID, named.id, "concurrent retries must converge on one active review")
  assert.equal((await setup.runner.wait(auto.reviewID)).state, "ready")
  const after = await setup.store.task(setup.task.id)
  assert.equal(after.counters.reviewRounds, 2)
  assert.deepEqual(after.reviewRefunds, [first.reviewID])
  assert.equal(reviewRoundsUsed(after), 0)
  assert.equal(after.reviewHistory.length, 2)
})

test("S296/L66: automatic fresh review adopting a concurrently admitted different reviewer logs the actual owner and adoption", async (t) => {
  const setup = await fixture(t, "infrastructure")
  setup.registry.specialists["preferred-review"] = { ...structuredClone(setup.registry.specialists["code-review"]), description: "Preferred reviewer" }
  setup.registry.specialists["named-review"] = { ...structuredClone(setup.registry.specialists["code-review"]), description: "Named reviewer" }
  const first = await setup.runner.request(setup.coordinator, setup.input)
  await setup.runner.wait(first.reviewID)
  const retired = await setup.store.task(setup.task.id)
  setup.registry.specialists["code-review"].enabled = false

  const secondStore = await teamStore(setup.workspace)
  const secondAdmissions = createReviewAdmissions({ store: secondStore, readRegistry: async () => setup.registry,
    discoveryFetch: async () => assert.fail("manual-context fixture must not contact a provider"), env: {} })
  // Hold automatic selection on preferred-review until named-review has won admission.
  const namedWon = Promise.withResolvers()
  const autoPromise = startFreshReview({ store: setup.store, reviews: setup.runner, directory: setup.workspace,
    chooseReviewer: async () => { await namedWon.promise; return "preferred-review" } }, retired)
  const named = await secondAdmissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "named-review", place: true })
  namedWon.resolve()
  const auto = await autoPromise
  assert.equal(auto.error, undefined, `auto retry failed: ${auto.error?.message}`)
  assert.equal(auto.reviewID, named.id)
  assert.equal(auto.reviewer, "named-review")
  assert.equal(auto.adopted, true)
  const notes = (await readTeamLog(setup.store.directory, { task: setup.task.id })).map((row) => row.detail).filter(Boolean)
  assert.ok(notes.some((detail) => detail.includes(`adopted active review ${named.id} by named-review`)), `expected adopted active review by named-review, got: ${notes.join(" | ")}`)
  assert.ok(!notes.some((detail) => detail.includes("by preferred-review")), "must never attribute the adopted review to the losing preference")
  assert.equal((await setup.runner.wait(auto.reviewID)).state, "ready")
})

test("L61 #3: no-argument review admission adopts a live review owner, picks an enabled reviewer when idle, and gives an actionable error on an empty roster", async (t) => {
  const setup = await fixture(t, "approve", { request: false })
  setup.registry.specialists["backup-review"] = { ...structuredClone(setup.registry.specialists["code-review"]), description: "Backup reviewer" }
  setup.registry.specialists["code-review"].enabled = false
  // Omitted reviewer picks enabled backup instead of throwing "undefined is not an enabled reviewer".
  const started = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, place: true })
  assert.equal(started.reviewer.agent, "backup-review")
  // Omitted reviewer while an active review exists adopts that live review owner (even if later disabled).
  setup.registry.specialists["backup-review"].enabled = false
  const adopted = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, place: true })
  assert.equal(adopted.id, started.id)
  assert.equal(adopted.reviewer.agent, "backup-review")

  // Empty roster with no active review gives an actionable error (never "undefined is not an enabled reviewer").
  const empty = await fixture(t, "approve", { request: false })
  empty.registry.specialists["code-review"].enabled = false
  await assert.rejects(empty.admissions.request(empty.coordinator, { taskID: empty.task.id, place: true }),
    (error) => /no reviewer is enabled/i.test(error.message) && !/undefined is not an enabled reviewer/i.test(error.message))
})

test("L61 #3: coordinator workflow_task_review with omitted reviewer selects enabled backup, adopts live review, and routes empty roster to direct gate", async (t) => {
  const setup = await reviewTask(t, { request: false })
  setup.registry.specialists["backup-review"] = { ...structuredClone(setup.registry.specialists["code-review"]), description: "Backup reviewer" }
  setup.registry.specialists["code-review"].enabled = false
  const registryPath = path.join(setup.workspace, ".nurel", "test-registry.json")
  await writeFile(registryPath, JSON.stringify(setup.registry, null, 2))
  const pluginOptions = buildConfig(setup.registry, registryPath, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const done = Promise.withResolvers()
  const client = { session: { status: async () => ({ data: {} }), list: async () => ({ data: [] }), get: async () => ({ data: null }),
    create: async () => ({ data: { id: "ses_backup_review", directory: setup.workspace } }),
    abort: async () => { done.resolve(); return { data: true } }, messages: async () => ({ data: [] }),
    prompt: async () => { await done.promise; return { error: { status: 503 }, response: { status: 503 } } },
    promptAsync: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, pluginOptions)
  const context = { sessionID: setup.coordinator.sessionID }
  let secondID
  t.after(async () => {
    done.resolve()
    await hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id, reason: "test cleanup" }, context).catch(() => undefined)
    if (secondID) await hooks.tool.workflow_task_cancel.execute({ task_id: secondID, reason: "test cleanup" }, context).catch(() => undefined)
    await hooks.dispose?.()
  })

  const started = JSON.parse(await hooks.tool.workflow_task_review.execute({ task_id: setup.task.id }, context))
  assert.ok(started.reviewID)
  const firstReview = await setup.store.records("reviews").read(`${started.reviewID}.json`)
  assert.equal(firstReview.reviewer.agent, "backup-review")

  // Disable backup-review too: omitting reviewer while that review is active adopts it.
  setup.registry.specialists["backup-review"].enabled = false
  await writeFile(registryPath, JSON.stringify(setup.registry, null, 2))
  const adopted = JSON.parse(await hooks.tool.workflow_task_review.execute({ task_id: setup.task.id }, context))
  assert.equal(adopted.reviewID, started.reviewID)

  // Empty roster on a fresh waiting-review task routes straight to direct merge gate (never "undefined is not an enabled reviewer").
  const second = await reviewTask(t, { request: false, shared: setup, agent: "frontend", sessionID: "ses_coder_2" })
  secondID = second.task.id
  const direct = JSON.parse(await hooks.tool.workflow_task_review.execute({ task_id: second.task.id }, context))
  assert.equal(direct.skippedReview, true)
  assert.ok(direct.approvalID)
})

async function gatewayReview(t) {
  const setup = await fixture(t, "offline", { request: false })
  const registry = setup.registry
  registry.providers.lan.baseURL = "http://127.0.0.1:1/v1"
  registry.providers.gateway = { kind: "nurel", baseURL: "http://review.invalid/v1", apiKeyEnv: "TEST_REVIEW_KEY", models: {
    review: { id: "@reviewer", tools: true, context: 262144, gateway: { role: "reviewer", serves: "flashnext", state: "offline", streams: 8 } },
    backup: { id: "glm", tools: true, context: 524288, gateway: { state: "ready", streams: 8 } },
  } }
  registry.specialists["code-review"].model = "gateway/review"
  registry.specialists.backup = { ...registry.specialists["code-review"], model: "gateway/backup", description: "Second reviewer" }
  return setup
}

test("automatic review placement skips the offline gateway role even when it has free slots", async (t) => {
  const setup = await gatewayReview(t)
  const review = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id })
  assert.equal(review.reviewer.agent, "backup")
})

for (const rebound of [false, true]) test(`a gateway refusal hands the same candidate to a ${rebound ? "reconfigured" : "backup"} reviewer`, { timeout: 60000 }, async (t) => {
  const setup = await gatewayReview(t)
  if (rebound) {
    setup.registry.specialists.backup.enabled = false
    setup.native.onRefusal = () => { setup.registry.specialists["code-review"].model = "gateway/backup" }
  }
  const first = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(first.reviewID)
  assert.equal(result.refunded, true, JSON.stringify(result))
  const retired = await setup.store.task(setup.task.id)
  assert.equal(retired.reviewID, null)
  const receipt = await setup.store.records("review-refunds").read(`${first.reviewID}.json`)
  assert.equal(receipt.reason, "lane-unavailable")
  assert.equal(receipt.evidence.source, "final")
  assert.ok(receipt.stopAt)
  const file = path.join(setup.workspace, ".nurel", "registry.json")
  await writeFile(file, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, file, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const fresh = await setup.store.task(setup.task.id)
  assert.ok(fresh.reviewID, fresh.lastError)
  assert.equal(fresh.lastError, null, "the old refund no longer asks main for another review")
  assert.notEqual(fresh.reviewID, first.reviewID)
  const inspected = await setup.runner.execution.inspect(fresh.reviewID)
  assert.equal(inspected.review.reviewer.agent, rebound ? "code-review" : "backup")
  assert.equal(inspected.review.reviewer.snapshot.model.reference, "gateway/backup")
  assert.deepEqual(inspected.review.candidate, setup.task.candidate)
  assert.equal((await setup.runner.wait(fresh.reviewID)).state, "ready")
  const settled = await setup.store.task(setup.task.id)
  assert.equal(reviewRoundsUsed(settled), 0)
  assert.equal(setup.native.prompts, 2)
})

test("a reviewer outage is visible and a live roster change unblocks a refusal without another prompt", { timeout: 60000 }, async (t) => {
  const setup = await gatewayReview(t)
  setup.registry.specialists.backup.enabled = false
  const first = await setup.runner.request(setup.coordinator, setup.input)
  const outages = setup.store.records("outages")
  while (!await outages.read(`${first.reviewID}.json`)) await scheduler.wait(10)
  const row = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.match(row.outage.text, /reviewer .*flashnext.*unreachable/)
  assert.match(formatTeamTask(row), /flashnext.*try 1 failed/)
  assert.equal(row.outage.model, "gateway/review")
  setup.registry.specialists.backup.enabled = true
  const result = await setup.runner.wait(first.reviewID)
  assert.equal(result.refunded, true, JSON.stringify(result))
  assert.equal(await outages.read(`${first.reviewID}.json`), undefined)
  assert.equal(setup.native.prompts, 1)
  const retired = await setup.store.task(setup.task.id)
  setup.registry.specialists.backup.enabled = false
  setup.registry.specialists["code-review"].enabled = false
  const retry = () => startFreshReview({ store: setup.store, reviews: setup.runner, directory: setup.workspace }, retired)
  assert.deepEqual(await retry(), { waitingForReviewer: true }, "losing the backup cannot bypass review")
  setup.registry.specialists.backup.enabled = true
  const fresh = await retry()
  assert.equal((await setup.runner.wait(fresh.reviewID)).state, "ready")
})

test("a refusal after a reviewer did work waits for its own model without handing off", { timeout: 60000 }, async (t) => {
  const setup = await gatewayReview(t)
  setup.native.onRefusal = (info) => {
    setup.native.messages.push({ info: { ...info, id: "msg_earlier", time: { completed: Date.now() }, finish: "tool-calls" },
      parts: [{ type: "tool", tool: "workflow_review_diff", callID: "call_diff", state: { status: "completed" } }] })
  }
  const first = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(first.reviewID)
  assert.equal(result.state, "ready", JSON.stringify(result))
  assert.equal(setup.native.creates, 1)
  assert.equal(setup.native.prompts, 2)
  assert.equal((await setup.store.task(setup.task.id)).reviewID, first.reviewID)
})

test("a refreshed gateway role takes precedence over stale reviewer availability in the registry", async (t) => {
  const setup = await gatewayReview(t)
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const provider = setup.registry.providers.gateway
  provider.baseURL = `${gateway.url}/v1`
  const env = { TEST_REVIEW_KEY: gateway.key }
  await readConnect(provider, env)
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry, env })
  const review = await admissions.request(setup.coordinator, { taskID: setup.task.id })
  assert.equal(review.reviewer.agent, "code-review")
})

test("workflow_task_status shows the assigned review's outage after the roster changed", async (t) => {
  const setup = await gatewayReview(t)
  const review = await setup.admissions.request(setup.coordinator, setup.input)
  setup.registry.specialists["code-review"].model = "gateway/backup"
  const file = path.join(setup.workspace, ".nurel", "registry.json")
  await writeFile(file, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, file, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => hooks.dispose?.())
  const { HOST } = await import("../src/lock.js")
  await setup.store.records("outages").write(`${review.id}.json`, { version: 1, reviewID: review.id, pid: process.pid,
    host: HOST, model: "gateway/review", name: "flashnext", since: Date.now(), code: "unreachable", tries: 4 })
  const status = JSON.parse(await hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, setup.coordinator))
  assert.equal(status.outage.model, "gateway/review")
  assert.match(status.outage.text, /reviewer .*flashnext.*unreachable/)
  assert.equal(status.outage.tries, 4)
})

test("a reviewed rejection permits one matching repair across archival, contention and restart", async (t) => {
  const { checkRequestCapacity, readRequestCapStatus } = await import("../src/team-request-cap.js")
  const { proposeGoalChange } = await import("../src/goal.js")
  const batch = { version: 1, requestID: "req-" + "a".repeat(32), batchID: "batch-" + "b".repeat(32),
    mode: "investigation", refill: "explicit", adaptive: "goal", limit: 1, openedAt: Date.now(),
    openedBy: { kind: "human-message", sessionID: "ses_coord", messageID: "msg_first" } }
  const goal = { version: 1, goal: "G1", serves: "C1", priority: "main", finish: "solid", at: Date.now() }
  const setup = await fixture(t, "rejection", { batch, goal })
  const { store, coordinator } = setup
  await proposeGoalChange(store.workspace, { action: "goal", payload: { statement: "Complete API", criteria: ["Handle missing input"] }, reason: "implement", by: "nurel" })
  const review = await setup.runner.request(coordinator, setup.input)
  assert.equal((await setup.runner.wait(review.reviewID)).state, "rejected")
  const parent = await store.task(setup.task.id)
  await store.archiveEnded(parent.id)
  const start = { continue_from: parent.id, serves: "C1" }
  const status = async () => readRequestCapStatus(store, coordinator.sessionID, { batch })
  assert.deepEqual((await status()).repairs, [start])
  assert.equal((await status()).exhausted, false)
  await checkRequestCapacity(store, batch, start)
  await assert.rejects(checkRequestCapacity(store, batch), /continue_from/)
  await assert.rejects(checkRequestCapacity(store, batch, { ...start, serves: "C2" }), /continue_from/)
  const race = await Promise.allSettled([store.claimRequestSlot(batch, start), store.claimRequestSlot(batch, start)])
  assert.equal(race.filter((result) => result.status === "fulfilled").length, 1)
  const token = race.find((result) => result.status === "fulfilled").value
  await assert.rejects(checkRequestCapacity(store, batch, start), /occupied/)
  const input = { coordinator, snapshot: parent.snapshot, title: "Fix input", prompt: "Repair the reported failure",
    baseCommit: parent.baseCommit, baseTree: parent.baseTree, continueFrom: parent.id, requestClaim: token }
  await assert.rejects(store.createTask({ ...input, snapshot: { ...input.snapshot, goal: { ...goal, priority: "side" } } }), /continue_from/)
  const repair = await store.createTask(input)
  assert.equal(repair.requestRepair, parent.id)
  await store.transition(repair.id, { revision: repair.revision, state: "cancelled" })
  await store.archiveEnded(repair.id)
  const reopened = await teamStore(store.workspace)
  const done = await readRequestCapStatus(reopened, coordinator.sessionID, { batch })
  assert.deepEqual([done.used, done.limit, done.restored, done.repaired, done.exhausted], [2, 2, 0, 1, true])
  assert.match(done.message, /continue/)
  await assert.rejects(checkRequestCapacity(reopened, batch, start), /limit reached/)
})
