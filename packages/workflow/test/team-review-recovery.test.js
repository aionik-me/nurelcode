import { test } from "node:test"
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { once } from "node:events"
import { setTimeout } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { createReviewRunner } from "../src/team-review-runner.js"
import { REVIEW_STALL_MINUTES, reviewProgress, reviewRecovery } from "../src/team-review-recovery.js"
import { openRequest, requestLifetime } from "../src/reply-lifetime.js"
import { taskWarning } from "../src/team-panel.js"
import { removeLast } from "./fixtures/remove-last.js"

async function crashedReview(t, timeoutMs = 1000, { taskTimeoutMs, carriedStop = false, kill = true } = {}) {
  const child = fork(new URL("./fixtures/review-crash.js", import.meta.url), [String(timeoutMs), taskTimeoutMs === undefined ? "default" : String(taskTimeoutMs), carriedStop ? "carried-stop" : "none"], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  })
  const [ready] = await Promise.race([once(child, "message"), once(child, "exit").then(([code]) => { throw new Error(`Crash fixture exited before admission: ${code}`) })])
  removeLast(t, ready.workspace)
  if (kill) {
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  }
  const store = await teamStore(ready.workspace)
  const calls = []
  const native = { busy: true, refuseAbort: false }
  const client = { session: {
    async status() { calls.push("status"); return { data: native.busy ? { ses_review: { type: "busy" } } : {} } },
    async abort() { calls.push("abort"); if (native.refuseAbort) throw new Error("Native abort unconfirmed"); native.busy = false; return { data: true } },
    async get() { return { data: ready.sessions[0] } },
    async prompt() { calls.push("prompt"); throw new Error("Duplicate prompt must never be sent") },
  } }
  const runner = createReviewRunner({ store, client })
  const identity = { sessionID: "ses_coord", directory: ready.workspace }
  return { ...ready, runner, native, calls, identity }
}

test("cancelled review cleanup does not steal a living foreign process owner", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t, 600000, { kill: false })
  const before = await setup.runner.execution.inspect(setup.reviewID)
  const store = await teamStore(setup.workspace)
  await store.transition(before.task.id, { revision: before.task.revision, state: "cancelled", phase: "ended" })
  const result = await setup.runner.cancel(setup.identity, setup.reviewID)
  assert.equal(result.status, "unconfirmed")
  assert.match(result.detail, /Another live process/)
  const after = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(after.record.token, before.record.token)
  assert.equal(after.record.pid, before.record.pid)
  assert.equal(after.record.status, "active")
  assert.deepEqual(setup.calls, [])
})

test("cancelled review cleanup adopts a killed owner before deadline without replay", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t, 600000)
  const before = await setup.runner.execution.inspect(setup.reviewID)
  const store = await teamStore(setup.workspace)
  await store.transition(before.task.id, { revision: before.task.revision, state: "cancelled", phase: "ended" })
  assert.ok(before.input.deadlineAt > Date.now())
  assert.equal((await setup.runner.cancel(setup.identity, setup.reviewID)).status, "confirmed")
  const after = await setup.runner.execution.inspect(setup.reviewID)
  assert.notEqual(after.record.token, before.record.token)
  assert.equal(after.record.stopOnly, true)
  assert.equal(after.record.status, "interrupted")
  assert.equal(after.input.digest, before.input.digest)
  assert.equal(after.input.deadlineAt, before.input.deadlineAt)
  assert.deepEqual(after.task.counters, before.task.counters)
  assert.deepEqual(setup.calls, ["abort", "status"])
})

test("hard-crash recovery aborts an expired native reviewer and preserves its input deadline", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t)
  await setTimeout(Math.max(0, setup.deadlineAt - Date.now() + 20))
  await setup.runner.resume(setup.identity, setup.reviewID)
  const result = await setup.runner.wait(setup.reviewID)
  assert.match(result.error, /busy|deadline/)
  assert.equal(setup.calls.filter((call) => call === "abort").length, 1)
  assert.equal(setup.calls.includes("prompt"), false)
  const report = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.equal(report.record.status, "interrupted")
  assert.equal(report.input.deadlineAt, setup.deadlineAt)
  assert.equal(report.input.status, "bound")
})

