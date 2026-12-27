import { test } from "node:test"
import assert from "node:assert/strict"
import { currentAssistant, nativeToolEvidence } from "../src/team-native.js"
import { team } from "./fixtures/team-mail.js"
import { createTaskRunner } from "../src/team-runner.js"

test("current assistant lookup preserves the owner's bounded window and cancellation signal", async () => {
  const actor = { sessionID: "ses_current", directory: "/private/worktree" }
  const assistant = { info: { id: "msg_current", role: "assistant" } }
  const queued = { info: { id: "msg_queued", role: "user" } }
  const signal = new AbortController().signal
  const requests = []
  const client = { session: { async messages(request) { requests.push(request); return { data: [assistant, queued] } } } }
  assert.equal(await currentAssistant(client, actor, signal), assistant)
  assert.deepEqual(requests, [{ path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 8 }, signal }])
})

test("queued-user recognition never selects past a newer assistant or an unknown trailing role", async () => {
  const actor = { sessionID: "ses_current", directory: "/private/worktree" }
  const first = { info: { id: "msg_first", role: "assistant" } }
  const last = { info: { id: "msg_last", role: "assistant" } }
  const user = { info: { id: "msg_user", role: "user" } }
  const response = { data: [first, user, last, user] }
  const client = { session: { async messages() { return response } } }
  assert.equal(await currentAssistant(client, actor), last)
  for (const data of [[first, { info: { role: "system" } }], [first, {}], [user], []]) {
    response.data = data
    assert.equal(await currentAssistant(client, actor), null)
  }
  response.data = [first]
  response.error = { name: "APIError" }
  assert.equal(await currentAssistant(client, actor), null)
})

test("a queued user does not displace the admitted pending tool or authorize a later foreign tool", async (t) => {
  const f = await team(t)
  const runner = createTaskRunner(f.store)
  const held = await runner.acquire(f.task.id)
  t.after(() => runner.release(held.ticket).catch(() => {}))
  const admission = await runner.admit(held.ticket, { kind: "task", text: "Assignment", system: "FROZEN" })
  await runner.bind(f.coder, { partID: admission.payload.parts[0].id, messageID: "msg_admitted" })
  const assistant = { info: { id: "msg_working", role: "assistant", sessionID: f.coder.sessionID, parentID: "msg_admitted", time: {},
    providerID: f.task.snapshot.model.providerID, modelID: f.task.snapshot.model.alias },
    parts: [{ type: "tool", callID: "call_write", tool: "write", state: { status: "pending" } }] }
  const user = { info: { id: "msg_queued", role: "user", sessionID: f.coder.sessionID }, parts: [{ type: "text", text: "Later request" }] }
  const messages = [assistant, user]
  const client = { session: { async messages(request) {
    assert.equal(request.query.limit, 8)
    return { data: messages }
  } } }
  const options = { store: f.store, runner, client }
  const call = { tool: "write", callID: "call_write" }
  const before = await f.store.task(f.task.id)
  assert.deepEqual(await nativeToolEvidence(options, f.coder, call), { userID: "msg_admitted", assistantID: "msg_working" })
  assert.deepEqual(await f.store.task(f.task.id), before, "evidence lookup never admits the queued user or resets a budget")
  messages.push({ ...assistant, info: { ...assistant.info, id: "msg_new", parentID: user.info.id } })
  await assert.rejects(nativeToolEvidence(options, f.coder, call), /bound admission|user/i)
})
