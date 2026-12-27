import { test } from "node:test"
import assert from "node:assert/strict"
import { team } from "./fixtures/team-mail.js"
import { createTaskRunner } from "../src/team-runner.js"
import { bindTaskInput, configureTaskInstance, nativeRequestEvidence, nativeToolEvidence, taskForDirectory } from "../src/team-native.js"
import { writeFile } from "node:fs/promises"
import path from "node:path"

test("native binding rejects changed text, extra parts, a substituted model and a system of the turn's own before storage", async (t) => {
  const { store, task, coder } = await team(t)
  const runner = createTaskRunner(store)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: "Frozen assignment", system: "Frozen profile" })
  const hook = { sessionID: coder.sessionID, agent: "nurel-writer", model: admitted.payload.model }
  const output = { message: { id: "msg_user", role: "user" }, parts: admitted.payload.parts }
  const options = { store, runner, directory: coder.directory }
  for (const changed of [
    { ...output, parts: [{ ...output.parts[0], text: "Substituted assignment" }] },
    { ...output, parts: [...output.parts, { id: "prt_extra", type: "text", text: "Additional instructions" }] },
    { ...output, message: { ...output.message, system: admitted.payload.system } },
  ]) await assert.rejects(bindTaskInput(options, hook, changed), /frozen|differs/i)
  await assert.rejects(bindTaskInput(options, { ...hook, model: { ...hook.model, modelID: "another" } }, output), /frozen|differs/i)
  assert.equal((await runner.inspect(task.id)).admission.messageID, null)
  assert.equal((await bindTaskInput(options, hook, output)).messageID, "msg_user")
  await runner.release(held.ticket, { interrupted: true })
})

test("native dispatch evidence identifies the current incomplete assistant of the bound user and model", async (t) => {
  const { store, task, coder } = await team(t)
  const runner = createTaskRunner(store)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: "Frozen assignment", system: "Frozen profile" })
  await runner.bind(coder, { partID: admitted.payload.parts[0].id, messageID: "msg_user" })
  const current = { id: "msg_current", role: "assistant", sessionID: coder.sessionID, parentID: "msg_user", providerID: admitted.payload.model.providerID, modelID: admitted.payload.model.modelID, time: {} }
  const responses = { info: current }
  const calls = []
  const client = { session: { async messages(input) { calls.push(input); return { data: [responses] } } } }
  const request = { actor: coder, messageID: "msg_user", modelReference: task.snapshot.model.reference }
  assert.deepEqual(await nativeRequestEvidence({ store, runner, client }, request), { userID: "msg_user", assistantID: "msg_current" })
  assert.equal(calls[0].query.directory, coder.directory)
  assert.equal(calls[0].query.limit, 8)
  // A message the user typed while this turn runs is stored after its assistant; the turn's next
  // request still belongs to that assistant.
  const queued = { info: { id: "msg_typed", role: "user", sessionID: coder.sessionID } }
  const window = { data: [responses, queued] }
  const typed = { session: { async messages() { return window } } }
  assert.deepEqual(await nativeRequestEvidence({ store, runner, client: typed }, request), { userID: "msg_user", assistantID: "msg_current" })
  // Anything but user messages after it, or no assistant at all, is not the dispatched turn.
  window.data = [responses, { info: { ...current, id: "msg_later", parentID: "msg_other" } }]
  await assert.rejects(nativeRequestEvidence({ store, runner, client: typed }, request), /native assistant/i)
  window.data = [queued]
  await assert.rejects(nativeRequestEvidence({ store, runner, client: typed }, request), /native assistant/i)
  for (const change of [{ role: "user" }, { parentID: "msg_other" }, { sessionID: "ses_other" }, { modelID: "another" }, { time: { completed: Date.now() } }]) {
    responses.info = { ...current, ...change }
    await assert.rejects(nativeRequestEvidence({ store, runner, client }, request), /native assistant/i)
  }
  await runner.release(held.ticket, { interrupted: true })
})

test("directory bootstrap is canonical task lookup and grants no actor identity", async (t) => {
  const { store, task, workspace } = await team(t)
  assert.equal((await taskForDirectory(store, task.worktree)).id, task.id)
  assert.equal(await taskForDirectory(store, workspace), undefined)
  assert.equal(await taskForDirectory(store, `${workspace}/missing-worktree`), undefined)
  await assert.rejects(store.actor({ sessionID: "ses_unbound", directory: task.worktree }), /unknown|identity/i)
})

