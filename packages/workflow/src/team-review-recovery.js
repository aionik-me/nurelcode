import { recordDigest } from "./record-digest.js"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { readReview, readReviewVerdict } from "./team-review-record.js"
import { reviewCredit } from "./extend-credit.js"

export const VERDICT_REMINDER = "You ended without recording a structured verdict. Call workflow_review_verdict now with approved true or false and your actionable findings. Use the review you already performed; do not repeat it. A text verdict does not record approval. The original candidate, read-only permissions, request budget and deadline are unchanged."
const nativeID = (value) => typeof value === "string" && /^[\w-]{1,200}$/.test(value)

// Only the original completed native approval may resume post-review settlement.
// A carry has its own check queue and must never acquire a native reviewer.
export function completedNativeApproval(source) {
  return Boolean(source?.task && ["reviewing", "approved", "testing"].includes(source.task.state) && !source.task.approvalID
    && /^review-[a-f0-9]{32}$/.test(source.task.reviewID ?? "") && source.task.reviewID === source.review?.id
    && source.review.taskID === source.task.id && source.review.round === source.task.counters.reviewRounds
    && isDeepStrictEqual(source.review.candidate, source.task.candidate) && nativeID(source.review.sessionID)
    && source.input?.status === "completed" && source.input.reviewID === source.review.id && source.input.identityHash === source.review.identityHash
    && source.verdict?.approved === true && source.verdict.reviewID === source.review.id && source.verdict.identityHash === source.review.identityHash
    && source.verdict.userID === source.input.messageID)
}

export async function reviewRequestBudget(store, review, input) {
  const digest = (value) => createHash("sha256").update(value).digest("hex")
  const current = await store.records(`reviewer-jobs/${digest(review.sessionID)}`).read(`${digest(input.messageID)}.json`)
  if (current?.version !== 1 || current.sessionID !== review.sessionID || current.messageID !== input.messageID
    || current.limit !== review.reviewer.snapshot.bounds.modelRequests || current.deadlineAt !== input.deadlineAt
    || !Number.isSafeInteger(current.counters?.modelRequests) || current.counters.modelRequests < 0 || current.counters.modelRequests > current.limit)
    throw new Error("Damaged original reviewer request budget")
  return current
}

export async function hasVerdictReminderBudget(store, review, input) {
  const budget = await reviewRequestBudget(store, review, input)
  // A verdict tool call needs a closing generation to produce a verified native final.
  return budget.limit - budget.counters.modelRequests >= 2
}

// A reminder appends a native user; it never replaces the original frozen
// assignment or creates another reviewer job with a fresh request allowance.
export async function readVerdictReminder(store, review, input) {
  const reminder = await store.records("review-verdict-reminders").read(`${review.id}.json`)
  if (!reminder) return
  if (!input?.payload) throw new Error("Damaged immutable verdict reminder: original input missing")
  const payload = reminder.payload
  // Within the input's due time: its frozen deadline moved by its credit and fresh time windows.
  const { due } = await reviewCredit(store.records, review, input)
  if (reminder.version !== 1 || !["prepared", "dispatched", "bound"].includes(reminder.status)
    || reminder.digest !== recordDigest(payload) || !Number.isSafeInteger(reminder.createdAt)
    || reminder.createdAt < input.createdAt || reminder.createdAt >= due
    || payload?.reviewID !== review.id || payload.identityHash !== review.identityHash
    || payload.originalInputID !== input.id || payload.originalInputDigest !== input.digest
    || payload.originalMessageID !== input.messageID || !nativeID(input.messageID)
    || payload.deadlineAt !== input.deadlineAt || !nativeID(payload.sourceAssistantID)
    || !["sessionID", "directory", "agent", "model", "system"].every((key) => isDeepStrictEqual(payload[key], input.payload[key]))
    || payload.parts?.length !== 1 || !nativeID(payload.parts[0].id) || payload.parts[0].id === input.payload.parts[0].id
    || payload.parts[0].type !== "text" || payload.parts[0].text !== VERDICT_REMINDER
    || (reminder.status === "prepared" ? reminder.dispatchedAt !== null || reminder.messageID !== null
      : !Number.isSafeInteger(reminder.dispatchedAt) || reminder.dispatchedAt < reminder.createdAt || reminder.dispatchedAt >= due)
    || (reminder.status === "bound" ? !nativeID(reminder.messageID) || reminder.messageID === input.messageID : reminder.messageID !== null))
    throw new Error("Damaged immutable verdict reminder")
  return reminder
}

