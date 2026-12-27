import { recordDigest } from "./record-digest.js"
import { readReview, readReviewVerdict } from "./team-review-record.js"
import { reviewCredit } from "./extend-credit.js"

const reviewID = (id) => typeof id === "string" && /^review-[a-f0-9]{32}$/.test(id)

export function validateReviewHistory(history, attempts) {
  if (history === undefined) return
  if (!Array.isArray(history) || history.length !== attempts || new Set(history).size !== history.length || history.some((id) => !reviewID(id)))
    throw new Error("Damaged immutable review attempt history")
}

// Older tasks predate the atomic history index. Ignore admissions that were
// merely published before a crash: only a bound pointer or execution can adopt
// a historical attempt. Ambiguity refuses rather than resetting its allowance.
export async function legacyReviewHistory(store, task) {
  const history = new Map()
  for (const name of await store.records("reviews").list({ namesOnly: true })) {
    const review = await store.records("reviews").read(name)
    if (review?.taskID !== task.id || review.round > task.counters.reviewRounds) continue
    if (!reviewID(review.id) || name !== `${review.id}.json` || !Number.isSafeInteger(review.round) || review.round < 1)
      throw new Error("Damaged legacy review attempt history")
    const committed = review.id === task.reviewID || await store.records("review-runners").read(name)
      || await store.records("review-inputs").read(name) || await store.records("review-refunds").read(name)
    if (!committed) continue
    if (history.has(review.round) && history.get(review.round) !== review.id) throw new Error("Ambiguous legacy review attempt history")
    history.set(review.round, review.id)
  }
  if (history.size !== task.counters.reviewRounds) throw new Error("Incomplete legacy review attempt history")
  const ids = Array.from({ length: task.counters.reviewRounds }, (_, index) => history.get(index + 1))
  validateReviewHistory(ids, task.counters.reviewRounds)
  return ids
}

// The fixes a task's coder was given after the merge gate's checks or setup failed on its approved
// candidate (fix intents from source test or setup) up to its current editing epoch. An approval is
// no content rejection (contentRejections), so these never used a review round, and only the task's
// deadline bounded approve → gate fails → fix. They are bounded by team.reviewRounds on their own.
export async function gateFixes(store, task) {
  const records = store.records("fix-intents")
  const names = (await records.list({ namesOnly: true })).filter((name) => name.startsWith(`${task.id}-`))
  const intents = await Promise.all(names.map((name) => records.read(name)))
  return intents.filter((intent) => ["test", "setup"].includes(intent?.payload?.source) && intent.payload.writeEpoch <= task.writeEpoch).length
}

// Derived from immutable review evidence, never from a model's prose or the
// task's gross attempt counter. This lookup performs no native or Git I/O.
export async function contentRejections(store, task) {
  const rejected = []
  for (const [index, id] of task.reviewHistory.entries()) {
    const { review } = await readReview(store, id, { active: false, deadline: false })
    if (review.taskID !== task.id || review.round !== index + 1) throw new Error("Review attempt history changed identity or order")
    const verdict = await readReviewVerdict(store, review)
    const input = await store.records("review-inputs").read(`${id}.json`)
    if (!verdict || verdict.approved || input?.status !== "completed") continue
    // Within the input's due time: its frozen deadline moved by its credit and fresh time windows.
    const { due } = await reviewCredit(store.records, review, input)
    if (input.stage !== "frozen" || input.reviewID !== id || input.identityHash !== review.identityHash || input.digest !== recordDigest(input.payload)
      || input.messageID !== verdict.userID || input.payload?.sessionID !== review.sessionID
      || !Number.isSafeInteger(input.completedAt) || !Number.isSafeInteger(input.deadlineAt)
      || input.completedAt >= due || verdict.createdAt >= due
      || !/^[\w-]{1,200}$/.test(input.assistantID ?? "")
      || await store.records("review-timeouts").read(`${id}.json`)) throw new Error("Damaged completed content rejection evidence")
    rejected.push(id)
  }
  return rejected
}