test("coordinator compaction accepts native manual and automatic markers, rejecting malformed parents", async (t) => {
  const setup = await team(t)
  const assistant = { id: "msg_summary", role: "assistant", sessionID: setup.coordinator.sessionID, parentID: "msg_compact",
    providerID: "lan", modelID: "glm", agent: "compaction", mode: "compaction", summary: true, time: {} }
  const parent = { info: { id: "msg_compact", role: "user", sessionID: setup.coordinator.sessionID }, parts: [] }
  const client = { session: {
    async messages() { return { data: [{ info: assistant }] } },
    async message(input) {
      assert.equal(input.path.id, setup.coordinator.sessionID)
      assert.equal(input.path.messageID, parent.info.id)
      assert.equal(input.query.directory, setup.coordinator.directory)
      return { data: parent }
    },
  } }
  const request = { actor: setup.coordinator, messageID: parent.info.id, modelReference: "lan/glm" }
  // Native's Compact session command omits auto, and its server defaults that marker to false.
  // A coordinator has no admitted coder/reviewer job to continue through this marker.
  for (const auto of [false, true]) {
    parent.parts = [{ type: "compaction", auto }]
    assert.deepEqual(await nativeRequestEvidence({ store: setup.store, client }, request),
      { userID: parent.info.id, assistantID: assistant.id, purpose: "compaction" })
  }
  for (const parts of [[], [{ type: "text", text: "Summarize this" }], [{ type: "compaction" }],
    [{ type: "compaction", auto: "false" }], [{ type: "compaction", auto: false }, { type: "text", text: "Additional input" }]]) {
    parent.parts = parts
    await assert.rejects(nativeRequestEvidence({ store: setup.store, client }, request), /compaction user/)
  }
  parent.parts = [{ type: "compaction", auto: false }]
  parent.info.role = "assistant"
  await assert.rejects(nativeRequestEvidence({ store: setup.store, client }, request), /compaction user/)
  parent.info.role = "user"
  assistant.summary = false
  await assert.rejects(nativeRequestEvidence({ store: setup.store, client }, request), /compaction user/)
})

test("coordinator compaction accepts a summary retried on a later user after a failed unanswered compaction marker, and refuses otherwise", async (t) => {
  const setup = await team(t)
  const sessionID = setup.coordinator.sessionID
  const user = (id, parts) => ({ info: { id, role: "user", sessionID }, parts })
  const summaryMsg = (id, parentID, extra = {}, parts = []) => ({
    info: { id, role: "assistant", sessionID, parentID, providerID: "lan", modelID: "glm", agent: "compaction", mode: "compaction", summary: true, ...extra },
    parts,
  })
  const wake = user("msg_wake", [{ type: "text", text: "Team wake: task finished." }])
  const running = summaryMsg("msg_retry", wake.info.id, { time: {} })
  const state = { messages: [] }
  const client = { session: {
    async messages() { return { data: state.messages } },
    async message(input) { return { data: state.messages.find((message) => message.info.id === input.path.messageID) } },
  } }
  const request = { actor: setup.coordinator, messageID: wake.info.id, modelReference: "lan/glm" }

  for (const auto of [true, false]) {
    const marker = user("msg_compact", [{ type: "compaction", auto }])
    const failed = summaryMsg("msg_failed", marker.info.id, { time: { created: 1, completed: 2 }, error: { name: "UnknownError", data: { message: "no visible summary text" } } })
    state.messages = [user("msg_turn", [{ type: "text", text: "Start" }]), marker, failed, wake, running]
    assert.deepEqual(await nativeRequestEvidence({ store: setup.store, client }, request),
      { userID: wake.info.id, assistantID: running.info.id, purpose: "compaction" })
  }

  // Stored shape from a session previously locked by the old refusal: [A, C, S_fail, W1, S_refused(W1), W2, S(W2)].
  const priorTurn = { info: { id: "msg_prev_turn", role: "assistant", sessionID, parentID: "msg_turn", agent: "nurel", finish: "stop", time: { created: 1, completed: 1 } }, parts: [{ type: "text", text: "Prior turn" }] }
  const marker = user("msg_compact", [{ type: "compaction", auto: true }])
  const failed = summaryMsg("msg_failed", marker.info.id, { time: { created: 1, completed: 2 }, error: { name: "UnknownError", data: { message: "no visible summary text" } } })
  const wake1 = user("msg_wake_1", [{ type: "text", text: "Wake 1" }])
  const refusedWake1 = summaryMsg("msg_refused_1", wake1.info.id, { time: { created: 3, completed: 4 }, error: { name: "UnknownError", data: { message: "Coordinator summary does not answer a compaction user" } } })
  state.messages = [priorTurn, marker, failed, wake1, refusedWake1, wake, running]
  assert.deepEqual(await nativeRequestEvidence({ store: setup.store, client }, request),
    { userID: wake.info.id, assistantID: running.info.id, purpose: "compaction" })

  // S20.2: a wake arriving between marker creation and its first summary (either on a fresh retry
  // marker C2 or on a first compaction marker C1) is accepted.
  const marker2 = user("msg_compact_2", [{ type: "compaction", auto: true }])
  for (const accepted of [
    [priorTurn, marker, wake, running],
    [priorTurn, marker, failed, marker2, wake, running],
  ]) {
    state.messages = accepted
    assert.deepEqual(await nativeRequestEvidence({ store: setup.store, client }, request),
      { userID: wake.info.id, assistantID: running.info.id, purpose: "compaction" })
  }

  // Refused when no compaction marker precedes it, once a summary succeeded, or when any assistant
  // with a truthy finish (stop, tool-calls, or a non-stop summary finish) followed the marker.
  const ok = summaryMsg("msg_ok", marker.info.id, { time: { created: 1, completed: 2 }, finish: "stop" }, [{ type: "text", text: "Summary" }])
  const clipped = summaryMsg("msg_clipped", marker.info.id, { time: { created: 1, completed: 2 }, finish: "length" }, [])
  const retriedOk = summaryMsg("msg_retried_ok", wake1.info.id, { time: { created: 3, completed: 4 }, finish: "stop" }, [{ type: "text", text: "Recovered summary" }])
  const finishedTurn = { info: { id: "msg_done", role: "assistant", sessionID, parentID: wake1.info.id, agent: "nurel", finish: "stop", time: { created: 3, completed: 4 } }, parts: [{ type: "text", text: "Done" }] }
  const toolCallTurn = { info: { id: "msg_tool", role: "assistant", sessionID, parentID: wake1.info.id, agent: "nurel", finish: "tool-calls", time: { created: 3, completed: 4 } }, parts: [] }
  for (const refused of [
    [wake, running],
    [marker, ok, wake, running],
    [marker, clipped, wake, running],
    [marker, failed, wake1, retriedOk, wake, running],
    [marker, failed, wake1, finishedTurn, wake, running],
    [marker, failed, wake1, toolCallTurn, wake, running],
    [wake, marker, failed, running],
  ]) {
    state.messages = refused
    await assert.rejects(nativeRequestEvidence({ store: setup.store, client }, request), /Coordinator summary does not answer a compaction user/)
  }
})