// Historical proof only. A separate current task/candidate check determines
// whether this failed round still blocks the sidebar or a coordinator notice.
export async function readReviewFailure(store, reviewID) {
  const failure = await store.records("review-failures").read(`${reviewID}.json`)
  if (!failure) return
  const { review, task } = await readReview(store, reviewID, { active: false, deadline: false })
  const input = await store.records("review-inputs").read(`${reviewID}.json`)
  const reminder = input && await readVerdictReminder(store, review, input)
  const { digest, ...payload } = failure
  const budgetExhausted = failure.reason === "missing-verdict-request-budget-exhausted"
  if (failure.version !== 1 || failure.status !== "failed" || !["missing-verdict-after-reminder", "missing-verdict-request-budget-exhausted"].includes(failure.reason)
    || digest !== recordDigest(payload) || failure.reviewID !== review.id || failure.taskID !== task.id
    || failure.identityHash !== review.identityHash || failure.round !== review.round
    || !isDeepStrictEqual(failure.candidate, review.candidate) || failure.sessionID !== review.sessionID
    || !input || input.stage !== "frozen" || input.status !== "bound" || input.digest !== recordDigest(input.payload)
    || failure.inputID !== input.id || failure.inputDigest !== input.digest || failure.deadlineAt !== input.deadlineAt
    || !reminder || failure.reminderDigest !== reminder.digest
    || (budgetExhausted ? reminder.status !== "prepared" || failure.nativeUserID !== input.messageID || failure.assistantID !== reminder.payload.sourceAssistantID
      || await hasVerdictReminderBudget(store, review, input)
      : reminder.status !== "bound" || failure.nativeUserID !== reminder.messageID || failure.assistantID === reminder.payload.sourceAssistantID)
    || !nativeID(failure.assistantID)
    || !Number.isSafeInteger(failure.stopAt) || failure.stopAt < (reminder.dispatchedAt ?? reminder.createdAt)
    || !Number.isSafeInteger(failure.createdAt) || failure.createdAt < failure.stopAt || failure.createdAt >= (await reviewCredit(store.records, review, input)).due
    || await readReviewVerdict(store, review)) throw new Error("Damaged immutable failed-review outcome")
  return { failure, task, review, input, reminder }
}

export async function blockedReviewFailure(store, task) {
  if (!task.reviewFailureID || task.reviewID || task.state !== "waiting-review") return
  const source = await readReviewFailure(store, task.reviewFailureID)
  if (!source || source.failure.taskID !== task.id || source.failure.round > task.counters.reviewRounds)
    throw new Error("Damaged task failed-review evidence")
  if (source.failure.round !== task.counters.reviewRounds || !isDeepStrictEqual(source.failure.candidate, task.candidate)) return
  return source
}

// Whether the root brings a review back, and why: "orphaned" when the NurelCode process that ran
// it ended (a restart or crash) and left its claim active, or the review never got a claim at all;
// "interrupted" when a stop released it unfinished. A review its owner still runs, one released
// after settling, and an approval that is not the original completed one are left alone. A review
// admitted under a minute ago may still be taking its first claim in this process.
export function reviewRecovery(source, live, now = Date.now()) {
  const task = source?.task
  if (!task || !source.review || task.reviewID !== source.review.id || task.approvalID) return
  if (task.state !== "reviewing" && task.state !== "waiting-review" && !completedNativeApproval(source)) return
  const record = source.record
  if (record?.status === "active") return live(record) ? undefined : "orphaned"
  if (!record) return task.state === "waiting-review" && now - source.review.createdAt >= 60000 ? "orphaned" : undefined
  if (record.status === "interrupted") return "interrupted"
}

