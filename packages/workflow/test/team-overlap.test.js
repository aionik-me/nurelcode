import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { buildConfig } from "../src/config.js"
import teamPlugin from "../src/team-plugin.js"
import { teamStore } from "../src/team-store.js"

// The team plugin with two coders whose native turns never run: only admission and the start result matter.
async function starts(t) {
  const setup = await repository(t)
  const registry = teamRegistry()
  registry.providers.worker = { kind: "openai-compatible", baseURL: "http://coder.invalid/v1", models: { coder: { id: "fixture-coder", tools: true, context: 262144, contextMode: "manual" } } }
  registry.specialists["glm-coder"].model = "worker/coder"
  registry.specialists["glm-coder-b"] = { ...structuredClone(registry.specialists["glm-coder"]), description: "second coder" }
  const filename = path.join(setup.directory, ".nurel", "workflow.json")
  await writeFile(filename, JSON.stringify(registry))
  const sessions = []
  const userMessage = { info: { id: "msg_main", sessionID: "ses_main", role: "user" }, parts: [{ id: "prt_main", sessionID: "ses_main", messageID: "msg_main", type: "text", text: "Build the project" }] }
  const assistantMessage = { info: { id: "msg_assistant", sessionID: "ses_main", role: "assistant", parentID: "msg_main", agent: "nurel" }, parts: [] }
  const transcript = [userMessage, assistantMessage]
  const client = { session: {
    list: async (args) => ({ data: sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => { const session = { id: `ses_${sessions.length}`, directory: args.query.directory, ...args.body }; sessions.push(session); return { data: session } },
    message: async (args) => ({ data: transcript.find((message) => message.info.id === args.path.messageID) }),
    messages: async () => ({ data: transcript }), status: async () => ({ data: {} }), abort: async () => ({ data: true }),
    promptAsync: async () => ({ data: {} }), prompt: () => new Promise(() => {}),
  } }
  const options = buildConfig(registry, filename, setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamPlugin({ directory: setup.directory, client }, options)
  t.after(() => hooks.dispose())
  const context = { sessionID: "ses_main", messageID: "msg_assistant", agent: "nurel" }
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main" }, { message: userMessage.info, parts: userMessage.parts })
  return { hooks, context, directory: setup.directory }
}

test("starting a task whose paths overlap an active task's names that task and how to avoid the conflict", { timeout: 60000 }, async (t) => {
  const { hooks, context } = await starts(t)
  const brief = `Build the shell. ${"Export it from src/shell.js and cover it with a test. ".repeat(180)}`
  const raw = await hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Client shell", prompt: brief, paths: ["src/**"], tier: "T1" }, context)
  const first = JSON.parse(raw)
  assert.equal(first.overlap, undefined)
  // Main has the title and brief in its own call; a new task's counters and budgets say nothing yet.
  assert.deepEqual(Object.keys(first).filter((key) => ["title", "prompt", "counters", "bounds", "context", "sessionID", "candidate", "lastError"].includes(key)), [])
  assert.deepEqual([first.agent, first.tier, first.branch, first.next], ["glm-coder", "T1", `nurel-${first.id.slice(5)}`, "End your turn; you will be woken when a task needs you."])
  assert.ok(!raw.includes("Export it from src/shell.js") && raw.length < 1200, `the start result is ${raw.length} characters`)
  const second = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder-b", title: "Stats wiring", prompt: "Wire stats", paths: ["src/app.js"] }, context))
  assert.deepEqual(second.overlap.map((item) => [item.task, item.agent, item.paths]), [[first.id, "glm-coder", ["src/**"]]])
  assert.match(second.note, /same files/)
  for (const id of [first.id, second.id]) await hooks.tool.workflow_task_cancel.execute({ task_id: id }, context).catch(() => undefined)
})

test("a task whose brief spans many items nudges main to split it, advisory only; a small brief gets no nudge", { timeout: 60000 }, async (t) => {
  const { hooks, context } = await starts(t)
  const brief = `Build the flight model.\n${["Lift", "Drag", "Stall", "Airspeed HUD", "Altitude HUD", "Gear", "Replay test", "Fuel burn"].map((item) => `- ${item} works`).join("\n")}`
  const large = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Flight model", prompt: brief, paths: ["src/flight/**"], tier: "T2" }, context))
  assert.equal(large.size, "This task spans 8 items; consider splitting, or the coder will bank and submit as items go green.")
  assert.match(large.id, /^task-[a-f0-9]{32}$/, "the task started all the same")
  const small = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder-b", title: "Typo", prompt: "Fix the typo in README.", paths: ["README.md"], tier: "T0" }, context))
  assert.equal(small.size, undefined)
  for (const id of [large.id, small.id]) await hooks.tool.workflow_task_cancel.execute({ task_id: id }, context).catch(() => undefined)
})

// A brand-new project has no test command: main hears it at the start, before a coder and a reviewer
// spend their turns, and the task starts all the same; a project with one hears nothing.
test("starting a task in a project with no test command warns main to set testing.full, and the task starts", { timeout: 60000 }, async (t) => {
  const { hooks, context, directory } = await starts(t)
  const started = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Accounts", prompt: "Build accounts", paths: ["src/**"], tier: "T1" }, context))
  assert.equal(started.testing, "This project has no test command yet (.nurel/testing.json). Set testing.full now, or the merge gate will wait for one.")
  assert.match(started.id, /^task-[a-f0-9]{32}$/)
  await writeFile(path.join(directory, ".nurel", "testing.json"), JSON.stringify({ full: "node --test" }))
  // A testing.json NurelCode did not write shows its commands to the user once, before they first run;
  // a refusal starts nothing.
  const asked = []
  const refusing = { ...context, ask: async (request) => { asked.push(request); throw new Error("The user rejected permission to use this specific tool call.") } }
  await assert.rejects(hooks.tool.workflow_task_start.execute({ agent: "glm-coder-b", title: "Stats", prompt: "Wire stats", paths: ["lib/**"], tier: "T1" }, refusing), /rejected permission/)
  const allowing = { ...context, ask: async (request) => { asked.push(request) } }
  const tested = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder-b", title: "Stats", prompt: "Wire stats", paths: ["lib/**"], tier: "T1" }, allowing))
  assert.deepEqual(asked.map((request) => [request.permission, request.patterns]), [["testing_commands", ["full: node --test"]], ["testing_commands", ["full: node --test"]]])
  assert.equal(tested.testing, undefined)
  await hooks.tool.workflow_task_cancel.execute({ task_id: tested.id }, context).catch(() => undefined)
  const again = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder-b", title: "Stats again", prompt: "Wire stats", paths: ["lib/**"], tier: "T1" }, allowing))
  assert.equal(asked.length, 2, "the same content is not asked again")
  await hooks.tool.workflow_task_cancel.execute({ task_id: again.id }, context).catch(() => undefined)
  for (const id of [started.id, tested.id]) await hooks.tool.workflow_task_cancel.execute({ task_id: id }, context).catch(() => undefined)
})

test("workflow_task_status lists the gaps a coordinator's merged or stopped tasks left open, beside its active tasks, until a follow-up ships them", { timeout: 60000 }, async (t) => {
  const { hooks, context, directory } = await starts(t)
  const started = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Accounts", prompt: "Build accounts", paths: ["src/**"], tier: "T1" }, context))
  const store = await teamStore(directory)
  await store.records("follow-ups").write(`${started.id}.json`, { version: 2, kind: "stopped", key: "k", parent: started.id, agent: "glm-coder", title: "Accounts", status: "proposed", depth: 1, root: started.id,
    child: null, children: [], note: null, gaps: [{ id: "I2", text: "Accounts close", reason: "not done before the continuation ceiling", kind: "todo" }] })
  const listed = JSON.parse(await hooks.tool.workflow_task_status.execute({}, context))
  assert.deepEqual(listed.filter((entry) => entry.followUp).map((entry) => [entry.followUp, entry.status, entry.gaps]),
    [[started.id, "proposed", ["I2 Accounts close (todo: not done before the continuation ceiling)"]]])
  await store.records("follow-ups").write(`${started.id}.json`, { ...await store.records("follow-ups").read(`${started.id}.json`), status: "closed" })
  const after = JSON.parse(await hooks.tool.workflow_task_status.execute({}, { ...context, messageID: "msg_again" }))
  assert.equal(after.filter((entry) => entry.followUp).length, 0, "a closed follow-up is no obligation")
  await hooks.tool.workflow_task_cancel.execute({ task_id: started.id }, context).catch(() => undefined)
})
