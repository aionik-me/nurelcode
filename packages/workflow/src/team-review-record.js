import { recordDigest } from "./record-digest.js"
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { readTaskBase } from "./team-base-record.js"
import { escapeRegExp } from "./escape-regexp.js"

const FIELDS = ["version", "id", "taskID", "coordinator", "directory", "candidate", "base", "artifacts", "reviewer", "round", "taskSnapshotDigest", "taskDeadlineAt", "createdAt"]
const nativeID = (value) => typeof value === "string" && /^[\w-]{1,200}$/.test(value)

export function reviewIdentity(review) {
  const fields = review.version === 2 ? [...FIELDS, "baseReceiptID"] : FIELDS
  return recordDigest(Object.fromEntries(fields.map((field) => [field, review[field]])))
}

export function reviewBaseReceipt(review) {
  if (review.version === 1 && !Object.hasOwn(review, "baseReceiptID")) return null
  if (review.version === 2 && (review.baseReceiptID === null || typeof review.baseReceiptID === "string"
    && new RegExp(`^${escapeRegExp(review.taskID)}-[1-9][0-9]*$`).test(review.baseReceiptID))) return review.baseReceiptID
  throw new Error("Damaged immutable review base receipt identity")
}

// Metadata only, including the crash window after receipt publication and
// before candidate/review pointers are replaced. History keeps its captured base.
export async function readReviewBase(store, task, review, { active = true } = {}) {
  const receiptID = reviewBaseReceipt(review)
  // Active reads need one validated latest chain, not a historical lookup plus
  // another scan of that same chain on every reviewer tool/generation.
  const captured = await readTaskBase(store, task, active ? {} : { receiptID })
  if (active && captured.receiptID !== receiptID)
    throw new Error("Review base changed from the current effective task base")
  if (!isDeepStrictEqual(review.base, { commit: captured.commit, tree: captured.tree }))
    throw new Error("Review no longer matches its captured task base")
  return captured
}

export async function readReviewVerdict(store, review) {
  const verdict = await store.records("review-verdicts").read(`${review.id}.json`)
  if (!verdict) return
  if (verdict.version !== 1 || verdict.reviewID !== review.id || verdict.identityHash !== review.identityHash
    || verdict.sessionID !== review.sessionID || !isDeepStrictEqual(verdict.candidate, review.candidate)
    || typeof verdict.approved !== "boolean" || typeof verdict.findings !== "string" || verdict.findings.length > 30000
    || !verdict.approved && !verdict.findings.trim() || !nativeID(verdict.userID) || !nativeID(verdict.assistantID) || !Number.isSafeInteger(verdict.createdAt))
    throw new Error("Damaged exact-candidate review verdict")
  return verdict
}

// A tool verdict alone never substitutes for the review's verified native final.
// Keep the original verdict and bind its exact historical invalidation to timeout.
export function timedOutVerdict(verdict, deadlineAt) {
  return verdict ? { status: "voided", digest: recordDigest(verdict), approved: verdict.approved, createdAt: verdict.createdAt,
    withinDeadline: verdict.createdAt < deadlineAt, reason: "native-final-unconfirmed-at-deadline" } : null
}

// Metadata only, safe inside a short store lock. A published orphan is never
// authority: every active operation also needs the task's current review pointer.
export async function readReview(store, reviewID, { active = true, states, deadline = true } = {}) {
  if (!/^review-[a-f0-9]{32}$/.test(reviewID ?? "")) throw new Error("Invalid review identity")
  const review = await store.records("reviews").read(`${reviewID}.json`)
  if (![1, 2].includes(review?.version) || review.id !== reviewID || review.directory !== path.join(store.workspace, ".nurel/reviews", reviewID)
    || review.identityHash !== reviewIdentity(review) || review.reviewer?.snapshotDigest !== recordDigest(review.reviewer?.snapshot)
    || review.reviewer?.snapshot?.role !== "reviewer" || review.reviewer.snapshot.agent !== review.reviewer.agent
    || !Number.isSafeInteger(review.round) || review.round < 1 || !Number.isSafeInteger(review.createdAt)
    || !(review.sessionID === null || typeof review.sessionID === "string" && /^[\w-]{1,200}$/.test(review.sessionID)))
    throw new Error("Damaged immutable exact-candidate review admission")
  const task = await store.task(review.taskID)
  if (review.taskSnapshotDigest !== task.snapshotDigest || review.taskDeadlineAt !== task.deadlineAt
    || !isDeepStrictEqual(review.artifacts, task.snapshot.team.artifacts ?? []) || !isDeepStrictEqual(review.coordinator, task.coordinator)
    || review.round > task.counters.reviewRounds)
    throw new Error("Review no longer matches its frozen task identity")
  await readReviewBase(store, task, review, { active })
  if (active && (task.reviewID !== reviewID || review.round !== task.counters.reviewRounds || !isDeepStrictEqual(review.candidate, task.candidate)))
    throw new Error("Review task pointer or exact candidate changed")
  if (states && !states.includes(task.state)) throw new Error(`Review cannot run while its task is ${task.state}`)
  if (deadline && (!Number.isSafeInteger(task.deadlineAt) || Date.now() >= task.deadlineAt)) throw new Error("Review task deadline exceeded")
  return { task, review }
}

