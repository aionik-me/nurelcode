import { test } from "node:test"
import assert from "node:assert/strict"
import { createReviewExecution, REVIEW_NOTE_LIMIT, REVIEW_NOTES_LIMIT } from "../src/team-review-execution.js"
import { COMMIT_MESSAGE_LIMIT } from "../src/team-worktree.js"
import { bindReviewInput, reviewFinalEvidence, reviewToolEvidence, reviewUserRoot } from "../src/team-review-input.js"
import { reviewTask } from "./fixtures/review-task.js"
import { createReviewAdmissions } from "../src/team-review-admission.js"
import { readReviewTimeout } from "../src/team-review-record.js"
import { scheduler } from "node:timers/promises"
import { readTaskApproval } from "../src/team-approval.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"

async function running(t, { dispatch = true, reviewTimeoutMs, reviewRounds, taskTimeoutMs, candidateFiles, prompt } = {}) {
  const setup = await reviewTask(t, { reviewTimeoutMs, reviewRounds, taskTimeoutMs, candidateFiles, prompt })
  const runner = createReviewExecution(setup.store)
  const acquired = await runner.acquire(setup.review.id)
  t.after(async () => { await runner.release(acquired.ticket, { interrupted: true }).catch(() => {}) })
  await setup.state("reviewing")
  const creation = await runner.beginCreation(acquired.ticket)
  const session = { ...creation.intent, id: "ses_review" }
  await runner.confirmSession(acquired.ticket, session)
  await setup.store.registerReviewer({ sessionID: session.id, directory: session.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const actor = await setup.store.actor({ sessionID: session.id, directory: session.directory })
  await runner.admit(acquired.ticket, { text: "Review this exact candidate", system: "Frozen review system" })
  const frozen = await runner.freeze(acquired.ticket, ["Frozen mail"])
  const input = dispatch ? await runner.dispatch(acquired.ticket) : frozen
  const hook = { sessionID: actor.sessionID, agent: actor.agent, model: frozen.payload.model }
  const output = { message: { role: "user", id: "msg_review", sessionID: actor.sessionID }, parts: structuredClone(frozen.payload.parts) }
  const bind = () => bindReviewInput({ store: setup.store, reviewRunner: runner, directory: actor.directory }, hook, output)
  return { ...setup, runner, acquired, actor, input, frozen, hook, output, bind }
}

test("one review owner, one persisted session and one frozen input survive explicit resume", async (t) => {
  const setup = await running(t)
  assert.equal((await createReviewExecution(setup.store).acquire(setup.review.id)).acquired, false)
  await assert.rejects(setup.runner.confirmSession(setup.acquired.ticket, { ...(await setup.runner.beginCreation(setup.acquired.ticket)).intent, id: "ses_other" }), /another native session/)
  const bound = await setup.bind()
  assert.equal((await setup.bind()).messageID, bound.messageID)
  const input = await setup.runner.admit(setup.acquired.ticket, { text: "New text", system: "New system" })
  assert.deepEqual(input, bound, "an existing input is adopted, never replaced")
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  const resumed = createReviewExecution(setup.store)
  const acquired = await resumed.acquire(setup.review.id)
  assert.equal(acquired.interrupted, true)
  assert.equal(acquired.setupDeadlineAt, setup.acquired.setupDeadlineAt)
  assert.deepEqual((await resumed.inspect(setup.review.id)).input, bound)
  assert.equal((await resumed.check(acquired.ticket)).record.sessionID, setup.actor.sessionID)
  await resumed.release(acquired.ticket, { interrupted: true })
})

// One note may carry a coder's whole commit message beside its guidance, and all of a review's notes
// stay within one explicit bound, which a frozen input of the longest assignment still reads back with.
test("frozen review notes are bounded one by one and together, and the largest frozen input still reads back", async (t) => {
  const setup = await reviewTask(t)
  const runner = createReviewExecution(setup.store)
  const acquired = await runner.acquire(setup.review.id)
  t.after(() => runner.release(acquired.ticket, { interrupted: true }).catch(() => {}))
  await setup.state("reviewing")
  const session = { ...(await runner.beginCreation(acquired.ticket)).intent, id: "ses_review" }
  await runner.confirmSession(acquired.ticket, session)
  await setup.store.registerReviewer({ sessionID: session.id, directory: session.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  await runner.admit(acquired.ticket, { text: "r".repeat(100000), system: "Frozen review system" })
  assert.ok(REVIEW_NOTE_LIMIT >= COMMIT_MESSAGE_LIMIT + 16384, "a full commit message and the guidance any note had")
  const rest = REVIEW_NOTES_LIMIT - 2 * REVIEW_NOTE_LIMIT - 4
  await assert.rejects(runner.freeze(acquired.ticket, ["n".repeat(REVIEW_NOTE_LIMIT + 1)]), /Invalid bounded review admission notes/)
  await assert.rejects(runner.freeze(acquired.ticket, ["a".repeat(REVIEW_NOTE_LIMIT), "b".repeat(REVIEW_NOTE_LIMIT), "c".repeat(rest + 1)]), /Invalid bounded review admission notes/)
  const notes = ["a".repeat(REVIEW_NOTE_LIMIT), "b".repeat(REVIEW_NOTE_LIMIT), "c".repeat(rest)]
  assert.equal(notes.join("\n\n").length, REVIEW_NOTES_LIMIT)
  const frozen = await runner.freeze(acquired.ticket, notes)
  assert.deepEqual((await createReviewExecution(setup.store).inspect(setup.review.id)).input, frozen, "the frozen input's own check takes it")
})

test("cancelled-task cleanup before deadline cannot gain ordinary review execution authority", async (t) => {
  const setup = await running(t)
  await setup.bind()
  await assert.rejects(setup.runner.acquireCancel(setup.review.id), /cancelled task/)
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  const cleanup = createReviewExecution(setup.store)
  const acquired = await cleanup.acquireCancel(setup.review.id)
  assert.equal(acquired.stopOnly, true)
  assert.ok(setup.input.deadlineAt > Date.now())
  for (const operation of [
    () => cleanup.check(acquired.ticket),
    () => cleanup.admit(acquired.ticket, { text: "Another review", system: "Another profile" }),
    () => cleanup.dispatch(acquired.ticket),
    () => cleanup.complete(acquired.ticket, { userID: "msg_review", assistantID: "msg_other" }),
  ]) await assert.rejects(operation(), /deadline|cancelled|stop only/)
  const session = { ...((await cleanup.inspect(setup.review.id)).record.creation.intent), id: "ses_other" }
  await assert.rejects(cleanup.confirmCancelledSession(acquired.ticket, session), /original creation intent/)
  await cleanup.markStop(acquired.ticket, { status: "unconfirmed", detail: "Native stop unknown" })
  await assert.rejects(cleanup.release(acquired.ticket), /ownership retained/)
  await cleanup.markStop(acquired.ticket, { status: "confirmed", detail: "Original native engine idle; remote lease remains separate" })
  await cleanup.release(acquired.ticket, { interrupted: true })
  const stopped = await cleanup.inspect(setup.review.id)
  assert.equal(stopped.input.deadlineAt, setup.input.deadlineAt)
  assert.equal(stopped.input.digest, setup.input.digest)
  assert.deepEqual(stopped.task.counters, task.counters)
})

test("the native input hook refuses fresh users, changed model or parts, and a system of the turn's own", async (t) => {
  const setup = await running(t)
  for (const change of [
    (hook) => { hook.agent = "nurel" },
    (hook) => { hook.model = { ...hook.model, modelID: "other" } },
    (_, output) => { output.message.system = setup.frozen.payload.system },
    (_, output) => { output.parts[0].text = "changed" },
    (_, output) => { output.parts[0].id = "prt_foreign" },
    (_, output) => { output.parts.push({ type: "text", text: "injected" }) },
    (_, output) => { output.message.sessionID = "ses_other" },
  ]) {
    const hook = structuredClone(setup.hook)
    const output = structuredClone(setup.output)
    change(hook, output)
    await assert.rejects(bindReviewInput({ store: setup.store, reviewRunner: setup.runner, directory: setup.actor.directory }, hook, output), /frozen|registered/)
  }
  await setup.bind()
  setup.output.message.id = "msg_fresh"
  await assert.rejects(setup.bind(), /another native user/)
  assert.deepEqual([...await setup.store.reviewerJobs(setup.actor.sessionID)], ["msg_review"])
})

test("an immutable verdict stays reviewing until a proven final; rejection needs findings", async (t) => {
  const setup = await running(t)
  await setup.bind()
  const evidence = { userID: "msg_review", assistantID: "msg_tool" }
  await assert.rejects(setup.runner.complete(setup.acquired.ticket, evidence), /without a structured verdict/)
  await assert.rejects(setup.runner.verdict(setup.actor, evidence, { approved: false, findings: " " }), /Invalid structured/)
  const verdict = await setup.runner.verdict(setup.actor, evidence, { approved: true, findings: "No findings" })
  assert.equal((await setup.store.task(setup.task.id)).state, "reviewing")
  assert.deepEqual(verdict.candidate, setup.review.candidate)
  assert.deepEqual(await setup.runner.verdict(setup.actor, evidence, { approved: true, findings: "No findings" }), verdict)
  await assert.rejects(setup.runner.verdict(setup.actor, evidence, { approved: false, findings: "Changed my mind" }), /different immutable verdict/)
  const completed = await setup.runner.complete(setup.acquired.ticket, { userID: "msg_review", assistantID: "msg_final" })
  assert.equal(completed.status, "completed")
  await assert.rejects(setup.runner.current(setup.actor, "msg_review"), /no unfinished/)
})

test("the frozen verdict retains structured findings and refuses another location on replay", async t => {
  const setup = await running(t)
  await setup.bind()
  const evidence = { userID: "msg_review", assistantID: "msg_tool" }
  const issue = { severity: "blocking", file: "src/api/app.js", line: 1, problem: "No result" }
  const value = { approved: false, findings: "No result", issues: [issue] }
  await setup.runner.verdict(setup.actor, evidence, value)
  assert.deepEqual((await setup.runner.inspect(setup.review.id)).verdict.issues, [issue])
  await assert.rejects(setup.runner.verdict(setup.actor, evidence, { ...value, issues: [{ ...issue, side: "base" }] }), /different immutable verdict/)
})

test("pointer movement revokes input/verdict authority but permits the old owner's cleanup", async (t) => {
  const setup = await running(t)
  await setup.bind()
  await setup.state("fixing")
  await assert.rejects(setup.runner.current(setup.actor, "msg_review"), /changed/)
  await assert.rejects(setup.runner.verdict(setup.actor, { userID: "msg_review", assistantID: "msg_final" }, { approved: true, findings: "" }), /changed/)
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  assert.equal((await setup.runner.inspect(setup.review.id)).record.status, "interrupted")
  await assert.rejects(setup.runner.acquire(setup.review.id), /changed/)
})

test("unknown native stop retains ownership until confirmed, without resetting input deadline", async (t) => {
  const setup = await running(t)
  await setup.bind()
  await setup.runner.markStop(setup.acquired.ticket, { status: "unconfirmed", detail: "SDK timed out" })
  await assert.rejects(setup.runner.release(setup.acquired.ticket), /ownership retained/)
  assert.equal((await setup.runner.acquire(setup.review.id)).acquired, false)
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Native idle observed" })
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  const acquired = await setup.runner.acquire(setup.review.id)
  assert.equal((await setup.runner.check(acquired.ticket)).input.deadlineAt, setup.input.deadlineAt)
  await setup.runner.release(acquired.ticket, { interrupted: true })
})

test("only reconciled expiry can reopen review; a new explicit request spends the next round", async (t) => {
  const setup = await running(t, { reviewTimeoutMs: 1000 })
  await setup.bind()
  const before = await setup.store.task(setup.task.id)
  await assert.rejects(setup.store.transition(before.id, { revision: before.revision, state: "waiting-review" }), /Illegal task transition/)
  await assert.rejects(setup.store.transition(before.id, { revision: before.revision, state: before.state, reviewTimeoutID: setup.review.id }), /Immutable or unknown/)
  await assert.rejects(setup.runner.expire(setup.acquired.ticket), /expired input|confirmed native stop/)
  await scheduler.wait(Math.max(0, setup.input.deadlineAt - Date.now() + 20))
  await setup.runner.markStop(setup.acquired.ticket, { status: "unconfirmed", detail: "Unknown original native stop" })
  await assert.rejects(setup.runner.expire(setup.acquired.ticket), /confirmed native stop/)
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Original engine freshly observed idle" })
  await assert.rejects(setup.runner.expire({ ...setup.acquired.ticket, token: "0".repeat(36) }), /different execution owner/)
  const reopened = await setup.runner.expire(setup.acquired.ticket)
  assert.equal(reopened.state, "waiting-review")
  assert.equal(reopened.reviewID, null)
  for (const field of ["candidate", "snapshotDigest", "sessionID", "writeEpoch", "deadlineAt", "counters"]) assert.deepEqual(reopened[field], before[field])
  const outcome = await readReviewTimeout(setup.store, setup.review.id)
  assert.equal(outcome.status, "timed-out")
  assert.equal(outcome.round, 1)
  assert.equal(outcome.inputDigest, setup.input.digest)
  assert.deepEqual(await setup.runner.expire(setup.acquired.ticket), reopened)
  assert.deepEqual(await readReviewTimeout(setup.store, setup.review.id), outcome)
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  const next = await createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry }).request(setup.coordinator, { taskID: before.id, reviewer: "code-review" })
  assert.notEqual(next.id, setup.review.id)
  assert.equal(next.round, 2)
  assert.deepEqual(next.candidate, before.candidate)
  assert.equal((await setup.store.task(before.id)).counters.reviewRounds, 2)
  assert.equal((await setup.runner.inspect(next.id)).record, undefined, "admission alone does not run an implicit retry")
  assert.deepEqual(await readReviewTimeout(setup.store, setup.review.id), outcome)
  await assert.rejects(setup.runner.current(setup.actor, "msg_review"), /changed/)
})

// A reviewer has no time per review unless the user set its --timeout-ms, so a review times out only at
// its task's time limit (team maxTaskMinutes), and its words name that limit, never one nobody set.
test("a review whose reviewer has no limit of its own times out at its task's time limit, and says so", { timeout: 30000 }, async (t) => {
  const setup = await running(t, { taskTimeoutMs: 8000 })
  await setup.bind()
  assert.equal(setup.input.deadlineAt, (await setup.store.task(setup.task.id)).deadlineAt, "its task's time limit bounds it")
  await scheduler.wait(Math.max(0, setup.input.deadlineAt - Date.now() + 20))
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Native engine idle after expiry" })
  const ended = await setup.runner.expire(setup.acquired.ticket)
  assert.deepEqual([ended.state, ended.phase], ["timed-out", "ended"])
  assert.equal(ended.lastError, `Review ${setup.review.id} reached its task's time limit (team maxTaskMinutes when it started); its round was refunded. Start a new task with workflow_task_start continue_from: "${setup.task.id}" to go on.`)
})

test("expiry without a verdict refunds the budget without discarding the candidate", async (t) => {
  const setup = await running(t, { reviewTimeoutMs: 1000, reviewRounds: 1 })
  await setup.bind()
  await scheduler.wait(Math.max(0, setup.input.deadlineAt - Date.now() + 20))
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Native engine idle after expiry" })
  const ended = await setup.runner.expire(setup.acquired.ticket)
  assert.equal(ended.state, "waiting-review")
  assert.equal(ended.phase, "waiting-review")
  assert.equal(ended.counters.reviewRounds, 1)
  assert.deepEqual(ended.reviewRefunds, [setup.review.id])
  assert.deepEqual(ended.candidate, setup.review.candidate)
  assert.match(ended.lastError, /reached its deadline \(\d+ s, the reviewer's --timeout-ms\); its round was refunded\. Next: request a fresh review of the unchanged candidate with workflow_task_review\./)
  assert.equal((await readReviewTimeout(setup.store, setup.review.id)).status, "timed-out")
  const next = await createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry }).request(setup.coordinator, { taskID: ended.id, reviewer: "code-review" })
  assert.equal(next.round, 2)
  assert.notEqual(next.id, setup.review.id)
})

test("recovery adopts a published timeout outcome before the task transition without another round charge", async (t) => {
  const setup = await running(t, { reviewTimeoutMs: 1000 })
  await setup.bind()
  const tasks = setup.store.records("tasks")
  const before = await tasks.read(`${setup.task.id}.json`)
  await scheduler.wait(Math.max(0, setup.input.deadlineAt - Date.now() + 20))
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Original native reviewer idle" })
  await setup.runner.expire(setup.acquired.ticket)
  const outcome = await readReviewTimeout(setup.store, setup.review.id)
  // Fault-state injection: receipt published, task pointer write not performed.
  // This is a metadata crash-boundary probe, not a claimed process-kill test.
  await tasks.write(`${setup.task.id}.json`, before)
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  const recovered = createReviewExecution(setup.store)
  const owned = await recovered.acquireForRun(setup.review.id)
  assert.equal(owned.stopOnly, true)
  assert.notEqual(owned.ticket.token, setup.acquired.ticket.token)
  await recovered.markStop(owned.ticket, { status: "confirmed", detail: "Recovery freshly observes original engine idle" })
  const after = await recovered.expire(owned.ticket)
  assert.equal(after.state, "waiting-review")
  assert.equal(after.reviewID, null)
  assert.equal(after.reviewTimeoutID, setup.review.id)
  assert.deepEqual(after.counters, before.counters)
  assert.deepEqual(await readReviewTimeout(setup.store, setup.review.id), outcome)
  assert.equal((await recovered.inspect(setup.review.id)).input.digest, setup.input.digest)
  await recovered.release(owned.ticket, { interrupted: true })
})

test("a tampered timeout outcome cannot reconcile or authorize a later review round", async (t) => {
  const setup = await running(t, { reviewTimeoutMs: 1000 })
  await setup.bind()
  await scheduler.wait(Math.max(0, setup.input.deadlineAt - Date.now() + 20))
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Native engine idle after expiry" })
  await setup.runner.expire(setup.acquired.ticket)
  const records = setup.store.records("review-timeouts")
  const outcome = await readReviewTimeout(setup.store, setup.review.id)
  await records.write(`${setup.review.id}.json`, { ...outcome, round: 2 })
  await assert.rejects(readReviewTimeout(setup.store, setup.review.id), /Damaged immutable/)
  await assert.rejects(setup.runner.expire(setup.acquired.ticket), /Damaged immutable/)
  await assert.rejects(createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry }).request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /Damaged immutable/)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("altered frozen records fail closed rather than creating another input", async (t) => {
  const setup = await running(t)
  const records = setup.store.records("review-inputs")
  await records.write(`${setup.review.id}.json`, { ...setup.frozen, payload: { ...setup.frozen.payload, system: "tampered" } })
  await assert.rejects(setup.runner.admit(setup.acquired.ticket, { text: "retry", system: "retry" }), /Damaged frozen/)
  await assert.rejects(setup.bind(), /Damaged frozen/)
})

test("final and tool evidence reject stale native assistants and summaries", async (t) => {
  const setup = await running(t)
  await setup.bind()
  const final = { id: "msg_final", role: "assistant", sessionID: setup.actor.sessionID, agent: setup.actor.agent, parentID: "msg_review", providerID: setup.hook.model.providerID, modelID: setup.hook.model.modelID, time: { completed: Date.now() }, finish: "stop" }
  const current = { value: { info: final, parts: [] } }
  const client = { session: { async messages() { return { data: [current.value] } } } }
  const options = { reviewRunner: setup.runner, client }
  assert.deepEqual(await reviewFinalEvidence(options, setup.actor, final), { userID: "msg_review", assistantID: "msg_final", finished: true })
  current.value = { info: { id: "msg_foreign", role: "user" }, parts: [] }
  await assert.rejects(reviewFinalEvidence(options, setup.actor, final), /changed before settlement/)
  await assert.rejects(reviewFinalEvidence(options, setup.actor, { ...final, agent: "compaction", summary: true }), /not a completed/)
  current.value = { info: { ...final, time: {}, finish: undefined }, parts: [{ type: "tool", callID: "call_verdict", tool: "workflow_review_verdict", state: { status: "running" } }] }
  const call = { callID: "call_verdict", tool: "workflow_review_verdict" }
  assert.deepEqual(await reviewToolEvidence(options, setup.actor, call), { userID: "msg_review", assistantID: "msg_final" })
  const changing = { session: { async messages() { const previous = current.value; current.value = { info: { ...previous.info, id: "msg_new" }, parts: previous.parts }; return { data: [previous] } } } }
  await assert.rejects(reviewToolEvidence({ ...options, client: changing }, setup.actor, call), /changed during lineage/)
})

test("review tool and compaction transcript evidence cannot hang past a bounded native read", async (t) => {
  const setup = await running(t)
  await setup.bind()
  for (const kind of ["tool", "compaction"]) {
    const calls = []
    const client = { session: { messages(request) { calls.push(request); return new Promise(() => {}) } } }
    const options = { reviewRunner: setup.runner, client, nativeTimeoutMs: 30 }
    const pending = kind === "tool" ? reviewToolEvidence(options, setup.actor, { callID: "call_verdict", tool: "workflow_review_verdict" })
      : reviewUserRoot(options, setup.actor, "msg_restore")
    const result = await Promise.race([pending.then(() => "resolved", (error) => error.message), new Promise((resolve) => setTimeout(() => resolve("STILL PENDING"), 300))])
    assert.match(result, /deadline exceeded/)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].signal.aborted, true)
    assert.equal((await setup.runner.inspect(setup.review.id)).input.status, "bound")
  }
})

