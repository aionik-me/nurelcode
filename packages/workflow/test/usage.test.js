import { test } from "node:test"
import assert from "node:assert/strict"
import { sessionUsage, mergeUsageMessages, loadUsageMessages, contextUsageLabel, turnUsageLabel } from "../src/usage.js"
import { specialistSessions, workflowStatus } from "../src/status.js"

const providers = [{ id: "deepseek", models: { flash: { limit: { context: 524288 } }, review: { limit: { context: 524288 } }, check: { limit: { context: 131072 } } } }]
const assistant = (id, modelID, tokens, extra = {}) => ({ id, role: "assistant", providerID: "deepseek", modelID, sessionID: `session-${modelID}`, time: { created: Number(id.slice(1)) }, tokens, cost: 0, ...extra })

test("context uses each runtime model's capacity and includes cached input and reasoning exactly once", () => {
  const main = sessionUsage([assistant("m1", "flash", { input: 245000, output: 1400, reasoning: 183, cache: { read: 1000, write: 0 } })], providers, "deepseek/flash", 32768)
  assert.equal(main.context, 524288)
  assert.equal(main.used, 247583)
  assert.equal(main.percent, 47)
  assert.equal(main.input, 246000)
  assert.equal(main.output, 1583)
  assert.match(contextUsageLabel(main), /241\.8K \/ 512K · 47%/)
  const review = sessionUsage([assistant("m2", "review", { input: 4000, output: 800, cache: { read: 0 } })], providers, "deepseek/review", 32768)
  assert.equal(review.used, 4800)
  assert.equal(review.context, 524288)
  assert.equal(review.percent, 1)
  assert.equal(turnUsageLabel(review), "3.9K in · 800 out")
  assert.equal(sessionUsage([], providers, "deepseek/check", 32768).context, 131072)
})

test("usage shows the last reported turn rather than summing turns or fabricating streaming counts", () => {
  const first = assistant("m1", "flash", { input: 1000, output: 100 })
  const second = assistant("m2", "flash", { input: 2000, output: 200 })
  const streaming = assistant("m3", "flash", { input: 0, output: 0 })
  const summary = assistant("m4", "flash", { input: 6000, output: 600 }, { summary: true })
  const usage = sessionUsage([first, second, streaming, summary], providers, "deepseek/flash")
  assert.equal(usage.used, 2200)
  assert.equal(usage.messageID, "m2")
  const missing = sessionUsage([streaming], providers, "deepseek/flash")
  assert.equal(missing.reported, false)
  assert.equal(missing.percent, undefined)
  assert.equal(contextUsageLabel(missing), "— / 512K")
  assert.equal(turnUsageLabel(missing), "no usage reported")
  assert.equal(sessionUsage([], [], "custom/model", 8192).context, 8192)
})

test("child snapshot metadata merges with live updates without double counting or losing restored turns", () => {
  const snapshot = [assistant("m1", "review", { input: 1000, output: 100 }), assistant("m2", "review", { input: 0, output: 0 })]
  const live = [assistant("m2", "review", { input: 3000, output: 300 }), assistant("m3", "review", { input: 0, output: 0 })]
  const merged = mergeUsageMessages(snapshot, live)
  assert.deepEqual(merged.map((message) => message.id), ["m1", "m2", "m3"])
  assert.equal(sessionUsage(merged, providers, "deepseek/review").used, 3300)
  assert.equal(sessionUsage(mergeUsageMessages(snapshot, []), providers, "deepseek/review").used, 1100)
})

test("native and background child links stay scoped to their agent and collector links are deduplicated", () => {
  const roster = { main: { id: "nurel", reference: "deepseek/flash" }, specialists: [
    { id: "code-review", kind: "agent", enabled: true }, { id: "project-check", kind: "agent", enabled: true }, { id: "disabled", kind: "agent", enabled: false },
  ] }
  const parts = [
    { type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: { sessionId: "review-1", agent: "code-review" } } },
    { type: "tool", tool: "workflow_agent_result", state: { status: "completed", input: { task_id: "review-1" } } },
    { type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "project-check" }, metadata: { sessionID: "check-1" } } },
    { type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: { sessionID: "review-2", agent: "code-review" } } },
  ]
  assert.deepEqual(specialistSessions(roster, parts), { "code-review": ["review-1", "review-2"], "project-check": ["check-1"] })
  const mainUsage = { used: 247583, context: 524288 }
  const childUsage = { "code-review": { used: 4800, context: 524288 }, "project-check": { reported: false, context: 131072 } }
  const status = workflowStatus(roster, { parts, mainUsage, childUsage, childStatuses: { "review-2": "busy" } })
  assert.equal(status.main.usage, mainUsage)
  assert.equal(status.specialists[0].status, "running")
  assert.equal(status.specialists[0].usage.used, 4800)
  assert.equal(status.specialists[1].usage.reported, false)
})

test("restored child usage reads metadata through the native SDK without an inference request", async () => {
  const controller = new AbortController()
  const messages = [assistant("m1", "review", { input: 1000, output: 100 })]
  const client = { session: { async messages(parameters, options) {
    assert.deepEqual(parameters, { sessionID: "review-1", limit: 50 })
    assert.equal(options.signal, controller.signal)
    return { data: messages.map((info) => ({ info, parts: [{ type: "text", text: "large tool output" }] })) }
  } } }
  assert.deepEqual(await loadUsageMessages(client, "review-1", controller.signal), messages)
  await assert.rejects(loadUsageMessages({ session: { messages: async () => ({ error: "not found" }) } }, "missing"), /Child usage unavailable/)
})
