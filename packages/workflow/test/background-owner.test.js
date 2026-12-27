import { test } from "node:test"
import assert from "node:assert/strict"
import { agentResult, backgroundTools } from "../src/background.js"
import { EngineError } from "../src/engine/index.js"

function fixture(reply) {
  const state = { reply }
  const calls = { get: [], messages: [] }
  const background = backgroundTools({ directory: "/fixture", client: { session: {
    get: async (request) => {
      calls.get.push(request)
      if (state.reply instanceof Error) throw state.reply
      return state.reply
    },
    messages: async (request) => {
      calls.messages.push(request)
      return { data: [{ info: { id: "msg_review", sessionID: "child-9", role: "assistant", agent: "code-review", finish: "stop" },
        parts: [{ type: "text", text: "Stored review findings." }] }] }
    },
    prompt: () => assert.fail("collecting stored findings must not prompt"),
    create: () => assert.fail("collecting stored findings must not create a child"),
    abort: () => assert.fail("a recovered child's stop is never inferred from a metadata read"),
  } } }, { agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: 10000 } } })
  const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
  return { state, calls, background, context,
    collect: () => background.tools.workflow_agent_result.execute({ task_id: "child-9" }, context).then(agentResult) }
}

test("unreadable background ownership never authorizes transcript reads and can be retried in the same session", async (t) => {
  for (const [kind, reply] of [
    ["foreign-id", { data: { id: "child-other", parentID: "parent" } }],
    ["missing-id", { data: { parentID: "parent" } }],
    ["sdk-error", { data: { id: "child-9", parentID: "parent" }, error: { message: "unavailable" } }],
    ["http-failure", { data: { id: "child-9", parentID: "parent" }, response: { status: 503 } }],
    ["malformed-title", { data: { id: "child-9", parentID: "parent", title: 42 } }],
    ["empty", { response: { status: 200 } }],
    ["transport", new Error("fixture control read failed")],
    ["foreign-typed-error", new EngineError("Another session is missing", { operation: "session.info", sessionID: "child-other", code: "not_found", status: 404 })],
  ]) await t.test(kind, async () => {
    const s = fixture(reply)
    await assert.rejects(s.collect(), /Could not read background task child-9's stored session; retry/)
    assert.deepEqual(s.calls.messages, [], "an unverified identity cannot read the requested transcript")
    assert.deepEqual(s.calls.get[0], { path: { id: "child-9" }, query: { directory: "/fixture" } })
    s.state.reply = { data: { id: "child-9", parentID: "parent" }, response: { status: 200 } }
    assert.deepEqual(await s.collect(), { task_id: "child-9", agent: "code-review", status: "done", findings: "Stored review findings.", recovered: true })
    assert.equal(s.calls.messages.length, 1, "the later valid read collects once without new work")
    assert.deepEqual(s.background.metadata("child-9", "parent"), { sessionId: "child-9", agent: "code-review", background: true, status: "done" })
    assert.equal(s.background.metadata("child-9", "other-parent"), undefined)
  })
})

test("definitely missing or foreign-parent background sessions stay unknown without reading a transcript", async () => {
  for (const reply of [
    { error: { name: "NotFoundError" }, response: { status: 404 } },
    { data: { id: "child-9", parentID: "other-parent" } },
  ]) {
    const s = fixture(reply)
    await assert.rejects(s.collect(), /Unknown background task for this session/)
    await assert.rejects(s.background.tools.workflow_agent_cancel.execute({ task_id: "child-9" }, s.context), /Unknown background task for this session/)
    assert.deepEqual(s.calls.messages, [])
  }
})
