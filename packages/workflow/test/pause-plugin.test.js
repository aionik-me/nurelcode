import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import pausePlugin from "../src/pause-plugin.js"
import bridgePlugin from "../src/bridge-plugin.js"
import { initBridge, readState } from "../src/bridge.js"
import { attachSession } from "../src/team-attach.js"
import { teamStore } from "../src/team-store.js"
import { buildConfig } from "../src/config.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// One coordinator session whose stored todos the fake SDK serves; read replaces that reply.
async function coordinator(t, todos, read = async () => ({ data: todos })) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-pause-plugin-")))
  removeLast(t, directory)
  const toasts = []
  const client = { session: { todo: () => read() }, tui: { async showToast(request) { toasts.push(request.body) } } }
  const hooks = await pausePlugin({ directory, client }, { workspace: directory, coordinator: "nurel" })
  const say = async (text, agent = "nurel", sessionID = "ses_main") => {
    const output = { message: { id: `msg_${Math.random()}`, role: "user" }, parts: [{ type: "text", text }] }
    await hooks["chat.message"]({ agent, sessionID, messageID: output.message.id }, output)
    return output.parts.filter((part) => part.synthetic).map((part) => part.text).join("\n")
  }
  const tool = (name, args = {}, sessionID = "ses_main") => hooks["tool.execute.before"]({ tool: name, sessionID, callID: `call_${Math.random()}` }, { args })
  tool.hooks = hooks
  return { say, tool, toasts, directory }
}

// The real Bridge delivering a peer's message to the coordinator's session. The client admits each
// prompt as the runtime does: a new user message whose parts keep every field Bridge sent.
async function bridge(t, pause) {
  const exchange = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-pause-exchange-")))
  removeLast(t, exchange)
  const settings = await initBridge(pause.directory, { exchange, peers: ["claude"] })
  const store = await teamStore(pause.directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory: pause.directory })
  await attachSession(store, "ses_main")
  const delivered = []
  const stored = []
  const client = { session: {
    status: async () => ({ data: {} }),
    messages: async () => ({ data: stored }),
    message: async (request) => ({ data: stored.find((message) => message.info.id === request.path.messageID) }),
    promptAsync: async (request) => {
      const messageID = request.body.messageID
      const output = { message: { id: messageID, sessionID: request.path.id, role: "user", agent: request.body.agent },
        parts: request.body.parts.map((part, index) => ({ ...part, id: `prt_${messageID}_${index}`, sessionID: request.path.id, messageID })) }
      await pause.tool.hooks["chat.message"]({ agent: request.body.agent, sessionID: request.path.id, messageID }, output)
      delivered.push(output.parts)
      stored.push({ info: output.message, parts: output.parts })
      return { data: true }
    },
  } }
  // The saved cursor can be visible while the first delivery is still finishing.
  // Keep the normal poll so a second idle event during that pass is picked up.
  const hooks = await bridgePlugin({ directory: pause.directory, client }, { workspace: pause.directory, coordinator: "nurel" })
  t.after(() => hooks.dispose())
  return async (number, body) => {
    const before = delivered.length
    await writeFile(path.join(exchange, "messages", `${String(number).padStart(4, "0")}-claude-to-nurel.md`), `from: claude\nto: nurel\nsubject: Request ${number}\n\n${body}\n`)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
    // A Mac at a load average of 100 took longer than the 5 s once given here.
    const deadline = Date.now() + 60000
    while (delivered.length === before || (await readState(pause.directory, settings)).delivered !== number) {
      assert.ok(Date.now() < deadline, "Bridge must observe the stored peer part")
      await setTimeout(10)
    }
    return delivered.at(-1)
  }
}

const plan = [
  { content: "Add the login form", status: "completed", priority: "high" },
  { content: "Wire the login API", status: "pending", priority: "high" },
  { content: "Write login API tests", status: "pending", priority: "medium" },
]
const advance = (content, status = "in_progress") => ({ todos: plan.map((todo) => todo.content === content ? { ...todo, status } : todo) })