test("an expired review round preserves a live task without repeated aborts or implicit new allowance", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t)
  await setTimeout(Math.max(0, setup.deadlineAt - Date.now() + 20))
  await setup.runner.resume(setup.identity, setup.reviewID)
  await setup.runner.wait(setup.reviewID)
  const first = await setup.runner.execution.inspect(setup.reviewID)
  assert.ok(first.task.deadlineAt > Date.now(), "the broader task allowance remains live")
  assert.equal(first.task.state, "waiting-review")
  assert.equal(first.task.phase, "waiting-review")
  assert.equal(first.task.reviewID, null)
  assert.match(first.task.lastError, /review.*deadline/i)
  assert.deepEqual(first.task.candidate, first.review.candidate)
  const store = await teamStore(setup.workspace)
  const outcome = await store.records("review-timeouts").read(`${setup.reviewID}.json`)
  assert.equal(outcome.status, "timed-out")
  assert.equal(outcome.round, 1)
  assert.equal(outcome.inputDigest, first.input.digest)
  assert.equal(outcome.deadlineAt, first.input.deadlineAt)
  // A crash ended this round, so the review refund names the fresh review it allows instead.
  for (let repeat = 0; repeat < 3; repeat++) {
    const resumed = await setup.runner.resume(setup.identity, setup.reviewID)
    assert.equal(resumed.started, false)
    assert.match(resumed.reason, /expired.*stopped|refunded; request a fresh review/i)
  }
  const after = await setup.runner.execution.inspect(setup.reviewID)
  assert.deepEqual(after.input, first.input)
  assert.deepEqual(after.task.counters, first.task.counters)
  assert.equal(after.record.token, first.record.token)
  assert.equal(setup.calls.filter((call) => call === "abort").length, 1)
  assert.equal(setup.calls.includes("prompt"), false)
})

test("an already confirmed expired stop is observed idle without another abort", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t, 1000, { carriedStop: true })
  setup.native.busy = false
  const store = await teamStore(setup.workspace)
  const records = store.records("review-runners")
  const prior = await records.read(`${setup.reviewID}.json`)
  await records.write(`${setup.reviewID}.json`, { ...prior, nativeStop: { ...prior.nativeStop, status: "confirmed" } })
  await setTimeout(Math.max(0, setup.deadlineAt - Date.now() + 20))
  await setup.runner.resume(setup.identity, setup.reviewID)
  await setup.runner.wait(setup.reviewID)
  assert.equal(setup.calls.includes("abort"), false)
  assert.equal(setup.calls.includes("status"), true)
  assert.equal((await setup.runner.execution.inspect(setup.reviewID)).task.state, "waiting-review")
})

test("hard-crash recovery aborts after the task deadline without granting new review work", { timeout: 120000 }, async (t) => {
  // The task's allowance outlasts any setup and ends before the review's; the clock then
  // moves past it instead of the test waiting it out.
  const setup = await crashedReview(t, 600000, { taskTimeoutMs: 300000 })
  const before = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(before.input.deadlineAt, before.task.deadlineAt)
  t.mock.timers.enable({ apis: ["Date"], now: setup.deadlineAt + 20 })
  await setup.runner.resume(setup.identity, setup.reviewID)
  const result = await setup.runner.wait(setup.reviewID)
  assert.match(result.error, /deadline/)
  assert.equal(setup.calls.filter((call) => call === "abort").length, 1)
  assert.equal(setup.calls.includes("prompt"), false)
  const report = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.equal(report.record.status, "interrupted")
  assert.equal(report.task.state, "timed-out")
  assert.equal(report.input.deadlineAt, before.input.deadlineAt)
  assert.equal(report.input.digest, before.input.digest)
})

test("an idle recovered session confirms a carried stop before releasing the new owner", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t, 10000, { carriedStop: true })
  setup.native.busy = false
  await setup.runner.resume(setup.identity, setup.reviewID)
  await setup.runner.wait(setup.reviewID)
  const report = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.equal(report.record.status, "interrupted")
  assert.equal(setup.calls.includes("abort"), false)
  assert.equal(setup.calls.includes("prompt"), false)
})

