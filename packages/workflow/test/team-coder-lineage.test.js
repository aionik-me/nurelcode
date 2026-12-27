import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { createTaskRunner } from "../src/team-runner.js"
import { coderUserRoot, coderRequestEvidence, coderToolEvidence, coderFinalEvidence } from "../src/team-coder-lineage.js"
import { CONTINUE_TEXT } from "../src/team-lineage.js"
import { TRANSCRIPT_PAGE } from "../src/team-transcript.js"
import { taskToolHooks } from "../src/team-tool-hooks.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-coder-lineage-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  let task = await store.createTask({ coordinator, snapshot: snapshot(), title: "Implement", prompt: "Implement API", baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  task = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  task = await store.transition(task.id, { revision: task.revision, state: "running" })
  const runner = createTaskRunner(store)
  const held = await runner.acquire(task.id)
  t.after(() => runner.release(held.ticket).catch(() => {}))
  const planned = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "FROZEN PROFILE" })
  const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
  const bound = await runner.bind(actor, { partID: planned.payload.parts[0].id, messageID: "msg_u" })
  const user = (id, parts, extra = {}) => ({ info: { id, sessionID: task.sessionID, role: "user", agent: "nurel-writer", ...extra }, parts })
  const assistant = (id, parentID, extra = {}) => ({ info: { id, sessionID: task.sessionID, role: "assistant", agent: "nurel-writer", providerID: "lan", modelID: "writer", parentID, time: { created: 1 }, ...extra }, parts: [] })
  const u = user("msg_u", bound.payload.parts)
  const a = assistant("msg_a", u.info.id, { time: { created: 1, completed: 2 }, finish: "tool-calls" })
  const c = user("msg_c", [{ type: "compaction", auto: true }])
  const s = assistant("msg_s", c.info.id, { agent: "compaction", mode: "compaction", summary: true, finish: "stop", time: { created: 1, completed: 2 } })
  s.parts = [{ type: "text", text: "Summary" }]
  const k = user("msg_k", [{ type: "text", text: CONTINUE_TEXT, synthetic: true }])
  const b = assistant("msg_b", k.info.id)
  b.parts = [{ type: "tool", tool: "write", callID: "call_write", state: { status: "pending" } }]
  const state = { messages: [u, a, c, s, k, b], calls: [], pause: null }
  const client = { session: { async messages(args) {
    assert.equal(args.path.id, task.sessionID)
    assert.equal(args.query.directory, task.worktree)
    state.calls.push(args)
    if (state.pause) await state.pause
    if (args.query.limit === TRANSCRIPT_PAGE && state.afterRead) state.afterRead()
    return { data: args.query.limit ? state.messages.slice(-args.query.limit) : state.messages }
  } } }
  return { store, runner, client, actor, task, bound, held, state, u, a, c, s, k, b }
}

for (const tool of ["workflow_task_commit", "workflow_task_done", "workflow_review_request"]) test(`${tool} refuses a pending sibling in its same native assistant step`, async (t) => {
  const f = await fixture(t)
  f.b.parts.push({ type: "tool", tool, callID: "call_submit", state: { status: "pending" } })
  const before = await f.store.task(f.task.id)
  await assert.rejects(coderToolEvidence(f, f.actor, { tool, callID: "call_submit" }), (error) => {
    assert.equal(error.message, `Not run: ${tool} must be the ONLY tool call in its step. Call ${tool} again by itself now.`)
    return true
  })
  assert.deepEqual(await f.store.task(f.task.id), before)
  f.b.parts[0].state.status = "completed"
  await assert.rejects(coderToolEvidence(f, f.actor, { tool, callID: "call_submit" }), /ONLY tool call.*by itself now/)
  f.b.parts.shift()
  assert.deepEqual(await coderToolEvidence(f, f.actor, { tool, callID: "call_submit" }), { userID: "msg_u", assistantID: "msg_b" })
})