test("/pause arms a step; starting that step stops the coordinator until the user replies", async (t) => {
  const { say, tool, toasts } = await coordinator(t, plan)
  const armed = await say("/pause wire the login api")
  assert.match(armed, /The user set a pause before todo step "Wire the login API"/)
  // The coordinator keeps the plan current so a voluntary stop is visible, and tells the
  // user that a plain reply continues (there is no unpause command to look for).
  assert.match(armed, /mark the steps before it completed/)
  assert.match(armed, /their next reply continues/)
  assert.deepEqual(toasts.at(-1), { title: "Pause set", message: "Wire the login API", variant: "info", duration: 8000 })
  await tool("read", { filePath: "src/app.js" })
  await tool("todowrite", advance("Write login API tests"))
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API" at the user's request[\s\S]*their next reply continues/)
  assert.equal(toasts.at(-1).title, "Paused before")
  for (const name of ["read", "edit", "bash", "workflow_task_start", "task"]) await assert.rejects(tool(name), /Paused before "Wire the login API"/, name)
  for (const name of ["todoread", "question"]) await tool(name)
  assert.match(await say("Tested it, looks good"), /That step may start now/)
  await tool("todowrite", advance("Wire the login API"))
  await tool("edit", { filePath: "src/api.js" })
})

test("the user's messages in a session with no pause take no lock and write no pause state", async (t) => {
  const { say, directory } = await coordinator(t, plan)
  const { readdir } = await import("node:fs/promises")
  assert.equal(await say("hello"), "")
  await say("and another thing")
  assert.deepEqual((await readdir(path.join(directory, ".nurel"))).filter((name) => name.startsWith("pauses.json")), [])
  assert.match(await say("/pause 2"), /set a pause before todo step "Wire the login API"/)
  assert.match(await say("ok"), /That step may start now/, "a session with a pause is released as before")
})

test("an unreadable todo list never lets a tool run past an armed pause, and never blocks the go-ahead", async (t) => {
  const reply = { failed: false }
  const { say, tool } = await coordinator(t, plan, async () => reply.failed ? { error: { name: "UnknownError" }, data: undefined } : { data: plan })
  await say("/pause 2")
  reply.failed = true
  // An empty list would show no pending armed step, so the step could start unpaused.
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /todo list could not be read/)
  await assert.rejects(tool("edit"), /todo list could not be read/)
  assert.match(await say("/pause 3"), /todo list could not be read/)
  reply.failed = false
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API"/, "the next check holds the step")
  reply.failed = true
  // A held step is already known; releasing it needs no todo read.
  assert.match(await say("Tested it, go ahead"), /That step may start now/)
  await tool("read")
})

test("a /pause command while a step is held is no go-ahead; the user's next ordinary reply is", async (t) => {
  const { say, tool } = await coordinator(t, plan)
  await say("/pause 2")
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API"/)
  const listed = await say("/pause")
  assert.match(listed, /Armed todo pauses: "Wire the login API"/)
  assert.doesNotMatch(listed, /may start now/)
  await assert.rejects(tool("edit"), /Paused before "Wire the login API"/)
  assert.doesNotMatch(await say("/pause 3"), /may start now/)
  await assert.rejects(tool("edit"), /Paused before "Wire the login API"/)
  assert.match(await say("Tested it, go ahead"), /The user replied after the pause before "Wire the login API". That step may start now/)
  await tool("todowrite", advance("Wire the login API"))
  assert.match(await say("/pause"), /Armed todo pauses: "Write login API tests"/)
})

test("/pause lists, clears and refuses unclear or already-started steps without arming anything", async (t) => {
  const { say, tool, toasts } = await coordinator(t, plan)
  assert.match(await say("/pause"), /No todo pauses are armed/)
  assert.match(await say("/pause login"), /not applied: "login" matches 3 todo steps/)
  assert.equal(toasts.at(-1).variant, "error")
  assert.match(await say("/pause 1"), /not applied: "Add the login form" is already completed/)
  await say("/pause 3")
  assert.match(await say("/pause"), /Armed todo pauses: "Write login API tests"/)
  assert.match(await say("/pause off"), /cleared all todo pauses/)
  await tool("todowrite", advance("Write login API tests"))
})

test("a step chosen by number keeps its own identity even when an earlier step has the same wording", async (t) => {
  const twins = [{ content: "Deploy", status: "completed", priority: "high" }, { content: "Deploy", status: "pending", priority: "high" }]
  const { say } = await coordinator(t, twins)
  assert.match(await say("/pause 2"), /The user set a pause before todo step "Deploy"/)
  assert.match(await say("/pause 1"), /not applied: "Deploy" is already completed/)
})