test("a task deadline crossed between recovery acquire and check still aborts its original reviewer", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t, 600000, { taskTimeoutMs: 300000 })
  const acquire = setup.runner.execution.acquireForRun
  setup.runner.execution.acquireForRun = async (reviewID) => {
    const result = await acquire(reviewID)
    assert.equal(result.stopOnly, false, "the recovery claim was acquired before the deadline")
    t.mock.timers.enable({ apis: ["Date"], now: setup.deadlineAt + 20 })
    return result
  }
  await setup.runner.resume(setup.identity, setup.reviewID)
  const result = await setup.runner.wait(setup.reviewID)
  assert.match(result.error, /deadline/)
  assert.equal(setup.calls.filter((call) => call === "abort").length, 1)
  assert.equal(setup.calls.includes("prompt"), false)
  const report = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.equal(report.record.status, "interrupted")
  assert.equal(report.task.state, "timed-out")
})

test("a stop-only claim cannot admit, dispatch, or complete review input", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t)
  await assert.rejects(setup.runner.execution.acquireStop(setup.reviewID), /expired, unfinished/)
  await setTimeout(Math.max(0, setup.deadlineAt - Date.now() + 20))
  const acquired = await setup.runner.execution.acquireStop(setup.reviewID)
  assert.equal(acquired.stopOnly, true)
  for (const operation of [
    () => setup.runner.execution.check(acquired.ticket),
    () => setup.runner.execution.admit(acquired.ticket, { text: "New authority", system: "Changed system" }),
    () => setup.runner.execution.dispatch(acquired.ticket),
    () => setup.runner.execution.complete(acquired.ticket, { userID: "msg_review", assistantID: "msg_fake" }),
  ]) await assert.rejects(operation(), /stop only|deadline/)
  await setup.runner.execution.markStop(acquired.ticket, { status: "confirmed", detail: "Unit boundary proof; no real native inference" })
  await setup.runner.execution.release(acquired.ticket, { interrupted: true })
  assert.equal(setup.calls.length, 0)
})

test("a failed recovery abort retains ownership; explicit resume retries stopping without another prompt", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t)
  setup.native.refuseAbort = true
  await setTimeout(Math.max(0, setup.deadlineAt - Date.now() + 20))
  await setup.runner.resume(setup.identity, setup.reviewID)
  await setup.runner.wait(setup.reviewID)
  assert.equal(setup.calls.filter((call) => call === "abort").length, 1)
  const blocked = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(blocked.record.status, "active")
  assert.equal(blocked.record.nativeStop.status, "unconfirmed")
  setup.native.refuseAbort = false
  await setup.runner.resume(setup.identity, setup.reviewID)
  await setup.runner.wait(setup.reviewID)
  const report = await setup.runner.execution.inspect(setup.reviewID)
  assert.equal(report.record.nativeStop.status, "confirmed")
  assert.notEqual(report.record.status, "active")
  assert.equal(report.input.deadlineAt, setup.deadlineAt)
  assert.equal(setup.calls.includes("prompt"), false)
})

test("recovery never aborts a busy native reviewer before the original deadline", { timeout: 120000 }, async (t) => {
  const setup = await crashedReview(t, 10000)
  await setup.runner.resume(setup.identity, setup.reviewID)
  const result = await setup.runner.wait(setup.reviewID)
  assert.match(result.error, /still busy/)
  assert.ok(Date.now() < setup.deadlineAt)
  assert.equal(setup.calls.includes("abort"), false)
  assert.equal(setup.calls.includes("prompt"), false)
})

