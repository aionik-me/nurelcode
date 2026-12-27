import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { freezeReviewer } from "../../src/team-config.js"
import { team } from "./team-mail.js"
import { teamRegistry } from "./team-registry.js"

// The coder's task under an active detached review by code-review: published admission,
// task moved to reviewing with that review as its pointer. reviewerTimeoutMs: the reviewer's
// --timeout-ms, a time per review the user set (none by default).
export async function activeReview(t, { reviewerTimeoutMs } = {}) {
  const setup = await team(t)
  const { store, task } = setup
  const registry = teamRegistry()
  if (reviewerTimeoutMs) registry.specialists["code-review"].timeoutMs = reviewerTimeoutMs
  const snapshot = freezeReviewer(registry, "code-review")
  const reviewID = `review-${"b".repeat(32)}`
  const folder = path.join(store.workspace, ".nurel", "reviews", reviewID)
  await mkdir(folder, { recursive: true })
  const commit = "c".repeat(40)
  const candidate = { commit, tree: "d".repeat(40), ref: `refs/nurel/candidates/${task.id}/${commit}`, writerCommit: "e".repeat(40) }
  await store.withStoreLock(() => store.records("reviews").write(`${reviewID}.json`, { version: 1, id: reviewID, taskID: task.id, coordinator: { sessionID: "ses_coord", directory: store.workspace },
    directory: folder, candidate, base: { commit: task.baseCommit, tree: task.baseTree }, taskDeadlineAt: Date.now() + 7200000, identityHash: "a".repeat(64), reviewer: { agent: "code-review", snapshotDigest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), snapshot }, sessionID: null }))
  let current = await store.task(task.id)
  current = await store.transition(task.id, { revision: current.revision, state: "waiting-review", candidate })
  await store.transition(task.id, { revision: current.revision, state: "reviewing", reviewID })
  return { ...setup, snapshot, reviewID, folder, candidate }
}

// The review runner's frozen input bound to one native user, with the deadline its first
// dispatch fixed. "legacy" omits dispatchedAt (the allowance began at creation);
// "undispatched" has never been sent.
export async function boundInput(store, reviewID, messageID, { dispatch = "dispatched", ...fields } = {}) {
  const review = await store.records("reviews").read(`${reviewID}.json`)
  const createdAt = Date.now() - 1000
  const dispatchedAt = { dispatched: createdAt + 10, legacy: undefined, undispatched: null }[dispatch]
  const start = dispatch === "legacy" ? createdAt : dispatchedAt
  const deadlineAt = start === null ? null : Math.min(review.taskDeadlineAt, start + review.reviewer.snapshot.bounds.timeoutMs)
  const input = { version: 1, id: `input-${reviewID}`, reviewID, identityHash: review.identityHash, stage: "frozen", status: "bound", messageID, createdAt, dispatchedAt, deadlineAt, ...fields }
  await store.withStoreLock(() => store.records("review-inputs").write(`${reviewID}.json`, input))
  return input
}

// Moves the task out of review, as a rejection does.
export async function endReview(store, taskID) {
  const current = await store.task(taskID)
  await store.transition(taskID, { revision: current.revision, state: "fixing" })
}
