import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { freezeReviewer, NO_TIME_LIMIT_MS } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { snapshot as coderSnapshot } from "./fixtures/team-snapshot.js"
import { activeReview, boundInput, endReview } from "./fixtures/team-review.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-reviewers-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  return { directory, store }
}

test("a reviewer snapshot freezes its own lane, budget and policy and refuses coders and the coordinator's lane", () => {
  const registry = teamRegistry()
  const frozen = freezeReviewer(registry, "code-review")
  assert.equal(frozen.role, "reviewer")
  assert.equal(frozen.model.lane, "192.168.231.21:8080#1")
  assert.deepEqual(Object.keys(frozen.model.provider.models), [frozen.model.alias], "only this agent's model is frozen")
  assert.deepEqual(frozen.bounds, { modelRequests: 2 * registry.specialists["code-review"].steps, timeoutMs: NO_TIME_LIMIT_MS })
  assert.deepEqual(Object.keys(frozen.team), ["concurrency", "prefillLimit", "reconcile"])
  // A detached review Instance rebuilds the reviewer from the snapshot alone.
  const specialist = registry.specialists["code-review"]
  assert.deepEqual([frozen.profile, frozen.prompt, frozen.effort, frozen.compaction, frozen.steps],
    [specialist.profile ?? specialist.description, specialist.prompt ?? null, registry.effort?.["code-review"] ?? null, registry.compaction ?? null, specialist.steps])
  assert.throws(() => freezeReviewer(registry, "glm-coder"), /not an enabled reviewer/)
  assert.throws(() => freezeReviewer(registry, "missing"), /not an enabled reviewer/)
  const onMain = teamRegistry()
  onMain.specialists["code-review"].model = onMain.main
  assert.throws(() => freezeReviewer(onMain, "code-review"), /coordinator's lane/)
})

// A 30-minute default ended four reviews on one project (a sample project) while their reviewers worked. Time
// alone never ends a review, as it never ends a coder: only a --timeout-ms the user set for the
// reviewer, and its task's time limit (team maxTaskMinutes), bound one. The review watchdog stops a
// reviewer that shows neither model output nor tool activity (src/team-plugin.js watchReview).
test("a reviewer has no time limit unless the user sets its --timeout-ms", () => {
  assert.equal(freezeReviewer(teamRegistry(), "code-review").bounds.timeoutMs, NO_TIME_LIMIT_MS)
  const limited = teamRegistry()
  limited.specialists["code-review"].timeoutMs = 600000
  assert.equal(freezeReviewer(limited, "code-review").bounds.timeoutMs, 600000, "a time the user set is its time window, given again while it makes progress")
})

test("a root reviewer session registers once with a frozen snapshot; other identities cannot become reviewers", async (t) => {
  const { directory, store } = await workspace(t)
  const frozen = freezeReviewer(teamRegistry(), "code-review")
  const registered = await store.registerReviewer({ sessionID: "ses_review", directory, agent: "code-review", snapshot: frozen, parentSessionID: "ses_main" })
  assert.deepEqual([registered.role, registered.agent, registered.reviewID, registered.parentSessionID], ["reviewer", "code-review", null, "ses_main"])
  assert.deepEqual(await store.registerReviewer({ sessionID: "ses_review", directory, agent: "code-review", snapshot: frozen, parentSessionID: null }), registered, "idempotent; the first parent is kept")
  const actor = await store.actor({ sessionID: "ses_review", directory })
  assert.deepEqual([actor.role, actor.agent, actor.directory, actor.snapshot.model.lane], ["reviewer", "code-review", directory, "192.168.231.21:8080#1"])
  await assert.rejects(store.registerReviewer({ sessionID: "ses_main", directory, agent: "code-review", snapshot: frozen }), /different actor identity/)
  await assert.rejects(store.registerReviewer({ sessionID: "ses_review", directory, agent: "other-review", snapshot: { ...frozen, agent: "other-review" } }), /different actor identity/)
  await assert.rejects(store.registerReviewer({ sessionID: "ses_bad", directory, agent: "code-review", snapshot: { ...frozen, role: "coder" } }), /Invalid frozen reviewer snapshot/)
  const coder = await store.createTask({ snapshot: coderSnapshot("backend"), coordinator: { sessionID: "ses_main", directory }, title: "t", prompt: "p", baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  await mkdir(coder.worktree, { recursive: true })
  await store.bindSession(coder.id, { revision: coder.revision, sessionID: "ses_coder" })
  await assert.rejects(store.registerReviewer({ sessionID: "ses_coder", directory, agent: "code-review", snapshot: frozen }), /different actor identity|belongs to a task/)
  await assert.rejects(store.actor({ sessionID: "ses_review", directory: coder.worktree }), /Reviewer identity\/directory mismatch/)
})

test("a detached review session binds to its published review admission while it is the task's active review", async (t) => {
  const { store, reviewID, folder, task } = await activeReview(t)
  const actor = await store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" })
  assert.deepEqual([actor.reviewID, actor.directory, actor.snapshot.model.lane], [reviewID, folder, "192.168.231.21:8080#1"])
  assert.equal((await store.records("reviews").read(`${reviewID}.json`)).sessionID, "ses_detached")
  assert.equal((await store.actor({ sessionID: "ses_detached", directory: folder })).reviewID, reviewID)
  await assert.rejects(store.registerReviewer({ sessionID: "ses_second", directory: folder, agent: "code-review" }), /already bound to another session/)
  await assert.rejects(store.registerReviewer({ sessionID: "ses_wrong", directory: folder, agent: "other-review" }), /review admission/)
  const forged = path.join(store.workspace, ".nurel", "reviews", `review-${"9".repeat(32)}`)
  await mkdir(forged, { recursive: true })
  await assert.rejects(store.registerReviewer({ sessionID: "ses_forged", directory: forged, agent: "code-review" }), /review admission/)
  const elsewhere = path.join(store.workspace, "src")
  await mkdir(elsewhere, { recursive: true })
  await assert.rejects(store.registerReviewer({ sessionID: "ses_src", directory: elsewhere, agent: "code-review", snapshot: freezeReviewer(teamRegistry(), "code-review") }), /workspace root or its review worktree/)
  await endReview(store, task.id)
  await assert.rejects(store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" }), /not its task's active review/)
})

test("a detached reviewer's one job is its review's dispatched bound input, with the deadline that dispatch fixed", async (t) => {
  const { store, reviewID, folder, task } = await activeReview(t)
  await store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" })
  const admit = (messageID, deadlineAt) => store.admitReviewerJob({ sessionID: "ses_detached", messageID, deadlineAt })
  await assert.rejects(admit("msg_1"), /not its review's dispatched bound input/, "no input yet")
  await boundInput(store, reviewID, null, { status: "admitted", dispatch: "undispatched" })
  await assert.rejects(admit("msg_1"), /not its review's dispatched bound input/, "an admitted input is not yet bound")
  await boundInput(store, reviewID, "msg_1", { dispatch: "undispatched" })
  await assert.rejects(admit("msg_1"), /not its review's dispatched bound input/, "an explicit null dispatch never falls back to creation")
  await boundInput(store, reviewID, "msg_1", { deadlineAt: Date.now() + 1e9 })
  await assert.rejects(admit("msg_1"), /not its review's dispatched bound input/, "a deadline other than the dispatch formula")
  const input = await boundInput(store, reviewID, "msg_1")
  await assert.rejects(admit("msg_2"), /not its review's dispatched bound input/, "another native user")
  for (const wrong of [input.deadlineAt - 1, input.deadlineAt + 1]) await assert.rejects(admit("msg_1", wrong), /fixed input deadline/)
  const job = await admit("msg_1", input.deadlineAt)
  assert.equal(job.deadlineAt, input.deadlineAt)
  assert.deepEqual(await admit("msg_1"), job, "an exact retry is the same job")
  await assert.rejects(admit("msg_1", input.deadlineAt - 1), /fixed input deadline/, "a retry with another deadline is refused, not ignored")
  await endReview(store, task.id)
  await assert.rejects(admit("msg_1"), /not its task's active review/, "revocation applies to retries of an existing job")
})

test("a legacy input without a dispatch time started its allowance at creation", async (t) => {
  const { store, reviewID, folder } = await activeReview(t, { reviewerTimeoutMs: 1800000 })
  await store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" })
  const input = await boundInput(store, reviewID, "msg_1", { dispatch: "legacy" })
  assert.equal(input.deadlineAt, input.createdAt + 1800000)
  assert.equal((await store.admitReviewerJob({ sessionID: "ses_detached", messageID: "msg_1" })).deadlineAt, input.deadlineAt)
})

test("each admitted user message is its own reviewer job with fresh counters and its own deadline", async (t) => {
  const { directory, store } = await workspace(t)
  await store.registerReviewer({ sessionID: "ses_review", directory, agent: "code-review", snapshot: freezeReviewer(teamRegistry(), "code-review") })
  await assert.rejects(store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_0", deadlineAt: Date.now() }), /fixed input deadline/)
  const first = await store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_1" })
  assert.deepEqual([first.messageID, first.counters.modelRequests, first.deadlineAt - first.admittedAt], ["msg_1", 0, NO_TIME_LIMIT_MS])
  assert.deepEqual(await store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_1" }), first, "a retried message is the same job")
  const second = await store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_2" })
  assert.equal(second.counters.modelRequests, 0)
  assert.ok(second.admittedAt >= first.admittedAt)
  await assert.rejects(store.admitReviewerJob({ sessionID: "ses_main", messageID: "msg_3" }), /not a registered reviewer/)
  await assert.rejects(store.admitReviewerJob({ sessionID: "ses_review", messageID: "../x" }), /Invalid reviewer job message/)
  const jobs = store.records(`reviewer-jobs/${createHash("sha256").update("ses_review").digest("hex")}`)
  const name = `${createHash("sha256").update("msg_1").digest("hex")}.json`
  await store.withStoreLock(async () => jobs.write(name, { ...await jobs.read(name), counters: { modelRequests: -1 } }))
  await assert.rejects(store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_1" }), /Damaged reviewer job/)
})