// Minutes without reviewer progress (a turn: neither model output nor tool activity) before the
// root calls a review stalled; team.reviewStallMinutes in the registry changes it.
export const REVIEW_STALL_MINUTES = 20
// How much further the wall clock may move than the monotonic one between two looks (a clock
// correction) before the gap counts as the machine asleep.
const SLEPT_MS = 60000

// The root's watch on one review's progress. Everything a working reviewer changes is in the
// fingerprint: its claim, input, verdict nudge and verdict, the model requests its job has made and,
// for a turn this process runs (turn: src/team-watch.js turnActivity), its model output and tool
// activity, as a coder's turn is watched (turnStall): however long a reviewer streams or a tool runs,
// it is at work, and a running tool or a request waiting for its lane (busy) is work whatever its
// request's bounds say. A first look counts from the newest durable change (so a review left hours ago
// by an earlier process counts from then); a later change counts from when the root saw it. The model
// request the reviewer's session has open (open: src/reply-lifetime.js openRequest) is progress while
// its own bounds allow it, however long one prefill reads or one extend reply thinks; past them the
// review is stalled at once, and why says how, from when that breach began (one breach, one start,
// however many bytes a reply past its wall or budget still sends).
// monotonic (performance.now(), with now on the wall clock) lets a look tell time it did not watch:
// a gap since the last look as long as the stall bound (this process's thread blocked), or the wall
// clock moving on further than the monotonic one (the machine asleep: the monotonic clock stops in
// sleep, the wall clock does not). The quiet then counts from this look, not across the sleep.
export function reviewProgress(previous, source, requests, now, stallMs, open, turn, monotonic) {
  const unwatched = monotonic !== undefined && previous?.looked !== undefined
    && (monotonic - previous.looked >= stallMs || (now - previous.at) - (monotonic - previous.looked) >= SLEPT_MS)
  const last = unwatched ? { ...previous, since: now } : previous
  const looked = monotonic === undefined ? {} : { at: now, looked: monotonic }
  const record = source.record
  const input = source.input
  const fingerprint = JSON.stringify([source.task.state, source.task.phase, source.task.revision, record?.token ?? null, record?.status ?? null,
    record?.nativeStop?.status ?? null, input?.stage ?? null, input?.status ?? null, input?.messageID ?? null, source.reminder?.status ?? null,
    Boolean(source.verdict), requests ?? null, turn?.mark ?? null])
  const durable = Math.max(...[source.review.createdAt, record?.claimedAt, record?.nativeStop?.at, record?.releasedAt, input?.createdAt,
    input?.dispatchedAt, source.reminder?.createdAt, source.reminder?.dispatchedAt, source.verdict?.createdAt].filter(Number.isSafeInteger))
  const breach = turn?.busy ? undefined : open?.breach(now)
  if (breach) return { fingerprint, since: breach.since, stalled: true, why: breach.why, ...looked }
  const since = open || turn?.busy ? now : last?.fingerprint === fingerprint ? last.since : last ? now : Math.min(now, durable)
  return { fingerprint, since, stalled: now - since >= stallMs, ...looked }
}

// The root's record of a stalled review, shown by the Workflow and Mission views while it is the
// task's current review, and named in main's notice once its fresh reviews are used up
// (src/team-reminders.js notifyRefundedReview); why says how an extend reply stalled it. Damaged or
// foreign records read as none.
export async function readReviewStall(store, reviewID) {
  const stall = await store.records("review-stalls").read(`${reviewID}.json`).catch(() => undefined)
  if (stall?.version !== 1 || stall.reviewID !== reviewID || !Number.isSafeInteger(stall.since) || !Number.isSafeInteger(stall.at)
    || typeof stall.reason !== "string" || typeof stall.action !== "string" || stall.why !== undefined && typeof stall.why !== "string") return
  return stall
}
