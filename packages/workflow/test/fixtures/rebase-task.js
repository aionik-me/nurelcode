import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createTaskRebases } from "../../src/team-rebase.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { createReviewExecution } from "../../src/team-review-execution.js"
import { createReviewChecks } from "../../src/team-review-checks.js"
import { reviewTask } from "./review-task.js"

// Existing lifecycle cases exercise forced fresh reviews; carrier cases opt in
// explicitly, while configuration tests verify the production default.
export async function rebaseTask(t, { complete = true, approved = true, afterPhase, wrap = (store) => store, candidateCommits = [], baseText, candidateText, setupCommand, reviewRounds, rebaseReview = "always", merge, runCheck,
  godot, baseFiles, candidateFiles, shared, agent, sessionID, testCommand, checkEnv, beforeChecks, items, scope, taskTimeoutMs, reviewSession = "ses_review" } = {}) {
  const setup = await reviewTask(t, { candidateCommits, baseText, candidateText, setupCommand, reviewRounds, rebaseReview, merge, godot, baseFiles, candidateFiles, shared, agent, sessionID, testCommand, items, scope, taskTimeoutMs })
  const client = { session: {
    status: async () => ({ data: {} }),
    messages: async (args) => args.path.id === reviewSession ? ({ data: [{ info: { id: "msg_review_final", parentID: "msg_review_user", role: "assistant", agent: setup.review.reviewer.agent, sessionID: reviewSession,
      providerID: setup.review.reviewer.snapshot.model.providerID, modelID: setup.review.reviewer.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Approved" }] }] }) : ({ data: [{ info: { id: "msg_coder_final", parentID: "msg_coder_user", role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Done" }] }] }),
  } }
  const broker = await createTeamBroker({ workspace: setup.workspace, client, readRegistry: async () => setup.registry })
  const held = await broker.runner.acquire(setup.task.id)
  t.after(() => broker.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  const input = await broker.runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original system" })
  await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: input.payload.parts[0].id, messageID: "msg_coder_user" })
  if (complete) {
    await broker.runner.complete(held.ticket, input.id, { assistantID: "msg_coder_final" })
    await broker.runner.release(held.ticket)
  }
  await beforeChecks?.(setup)
  if (setupCommand) await createReviewChecks({ store: setup.store, run: runCheck }).execute(setup.review.id, "setup")
  await setup.state("reviewing")
  const execution = createReviewExecution(setup.store)
  const owner = await execution.acquire(setup.review.id)
  await execution.confirmSession(owner.ticket, { id: reviewSession, directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
  await setup.store.registerReviewer({ sessionID: reviewSession, directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const reviewInput = await execution.admit(owner.ticket, { text: "Review", system: "Frozen review system", planNotes: false })
  await execution.dispatch(owner.ticket)
  const actor = await setup.store.actor({ sessionID: reviewSession, directory: setup.review.directory })
  await execution.bind(actor, { partID: reviewInput.payload.parts[0].id, messageID: "msg_review_user" })
  await execution.verdict(actor, { userID: "msg_review_user", assistantID: "msg_verdict" }, { approved, findings: approved ? "No findings" : "Reject this candidate" })
  await execution.complete(owner.ticket, { userID: "msg_review_user", assistantID: "msg_review_final" })
  await execution.release(owner.ticket)
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store, run: runCheck, ...(checkEnv ? { env: checkEnv } : {}) }).execute(setup.review.id, "test")
  await setup.state("ready")
  const advance = async ({ conflict = false } = {}) => {
    const file = conflict ? "src/api/app.js" : "parallel.txt"
    await writeFile(path.join(setup.workspace, file), "Other coder's main change\n")
    await setup.git(["add", file])
    await setup.git(["commit", "-qm", "other coder merge"])
  }
  const store = wrap(setup.store)
  const publisher = createTaskRebases({ store, broker, afterPhase, ...(runCheck ? { checks: createReviewChecks({ store, run: runCheck }) } : {}) })
  const prepare = () => publisher.prepare(setup.coordinator, setup.task.id)
  const run = (id) => publisher.run(setup.coordinator, id)
  return { ...setup, client, broker, publisher, prepare, run, advance, check }
}