test("only the first durable dispatch starts the allowance and permits native binding", async (t) => {
  const setup = await running(t, { dispatch: false })
  assert.equal(setup.input.dispatchedAt, null)
  assert.equal(setup.input.deadlineAt, null)
  await assert.rejects(setup.bind(), /no unfinished/)
  const first = await setup.runner.dispatch(setup.acquired.ticket)
  assert.deepEqual(first.payload, setup.frozen.payload)
  assert.equal(first.deadlineAt, Math.min(setup.task.deadlineAt, first.dispatchedAt + setup.review.reviewer.snapshot.bounds.timeoutMs))
  assert.deepEqual(await setup.runner.dispatch(setup.acquired.ticket), first)
  const bound = await setup.bind()
  await setup.runner.release(setup.acquired.ticket, { interrupted: true })
  const resumed = await setup.runner.acquire(setup.review.id)
  assert.deepEqual(await setup.runner.dispatch(resumed.ticket), bound)
  await setup.runner.release(resumed.ticket, { interrupted: true })
})

test("legacy review inputs preserve their original admission-based deadline on adoption", async (t) => {
  const setup = await running(t)
  const bound = await setup.bind()
  const { dispatchedAt, ...legacy } = bound
  legacy.deadlineAt = Math.min(setup.task.deadlineAt, legacy.createdAt + setup.review.reviewer.snapshot.bounds.timeoutMs)
  await setup.store.records("review-inputs").write(`${setup.review.id}.json`, legacy)
  const adopted = await setup.runner.dispatch(setup.acquired.ticket)
  assert.equal(adopted.dispatchedAt, legacy.createdAt)
  assert.equal(adopted.deadlineAt, legacy.deadlineAt)
  assert.equal(adopted.messageID, bound.messageID)
  assert.deepEqual(adopted.payload, bound.payload)
})

