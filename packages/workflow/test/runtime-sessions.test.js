import { test } from "node:test"
import assert from "node:assert/strict"
import { createSessionProbe, EXPECTATIONS, useRuntime } from "../src/engine/index.js"
import { sessionAPI } from "../src/runtime-verify.js"

// Explicit SDK boundary fixtures drive the actual controller and provider Responses.
// Only an owner-run runtime verify measures these operations on the pinned engine.
async function observedSession(mutate = () => {}, options = {}) {
  useRuntime("1.19.4")
  const expected = EXPECTATIONS.sessions
  const records = []
  const calls = []
  const state = { active: false, messages: [], fork: [], todos: [] }
  const response = (phase, data) => {
    const result = { data: structuredClone(data) }
    mutate(phase, result)
    return result
  }
  const client = { session: {
    async create(request) {
      calls.push("create")
      assert.deepEqual(request.body.permission, expected.permission)
      return response("create", { id: "ses_child", parentID: request.body.parentID, directory: request.query.directory })
    },
    async get(request) {
      calls.push("get")
      return response("get", { id: request.path.id, parentID: "ses_main", directory: request.query.directory, permission: expected.permission })
    },
    async prompt(request) {
      calls.push("prompt")
      assert.equal(request.body.agent, expected.agent)
      assert.match(request.body.messageID, /^msg_[a-f0-9]{12}[A-Za-z0-9]{14}$/)
      state.active = true
      const headers = { headers: {} }
      probe.headers({ sessionID: request.path.id, agent: request.body.agent }, headers)
      const init = { headers: headers.headers, signal: request.signal,
        body: JSON.stringify({ tools: [{ function: { name: "todowrite" } }], messages: [{ role: "user", content: request.body.parts[0].text }] }) }
      const send = (init) => options.asRequest ? probe.respond(new Request("https://probe.invalid/v1/chat/completions", { ...init, method: "POST" })) : probe.respond("https://probe.invalid/v1/chat/completions", init)
      const first = await send(init)
      const called = JSON.parse((await first.text()).split("\n")[0].slice(6)).choices[0].delta.tool_calls[0]
      assert.equal(called.function.name, "todowrite")
      state.todos = JSON.parse(called.function.arguments).todos
      const second = await send({ ...init,
        body: JSON.stringify({ tools: [], messages: [{ role: "tool", content: "todo written" }] }) })
      const reply = JSON.parse((await second.text()).split("\n")[0].slice(6)).choices[0].delta.content
      const user = { info: { role: "user", id: request.body.messageID, sessionID: request.path.id },
        parts: [{ type: "text", id: "prt_user", messageID: request.body.messageID, sessionID: request.path.id, text: request.body.parts[0].text }] }
      const tool = { info: { role: "assistant", id: "msg_todo", parentID: request.body.messageID, sessionID: request.path.id, time: { completed: 1 } },
        parts: [{ type: "tool", id: "prt_todo", messageID: "msg_todo", sessionID: request.path.id, tool: called.function.name, callID: called.id,
          state: { status: "completed", input: JSON.parse(called.function.arguments), output: "todo written" } }] }
      const final = { info: { role: "assistant", id: "msg_reply", parentID: request.body.messageID, sessionID: request.path.id, time: { completed: 1 }, finish: "stop" },
        parts: [{ type: "text", id: "prt_reply", messageID: "msg_reply", sessionID: request.path.id, text: reply }] }
      state.messages = [user, tool, final]
      state.active = false
      return response("prompt", final)
    },
    async status() {
      calls.push("status")
      return response(state.active ? "busy" : "idle", state.active ? { ses_child: { type: "busy" } } : {})
    },
    async messages(request) {
      calls.push("messages")
      return response(request.path.id === "ses_fork" ? "fork-messages" : state.fork.length ? "source-after-fork" : "messages", request.path.id === "ses_fork" ? state.fork : state.messages)
    },
    async todo() { calls.push("todo"); return response("todo", state.todos) },
    async fork(request) {
      calls.push("fork")
      assert.equal(request.path.id, "ses_child")
      state.fork = state.messages.map((message, index) => ({
        info: { ...structuredClone(message.info), sessionID: "ses_fork", id: `msg_fork_${index}` },
        parts: message.parts.map((part) => ({ ...structuredClone(part), id: `prt_fork_${index}`, sessionID: "ses_fork", messageID: `msg_fork_${index}` })),
      }))
      return response("fork", { id: "ses_fork", directory: request.query.directory })
    },
    async abort(request) { calls.push(`abort:${request.path.id}`); state.active = false; return { data: true } },
  } }
  const probe = createSessionProbe({ client, directory: "/private-probe" }, (entry) => records.push(entry))
  assert.equal(await probe.respond("https://probe.invalid/v1/chat/completions", {}), undefined)
  await probe.run({ sessionID: "ses_main" })
  await probe.run({ sessionID: "ses_main" })
  assert.equal(calls.filter((name) => name === "create").length, 1, "the controller runs once")
  return { main: "ses_main", probe: records, calls }
}

