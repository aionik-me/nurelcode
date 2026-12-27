import { recordDigest } from "./record-digest.js"
import { isDeepStrictEqual } from "node:util"
import { readReview, readReviewTimeout, readReviewVerdict } from "./team-review-record.js"
import { readReviewFailure } from "./team-review-recovery.js"

const nativeID = (value) => typeof value === "string" && /^[\w-]{1,200}$/.test(value)
// interrupted: the review stopped before its reviewer was prompted (its process ended during
// setup) and its setup window or task deadline passed before anything resumed it. checkout: its
// review checkout could not be made or verified (src/team-review-worktree.js createReviewWorktree).
const REASONS = ["native-error", "transport", "aborted", "compacted", "timeout", "lane-unavailable", "interrupted", "checkout"]

// Attempt and infrastructure history stays intact; only settled content
// rejections consume the team's review allowance.
export function reviewRoundsUsed(task) {
  const refunds = task.reviewRefunds === undefined ? [] : task.reviewRefunds
  if (!Number.isSafeInteger(task.counters?.reviewRounds) || task.counters.reviewRounds < 0
    || !Array.isArray(refunds) || new Set(refunds).size !== refunds.length || refunds.length > task.counters.reviewRounds
    || refunds.some((id) => !/^review-[a-f0-9]{32}$/.test(id))) throw new Error("Damaged review round refund accounting")
  const rejected = task.reviewRejections ?? []
  if (!Array.isArray(rejected) || new Set(rejected).size !== rejected.length || rejected.length > task.counters.reviewRounds
    || rejected.some((id) => !/^review-[a-f0-9]{32}$/.test(id))) throw new Error("Damaged content rejection accounting")
  return rejected.length
}

// The verdict a review stands on: its recorded one, unless the review timed out, which voids it (its
// native final was not verified before the deadline; a new timeout receipt names that very verdict,
// src/team-review-record.js). A voided verdict is NurelCode's verification failing, not the
// reviewer's, so its round is refunded like a timeout's without a verdict, and the void stays in the
// timeout receipt.
export async function standingVerdict(store, review) {
  const verdict = await readReviewVerdict(store, review)
  return verdict && !await readReviewTimeout(store, review.id) ? verdict : undefined
}

export function refundEvidence(evidence) {
  if (!evidence || !REASONS.includes(evidence.reason) || !["final", "prompt", "before-dispatch", "timeout", "compaction"].includes(evidence.source)
    || evidence.userID !== null && !nativeID(evidence.userID)
    || evidence.assistantID !== null && !nativeID(evidence.assistantID)
    || evidence.errorName !== null && (typeof evidence.errorName !== "string" || !/^[\w.-]{1,100}$/.test(evidence.errorName))
    || evidence.status !== null && (!Number.isSafeInteger(evidence.status) || evidence.status < 100 || evidence.status > 599))
    throw new Error("Invalid infrastructure review evidence")
  return { reason: evidence.reason, source: evidence.source, userID: evidence.userID, assistantID: evidence.assistantID,
    errorName: evidence.errorName, status: evidence.status }
}

// Failure observation is durable before stop reconciliation, which may outlive its owner.
export async function readReviewInfrastructure(store, reviewID) {
  const failure = await store.records("review-infrastructure").read(`${reviewID}.json`)
  if (!failure) return
  const { task, review } = await readReview(store, reviewID, { active: false, deadline: false })
  const input = await store.records("review-inputs").read(`${reviewID}.json`)
  const { digest, ...payload } = failure
  const evidence = refundEvidence(failure.evidence)
  if (failure.version !== 1 || failure.status !== "infrastructure-failed" || digest !== recordDigest(payload)
    || failure.reviewID !== review.id || failure.taskID !== task.id || failure.identityHash !== review.identityHash
    || failure.round !== review.round || !isDeepStrictEqual(failure.candidate, review.candidate)
    || failure.sessionID !== review.sessionID || !isDeepStrictEqual(evidence, failure.evidence)
    || failure.inputID !== (input?.id ?? null) || failure.inputDigest !== (input?.digest ?? null)
    || input && (input.digest !== recordDigest(input.payload) || input.reviewID !== reviewID || input.identityHash !== review.identityHash || input.status === "completed")
    || evidence.userID !== (input?.messageID ?? null)
    || !Number.isSafeInteger(failure.createdAt)
    || await standingVerdict(store, review) || await readReviewFailure(store, reviewID))
    throw new Error("Damaged immutable infrastructure review failure")
  return failure
}

// The immutable receipt remains readable after the next attempt adopts the candidate.
export async function readReviewRefund(store, reviewID) {
  const refund = await store.records("review-refunds").read(`${reviewID}.json`)
  if (!refund) return
  const { task, review } = await readReview(store, reviewID, { active: false, deadline: false })
  const failure = await readReviewInfrastructure(store, reviewID)
  const input = await store.records("review-inputs").read(`${reviewID}.json`)
  const dispatchedAt = input?.dispatchedAt === undefined ? input?.createdAt : input.dispatchedAt
  const { digest, ...payload } = refund
  const evidence = refundEvidence(refund.evidence)
  const ordinal = (task.reviewRefunds ?? []).indexOf(reviewID)
  if (refund.version !== 1 || refund.status !== "refunded" || digest !== recordDigest(payload)
    || refund.reviewID !== review.id || refund.taskID !== task.id || refund.identityHash !== review.identityHash
    || refund.round !== review.round || !isDeepStrictEqual(refund.candidate, review.candidate)
    || !failure || refund.infrastructureDigest !== failure.digest || !isDeepStrictEqual(refund.evidence, failure.evidence)
    || refund.sessionID !== review.sessionID || !isDeepStrictEqual(evidence, refund.evidence) || evidence.reason !== refund.reason
    || refund.inputID !== (input?.id ?? null) || refund.inputDigest !== (input?.digest ?? null)
    || input && (input.digest !== recordDigest(input.payload) || input.reviewID !== reviewID || input.identityHash !== review.identityHash || input.status === "completed")
    || evidence.userID !== (input?.messageID ?? null) || refund.noDispatch !== (!input || dispatchedAt === null)
    || !Number.isSafeInteger(refund.ordinal) || refund.ordinal < 1 || refund.ordinal > review.round
    || ordinal >= 0 && refund.ordinal !== ordinal + 1
    || !(refund.stopAt === null && refund.noDispatch && review.sessionID === null
      || Number.isSafeInteger(refund.stopAt) && refund.stopAt > 0 && (refund.noDispatch || refund.stopAt >= dispatchedAt))
    || !Number.isSafeInteger(refund.createdAt) || refund.createdAt < (refund.stopAt ?? review.createdAt)
    || await standingVerdict(store, review) || await readReviewFailure(store, reviewID))
    throw new Error("Damaged immutable infrastructure review refund")
  return refund
}

// An infrastructure-ended candidate waits for an explicit new review. This is
// derived evidence for notices and status, never new task execution authority.
export async function blockedReviewRefund(store, task) {
  if (task.state !== "waiting-review" || task.reviewID || !task.candidate || Date.now() >= task.deadlineAt) return
  const reviewID = task.reviewRefunds?.at(-1)
  if (!reviewID) return
  const refund = await readReviewRefund(store, reviewID)
  if (!refund || refund.taskID !== task.id) throw new Error("Task infrastructure refund evidence is missing")
  if (refund.round === task.counters.reviewRounds && isDeepStrictEqual(refund.candidate, task.candidate)) return refund
}