test("the user's reply consumes a pause even when the step's stored wording drifted in case or spacing", async (t) => {
  const todos = [{ content: "Build", status: "completed", priority: "high" }, { content: "Deploy", status: "pending", priority: "high" }]
  const { say, tool } = await coordinator(t, todos)
  await say("/pause deploy")
  await tool("todowrite", { todos: [todos[0], { ...todos[1], content: " deploy " }] })
  todos[1] = { ...todos[1], content: " deploy " }
  await assert.rejects(tool("edit"), /Paused before "Deploy"/)
  assert.match(await say("go ahead"), /That step may start now/)
  assert.match(await say("/pause"), /No todo pauses are armed/)
  await tool("edit")
})

test("a coordinator that stops at the paused step on its own is released by the user's next reply, not paused twice", async (t) => {
  const todos = structuredClone(plan)
  const { say, tool } = await coordinator(t, todos)
  todos[0].status = "pending"
  await say("/pause wire the login api")
  assert.doesNotMatch(await say("Go ahead"), /may start now/, "an earlier step is still next, so this is not the go-ahead")
  todos[0].status = "completed"
  // The coordinator honoured the note: it finished step 1 and stopped without touching step 2.
  assert.match(await say("Tested it, go ahead"), /The user replied after the pause before "Wire the login API". That step may start now/)
  assert.match(await say("/pause"), /No todo pauses are armed/)
  await tool("todowrite", advance("Wire the login API"))
})

test("pauses belong to the coordinator's own session; other agents and sessions are untouched", async (t) => {
  const { say, tool } = await coordinator(t, plan)
  assert.equal(await say("/pause 2", "code-review"), "", "a subagent's text is never a user command")
  await say("/pause 2")
  await tool("todowrite", advance("Wire the login API"), "ses_other")
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before/)
  await tool("read", {}, "ses_child")
})

test("every launch loads the pause plugin for the coordinator and tells it to keep step status current", () => {
  const config = buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project")
  const entry = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("/pause-plugin.js"))
  assert.deepEqual(entry[1], { workspace: "/tmp/project", coordinator: "nurel", chatAgents: [] })
  assert.match(config.agent.nurel.prompt, /Mark each todo step completed as soon as it is done, and mark the next one in_progress with todowrite before starting it\. The user may have set a pause there with \/pause/)
  assert.match(config.agent.nurel.prompt, /the user's next reply continues/)
})

test("rewording, cancelling or starting work on the armed step without todowrite all stop the coordinator", async (t) => {
  for (const attempt of [
    (tool) => tool("todowrite", { todos: plan.map((todo) => todo.content === "Wire the login API" ? { ...todo, content: "Wire the login API (go)", status: "in_progress" } : todo) }),
    (tool) => tool("todowrite", { todos: plan.map((todo) => todo.content === "Wire the login API" ? { ...todo, content: "Hook up the login endpoint" } : todo) }),
    (tool) => tool("todowrite", advance("Wire the login API", "cancelled")),
  ]) {
    const { say, tool } = await coordinator(t, plan)
    await say("/pause 2")
    await assert.rejects(attempt(tool), /Paused before "Wire the login API"/)
    await assert.rejects(tool("edit"), /Paused before/, "the hold follows")
  }
  // Earlier steps done, nothing in progress, the armed step next: substantive work is that step.
  const { say, tool } = await coordinator(t, plan)
  await say("/pause 2")
  await tool("read", { filePath: "src/api.js" })
  await assert.rejects(tool("bash", { command: "npm run build" }), /Paused before "Wire the login API"/)
})

test("only the user's own words release a hold, and a multi-line /pause names its step on the first line", async (t) => {
  const { say, tool } = await coordinator(t, plan)
  await say("/pause 2\nthen tell me what you'd test")
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API"/)
  const synthetic = { message: { id: "msg_synthetic", role: "user" }, parts: [{ type: "text", text: "Continue if you have next steps", synthetic: true }] }
  const hooks = tool.hooks
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main", messageID: "msg_synthetic" }, synthetic)
  await assert.rejects(tool("edit"), /Paused before/, "a synthetic continuation is not the user")
  await say("ok, continue")
  await tool("edit")
})