for (const submission of ["workflow_task_done", "workflow_review_request"]) test(`native ordered commit then ${submission} carries exact predecessor evidence`, async (t) => {
  const f = await fixture(t)
  f.b.parts = [
    { type: "tool", tool: "workflow_task_commit", callID: "call_commit", state: { status: "pending" } },
    { type: "tool", tool: submission, callID: "call_submit", state: { status: "pending" } },
  ]
  assert.deepEqual(await coderToolEvidence(f, f.actor, { tool: "workflow_task_commit", callID: "call_commit" }), { userID: "msg_u", assistantID: "msg_b" })
  assert.deepEqual(await coderToolEvidence(f, f.actor, { tool: submission, callID: "call_submit" }), {
    userID: "msg_u", assistantID: "msg_b", predecessor: { callID: "call_commit", completed: false },
  })
  f.b.parts[0].state.status = "completed"
  assert.equal((await coderToolEvidence(f, f.actor, { tool: submission, callID: "call_submit" })).predecessor.completed, true)
  for (const state of [{ status: "error" }, { status: "completed", metadata: { interrupted: true } }]) {
    f.b.parts[0].state = state
    await assert.rejects(coderToolEvidence(f, f.actor, { tool: submission, callID: "call_submit" }), /commit.*failed|interrupted/i)
  }
})

for (const shape of ["reversed", "third", "duplicate"]) test(`ordered commit submission refuses ${shape} native siblings`, async (t) => {
  const f = await fixture(t)
  f.b.parts = [
    { type: "tool", tool: "workflow_task_commit", callID: "call_commit", state: { status: "pending" } },
    { type: "tool", tool: "workflow_task_done", callID: shape === "duplicate" ? "call_commit" : "call_submit", state: { status: "pending" } },
  ]
  if (shape === "reversed") f.b.parts.reverse()
  if (shape === "third") f.b.parts.push({ type: "tool", tool: "read", callID: "call_read", state: { status: "pending" } })
  await assert.rejects(coderToolEvidence(f, f.actor, { tool: "workflow_task_commit", callID: "call_commit" }), /ONLY tool call/)
})

test("native continuations resolve to the same durable coder admission without resetting counters or deadline", async (t) => {
  const f = await fixture(t)
  assert.equal((await coderUserRoot(f, f.actor, f.u.info.id)).rootID, f.u.info.id)
  assert.equal(f.state.calls.length, 0, "ordinary generations do not reread their transcript")
  const root = await coderUserRoot(f, f.actor, f.k.info.id)
  assert.equal(root.rootID, f.u.info.id)
  assert.equal(root.admission.id, f.bound.id)
  const task = await f.store.task(f.task.id)
  assert.deepEqual(task.counters, f.task.counters)
  assert.equal(task.deadlineAt, f.task.deadlineAt)
  const proof = await coderRequestEvidence(f, { actor: f.actor, messageID: f.k.info.id, modelReference: "lan/writer" })
  assert.deepEqual(proof, { userID: "msg_k", assistantID: "msg_b", rootID: "msg_u", purpose: "continuation" })
  assert.deepEqual(await coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), { userID: "msg_u", assistantID: "msg_b" })
  await assert.rejects(coderToolEvidence(f, f.actor, { tool: "write", callID: "call_other" }), /pending/)
  f.b.info.agent = "title"
  await assert.rejects(coderRequestEvidence(f, { actor: f.actor, messageID: "msg_k", modelReference: "lan/writer" }), /different agent/)
  await assert.rejects(coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), /pending/)
})

test("summary requests are charged to their original input", async (t) => {
  const f = await fixture(t)
  delete f.s.info.time.completed
  delete f.s.info.finish
  f.state.messages = [f.u, f.a, f.c, f.s]
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: "msg_c", modelReference: "lan/writer" }), { userID: "msg_c", assistantID: "msg_s", rootID: "msg_u", purpose: "compaction" })
  await assert.rejects(coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), /pending/)
  f.s.info.mode = "subagent"
  await assert.rejects(coderRequestEvidence(f, { actor: f.actor, messageID: "msg_c", modelReference: "lan/writer" }), /native automatic compaction/)
})

test("queued user input preserves the current coder dispatch without acquiring its frozen admission", async (t) => {
  const f = await fixture(t)
  const queued = { info: { id: "msg_queued", role: "user", sessionID: f.task.sessionID }, parts: [{ type: "text", text: "Next request" }] }
  f.state.messages.push(queued)
  const before = await f.store.task(f.task.id)
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: "msg_k", modelReference: "lan/writer" }), {
    userID: "msg_k", assistantID: "msg_b", rootID: "msg_u", purpose: "continuation",
  })
  assert.equal(f.state.calls[0].query.limit, 8)
  assert.deepEqual(await f.store.task(f.task.id), before)
  await assert.rejects(coderRequestEvidence(f, { actor: f.actor, messageID: queued.info.id, modelReference: "lan/writer" }), /dispatched coder/)
  f.state.messages.push({ ...f.b, info: { ...f.b.info, id: "msg_next", parentID: queued.info.id } })
  await assert.rejects(coderRequestEvidence(f, { actor: f.actor, messageID: "msg_k", modelReference: "lan/writer" }), /dispatched coder/)
})