// Orphan detection on plain records: what the root's sweep decides for each review it finds.
test("the root recovers a review whose process ended or that a stop interrupted, never one still running", () => {
  const now = Date.UTC(2026, 9, 21, 13, 21)
  const review = { id: "review-a", createdAt: now - 10 * 60 * 60000 }
  const source = (task, record) => ({ task: { id: "task-a", reviewID: "review-a", approvalID: null, ...task }, review, record })
  const live = (record) => record.pid === process.pid
  // The live store: a dead process's claim still active, the task reviewing for hours.
  assert.equal(reviewRecovery(source({ state: "reviewing" }, { status: "active", pid: 30726 }), live), "orphaned")
  assert.equal(reviewRecovery(source({ state: "reviewing" }, { status: "active", pid: process.pid }), live), undefined)
  // A clean stop released it, whatever its input (admitted during setup, bound, completed).
  assert.equal(reviewRecovery(source({ state: "reviewing" }, { status: "interrupted", pid: 1 }), live), "interrupted")
  // Admitted, but the process ended before it took a claim: the task waits with its review pointer.
  assert.equal(reviewRecovery(source({ state: "waiting-review" }, undefined), live, now), "orphaned")
  // One admitted moments ago is still taking its first claim in this process.
  assert.equal(reviewRecovery({ ...source({ state: "waiting-review" }, undefined), review: { ...review, createdAt: now - 1000 } }, live, now), undefined)
  assert.equal(reviewRecovery(source({ state: "waiting-review" }, { status: "active", pid: 30726 }), live), "orphaned")
  // Settled and released, never claimed while reviewing, another review, a carried approval, an
  // approval that is not the original completed one, and an ended task are left alone.
  assert.equal(reviewRecovery(source({ state: "reviewing" }, { status: "idle", pid: 1 }), live), undefined)
  assert.equal(reviewRecovery(source({ state: "reviewing" }, undefined), live), undefined)
  assert.equal(reviewRecovery(source({ state: "reviewing", reviewID: "review-b" }, { status: "active", pid: 30726 }), live), undefined)
  assert.equal(reviewRecovery(source({ state: "reviewing", approvalID: "approval-a" }, { status: "active", pid: 30726 }), live), undefined)
  assert.equal(reviewRecovery(source({ state: "approved" }, { status: "active", pid: 30726 }), live), undefined)
  assert.equal(reviewRecovery(source({ state: "cancelled" }, { status: "active", pid: 30726 }), live), undefined)
  assert.equal(reviewRecovery(undefined, live), undefined)
})

test("the review watchdog counts from the last reviewer progress and calls a quiet review stalled", () => {
  assert.equal(REVIEW_STALL_MINUTES, 20)
  const minute = 60000
  const stall = REVIEW_STALL_MINUTES * minute
  const t0 = Date.UTC(2026, 9, 21, 3, 42)
  const source = { task: { state: "reviewing", phase: "reviewing", revision: 43 }, review: { createdAt: t0 - minute },
    record: { token: "f309", status: "active", claimedAt: t0 - minute }, input: { stage: "planning", status: "admitted", messageID: null, createdAt: t0, dispatchedAt: null } }
  // A first look counts from the newest durable change: hours later (after a restart) it is stalled at once.
  const restarted = reviewProgress(undefined, source, null, t0 + 10 * 60 * minute, stall)
  assert.equal(restarted.since, t0)
  assert.equal(restarted.stalled, true)
  // While nothing changes the start stays; past the limit the review is stalled.
  const first = reviewProgress(undefined, source, null, t0 + minute, stall)
  assert.equal(first.stalled, false)
  assert.equal(reviewProgress(first, source, null, t0 + stall - 1, stall).stalled, false)
  const quiet = reviewProgress(first, source, null, t0 + stall, stall)
  assert.equal(quiet.since, t0)
  assert.equal(quiet.stalled, true)
  // Any reviewer progress starts the count again from when the root saw it: a model request, its
  // dispatch and binding, a verdict nudge, a recorded verdict, a new claim.
  const bound = { ...source, input: { ...source.input, stage: "frozen", status: "bound", messageID: "msg_1", dispatchedAt: t0 + 2 * minute } }
  for (const [changed, requests] of [[source, 1], [bound, null], [{ ...source, reminder: { status: "dispatched" } }, null],
    [{ ...source, verdict: { createdAt: t0 } }, null], [{ ...source, record: { ...source.record, token: "a2b1" } }, null]]) {
    const moved = reviewProgress(quiet, changed, requests, t0 + 25 * minute, stall)
    assert.equal(moved.since, t0 + 25 * minute)
    assert.equal(moved.stalled, false)
  }
  const requests = reviewProgress(reviewProgress(first, bound, 3, t0 + 5 * minute, stall), bound, 3, t0 + 24 * minute, stall)
  assert.equal(requests.since, t0 + 5 * minute)
  assert.equal(requests.stalled, false)
  assert.equal(reviewProgress(requests, bound, 3, t0 + 25 * minute, stall).stalled, true)
})

