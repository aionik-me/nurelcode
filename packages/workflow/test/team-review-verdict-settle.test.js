import { test } from "node:test"
import assert from "node:assert/strict"
import { scheduler } from "node:timers/promises"
import { createReviewRunner } from "../src/team-review-runner.js"
import { bindReviewInput, reviewToolEvidence } from "../src/team-review-input.js"
import { reviewTask } from "./fixtures/review-task.js"
import { readOutcomes, recordOutcomes } from "../src/team-outcomes.js"
import { pauseTeam } from "../src/team-pause.js"
import { buildConfig } from "../src/config.js"
import { attachSession } from "../src/team-attach.js"
import { teamEventPlugin } from "./fixtures/session-events.js"

// A reviewer that records its verdict and whose closing reply then ends badly: `ending` is "error"
// (the provider answers it with a 503), "park" (the reply runs until aborted, as the pause's
// parkReview aborts it) or "lost" (the reply was aborted, as interrupt() aborts it when the user quits,
// and the process never saw the answer: the review's recovery finds the aborted final). "refused" is
// a 503 before any verdict was recorded; "silent" a reviewer that answers every prompt without one.
async function setupReview(t, ending) {
  const setup = await reviewTask(t, {})
  const native = { sessions: [], messages: [], prompts: 0, busy: false, aborted: Promise.withResolvers() }
  const calls = []
  const client = { session: {
    async list() { return { data: native.sessions } },
    async get(request) { return { data: native.sessions.find((session) => session.id === request.path.id) } },
    async status() { return { data: native.busy ? { ses_review: { type: "busy" } } : {} } },
    async abort() { calls.push("abort"); native.busy = false; native.aborted.resolve(); return { data: true } },
    async create(request) {
      const session = { id: "ses_review", directory: request.query.directory, ...request.body }
      native.sessions.push(session)
      return { data: session }
    },
    async messages(request) { return { data: request.query.limit ? native.messages.slice(-request.query.limit) : native.messages } },
    async prompt(request) {
      calls.push("prompt"); native.prompts++
      const output = { message: { id: request.body.messageID ?? (native.prompts === 1 ? "msg_review" : `msg_review_${native.prompts}`), role: "user", sessionID: request.path.id, model: request.body.model }, parts: request.body.parts }
      await bindReviewInput({ store: setup.store, reviewRunner: runner.execution, directory: request.query.directory }, { sessionID: request.path.id, agent: request.body.agent, model: request.body.model }, output)
      if (!native.messages.some((message) => message.info.id === output.message.id)) native.messages.push({ info: output.message, parts: output.parts })
      const info = { role: "assistant", sessionID: request.path.id, parentID: output.message.id, agent: request.body.agent,
        providerID: request.body.model.providerID, modelID: request.body.model.modelID }
      if (!["refused", "silent"].includes(ending)) {
        native.messages.push({ info: { ...info, id: "msg_reviewer", time: {} }, parts: [{ type: "tool", tool: "workflow_review_verdict", callID: "call_verdict", state: { status: "running" } }] })
        const actor = await setup.store.actor({ sessionID: request.path.id, directory: request.query.directory })
        const evidence = await reviewToolEvidence({ reviewRunner: runner.execution, client }, actor, { tool: "workflow_review_verdict", callID: "call_verdict" })
        await runner.execution.verdict(actor, evidence, { approved: true, findings: "No findings" })
      }
      if (ending === "park") {
        native.busy = true
        await native.aborted.promise
      }
      const error = ["error", "refused"].includes(ending) ? { name: "APIError", data: { message: "Service unavailable", statusCode: 503, isRetryable: true } }
        : { name: "MessageAbortedError", data: { message: "Aborted" } }
      const final = { info: { ...info, id: native.prompts === 1 ? "msg_final" : `msg_final_${native.prompts}`, time: { created: Date.now(), completed: Date.now() },
        ...ending === "silent" ? { finish: "stop" } : { error } }, parts: [{ type: "text", text: "Approved; closing" }] }
      native.messages.push(final)
      if (ending === "lost") throw new Error("NurelCode stopped before the reply's answer arrived")
      return { data: final }
    },
  } }
  const runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry })
  return { ...setup, runner, native, calls, client, input: { taskID: setup.task.id, reviewer: "code-review" } }
}

test("a verdict whose closing reply the provider failed with a 503 settles: the task is ready, nothing is prompted again", async (t) => {
  const setup = await setupReview(t, "error")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  const state = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(state.input.status, "completed")
  assert.equal(state.input.assistantID, "msg_final")
  assert.equal(state.infrastructure, undefined)
  assert.equal(setup.native.prompts, 1)
})

test("a verdict whose closing reply the pause aborted settles once the abort ends the reply", async (t) => {
  const setup = await setupReview(t, "park")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  while (!setup.native.busy) await scheduler.yield()
  // What parkReview does (src/team-pause.js): abort the reviewer's turn, then wait for its run.
  await setup.client.session.abort({ path: { id: "ses_review" } })
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.state, "ready")
  assert.equal(setup.native.prompts, 1)
})

test("a verdict whose closing reply was aborted as NurelCode stopped settles on the review's recovery, without another prompt", async (t) => {
  const setup = await setupReview(t, "lost")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.match((await setup.runner.wait(requested.reviewID)).error, /stopped before/)
  const interrupted = await setup.runner.execution.inspect(requested.reviewID)
  assert.equal(interrupted.task.phase, "interrupted")
  assert.ok(interrupted.verdict)
  // Every recovery used to see the same aborted final and fail the same way; this one settles.
  assert.equal((await setup.runner.resume(setup.coordinator, requested.reviewID)).started, true)
  const result = await setup.runner.wait(requested.reviewID)
  assert.equal(result.error, undefined)
  assert.equal(result.recovered, true)
  assert.equal(result.state, "ready")
  assert.equal(setup.native.prompts, 1)
})

// A round that ended for a reason that is not the candidate's is refunded (src/team-review-refunds.js):
// the outcome main's capability card learns from counts only the rounds charged to the coder.
test("a review the provider failed before any verdict is refunded, and the task's outcome charges its coder no review round", async (t) => {
  const setup = await setupReview(t, "refused")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.equal((await setup.runner.wait(requested.reviewID)).refunded, true)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.counters.reviewRounds, 1)
  assert.deepEqual(task.reviewRefunds, [requested.reviewID])
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  assert.equal(await recordOutcomes(setup.store), 1)
  assert.equal((await readOutcomes(setup.store))[0].reviewRounds, 0)
})

// A review blocked without a verdict while the team pauses: the root starts a fresh one itself once the
// team resumes, so main is not told meanwhile to request one.
test("while the team pauses, main gets no notice to request a fresh review of a review blocked without a verdict", async (t) => {
  const setup = await setupReview(t, "silent")
  const requested = await setup.runner.request(setup.coordinator, setup.input)
  assert.equal((await setup.runner.wait(requested.reviewID)).blocked, true)
  assert.equal(setup.native.prompts, 2, "its one verdict reminder was sent")
  await pauseTeam(setup.store, { reason: "maintenance" })
  const options = buildConfig(setup.registry, "/tmp/unused-paused-review-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => root.dispose?.())
  await root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await root.dispose?.()
  const box = setup.store.records(`mail/coordinator-${setup.coordinator.sessionID}`)
  const mail = await Promise.all((await box.list()).map((name) => box.read(name)))
  assert.deepEqual(mail.filter((entry) => /is blocked without a structured verdict/.test(entry.body)), [])
  assert.equal((await setup.store.task(setup.task.id)).reviewID, null, "no fresh review started during the pause")
})