for (const arrival of ["before", "during lineage"]) test(`actual coder tool evidence tolerates a queued user arriving ${arrival}`, async (t) => {
  const f = await fixture(t)
  const queued = { info: { id: "msg_queued", role: "user", sessionID: f.task.sessionID }, parts: [{ type: "text", text: "Next request" }] }
  if (arrival === "before") f.state.messages.push(queued)
  if (arrival === "during lineage") f.state.afterRead = () => { f.state.messages.push(queued); f.state.afterRead = null }
  const before = await f.store.task(f.task.id)
  const proof = await coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" })
  assert.deepEqual(proof, { userID: "msg_u", assistantID: "msg_b" })
  assert.equal(f.state.calls.filter((call) => call.query.limit === 8).length, 2, "both initial and fresh reads use the bounded assistant window")
  assert.deepEqual(await f.store.task(f.task.id), before)
  f.state.messages.push({ ...f.b, info: { ...f.b.info, id: "msg_next", parentID: queued.info.id } })
  await assert.rejects(coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), /continuation does not belong/)
  assert.deepEqual(await f.store.task(f.task.id), before, "the queued user's later tool cannot acquire the old admission")
})

test("the production coder before/after hooks admit the original queued turn and charge one real claim", async (t) => {
  const f = await fixture(t)
  await mkdir(path.join(f.task.worktree, "src/api"), { recursive: true })
  f.state.messages.push({ info: { id: "msg_queued", role: "user", sessionID: f.task.sessionID }, parts: [{ type: "text", text: "Next request" }] })
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input: { directory: f.actor.directory, client: f.client }, store: f.store, runner: f.runner, tool })
  const call = { sessionID: f.task.sessionID, callID: "call_write", tool: "write" }
  const args = { filePath: "src/api/contract.js", content: "proposed" }
  const before = await f.store.task(f.task.id)
  await hooks["tool.execute.before"](call, { args })
  const admitted = await f.store.task(f.task.id)
  assert.equal(admitted.counters.toolCalls, before.counters.toolCalls + 1)
  assert.equal(admitted.counters.modelRequests, before.counters.modelRequests)
  assert.equal(admitted.deadlineAt, before.deadlineAt)
  assert.equal((await f.store.records(`tool-claims/${f.task.id}`).list()).length, 1)
  await hooks["tool.execute.after"]({ ...call, args })
  assert.deepEqual(await f.store.records(`tool-claims/${f.task.id}`).list(), [])
  assert.equal((await f.store.task(f.task.id)).counters.toolCalls, admitted.counters.toolCalls)
})

test("native lookup rechecks ownership and refuses foreign or ambiguous transcripts", async (t) => {
  const f = await fixture(t)
  f.state.messages.push(f.k)
  await assert.rejects(coderUserRoot(f, f.actor, "msg_k"), /transcript/)
  f.state.messages.pop()
  f.s.info.sessionID = "ses_foreign"
  await assert.rejects(coderUserRoot(f, f.actor, "msg_k"), /transcript/)
  f.s.info.sessionID = f.task.sessionID
  const pause = Promise.withResolvers()
  f.state.pause = pause.promise
  const reading = coderUserRoot(f, f.actor, "msg_k")
  const rejected = assert.rejects(reading, /owner|unfinished|admission/i)
  while (f.state.calls.length < 3) await new Promise((resolve) => setTimeout(resolve, 1))
  await f.runner.release(f.held.ticket, { interrupted: true })
  pause.resolve()
  await rejected
})

