import { test } from "node:test"
import assert from "node:assert/strict"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { buildConfig } from "../src/config.js"
import { createTeamBroker } from "../src/team-broker.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { reviewTask } from "./fixtures/review-task.js"
import { attachSession } from "../src/team-attach.js"
import { readTeamLog } from "../src/team-log.js"
import { mkdir } from "node:fs/promises"
import path from "node:path"

test("auto integration wakes when review becomes ready after its coordinator already went idle", async (t) => {
  const setup = await reviewTask(t)
  const client = { session: {
    status: async () => ({ data: {} }),
    messages: async () => ({ data: [{ info: { id: "msg_coder_final", parentID: "msg_coder_user", role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Done" }] }] }),
  } }
  const broker = await createTeamBroker({ workspace: setup.workspace, client, readRegistry: async () => setup.registry })
  const held = await broker.runner.acquire(setup.task.id)
  t.after(() => broker.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  const input = await broker.runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original system" })
  await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: input.payload.parts[0].id, messageID: "msg_coder_user" })
  await broker.runner.complete(held.ticket, input.id, { assistantID: "msg_coder_final" })
  await broker.runner.release(held.ticket)
  const options = buildConfig(setup.registry, "/tmp/unused-wake-probe-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // A terminal UI shows the coordinator: the root starts turns only for attached sessions.
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  const idle = (sessionID) => hooks.event({ event: { type: "session.idle", properties: { sessionID } } })
  assert.equal(setup.task.snapshot.team.merge, "auto")
  await idle(setup.coordinator.sessionID)
  assert.equal((await setup.store.records("integration-queue").list()).length, 0, "coordinator went idle before review was ready")
  const main = await setup.git(["rev-parse", "HEAD"])

  await setup.state("reviewing")
  const execution = createReviewExecution(setup.store)
  const owner = await execution.acquire(setup.review.id)
  await execution.confirmSession(owner.ticket, { id: "ses_review", directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const reviewInput = await execution.admit(owner.ticket, { text: "Review", system: "Frozen review system", planNotes: false })
  await execution.dispatch(owner.ticket)
  const actor = await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory })
  await execution.bind(actor, { partID: reviewInput.payload.parts[0].id, messageID: "msg_review_user" })
  await execution.verdict(actor, { userID: "msg_review_user", assistantID: "msg_verdict" }, { approved: true, findings: "No findings" })
  await execution.complete(owner.ticket, { userID: "msg_review_user", assistantID: "msg_review_final" })
  await execution.release(owner.ticket)
  await setup.state("approved")
  await setup.state("testing")
  const check = await createReviewChecks({ store: setup.store }).execute(setup.review.id, "test")
  assert.equal(check.status, "passed")
  await setup.state("ready")
  await broker.verifySettled(setup.coordinator, setup.task.id)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), main)

  await idle("ses_review")
  await idle(setup.task.sessionID)
  const afterChildren = (await setup.store.task(setup.task.id)).state
  const queuedAfterChildren = (await setup.store.records("integration-queue").list()).length
  // A second coordinator idle is the control: no new candidate, review, check,
  // permissions or native evidence is introduced to make integration succeed.
  await idle(setup.coordinator.sessionID)
  assert.equal((await setup.store.task(setup.task.id)).state, "merged", "the control proves all integration prerequisites were already valid")
  const request = await setup.store.records("integration-queue").read(`${setup.task.id}.json`)
  assert.equal(request.status, "merged")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), setup.task.candidate.commit)
  assert.equal(afterChildren, "merged", `a ready auto task must wake without another coordinator turn; ${queuedAfterChildren} queue records after child events`)
})

// One pass runs at a time, so a stage that threw or never settled stopped every later resume, merge and
// wake, and its error went nowhere. A failing stage is now logged, once, and the pass goes on.
test("a sweep stage that fails is logged once to the team log and the pass goes on past it", async (t) => {
  const setup = await reviewTask(t)
  const client = { session: { status: async () => ({ data: {} }), messages: async () => ({ data: [] }) } }
  const options = { ...buildConfig(setup.registry, "/tmp/unused-wake-probe-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1], sweepStageMs: 500 }
  await attachSession(setup.store, setup.coordinator.sessionID)
  // An unsafe record path stops enumeration. A single malformed JSON file
  // is isolated by the queue itself (team-merge-safety.test.js).
  await mkdir(path.join(setup.store.directory, "integration-queue", `${setup.task.id}.json`), { recursive: true })
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  const idle = (sessionID) => hooks.event({ event: { type: "session.idle", properties: { sessionID } } })
  await idle(setup.coordinator.sessionID)
  await idle(setup.coordinator.sessionID)
  const notes = (await readTeamLog(setup.store.directory)).filter((entry) => /^The team sweep's merge queue stage failed: /.test(entry.detail ?? ""))
  assert.equal(notes.length, 1, "logged once while it fails the same way")
  assert.match(notes[0].detail, /Invalid team record/)
})
