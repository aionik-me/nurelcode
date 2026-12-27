import { createReviewExecution } from "../../src/team-review-execution.js"
import { bindReviewInput } from "../../src/team-review-input.js"
import { reviewTask } from "./review-task.js"

export async function completedReview(t, { approved = true, complete = true } = {}) {
  const setup = await reviewTask(t, { reviewRounds: 1 })
  const execution = createReviewExecution(setup.store)
  const owned = await execution.acquire(setup.review.id)
  t.after(() => execution.release(owned.ticket, { interrupted: true }).catch(() => {}))
  await setup.state("reviewing")
  const creation = await execution.beginCreation(owned.ticket)
  const session = { ...creation.intent, id: "ses_content_review" }
  await execution.confirmSession(owned.ticket, session)
  await setup.store.registerReviewer({ sessionID: session.id, directory: session.directory,
    agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const planned = await execution.admit(owned.ticket, { text: "Review the candidate", system: "Original review profile" })
  const frozen = await execution.freeze(owned.ticket, [])
  await execution.dispatch(owned.ticket)
  await bindReviewInput({ store: setup.store, reviewRunner: execution, directory: session.directory },
    { sessionID: session.id, agent: frozen.payload.agent, model: frozen.payload.model },
    { message: { id: "msg_content_user", role: "user", sessionID: session.id }, parts: planned.payload.parts })
  const actor = await setup.store.actor({ sessionID: session.id, directory: session.directory })
  await execution.verdict(actor, { userID: "msg_content_user", assistantID: "msg_verdict" },
    { approved, findings: approved ? "No findings" : "The ownership check is missing" })
  const finish = async () => {
    await execution.complete(owned.ticket, { userID: "msg_content_user", assistantID: "msg_content_final" })
    await execution.release(owned.ticket)
  }
  if (complete) await finish()
  return { ...setup, execution, finish }
}