test("only writer finals on admitted U or proven K/R complete; summaries and marker-parent writers cannot", async (t) => {
  const f = await fixture(t)
  await assert.rejects(coderFinalEvidence(f, f.actor, f.s.info), /completed writer/)
  const final = { ...f.b.info, finish: "stop", time: { completed: 2 } }
  f.b.info = final
  assert.equal((await coderFinalEvidence(f, f.actor, final)).rootID, "msg_u")
  f.b.info = { ...final, parentID: "msg_u" }
  assert.equal((await coderFinalEvidence(f, f.actor, f.b.info)).rootID, "msg_u")
  await assert.rejects(coderFinalEvidence(f, f.actor, { ...final, parentID: "msg_c" }), /compaction marker/)
  await assert.rejects(coderFinalEvidence(f, f.actor, { ...final, summary: true }), /completed writer/)
  for (const completed of [-1, 1.5, "2"])
    await assert.rejects(coderFinalEvidence(f, f.actor, { ...final, time: { completed } }), /completed writer/)
})

test("tool evidence refuses a pending call that ceased to be current during transcript resolution", async (t) => {
  const f = await fixture(t)
  f.state.afterRead = () => {
    f.state.messages.push({ info: { ...f.b.info, id: "msg_next" }, parts: [] })
    f.state.afterRead = null
  }
  await assert.rejects(coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), /changed during lineage/)
})

test("a final superseded by another user cannot complete the old coder input", async (t) => {
  const f = await fixture(t)
  f.b.info = { ...f.b.info, finish: "stop", time: { completed: 2 } }
  f.state.messages.push({ info: { id: "msg_foreign", role: "user", sessionID: f.task.sessionID }, parts: [{ type: "text", text: "Another input" }] })
  await assert.rejects(coderFinalEvidence(f, f.actor, f.b.info), /final changed/)
})