// A timed-out round is immutable evidence, not a verdict or a fresh allowance.
// It stays addressable after the task adopts a later review of the same candidate.
export async function readReviewTimeout(store, reviewID) {
  if (!/^review-[a-f0-9]{32}$/.test(reviewID ?? "")) throw new Error("Invalid review identity")
  const outcome = await store.records("review-timeouts").read(`${reviewID}.json`)
  if (!outcome) return null
  const { review } = await readReview(store, reviewID, { active: false, deadline: false })
  const input = await store.records("review-inputs").read(`${reviewID}.json`)
  const dispatchedAt = input?.dispatchedAt === undefined ? input?.createdAt : input.dispatchedAt
  const { digest, ...payload } = outcome
  if (![1, 2].includes(outcome.version) || outcome.status !== "timed-out" || digest !== recordDigest(payload)
    || outcome.reviewID !== reviewID || outcome.taskID !== review.taskID || outcome.identityHash !== review.identityHash
    || outcome.round !== review.round || JSON.stringify(outcome.candidate) !== JSON.stringify(review.candidate)
    || outcome.nativeSessionID !== review.sessionID || !review.sessionID
    || input?.id !== `input-${reviewID}` || input.reviewID !== reviewID || input.identityHash !== review.identityHash
    || input.stage !== "frozen" || !["admitted", "bound"].includes(input.status) || input.digest !== recordDigest(input.payload)
    || input.payload?.reviewID !== reviewID || input.payload.sessionID !== review.sessionID || input.payload.directory !== review.directory
    || !Number.isSafeInteger(dispatchedAt) || input.deadlineAt !== Math.min(review.taskDeadlineAt, dispatchedAt + review.reviewer.snapshot.bounds.timeoutMs)
    || outcome.inputID !== input.id || outcome.inputDigest !== input.digest || outcome.dispatchedAt !== dispatchedAt || outcome.deadlineAt !== input.deadlineAt
    || !Number.isSafeInteger(outcome.stopAt) || outcome.stopAt < outcome.deadlineAt
    // All its due had moved past the frozen deadline (src/extend-credit.js: its extend credit and fresh
    // time windows), within the time since dispatch; older receipts have none.
    || outcome.credit !== undefined && (!Number.isSafeInteger(outcome.credit) || outcome.credit < 0 || outcome.credit > outcome.stopAt - dispatchedAt
      || outcome.stopAt < Math.min(review.taskDeadlineAt, outcome.deadlineAt + outcome.credit))
    || !Number.isSafeInteger(outcome.createdAt) || outcome.createdAt < outcome.stopAt)
    throw new Error("Damaged immutable timed-out review outcome")
  // Older immutable receipts predate this manifest and remain readable. New
  // receipts cannot silently lose a verdict or claim that a different one ended.
  if (outcome.version === 2 || outcome.voidedVerdict !== undefined) {
    const verdict = await readReviewVerdict(store, review)
    if (!isDeepStrictEqual(outcome.voidedVerdict, timedOutVerdict(verdict, Math.min(review.taskDeadlineAt, input.deadlineAt + (outcome.credit ?? 0))))
      || verdict && (verdict.userID !== input.messageID || verdict.createdAt > outcome.stopAt))
      throw new Error("Damaged immutable timed-out verdict evidence")
  }
  return outcome
}
