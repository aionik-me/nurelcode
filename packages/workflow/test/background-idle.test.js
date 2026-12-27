import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { agentResult, backgroundTools } from "../src/background.js"

test("an unknown background status cannot release a cancelled child's unsettled slot", async (t) => {
  for (const [kind, reply] of [
    ["array", { data: [] }],
    ["invalid-entry", { data: { unrelated: { type: "unexpected" } } }],
    ["sdk-error", { data: {}, error: { message: "unavailable" }, response: { status: 503 } }],
    ["http-failure", { data: {}, response: { status: 503 } }],
    ["idle-with-error", { data: { "child-1": { type: "idle" } }, error: { message: "unavailable" } }],
  ]) await t.test(kind, async (t) => {
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const response = (text) => ({ data: { info: { finish: "stop" }, parts: [{ type: "text", text }] } })
    t.after(async () => { first.resolve(response("First review")); second.resolve(response("Second review")); await setImmediate() })
    const state = { created: 0, status: reply }
    const requests = { prompts: [], states: [], aborts: [] }
    const fixture = backgroundTools({ directory: "/fixture", client: { session: {
      create: async () => ({ data: { id: `child-${++state.created}` } }),
      prompt: (request) => { requests.prompts.push(request); return request.path.id === "child-1" ? first.promise : second.promise },
      abort: async (request) => { requests.aborts.push(request.path.id); return {} },
      status: async (request) => { requests.states.push(request); return state.status },
    } } }, { agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: 10000 } } })
    const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
    const start = () => fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review." }, context).then(JSON.parse)
    assert.equal((await start()).task_id, "child-1")
    assert.equal(JSON.parse(await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, context)).status, "cancelled")
    assert.deepEqual(requests.aborts, ["child-1"])
    await assert.rejects(start(), /has not confirmed stopping/)
    assert.equal(state.created, 1, "an unknown state cannot create a replacement")
    assert.equal(requests.prompts.length, 1)
    state.status = { data: { "child-1": { type: "busy" } } }
    await assert.rejects(start(), /has not confirmed stopping/)
    state.status = { data: { "child-1": { type: "retry", attempt: 2 } } }
    await assert.rejects(start(), /has not confirmed stopping/)
    state.status = { data: {} }
    assert.equal((await start()).task_id, "child-2", "only a validated idle answer releases the old slot")
    assert.ok(requests.states.every((request) => request.query.directory === "/fixture"))
    first.resolve(response("First review"))
    await setImmediate()
    await assert.rejects(start(), /already uses/, "the old prompt's late settlement cannot release its running successor")
    assert.equal(state.created, 2)
    assert.equal(requests.prompts.length, 2)
    second.resolve(response("Second review"))
    const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-2" }, context))
    assert.deepEqual([result.task_id, result.status, result.findings], ["child-2", "done", "Second review"])
  })
})