test("coder recovers after a failed automatic compaction: retried summary on the new admitted user and its continuation are accepted, and unbacked retries stay refused", async (t) => {
  const f = await fixture(t)
  const failed = { info: { ...f.s.info, id: "msg_s_fail", error: { name: "UnknownError", data: { message: "no visible summary text" } }, finish: undefined }, parts: [] }
  const wake = { info: { id: "msg_u", sessionID: f.task.sessionID, role: "user", agent: "nurel-writer" }, parts: f.bound.payload.parts }
  const earlier = { info: { id: "msg_u0", sessionID: f.task.sessionID, role: "user", agent: "nurel-writer" }, parts: [{ type: "text", text: "Earlier turn" }] }
  const running = { info: { ...f.s.info, id: "msg_s_retry", parentID: wake.info.id, time: { created: 3 }, finish: undefined }, parts: [] }
  f.state.messages = [earlier, f.c, failed, wake, running]
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: wake.info.id, modelReference: "lan/writer" }),
    { userID: wake.info.id, assistantID: running.info.id, rootID: wake.info.id, purpose: "compaction" },
    "marker predating current admission supplies retry evidence when parent is the admitted user")
  // Paired refusal: the same earlier failed marker cannot authorize a summary parented to an unadmitted user.
  const unadmitted = { info: { id: "msg_unadmitted", sessionID: f.task.sessionID, role: "user", agent: "nurel-writer" }, parts: [{ type: "text", text: "Forged input" }] }
  const runningUnadmitted = { info: { ...running.info, id: "msg_s_unadmitted", parentID: unadmitted.info.id }, parts: [] }
  f.state.messages = [earlier, f.c, failed, wake, unadmitted, runningUnadmitted]
  await assert.rejects(coderRequestEvidence(f, { actor: f.actor, messageID: unadmitted.info.id, modelReference: "lan/writer" }), /does not belong to the admitted input/)

  // After the retried summary completes and the runtime adds a synthetic continuation K, writer turns and finals resolve to the admitted user.
  const succeeded = { info: { ...running.info, time: { created: 3, completed: 4 }, finish: "stop" }, parts: [{ type: "text", text: "Recovered summary" }] }
  const cont = { info: { id: "msg_k_retry", sessionID: f.task.sessionID, role: "user", agent: "nurel-writer" }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] }
  const writer = { info: { ...f.b.info, id: "msg_w_retry", parentID: cont.info.id }, parts: [{ type: "tool", tool: "write", callID: "call_write", state: { status: "pending" } }] }
  f.state.messages = [earlier, f.c, failed, wake, succeeded, cont, writer]
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: cont.info.id, modelReference: "lan/writer" }),
    { userID: cont.info.id, assistantID: writer.info.id, rootID: wake.info.id, purpose: "continuation" })
  assert.deepEqual(await coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), { userID: wake.info.id, assistantID: writer.info.id })
  const done = { ...writer.info, finish: "stop", time: { created: 4, completed: 5 } }
  writer.info = done
  assert.equal((await coderFinalEvidence(f, f.actor, done)).rootID, wake.info.id)

  // S20.1: failed summary on the admitted parent P followed by a succeeded summary on P, then K.
  const failedOnWake = { info: { ...running.info, id: "msg_s_wake_fail", time: { created: 3, completed: 3 }, error: { name: "UnknownError", data: { message: "no visible summary text" } } }, parts: [] }
  f.state.messages = [earlier, f.c, failed, wake, failedOnWake, succeeded, cont, writer]
  writer.info = { ...f.b.info, id: "msg_w_retry", parentID: cont.info.id }
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: cont.info.id, modelReference: "lan/writer" }),
    { userID: cont.info.id, assistantID: writer.info.id, rootID: wake.info.id, purpose: "continuation" })
  // S20.2: marker with no failed summary yet (wake landed between marker creation and first summary).
  f.state.messages = [earlier, f.c, wake, running]
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: wake.info.id, modelReference: "lan/writer" }),
    { userID: wake.info.id, assistantID: running.info.id, rootID: wake.info.id, purpose: "compaction" })

  // Case 2: one or more failed summaries then a completed summary on the same compaction marker C, followed by continuation K.
  const fail1 = { info: { ...f.s.info, id: "msg_s_fail1", error: { name: "UnknownError", data: { message: "no visible summary text" } }, finish: undefined }, parts: [] }
  const fail2 = { info: { ...f.s.info, id: "msg_s_fail2", error: { name: "UnknownError", data: { message: "no visible summary text" } }, finish: undefined }, parts: [] }
  const contSame = { info: { id: "msg_k_same", sessionID: f.task.sessionID, role: "user", agent: "nurel-writer" }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] }
  const writerSame = { info: { ...f.b.info, id: "msg_w_same", parentID: contSame.info.id }, parts: [{ type: "tool", tool: "write", callID: "call_write", state: { status: "pending" } }] }
  f.state.messages = [f.u, f.a, f.c, fail1, fail2, f.s, contSame, writerSame]
  assert.deepEqual(await coderRequestEvidence(f, { actor: f.actor, messageID: contSame.info.id, modelReference: "lan/writer" }),
    { userID: contSame.info.id, assistantID: writerSame.info.id, rootID: f.u.info.id, purpose: "continuation" })
  assert.deepEqual(await coderToolEvidence(f, f.actor, { tool: "write", callID: "call_write" }), { userID: f.u.info.id, assistantID: writerSame.info.id })

  // Refused when no automatic compaction marker precedes the user, when the marker was manual, after
  // a summary already succeeded, or when any assistant with a truthy finish (stop, tool-calls, or
  // a non-stop summary finish) followed the marker.
  const manual = { info: { id: "msg_c_manual", sessionID: f.task.sessionID, role: "user", agent: "nurel-writer" }, parts: [{ type: "compaction", auto: false }] }
  const manualFailed = { info: { ...failed.info, id: "msg_s_manual_fail", parentID: manual.info.id }, parts: [] }
  const clippedSummary = { info: { ...f.s.info, id: "msg_s_clipped", finish: "length" }, parts: [] }
  const finishedAfterMarker = { info: { ...f.a.info, id: "msg_done_after", parentID: earlier.info.id, finish: "stop" }, parts: [{ type: "text", text: "Done" }] }
  const toolCallAfterMarker = { info: { ...f.a.info, id: "msg_tool_after", parentID: earlier.info.id, finish: "tool-calls" }, parts: [] }
  for (const refused of [
    [wake, running],
    [earlier, manual, manualFailed, wake, running],
    [earlier, f.c, f.s, wake, running],
    [earlier, f.c, clippedSummary, wake, running],
    [earlier, f.c, failed, finishedAfterMarker, wake, running],
    [earlier, f.c, failed, toolCallAfterMarker, wake, running],
    [earlier, f.c, failed, wake, succeeded, running],
  ]) {
    f.state.messages = refused
    await assert.rejects(coderRequestEvidence(f, { actor: f.actor, messageID: wake.info.id, modelReference: "lan/writer" }), /Coder summary does not answer a native automatic compaction/)
  }
})

// A schema stand-in that takes any chain of calls (z.number().int().min(1).describe(...)): the
// coder's tools describe their arguments with it.
function anySchema() {
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  return chain
}
