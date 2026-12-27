import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamEventPlugin } from "./session-events.js"
import { buildConfig } from "../../src/config.js"
import { createReviewExecution } from "../../src/team-review-execution.js"
import { createReviewRunner } from "../../src/team-review-runner.js"
import { HOST } from "../../src/lock.js"
import { reviewTask } from "./review-task.js"
import { attachSession } from "../../src/team-attach.js"

export async function orphanReview(t, { mode = "unchanged", openRoot = true } = {}) {
  const lifecycle = {}
  t.after(async () => {
    lifecycle.gate?.resolve()
    await lifecycle.hooks?.dispose?.()
    if (lifecycle.runner) await lifecycle.runner.wait(lifecycle.reviewID)
    for (const ticket of [lifecycle.otherTicket, lifecycle.originalTicket].filter(Boolean))
      await lifecycle.execution.release(ticket, { interrupted: true }).catch(() => {})
  })
  const setup = await reviewTask(t)
  await setup.state("reviewing")
  const execution = lifecycle.execution = createReviewExecution(setup.store)
  const held = await execution.acquire(setup.review.id)
  lifecycle.originalTicket = held.ticket
  await execution.confirmSession(held.ticket, { id: "ses_review", directory: setup.review.directory,
    parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory,
    agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const input = await execution.admit(held.ticket, { text: "Original frozen review", system: "Original reviewer system", planNotes: false })
  await execution.dispatch(held.ticket)
  await execution.bind(await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory }),
    { partID: input.payload.parts[0].id, messageID: "msg_original_review" })
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  const ended = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })) })
  assert.deepEqual(ended, { code: 0, signal: null })
  const original = await execution.inspect(setup.review.id)
  await setup.store.records("review-runners").write(`${setup.review.id}.json`, {
    ...original.record, pid: child.pid, host: HOST, token: randomUUID(), status: "active",
  })
  const before = await execution.inspect(setup.review.id)
  const obstruction = mode === "early-notice-io"
    ? path.join(setup.store.directory, "review-resume-failures", setup.task.id)
    : path.join(setup.store.directory, "mail", `coordinator-${setup.coordinator.sessionID}`, "pending-delivery.json")
  const state = { raced: false, armed: false, resumeCalls: 0, readFaults: 0, mainPrompts: 0, reviewerPrompts: 0, aborts: 0, allowCancel: false, externalStarts: 0 }
  const store = { ...setup.store, records(group) {
    const records = setup.store.records(group)
    if (group !== "reviews") return records
    return { ...records, async read(...args) {
      if (!state.armed) return records.read(...args)
      state.armed = false
      state.readFaults++
      if (!state.raced && mode === "terminal") {
        state.raced = true
        const task = await setup.store.task(setup.task.id)
        await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
      }
      if (!state.raced && mode === "new-owner") {
        state.raced = true
        const next = await execution.acquireForRun(setup.review.id)
        assert.equal(next.acquired, true)
        lifecycle.otherTicket = next.ticket
      }
      if (!state.raced && mode === "publication-failure") {
        state.raced = true
        await mkdir(obstruction, { recursive: true })
      }
      if (!state.raced && mode === "early-notice-io") {
        state.raced = true
        await mkdir(path.dirname(obstruction), { recursive: true })
        await writeFile(obstruction, "Private metadata obstruction")
      }
      const error = new Error("Fixture transient review metadata read failed")
      error.code = "EIO"
      throw error
    } }
  } }
  lifecycle.gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const client = { session: {
    status: async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } }),
    promptAsync: async () => { state.mainPrompts++; return { data: true } },
    prompt: async () => { state.reviewerPrompts++; assert.fail("a refusal must not dispatch review input") },
    abort: async () => { state.aborts++; assert.equal(state.allowCancel, true, "a metadata refusal does not authorize abort"); return { data: true } },
    // The root also looks up sessions' parents (the coordinator is a main session); only the
    // reviewer's own session is the held job.
    get: async (request) => {
      if (request?.path?.id !== "ses_review") return { data: { id: request?.path?.id } }
      assert.equal(mode, "busy")
      entered.resolve()
      await lifecycle.gate.promise
      throw new Error("Review finished without a structured verdict: private busy-job control")
    },
  } }
  const runner = lifecycle.runner = createReviewRunner({ store, client, readRegistry: async () => setup.registry })
  lifecycle.reviewID = setup.review.id
  const resume = runner.resume
  runner.resume = async (...args) => {
    state.resumeCalls++
    if (mode === "busy") {
      if (!state.externalStarts) {
        state.externalStarts++
        assert.equal((await resume(...args)).started, true, "a concurrent real driver holds the job")
      }
      return resume(...args)
    }
    state.armed = true
    return resume(...args)
  }
  const options = buildConfig(setup.registry, "/tmp/unused-orphan-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const open = async () => { lifecycle.hooks = await teamEventPlugin({ directory: setup.workspace, client }, options); return lifecycle.hooks }
  if (openRoot) await open()
  return { ...setup, execution, runner, before, state, obstruction, open,
    // settle: false returns once the event is delivered, not when the work it started ends (a held job).
    idle: async ({ settle = true } = {}) => {
      await attachSession(setup.store, setup.coordinator.sessionID)
      const value = { event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }
      return settle ? lifecycle.hooks.event(value) : lifecycle.hooks.dispatch(value).delivered
    },
    dispose: () => lifecycle.hooks?.dispose?.(), tool: () => lifecycle.hooks.tool,
    entered: entered.promise, release: () => lifecycle.gate.resolve(),
    retain: (ticket) => { lifecycle.otherTicket = ticket } }
}