// The monotonic clock (performance.now()) stops while a laptop sleeps; the wall clock does not. A
// review watched for 5 quiet minutes, then an hour asleep, was judged stuck on waking: its reviewer
// was stopped and a fresh-review attempt used up.
test("the review watchdog does not count the machine's sleep as reviewer quiet", () => {
  const minute = 60000
  const stall = REVIEW_STALL_MINUTES * minute
  const t0 = Date.UTC(2026, 11, 4, 9)
  const source = { task: { state: "reviewing", phase: "reviewing", revision: 43 }, review: { createdAt: t0 - minute },
    record: { token: "f309", status: "active", claimedAt: t0 }, input: { stage: "planning", status: "admitted", messageID: null, createdAt: t0, dispatchedAt: null } }
  const first = reviewProgress(undefined, source, null, t0, stall, undefined, undefined, 1000)
  const quiet = reviewProgress(first, source, null, t0 + 5 * minute, stall, undefined, undefined, 1000 + 5 * minute)
  assert.equal(quiet.since, t0)
  // An hour of wall time passes while the monotonic clock moves 15 seconds.
  const woke = reviewProgress(quiet, source, null, t0 + 65 * minute, stall, undefined, undefined, 1000 + 5 * minute + 15000)
  assert.deepEqual([woke.stalled, woke.since], [false, t0 + 65 * minute])
  // Awake and watched from then on, the quiet still counts.
  const later = reviewProgress(reviewProgress(woke, source, null, t0 + 75 * minute, stall, undefined, undefined, 1000 + 15 * minute + 15000),
    source, null, t0 + 85 * minute, stall, undefined, undefined, 1000 + 25 * minute + 15000)
  assert.deepEqual([later.stalled, later.since], [true, t0 + 65 * minute])
  // Both clocks moving together over the bound in one look is this process not looking: counted from that look.
  const blocked = reviewProgress(quiet, source, null, t0 + 26 * minute, stall, undefined, undefined, 1000 + 26 * minute)
  assert.deepEqual([blocked.stalled, blocked.since], [false, t0 + 26 * minute])
  // Watched throughout, a quiet review is stalled at the bound.
  const watched = reviewProgress(reviewProgress(quiet, source, null, t0 + 15 * minute, stall, undefined, undefined, 1000 + 15 * minute),
    source, null, t0 + 20 * minute, stall, undefined, undefined, 1000 + 20 * minute)
  assert.deepEqual([watched.stalled, watched.since], [true, t0])
})

// RC-F7: a reviewer's request its own bound still allows (a local server's first prefill, longer than the
// stall minutes) is progress, as a coder's is (src/team-watch.js turnStall); past that bound it is a stall.
test("the review watchdog takes a reviewer's request its own bound allows for progress past its stall minutes, and calls one past that bound stalled at once", (t) => {
  const minute = 60000
  const stall = REVIEW_STALL_MINUTES * minute
  const t0 = Date.UTC(2026, 10, 6, 9)
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: t0 })
  const source = { task: { state: "reviewing", phase: "reviewing", revision: 43 }, review: { createdAt: t0 - minute, sessionID: "ses_review_prefill" },
    record: { token: "f309", status: "active", claimedAt: t0 - minute }, input: { stage: "frozen", status: "bound", messageID: "msg_1", createdAt: t0, dispatchedAt: t0 } }
  const first = reviewProgress(undefined, source, 1, t0 + minute, stall)
  const life = requestLifetime()
  life.sent("ses_review_prefill", { bound: 30 * minute, whole: 30 * minute, between: 30 * minute })
  t.mock.timers.tick(25 * minute)
  const reading = reviewProgress(first, source, 1, t0 + 25 * minute, stall, openRequest("ses_review_prefill"))
  assert.deepEqual([reading.stalled, reading.since], [false, t0 + 25 * minute], "25 minutes into its first prefill, the review is at work")
  t.mock.timers.tick(6 * minute)
  const hung = reviewProgress(reading, source, 1, t0 + 31 * minute, stall, openRequest("ses_review_prefill"))
  assert.deepEqual([hung.stalled, hung.since, hung.why], [true, t0, "no answer from its model server within the 30 min its request allows"])
  life.end()
  assert.equal(openRequest("ses_review_prefill"), undefined, "a request that ended is no longer open")
})

