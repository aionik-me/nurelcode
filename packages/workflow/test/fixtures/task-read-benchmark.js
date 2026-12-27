import { createHash, randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { reviewIdentity } from "../../src/team-review-record.js"
import { snapshot } from "./team-snapshot.js"
import { completedReview } from "./completed-review.js"

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")

// This is metadata for the real reader, seeded from one genuinely completed
// review protocol fixture. It dispatches no model request or shell test. Other
// writer/review directories need no Git checkout for these metadata-only reads.
export async function taskReadBenchmark(t) {
  const setup = await completedReview(t, { approved: false })
  const original = await setup.store.task(setup.task.id)
  const review = await setup.store.records("reviews").read(`${setup.review.id}.json`)
  const input = await setup.store.records("review-inputs").read(`${setup.review.id}.json`)
  const verdict = await setup.store.records("review-verdicts").read(`${setup.review.id}.json`)
  for (let index = 0; index < 60; index++) {
    const frozen = snapshot(`bench-${index}`)
    frozen.team.reviewRounds = 5
    const admitted = index === 0 ? original : await setup.store.createTask({ coordinator: setup.coordinator, snapshot: frozen,
      title: `Reader fixture task ${index}`, prompt: "Private metadata benchmark; no inference",
      baseCommit: original.baseCommit, baseTree: original.baseTree })
    await mkdir(admitted.worktree, { recursive: true })
    const bound = index === 0 ? admitted : await setup.store.bindSession(admitted.id, { revision: admitted.revision, sessionID: `ses_bench_coder_${index}` })
    const current = index === 0 ? bound : await setup.store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
    const candidate = { ...original.candidate, ref: `refs/nurel/candidates/${current.id}/${original.candidate.commit}` }
    const history = []
    for (let round = 1; round <= (index >= 50 ? 3 : 1); round++) {
      if (index === 0) { history.push(review.id); continue }
      const id = `review-${randomUUID().replaceAll("-", "")}`
      const at = current.createdAt + round * 10
      const sessionID = `ses_bench_review_${index}_${round}`
      const admission = { ...review, id, taskID: current.id, directory: `${setup.workspace}/.nurel/reviews/${id}`,
        taskSnapshotDigest: current.snapshotDigest, taskDeadlineAt: current.deadlineAt, candidate,
        base: { commit: current.baseCommit, tree: current.baseTree }, round, createdAt: at, sessionID }
      admission.identityHash = reviewIdentity(admission)
      const replace = value => JSON.parse(JSON.stringify(value).replaceAll(original.id, current.id).replaceAll(review.id, id)
        .replaceAll(review.sessionID, sessionID).replaceAll(review.identityHash, admission.identityHash)
        .replaceAll(original.snapshotDigest, current.snapshotDigest))
      const completed = replace(input)
      completed.payload.sessionID = sessionID
      completed.digest = hash(completed.payload)
      completed.messageID = `msg_bench_user_${index}_${round}`
      completed.assistantID = `msg_bench_final_${index}_${round}`
      completed.createdAt = at + 1
      completed.dispatchedAt = at + 2
      completed.completedAt = at + 5
      completed.deadlineAt = Math.min(current.deadlineAt, at + 2 + admission.reviewer.snapshot.bounds.timeoutMs)
      const approved = index >= 50 && index < 58 && round === 3 || index < 50 && index % 2 === 0
      await setup.store.records("reviews").write(`${id}.json`, admission)
      await setup.store.records("review-inputs").write(`${id}.json`, completed)
      await setup.store.records("review-verdicts").write(`${id}.json`, { ...replace(verdict), candidate, sessionID,
        identityHash: admission.identityHash, userID: completed.messageID, assistantID: `msg_bench_verdict_${index}_${round}`,
        approved, findings: approved ? "No findings" : "The fixture has a content rejection", createdAt: at + 4 })
      history.push(id)
    }
    const raw = await setup.store.records("tasks").read(`${current.id}.json`)
    await setup.store.records("tasks").write(`${current.id}.json`, { ...raw, state: index >= 58 ? "fixing" : "testing",
      phase: index >= 58 ? "fixing" : "testing", candidate: index >= 58 ? null : candidate,
      reviewID: index >= 58 ? null : history.at(-1), reviewHistory: history,
      counters: { ...raw.counters, reviewRounds: history.length, toolCalls: index } })
    if (index < 50) {
      const latest = await setup.store.task(current.id)
      await setup.store.transition(current.id, { revision: latest.revision, state: "cancelled", phase: "ended" })
    }
    if (index % 3 === 0) {
      const records = setup.store.records(index < 50 ? "archive" : "tasks")
      const { reviewHistory, ...legacy } = await records.read(`${current.id}.json`)
      await records.write(`${current.id}.json`, legacy)
    }
  }
  return { workspace: setup.workspace, coordinator: setup.coordinator.sessionID,
    expected: { tasks: 60, active: 10, archives: 50, reviews: 80, legacyHistories: 20 },
    scope: "Seeded reader metadata from the real completed-review fixture; no full native task pipeline or inference. No refund receipts in this performance fixture; targeted refund tests cover invalidation." }
}