// The reviewer's gateway runs its reply in extend mode (the inference team's contract, section 3.4): one
// reply may think past the reviewer's frozen input deadline while it holds to its contract.
function extendReply(session) {
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(new TextEncoder().encode(text)) } }, { highWaterMark: 0 })
  const life = requestLifetime()
  life.sent(session, providerBounds({ kind: "nurel" }))
  const reader = life.answer(new Response(body, { headers }), { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
  const send = async (text) => {
    feed.push(text)
    await reader.read()
  }
  return { beat: () => send(": keepalive\n\n"), done: () => send("data: [DONE]\n\n") }
}

test("a reviewer's healthy extend reply earns its input a durable credit: past the frozen deadline the review stays its reviewer's and its verdict approves, and the deadline itself never moves", async (t) => {
  const setup = await running(t, { reviewTimeoutMs: 1000 })
  await setup.bind()
  const reply = extendReply("ses_review")
  await reply.beat()
  while (Date.now() < setup.input.deadlineAt + 600) {
    await scheduler.wait(100)
    await reply.beat()
  }
  // Past its frozen deadline the reviewer still holds its review, due later by the credit.
  const bound = await setup.runner.current(setup.actor, "msg_review")
  assert.ok(Date.now() > setup.input.deadlineAt && bound.due > Date.now())
  assert.equal(bound.deadlineAt, setup.input.deadlineAt, "the frozen deadline never moves")
  const stored = await setup.store.records("review-inputs").read(`${setup.review.id}.json`)
  assert.equal(stored.deadlineAt, setup.input.deadlineAt)
  assert.ok(!("due" in stored) && !("credit" in stored), "the credit is never written into the input")
  const credit = await setup.store.records("review-credits").read(`${setup.review.id}.json`)
  assert.ok(credit.ms > 0 && credit.ms <= credit.through - setup.input.dispatchedAt)
  // Within its due time it is not expired, even with its engine stopped.
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Native engine observed idle" })
  await assert.rejects(setup.runner.expire(setup.acquired.ticket), /expired input/)
  await reply.done()
  // Its verdict and final after the frozen deadline count: the approval reads the same due time.
  await setup.runner.verdict(setup.actor, { userID: "msg_review", assistantID: "msg_tool" }, { approved: true, findings: "No findings" })
  await setup.runner.complete(setup.acquired.ticket, { userID: "msg_review", assistantID: "msg_final" })
  await setup.state("approved")
  const approval = await readTaskApproval(setup.store, await setup.store.task(setup.task.id), { tests: false })
  assert.ok(approval.verdict.createdAt > setup.input.deadlineAt)
})

test("once its extend reply ended a review earns nothing more, and expires at its due time with its credit in the receipt", async (t) => {
  const setup = await running(t, { reviewTimeoutMs: 1000 })
  await setup.bind()
  const reply = extendReply("ses_review")
  await reply.beat()
  while (Date.now() < setup.input.deadlineAt + 400) {
    await scheduler.wait(100)
    await reply.beat()
  }
  await reply.done()
  const { due } = await setup.runner.inspect(setup.review.id)
  assert.ok(due > setup.input.deadlineAt)
  // No extend reply after it: the time to its due time counts, and then it expires.
  await scheduler.wait(Math.max(0, due - Date.now() + 20))
  assert.equal((await setup.runner.inspect(setup.review.id)).due, due, "nothing more was earned")
  await setup.runner.markStop(setup.acquired.ticket, { status: "confirmed", detail: "Native engine idle after its due time" })
  await setup.runner.expire(setup.acquired.ticket)
  const outcome = await readReviewTimeout(setup.store, setup.review.id)
  assert.equal(outcome.deadlineAt, setup.input.deadlineAt)
  assert.equal(outcome.credit, due - setup.input.deadlineAt)
  assert.ok(outcome.stopAt >= outcome.deadlineAt + outcome.credit)
})

test("candidate approval requires a distinct passing view and an explicit resolution for conflicting visual evidence", async (t) => {
  const { runImageCheck } = await import("../src/image-tools.js")
  const { saveRegistry } = await import("../src/registry.js")
  const { recordShot, saveFrames } = await import("../src/screenshots.js")
  const { solidPNG } = await import("./fixtures/solid-png.js")
  const setup = await running(t)
  await setup.bind()
  const { review, store, actor, runner } = setup
  const workspace = store.workspace
  const registry = workspace + "/visual-test.json"
  await saveRegistry(registry, { version: 1, main: "fixture/eyes", specialists: {}, providers: { fixture: {
    kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { eyes: { id: "eyes", tools: true, vision: true } },
  } } })
  const frame = async (color, commit = review.candidate.commit, url = "/save") => {
    const { id } = await saveFrames(workspace, [solidPNG(16, 16, [color, 33, 55])])
    await recordShot(workspace, id, { source: "review", review: { id: review.id }, candidate: { commit, tree: review.candidate.tree },
      viewport: { width: 390, height: 450 }, url: "http://localhost:1234" + url })
    return id
  }
  const calls = []
  const check = (id, answer, expect = "Save is visible") => runImageCheck({ workspace, registry, candidate: { store, review },
    args: { ids: [id], expect }, transport: async () => {
      calls.push(id)
      return Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }] })
    } })
  const approve = (findings) => runner.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" }, { approved: true, findings })
  const other = await check(await frame(1, "old-revision"), "❌ Save hidden\nVerdict: matches")
  assert.equal(other.metadata.checkID, undefined)
  const picture = await frame(2)
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const pending = runImageCheck({ workspace, registry, candidate: { store, review },
    args: { ids: [picture], expect: "Save is visible" }, transport: async () => {
      calls.push(picture)
      started.resolve()
      return Response.json({ choices: [{ message: { content: await reply.promise }, finish_reason: "stop" }] })
    } })
  await started.promise
  try {
    await assert.rejects(approve("Looks good"), /incomplete/)
    await assert.rejects(check(picture, "Verdict: matches"), /in progress/)
  } finally {
    reply.resolve("1. ✗ Save clipped\nVerdict: matches")
  }
  const defect = (await pending).metadata
  assert.equal(defect.blocking, true)
  await assert.rejects(approve("Looks good"), /Unresolved visual check/)
  const clean = JSON.stringify({ verdict: "matches", evidence: "Save visible", findings: [{ severity: "advisory", text: "Round corners" }] })
  const repeated = await check(picture, clean)
  assert.equal(repeated.metadata.cached, true)
  assert.equal(repeated.metadata.blocking, true)
  const mixed = await runImageCheck({ workspace, registry, candidate: { store, review },
    args: { ids: [picture, await frame(6, "old-revision")], expect: "Save is visible" },
    transport: async () => Response.json({ choices: [{ message: { content: clean }, finish_reason: "stop" }] }) })
  await assert.rejects(approve(`Resolve ${defect.checkID} with ${mixed.metadata.checkID}: another image appears clear`), /Unresolved visual check/)
  const pass = (await check(await frame(3), clean)).metadata
  assert.equal(pass.blocking, false)
  assert.equal((await check(calls.at(-1), clean)).metadata.cached, true)
  assert.equal(calls.length, 3)
  const wrong = (await check(await frame(4), clean, "Page exists")).metadata
  const resolve = (id) => `Resolve ${defect.checkID} with ${id}: the second capture shows the entire Save button at the same width.`
  await assert.rejects(approve(resolve(wrong.checkID)), /The criteria changed/)
  const another = await check(await frame(5, review.candidate.commit, "/unrelated"), clean)
  await assert.rejects(approve(resolve(another.metadata.checkID)), /URL, viewport/)
  await assert.rejects(approve("A later image passed"), new RegExp(`Resolve ${defect.checkID} with ${pass.checkID}`))
  const result = await approve(resolve(pass.checkID))
  assert.equal(result.visualResolutions[0].check, defect.checkID)
  assert.equal(result.visualResolutions[0].evidence, pass.checkID)
})

