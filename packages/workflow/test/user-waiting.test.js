import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { agentResult, backgroundTools } from "../src/background.js"
import userWaitingPlugin from "../src/user-waiting-plugin.js"
import { userWaiting } from "../src/user-waiting.js"
import { admissionFixture } from "./fixtures/admission.js"

// A coordinator session with one background agent, discover, whose child answers only when told.
function coordinator(sessionID, options = {}) {
  const completion = Promise.withResolvers()
  const client = { session: {
    create: async () => ({ data: { id: `${sessionID}-child` } }),
    prompt: () => completion.promise,
    messages: async () => ({ data: [] }),
  } }
  const background = admissionFixture(backgroundTools({ client, directory: "/work" }, { agents: { discover: { model: "lan/discover", destination: "http://lan:8080/v1", slot: 1, timeoutMs: 10000 } }, ...options }))
  const context = { sessionID, agent: "nurel", directory: "/work", abort: new AbortController().signal, metadata() {} }
  const answer = (text) => completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text }] } })
  return { answer, background, context, tools: background.tools }
}

const message = (sessionID, id, agent = "nurel") => [{ sessionID, agent }, { message: { role: "user", id, agent }, parts: [] }]
const settled = (promise) => Promise.race([promise.then(() => "settled"), setTimeout(50, "pending")])

test("a waiting collector returns as soon as the user writes, with the agent still running, and waits again once main has seen the message", async () => {
  const hooks = await userWaitingPlugin({}, {})
  const fixture = coordinator("ses_wait")
  const started = JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "discover", prompt: "Map the entry points" }, fixture.context))
  const waiting = fixture.tools.workflow_agent_result.execute({ task_id: started.task_id }, fixture.context)
  // Neither another session's message nor a child agent's prompt is the user writing here.
  await hooks["chat.message"](...message("ses_other", "msg_1"))
  await hooks["chat.message"](...message("ses_wait", "msg_1", "discover"))
  assert.equal(await settled(waiting), "pending")
  await hooks["chat.message"](...message("ses_wait", "msg_2"))
  assert.deepEqual(agentResult(await waiting), { task_id: started.task_id, agent: "discover", status: "running",
    note: "The user sent a message: answer it now; collect this later with workflow_agent_result." })
  // Until main's next request carries the message, another wait returns at once.
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: started.task_id }, fixture.context)).status, "running")
  await hooks["chat.params"]({ sessionID: "ses_wait", agent: "nurel", message: { id: "msg_2" } }, {})
  const collected = fixture.tools.workflow_agent_result.execute({ task_id: started.task_id }, fixture.context)
  assert.equal(await settled(collected), "pending")
  fixture.answer("Entry point: src/cli.js")
  assert.equal(agentResult(await collected).findings, "Entry point: src/cli.js")
})

test("a waiting collector returns after its time limit with the agent still running, and collects it later", async () => {
  const fixture = coordinator("ses_cap", { waitMs: 30 })
  const started = JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "discover", prompt: "Map the entry points" }, fixture.context))
  const capped = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: started.task_id }, fixture.context))
  assert.equal(capped.status, "running")
  assert.match(capped.note, /^Still running after \d+ s\. Continue other work, or collect it again with workflow_agent_result\.$/)
  fixture.answer("Entry point: src/cli.js")
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: started.task_id }, fixture.context)).findings, "Entry point: src/cli.js")
})

test("main's foreground task is refused for a background agent, and runs for other agents and for chat agents", async () => {
  const fixture = coordinator("ses_task")
  await fixture.background.admit(...message("ses_task", "msg_1"))
  await assert.rejects(fixture.background.before({ tool: "task", sessionID: "ses_task" }, { args: { subagent_type: "discover" } }),
    { message: "Start discover with workflow_agent_start so you stay responsive to the user; collect its findings with workflow_agent_result." })
  await fixture.background.before({ tool: "task", sessionID: "ses_task" }, { args: { subagent_type: "explore" } })
  // A chat agent cannot start background agents, so its foreground task runs.
  await fixture.background.admit(...message("ses_task", "msg_2", "helper"))
  await fixture.background.before({ tool: "task", sessionID: "ses_task" }, { args: { subagent_type: "discover" } })
})

test("the sessions remembered stay bounded: the one remembered longest goes first", () => {
  const oldest = userWaiting("ses_bound_0")
  const kept = Array.from({ length: 255 }, (_, index) => userWaiting(`ses_bound_${index + 1}`))
  assert.equal(userWaiting("ses_bound_0"), oldest, "within the bound, a session keeps its signal")
  userWaiting("ses_bound_256")
  userWaiting("ses_bound_257")
  assert.notEqual(userWaiting("ses_bound_0"), oldest, "past it, the oldest is forgotten")
  assert.equal(userWaiting("ses_bound_255"), kept.at(-1))
})