test("damaged pause state never blocks the user's messages, reading tools or other sessions, and /pause off resets it", async (t) => {
  const { say, tool, directory } = await coordinator(t, plan)
  await say("/pause 2")
  const { writeFile, readdir } = await import("node:fs/promises")
  await writeFile(path.join(directory, ".nurel", "pauses.json"), "{broken")
  assert.match(await say("what's next?"), /Pause state .* is unreadable; type \/pause off to reset it/)
  await tool("todoread")
  await tool("question")
  await tool("read", {}, "ses_child")
  await assert.rejects(tool("edit"), /unreadable; type \/pause off to reset it/)
  assert.match(await say("/pause off"), /cleared all todo pauses/)
  assert.ok((await readdir(path.join(directory, ".nurel"))).some((name) => name.startsWith("pauses.json.damaged-")), "the damaged file is kept aside")
  await tool("edit")
})

test("a chat agent arms and honours /pause like nurel; a reviewer's message does not", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-pause-chat-")))
  removeLast(t, directory)
  const client = { session: { async todo() { return { data: plan } } }, tui: { async showToast() {} } }
  const hooks = await pausePlugin({ directory, client }, { workspace: directory, coordinator: "nurel", chatAgents: ["thinker"] })
  const say = async (text, agent) => {
    const output = { message: { id: `msg_${Math.random()}`, role: "user" }, parts: [{ type: "text", text }] }
    await hooks["chat.message"]({ agent, sessionID: "ses_main", messageID: output.message.id }, output)
    return output.parts.filter((part) => part.synthetic).map((part) => part.text).join("\n")
  }
  assert.equal(await say("/pause wire the login api", "muse-review"), "", "a reviewer is not the coordinator")
  assert.match(await say("/pause wire the login api", "thinker"), /The user set a pause before todo step "Wire the login API"/)
  await assert.rejects(hooks["tool.execute.before"]({ tool: "todowrite", sessionID: "ses_main", callID: "call_1" }, { args: advance("Wire the login API") }), /Paused before "Wire the login API"/)
})

test("a Bridge peer's message is never the user's go-ahead, for a held or a voluntary pause; it stays visible", async (t) => {
  for (const [kind, stop] of [
    ["held", async (tool) => assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API"/)],
    // The coordinator honoured the note on its own: step 1 completed, step 2 next, nothing held.
    ["voluntary", async () => {}],
  ]) await t.test(kind, async (t) => {
    const pause = await coordinator(t, plan)
    const peer = await bridge(t, pause)
    await pause.say("/pause 2")
    await stop(pause.tool)
    const parts = await peer(1, "Tested it, go ahead")
    // The peer's words are their own visible message, not a hidden note.
    assert.match(parts[0].text, /<bridge-message id="1" from="claude">\nSubject: Request 1\n\nTested it, go ahead/)
    assert.notEqual(parts[0].synthetic, true)
    assert.doesNotMatch(parts.filter((part) => part.synthetic).map((part) => part.text).join("\n"), /may start now/)
    await assert.rejects(pause.tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API"/, "the peer did not release the pause")
    await assert.rejects(pause.tool("edit"), /Paused before/)
    await peer(2, "/pause off")
    assert.match(await pause.say("/pause"), /Armed todo pauses: "Wire the login API"/, "a peer's text is no /pause command either")
    assert.match(await pause.say("Tested it, go ahead"), /The user replied after the pause before "Wire the login API". That step may start now/)
    await pause.tool("todowrite", advance("Wire the login API"))
    await pause.tool("edit")
  })
})

test("/team more is never a go-ahead for a held /pause step, while /team build <request> follows ordinary owner input", async (t) => {
  const { say, tool } = await coordinator(t, plan)
  await say("/pause 2")
  await assert.rejects(tool("todowrite", advance("Wire the login API")), /Paused before "Wire the login API"/)
  assert.equal(await say("/team more"), "", "/team more adds no release note")
  await assert.rejects(tool("edit"), /Paused before "Wire the login API"/, "/team more did not release the held step")
  assert.match(await say("/team build Wire the login API now"), /That step may start now/, "/team build follows ordinary owner input")
  await tool("edit")
})