// Without a time limit, the watchdog is what stops a reviewer that hangs, so it judges a turn this
// process runs as a coder's watch does (src/team-watch.js turnStall): its model output and tool
// activity are progress, however long they go on, and only a quiet turn is stalled. Before, its
// progress was its durable records and model requests alone, so one reply a reviewer streamed for
// over 20 minutes, or a long look at the running app, read as a stall.
test("the review watchdog counts a reviewer turn's model output and tool activity as progress, and calls only a quiet one stalled", async () => {
  const { forgetCoder, noteActivity, turnActivity } = await import("../src/team-watch.js")
  const minute = 60000
  const stall = REVIEW_STALL_MINUTES * minute
  const reviewID = `review-${"c".repeat(32)}`
  const t0 = Date.now()
  const source = { task: { state: "reviewing", phase: "reviewing", revision: 43 }, review: { createdAt: t0 - minute, sessionID: "ses_review" },
    record: { token: "f309", status: "active", claimedAt: t0 - minute }, input: { stage: "frozen", status: "bound", messageID: "msg_1", createdAt: t0, dispatchedAt: t0 } }
  const look = (previous, at) => reviewProgress(previous, source, 1, at, stall, undefined, turnActivity(reviewID))
  try {
    let seen = look(undefined, t0)
    // One reply streamed for 45 minutes, a minute between the watchdog's looks.
    for (let at = t0 + minute; at <= t0 + 45 * minute; at += minute) {
      noteActivity(reviewID, "output")
      seen = look(seen, at)
      assert.equal(seen.stalled, false, `${(at - t0) / minute} min into one streamed reply`)
    }
    // A tool that runs for 30 minutes without a byte of output.
    noteActivity(reviewID, "tool-start", "ses_review\0call_view")
    for (let at = t0 + 46 * minute; at <= t0 + 76 * minute; at += minute) {
      seen = look(seen, at)
      assert.equal(seen.stalled, false, "a running tool is work")
    }
    noteActivity(reviewID, "tool-end", "ses_review\0call_view")
    // Then nothing: stalled once the quiet reaches the watchdog's minutes, counted from the last activity.
    const quiet = look(seen, t0 + 77 * minute)
    assert.equal(quiet.since, t0 + 77 * minute)
    assert.equal(look(quiet, t0 + 77 * minute + stall - 1).stalled, false)
    const stalled = look(look(quiet, t0 + 90 * minute), t0 + 77 * minute + stall)
    assert.deepEqual([stalled.stalled, stalled.since], [true, t0 + 77 * minute])
  } finally {
    forgetCoder(reviewID)
  }
})

// What the Workflow and Mission views show for the root's stall record (both read taskWarning).
test("a stalled review reads as stuck with its reason and what to do", () => {
  const stall = { since: Date.now() - 23 * 60000, reason: "it runs in NurelCode on cancompute", action: "restart NurelCode on cancompute, or cancel the task with workflow_task_cancel" }
  assert.equal(taskWarning({ state: "reviewing", review: { stall } }),
    "Review stuck 23 min: no reviewer progress; it runs in NurelCode on cancompute · restart NurelCode on cancompute, or cancel the task with workflow_task_cancel")
  assert.equal(taskWarning({ state: "reviewing", review: { stall: null } }), undefined)
})
