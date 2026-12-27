import { createHash } from "node:crypto"
import { extendWithin } from "./reply-lifetime.js"

// Two team deadlines are fixed when their work is sent, and no clock may spend them while the model
// thinks: a detached reviewer's frozen input deadline (its dispatch plus the reviewer's time, never past
// its task's) and a council member's turn job deadline (its dispatch plus the turn time). Each stays as
// it was fixed. Beside it a durable credit records the time its session spent inside a nurel gateway's
// extend replies that held to their contract's safety net (src/reply-lifetime.js extendWithin), and the
// job is due at its deadline plus that credit. The process that carried the session's requests earns
// the credit, up to now, whenever it reads the job under the store lock; a restart, or another process,
// reads what was earned. A credit is an explicit, bounded addition: never more than the time since its
// job began up to the moment it accounts to (through), and a hung reply earns nothing after its breach.
// A reviewer's time window (its --timeout-ms, a time the user set) is a coder's: its frozen input
// deadline ends the first, and one it made progress in is followed by a fresh one, decided at that
// window's end by the review driver (src/team-review-runner.js, src/team-budget.js reviewerWindow).
// review-windows/<review>.json, naming the input as its credit does, keeps the time those fresh windows
// added (ms, whole windows), when the latest began (through) and the calls its windows saw (seen).
// A library: records is the team store's record folders (store.records, or a transaction's).

const sha = (value) => createHash("sha256").update(value).digest("hex")

/**
 * A review input's credit: { ms, through, window, extended, due }, from review-credits/<review>.json,
 * which names the input it belongs to (its id and digest) and the review's session, and its fresh time
 * windows (window: reviewWindow). extended is all its due moved past the frozen deadline: ms and the
 * window's. due is the input's frozen deadline plus extended, never past the task's own deadline. An
 * input not dispatched yet has no deadline to credit.
 */
export async function reviewCredit(records, review, input) {
  const start = input.dispatchedAt === undefined ? input.createdAt : input.dispatchedAt
  if (start === null) return { ms: 0, through: null, window: { ms: 0, through: null, seen: [] }, extended: 0, due: input.deadlineAt }
  const credit = checked(await records("review-credits").read(`${review.id}.json`), reviewIdentity(review, input), start, "review")
  return credited(review, input, credit, await reviewWindow(records, review, input, start))
}

/**
 * The same, after this process adds what its session earned since the credit's through, up to now: the
 * record is written when that is more than nothing. A finished input earns nothing more.
 */
export async function earnReviewCredit(records, review, input, now = Date.now()) {
  const credit = await reviewCredit(records, review, input)
  const earned = credit.through === null || input.status === "completed" || !review.sessionID ? 0 : extendWithin(review.sessionID, credit.through, now)
  if (earned <= 0) return credit
  const next = { ms: credit.ms + earned, through: now }
  await records("review-credits").write(`${review.id}.json`, { version: 1, ...reviewIdentity(review, input), ...next })
  return credited(review, input, next, credit.window)
}

/**
 * A fresh time window for a reviewer whose window, the one that began at from, ended while it made
 * progress (src/team-review-runner.js): its due moves one window (its --timeout-ms) later, never past
 * the task's deadline, and the window begins at through with the calls seen so far. A window another
 * decision already followed is left as it is. Resolves the credit, as reviewCredit does.
 */
export async function extendReviewWindow(records, review, input, { from, through, seen }) {
  const credit = await reviewCredit(records, review, input)
  if (credit.window.through !== from) return credit
  const window = { ms: credit.window.ms + review.reviewer.snapshot.bounds.timeoutMs, through, seen }
  await records("review-windows").write(`${review.id}.json`, { version: 1, ...reviewIdentity(review, input), ...window })
  return credited(review, input, credit, window)
}

const credited = (review, input, credit, window) => ({ ms: credit.ms, through: credit.through, window, extended: credit.ms + window.ms,
  due: Math.min(review.taskDeadlineAt, input.deadlineAt + credit.ms + window.ms) })

// A review input's fresh time windows: { ms, through, seen }, or none yet (the first window began at
// the input's dispatch, start). Anything else is damage, never a window.
async function reviewWindow(records, review, input, start) {
  const record = await records("review-windows").read(`${review.id}.json`)
  if (!record) return { ms: 0, through: start, seen: [] }
  const identity = reviewIdentity(review, input)
  const windowMs = review.reviewer.snapshot.bounds.timeoutMs
  if (record.version !== 1 || Object.keys(record).length !== Object.keys(identity).length + 4
    || Object.entries(identity).some(([key, value]) => record[key] !== value)
    || !Number.isSafeInteger(record.through) || record.through < start || !Number.isSafeInteger(record.ms) || record.ms < windowMs || record.ms % windowMs !== 0
    || !Array.isArray(record.seen) || record.seen.some((call) => !/^[a-f0-9]{32}$/.test(call)))
    throw new Error("Damaged review time window")
  return { ms: record.ms, through: record.through, seen: record.seen }
}

/**
 * A council job's credit: { ms, through, due }, from council-credits/<session>/<message>.json, which
 * names the job's session and turn message. due is the job's fixed deadline plus ms.
 */
export async function councilCredit(records, job) {
  const credit = checked(await records(councilFolder(job)).read(`${sha(job.messageID)}.json`), councilIdentity(job), job.admittedAt, "council job")
  return { ...credit, due: job.deadlineAt + credit.ms }
}

/** The same, after this process adds what the job's session earned since the credit's through, up to now. */
export async function earnCouncilCredit(records, job, now = Date.now()) {
  const credit = await councilCredit(records, job)
  const earned = extendWithin(job.sessionID, credit.through, now)
  if (earned <= 0) return credit
  const next = { ms: credit.ms + earned, through: now }
  await records(councilFolder(job)).write(`${sha(job.messageID)}.json`, { version: 1, ...councilIdentity(job), ...next })
  return { ...next, due: job.deadlineAt + next.ms }
}

const reviewIdentity = (review, input) => ({ reviewID: review.id, inputID: input.id, inputDigest: input.digest, sessionID: review.sessionID })
const councilIdentity = (job) => ({ sessionID: job.sessionID, messageID: job.messageID })
const councilFolder = (job) => `council-credits/${sha(job.sessionID)}`

// A credit record checked against the job it must name and the job's start: { ms, through }, or
// nothing earned yet (through the start) without one. Anything else is damage, never a credit.
function checked(record, identity, start, kind) {
  if (!record) return { ms: 0, through: start }
  if (record.version !== 1 || Object.keys(record).length !== Object.keys(identity).length + 3
    || Object.entries(identity).some(([key, value]) => record[key] !== value)
    || !Number.isSafeInteger(record.through) || record.through < start
    || !Number.isSafeInteger(record.ms) || record.ms < 0 || record.ms > record.through - start)
    throw new Error(`Damaged ${kind} extend credit`)
  return { ms: record.ms, through: record.through }
}