test("a named model target needs this task's full exported views and exact bytes", async (t) => {
  const { inspectCandidate } = await import("../src/team-visual-review.js")
  const { visualTargets } = await import("../src/visual-targets.js")
  const { fileHash } = await import("../src/video-use.js")
  const { recordShot, saveFrames } = await import("../src/screenshots.js")
  const { solidPNG } = await import("./fixtures/solid-png.js")
  const { VIEWS } = await import("../src/plugins/blender/run.js")
  const prompt = "Acceptance:\n- View(render): Flush bronze seams.\n- View(play): A moving clock hand."
  const setup = await running(t, { prompt: prompt.split("\n").slice(0, 2).join("\n"), candidateFiles: { "panel.glb": "glTF" } })
  await setup.bind()
  const { review, store, task, actor, runner } = setup
  const [target] = visualTargets(task, review)
  const partial = { candidate: { scope: { shipped: ["I1"] } } }
  assert.deepEqual(visualTargets({ prompt }, partial), [target])
  assert.deepEqual(visualTargets({ prompt: "Acceptance:\n- Check the clock.\nOut of scope:\n- View(play): A moving hand." }, review), [])
  const file = "src/api/panel.glb"
  const hash = await fileHash(review.directory + "/" + file)
  let calls = 0
  const check = async (views, sha256 = hash, taskID = review.taskID) => {
    const { id } = await saveFrames(store.workspace, views.map((_, index) => solidPNG(16, 16, [index, 10, 90])))
    const shot = await recordShot(store.workspace, id, { kind: "render", task: { id: taskID }, views, model: { file, sha256 } })
    const records = shot.frames.map((frame) => ({ hash: frame, shots: [{ id, frame }] }))
    return inspectCandidate({ store, review }, { records, references: [id], target, criteria: target.expect, key: id }, async () => {
      calls++
      return { verdict: "matches", blocking: false, answer: "Bronze seams sit flush." }
    })
  }
  await assert.rejects(check(["draft-front", "draft-back"]), /full Blender inspection/)
  await assert.rejects(check(VIEWS, "old"), /full Blender inspection/)
  await assert.rejects(check(VIEWS, hash, "other"), /full Blender inspection/)
  assert.equal(calls, 0)
  const pass = await check(VIEWS)
  const verdict = await runner.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" },
    { approved: true, findings: `screens: ${pass.views[0]} The seams sit flush on the exported model.` })
  assert.equal(verdict.approved, true)
})

