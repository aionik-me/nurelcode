import { createTeamBroker } from "../../src/team-broker.js"
import { createReviewExecution } from "../../src/team-review-execution.js"
import { createReviewChecks } from "../../src/team-review-checks.js"
import { createTaskRebases } from "../../src/team-rebase.js"
import { reviewTask } from "./review-task.js"
import { commandResult } from "./command-result.js"
import { prepareFlakyTestNotice } from "../../src/team-reminders.js"

// Real private Git/store/broker/rebase implementations. Only native transport and
// command completion are fixture data; no inference or shell group is started.
export async function multiReviewTasks(t, { count = 3, afterPhase, rebaseReview = "always", runCheck = async () => commandResult() } = {}) {
  const sessions = new Map()
  const client = { session: { status: async () => ({ data: {} }), messages: async (request) => ({ data: sessions.get(request.path.id) ?? [] }) } }
  const tasks = []
  const first = await reviewTask(t, { agent: "coder-a", sessionID: "ses_coder_a", rebaseReview })
  const broker = await createTeamBroker({ workspace: first.workspace, client, readRegistry: async () => first.registry })
  const execution = createReviewExecution(first.store)
  const checks = createReviewChecks({ store: first.store, run: runCheck })
  for (let index = 0; index < count; index++) {
    const setup = index === 0 ? first : await reviewTask(t, { shared: first, agent: `coder-${index}`, sessionID: `ses_coder_${index}`,
      candidateText: "base\n", candidateFiles: { [`part-${index}.js`]: `export const part${index} = ${index}\n` }, rebaseReview })
    const coderUser = `msg_coder_user_${index}`
    const coderFinal = `msg_coder_final_${index}`
    const reviewUser = `msg_review_user_${index}`
    const reviewFinal = `msg_review_final_${index}`
    const reviewSession = `ses_review_${index}`
    const held = await broker.runner.acquire(setup.task.id)
    const input = await broker.runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original coder system" })
    await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: input.payload.parts[0].id, messageID: coderUser })
    await broker.runner.complete(held.ticket, input.id, { assistantID: coderFinal })
    await broker.runner.release(held.ticket)
    sessions.set(setup.task.sessionID, [{ info: { id: coderFinal, parentID: coderUser, role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Done" }] }])
    await setup.state("reviewing")
    const owner = await execution.acquire(setup.review.id)
    await execution.confirmSession(owner.ticket, { id: reviewSession, directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
    await setup.store.registerReviewer({ sessionID: reviewSession, directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
    const planned = await execution.admit(owner.ticket, { text: "Review exact candidate", system: "Original review system", planNotes: false })
    await execution.dispatch(owner.ticket)
    const actor = await setup.store.actor({ sessionID: reviewSession, directory: setup.review.directory })
    await execution.bind(actor, { partID: planned.payload.parts[0].id, messageID: reviewUser })
    await execution.verdict(actor, { userID: reviewUser, assistantID: `msg_verdict_${index}` }, { approved: true, findings: "No findings" })
    await execution.complete(owner.ticket, { userID: reviewUser, assistantID: reviewFinal })
    await execution.release(owner.ticket)
    sessions.set(reviewSession, [{ info: { id: reviewFinal, parentID: reviewUser, role: "assistant", agent: setup.review.reviewer.agent, sessionID: reviewSession,
      providerID: setup.review.reviewer.snapshot.model.providerID, modelID: setup.review.reviewer.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Approved" }] }])
    await setup.state("approved")
    await setup.state("testing")
    const checked = await checks.execute(setup.review.id, "test")
    if (checked.flaky === true) await prepareFlakyTestNotice(setup.store, await setup.store.task(setup.task.id))
    await setup.state("ready")
    tasks.push(await setup.store.task(setup.task.id))
  }
  const rebases = createTaskRebases({ store: first.store, broker, afterPhase, checks })
  return { ...first, tasks, broker, rebases, client }
}