test("native tool evidence rejects stale assistants, foreign users and reusable call IDs without a pending tool", async (t) => {
  const { store, task, coder } = await team(t)
  const runner = createTaskRunner(store)
  const held = await runner.acquire(task.id)
  t.after(() => runner.release(held.ticket).catch(() => {}))
  const admission = await runner.admit(held.ticket, { kind: "task", text: "Assignment", system: "Profile" })
  await runner.bind(coder, { partID: admission.payload.parts[0].id, messageID: "msg_user" })
  const assistant = { id: "msg_assistant", role: "assistant", sessionID: coder.sessionID, parentID: "msg_user", providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} }
  const pending = { type: "tool", callID: "call_write", tool: "write", state: { status: "pending" } }
  let message = { info: assistant, parts: [pending] }
  const client = { session: { async messages() { return { data: [message] } } } }
  const call = { callID: "call_write", tool: "write" }
  assert.deepEqual(await nativeToolEvidence({ store, runner, client }, coder, call), { userID: "msg_user", assistantID: "msg_assistant" })
  for (const info of [{ ...assistant, parentID: "msg_other" }, { ...assistant, error: {} }, { ...assistant, time: { completed: Date.now() } }, { ...assistant, modelID: "other" }]) {
    message = { info, parts: [pending] }
    await assert.rejects(nativeToolEvidence({ store, runner, client }, coder, call), /native|bound admission|user/i)
  }
  message = { info: assistant, parts: [{ ...pending, state: { status: "completed" } }] }
  await assert.rejects(nativeToolEvidence({ store, runner, client }, coder, call), /pending/)
  message = { info: assistant, parts: [pending] }
  await assert.rejects(nativeToolEvidence({ store, runner, client }, coder, { ...call, callID: "call_old" }), /pending/)
})

// Launches leave the project's own runtime config off (src/cli.js), and with it the runtime's own reading
// of AGENTS.md: a coder's instance reads its worktree's, not the workspace's main one.
test("a coder's instance reads its own worktree's AGENTS.md", async (t) => {
  const setup = await team(t)
  await writeFile(path.join(setup.workspace, "AGENTS.md"), "Main's copy.\n")
  await writeFile(path.join(setup.task.worktree, ".git"), "gitdir: elsewhere\n")
  await writeFile(path.join(setup.task.worktree, "AGENTS.md"), "The task's copy.\n")
  const config = { instructions: [path.join(setup.workspace, "AGENTS.md")], provider: {}, agent: {} }
  configureTaskInstance(config, setup.task, setup.workspace, { FIXTURE_KEY: "fixture" })
  assert.deepEqual(config.instructions, [path.join(setup.task.worktree, "AGENTS.md")])
})