test("draft passes cannot clear a full inspection defect, but a distinct full view can", async (t) => {
  const { inspectCandidate } = await import("../src/team-visual-review.js")
  const { fileHash } = await import("../src/video-use.js")
  const { recordShot, saveFrames } = await import("../src/screenshots.js")
  const { solidPNG } = await import("./fixtures/solid-png.js")
  const setup = await running(t, { candidateFiles: { "panel.glb": "glTF" } })
  await setup.bind()
  const { review, store, actor, runner } = setup
  const file = "src/api/panel.glb"
  const sha256 = await fileHash(review.directory + "/" + file)
  const check = async (view, blocking) => {
    const { id } = await saveFrames(store.workspace, [solidPNG(16, 16, [view.length, 10, 90])])
    await recordShot(store.workspace, id, { kind: "render", task: { id: review.taskID }, views: [view], model: { file, sha256 } })
    return inspectCandidate({ store, review }, { records: [{ hash: view, shots: [{ id }] }], references: [id], criteria: "Visible seams", key: view },
      async () => ({ verdict: blocking ? "partly" : "matches", blocking, answer: view }))
  }
  const defect = await check("material", true)
  const pass = async (view) => {
    const evidence = await check(view, false)
    return runner.verdict(actor, { userID: "msg_review", assistantID: "msg_tool" },
      { approved: true, findings: `Resolve ${defect.checkID} with ${evidence.checkID}: side angle shows the join is flush` })
  }
  await assert.rejects(pass("draft-front"), /Unresolved visual check/)
  assert.equal((await pass("right")).approved, true)
})

test("play evidence surfaces the graphics failure and rejects an automation-dependent view", async () => {
  const { checkTarget } = await import("../src/visual-targets.js")
  const target = { id: "V1", kind: "play", evidence: "ordinary gameplay" }
  await assert.rejects(checkTarget(target, [{ consoleErrors: ["WebGL error: INVALID_OPERATION"] }], []), /WebGL error: INVALID_OPERATION/)
  await assert.rejects(checkTarget(target, [{ automation: true }], []), /detects browser automation/)
})