for (const asRequest of [false, true]) test(`C22 measures create permissions, caller message identity, fork contents, actual written todo and generating status (${asRequest ? "Request" : "URL"})`, async () => {
  const observed = await observedSession(undefined, { asRequest })
  assert.deepEqual(sessionAPI(observed, { project: "/private-probe" }), {
    ok: true, detail: "create permissions, caller message ID, completed prompt, written todo, copied fork and busy/idle status",
  })
  assert.deepEqual(observed.calls, ["create", "get", "prompt", "status", "status", "messages", "todo", "fork", "messages", "messages", "status"])
})

const changed = [
  ["foreign create directory", "create", (result) => { result.data.directory = "/another-project" }],
  ["foreign create parent", "create", (result) => { result.data.parentID = "ses_elsewhere" }],
  ["create reused main", "create", (result) => { result.data.id = "ses_main" }],
  ["create permissions ignored", "get", (result) => { delete result.data.permission }],
  ["create permissions widened", "get", (result) => { result.data.permission[0].action = "allow" }],
  ["get substituted child", "get", (result) => { result.data.id = "ses_elsewhere" }],
  ["generating child not busy", "busy", (result) => { result.data.ses_child.type = "idle" }],
  ["prompt substituted child", "prompt", (result) => { result.data.info.sessionID = "ses_elsewhere" }],
  ["prompt substituted caller", "prompt", (result) => { result.data.info.parentID = "msg_elsewhere" }],
  ["prompt unfinished", "prompt", (result) => { delete result.data.info.time.completed }],
  ["prompt wrong reply", "prompt", (result) => { result.data.parts[0].text = "another reply" }],
  ["stored caller changed", "messages", (result) => { result.data[0].info.id = "msg_elsewhere" }],
  ["stored reply missing", "messages", (result) => { result.data.pop() }],
  ["todo empty", "todo", (result) => { result.data = [] }],
  ["todo substituted", "todo", (result) => { result.data[0].content = "another task" }],
  ["fork reused source", "fork", (result) => { result.data.id = "ses_child" }],
  ["fork different directory", "fork", (result) => { result.data.directory = "/another-project" }],
  ["fork lost tool result", "fork-messages", (result) => { result.data[1].parts[0].state.output = "another result" }],
  ["fork unbound part", "fork-messages", (result) => { result.data[1].parts[0].sessionID = "ses_elsewhere" }],
  ["fork lost message", "fork-messages", (result) => { result.data.pop() }],
  ["fork changed its source", "source-after-fork", (result) => { result.data[0].parts[0].text = "rewritten source" }],
  ["sync prompt still busy", "idle", (result) => { result.data.ses_child = { type: "busy" } }],
]
for (const [name, phase, mutate] of changed) test(`C22 fails closed when ${name}`, async () => {
  const observed = await observedSession((step, result) => { if (step === phase) mutate(result) })
  assert.equal(sessionAPI(observed, { project: "/private-probe" }).ok, false)
  assert.equal(observed.probe.filter((entry) => entry.type === "session-api-error").length, 1)
  if (phase === "create") assert.equal(observed.calls.some((name) => name === "prompt" || name.startsWith("abort:")), false)
})

test("C22 grader rejects missing, duplicated, substituted and reordered neutral evidence", async (t) => {
  const observed = await observedSession()
  const mutations = [
    ["missing phase", (records) => records.filter((entry) => entry.type !== "session-api-todo")],
    ["duplicate phase", (records) => [...records, records[0]]],
    ["unknown phase", (records) => [...records, { type: "session-api-unknown", sessionID: "ses_child" }]],
    ["foreign parent", (records) => { records[0].parentID = "ses_elsewhere"; return records }],
    ["foreign directory", (records) => { records[0].directory = "/another-project"; return records }],
    ["missing caller ID", (records) => { delete records.find((entry) => entry.type === "session-api-prompt").userID; return records }],
    ["no busy status", (records) => records.filter((entry) => entry.type !== "session-api-busy")],
    ["foreign phase session", (records) => { records.find((entry) => entry.type === "session-api-todo").sessionID = "ses_elsewhere"; return records }],
    ["reused fork", (records) => { records.find((entry) => entry.type === "session-api-fork").forkID = "ses_main"; return records }],
    ["reordered phases", (records) => records.toReversed()],
  ]
  for (const [name, mutate] of mutations) await t.test(name, () => {
    const records = mutate(structuredClone(observed.probe))
    assert.equal(sessionAPI({ main: "ses_main", probe: records }, { project: "/private-probe" }).ok, false)
  })
})

test("C22 bounds an owned stuck prompt and aborts only its validated child", async () => {
  const records = []
  const aborted = []
  const client = { session: {
    async create() { return { data: { id: "ses_owned", parentID: "ses_main", directory: "/private-probe" } } },
    async get() { return { data: { id: "ses_owned", parentID: "ses_main", directory: "/private-probe", permission: EXPECTATIONS.sessions.permission } } },
    prompt() { return new Promise(() => {}) },
    async abort(request) { aborted.push(request.path.id); return { data: true } },
  } }
  await createSessionProbe({ client, directory: "/private-probe" }, (entry) => records.push(entry), { timeoutMs: 10 }).run({ sessionID: "ses_main" })
  assert.deepEqual(aborted, ["ses_owned"])
  assert.match(records.find((entry) => entry.type === "session-api-error").detail, /timed out/)
})
