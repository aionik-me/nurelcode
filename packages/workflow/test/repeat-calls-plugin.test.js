import { test } from "node:test"
import assert from "node:assert/strict"
import repeatCallsPlugin from "../src/repeat-calls-plugin.js"
import { anomaliesOf } from "../src/team-watch.js"
import { WRITER } from "../src/team-writer.js"
import { team } from "./fixtures/team-mail.js"

test("a plugin module exports only its plugin", async () => {
  assert.deepEqual(Object.keys(await import("../src/repeat-calls-plugin.js")), ["default"])
})

// One agent's turn as the runtime runs it: chat.params before each request, naming the user message the
// turn answers, then each tool call's before and after hooks; a call refused or denied has no after.
async function session(options = {}, directory = "/project") {
  const plugin = await repeatCallsPlugin({ directory, client: {} }, { coordinator: "nurel", ...options })
  const state = { calls: 0 }
  const turn = (sessionID, agent, message) => plugin["chat.params"]({ sessionID, agent, model: {}, provider: {}, message: { id: message } }, {})
  const call = async (sessionID, tool, args, { refused = false, result = "result" } = {}) => {
    const callID = `call_${++state.calls}`
    await plugin["tool.execute.before"]({ tool, sessionID, callID }, { args })
    if (refused) return undefined
    const output = { title: tool, output: result, metadata: {} }
    await plugin["tool.execute.after"]({ tool, sessionID, callID, args }, output)
    return output.output
  }
  return { plugin, turn, call }
}

test("the same call with the same arguments gets one short reminder at its 3rd, 5th and 8th time running, and is not refused before its 10th", async () => {
  const { turn, call } = await session()
  await turn("ses_main", "nurel", "msg_1")
  // Arguments are compared canonically: the same keys in another order are the same call.
  const results = []
  for (let index = 0; index < 9; index++)
    results.push(await call("ses_main", "workflow_goal_status", index % 2 ? { b: 1, a: { d: 2, c: 3 } } : { a: { c: 3, d: 2 }, b: 1 }))
  const reminded = results.map((result) => result !== "result")
  assert.deepEqual(reminded, [false, false, true, false, true, false, false, true, false])
  assert.match(results[2], /^result\n\n\[NurelCode\] You have made this exact call 3 times in a row/)
  assert.match(results[4], /workflow_goal_status with \{"a":\{"c":3,"d":2\},"b":1\} 5 times in a row/)
  assert.match(results[7], / 8 times in a row/)
  assert.ok(results.every((result) => result.startsWith("result")), "every call ran and kept its own result")
})

test("another call, a new user message or another agent starts the count again; the documented waits never count", async () => {
  const { turn, call } = await session({ chatAgents: ["helper"] })
  const reminded = async (sessionID, tool, args) => (await call(sessionID, tool, args)) !== "result"
  await turn("ses_main", "nurel", "msg_1")
  await call("ses_main", "workflow_plan_status", {})
  await call("ses_main", "workflow_plan_status", {})
  // Main's documented waits and status polls are left out: they neither count nor break a run.
  for (const tool of ["workflow_team_wait", "workflow_task_status", "workflow_agent_result"])
    for (let index = 0; index < 4; index++) assert.equal(await reminded("ses_main", tool, { task_id: "t" }), false, tool)
  assert.equal(await reminded("ses_main", "workflow_plan_status", {}), true, "the waits in between did not break the run")
  await call("ses_main", "workflow_plan_status", { other: true })
  await call("ses_main", "workflow_plan_status", {})
  assert.equal(await reminded("ses_main", "workflow_plan_status", {}), false, "a different call started a new run")
  await turn("ses_main", "nurel", "msg_2")
  assert.equal(await reminded("ses_main", "workflow_plan_status", {}), false, "a new user message starts the count again")
  // A chat agent counts; a reviewer, a council member or a session never seen does not.
  await turn("ses_chat", "helper", "msg_3")
  for (let index = 0; index < 2; index++) await call("ses_chat", "workflow_lessons", {})
  assert.equal(await reminded("ses_chat", "workflow_lessons", {}), true)
  for (const [sessionID, agent] of [["ses_review", "code-review"], ["ses_council", "council"], ["ses_unknown", undefined]]) {
    if (agent) await turn(sessionID, agent, `msg_${sessionID}`)
    for (let index = 0; index < 2; index++) await call(sessionID, "workflow_lessons", {})
    assert.equal(await reminded(sessionID, "workflow_lessons", {}), false, sessionID)
  }
})

test("a headless to-do list gets the planning reminder once even without a formal plan", async () => {
  const { turn, call } = await session({ workspace: "/project", runWindow: { minutes: 32, until: Date.now() + 1800000 } })
  await turn("ses_main", "nurel", "msg_1")
  assert.equal(await call("ses_main", "workflow_task_status", {}), "result")
  assert.match(await call("ses_main", "todowrite", {}), /Validate a first result early/)
  assert.equal(await call("ses_main", "workflow_plan_set", {}), "result")
  assert.equal(await call("ses_main", "todowrite", {}), "result")
})

test("headless reminders go to the selected primary once per milestone, including on a team wake", async () => {
  const { turn, call } = await session({ workspace: "/project", chatAgents: ["alternate"],
    runWindow: { minutes: 32, until: Date.now() + 410000 } })
  for (const agent of ["alternate", WRITER, "nurel"]) {
    await turn(agent, agent, "msg_1")
    const result = await call(agent, "workflow_team_wait", {})
    if (agent !== WRITER) assert.match(result, /Verify integrated work now/)
    if (agent === WRITER) assert.equal(result, "result")
    assert.equal(await call(agent, "workflow_team_wait", {}), "result")
  }
})

test("a refused or denied call counts too, and its reminder comes with the next result in the turn", async () => {
  const { turn, call } = await session()
  await turn("ses_main", "nurel", "msg_1")
  await call("ses_main", "workflow_transfer", { to: "x" }, { refused: true })
  await call("ses_main", "workflow_transfer", { to: "x" }, { refused: true })
  assert.equal(await call("ses_main", "workflow_transfer", { to: "x" }, { refused: true }), undefined)
  assert.match(await call("ses_main", "workflow_lessons", {}), /made this exact call 3 times in a row/)
  assert.equal(await call("ses_main", "workflow_lessons", {}), "result", "one reminder, once")
})

// A weak model's loops: the same call over and over, or two or three successful calls alternating
// with the same arguments, which the reminders alone never stopped.
test("a loop is refused past the reminders: the 10th identical call, or a 2- or 3-call cycle's 5th round, is not run and says why", async () => {
  const { turn, call } = await session()
  await turn("ses_main", "nurel", "msg_1")
  for (let index = 0; index < 9; index++) assert.ok((await call("ses_main", "read", { filePath: "a.js" })).startsWith("result"))
  await assert.rejects(call("ses_main", "read", { filePath: "a.js" }), /^Error: \[NurelCode\] Refused, not run: you have made this exact read call 10 times in a row this turn, and its result has not changed\. Act on its last result/)
  await assert.rejects(call("ses_main", "read", { filePath: "a.js" }), /11 times in a row/, "it stays refused while it repeats")
  assert.equal(await call("ses_main", "read", { filePath: "b.js" }), "result", "a different call runs as ever")
  for (const tools of [["read", "grep"], ["read", "grep", "glob"]]) {
    await turn("ses_main", "nurel", `msg_${tools.length}`)
    const results = []
    const rounds = async (count) => { for (let round = 0; round < count; round++) for (const tool of tools) results.push(await call("ses_main", tool, { pattern: tool })) }
    await rounds(4)
    assert.equal(results.filter((result) => /repeat the same/.test(result)).length, 1, "one note at its third round")
    assert.match(results[3 * tools.length - 1], new RegExp(`Your last ${3 * tools.length} calls repeat the same ${tools.length} calls \\(${tools.join(", ")}\\)`))
    for (const tool of tools.slice(0, -1)) results.push(await call("ses_main", tool, { pattern: tool }))
    await assert.rejects(call("ses_main", tools.at(-1), { pattern: tools.at(-1) }), new RegExp(`your last ${5 * tools.length} calls repeat the same ${tools.length} calls`))
    assert.ok(results.every((result) => result.startsWith("result")), "every call before the limit ran")
  }
  // Arguments that change each round make no cycle.
  await turn("ses_main", "nurel", "msg_progress")
  for (let index = 0; index < 12; index++) {
    assert.ok((await call("ses_main", "edit", { filePath: "a.js", newString: `v${index}` })).startsWith("result"))
    assert.ok((await call("ses_main", "bash", { command: "npm test" })).startsWith("result"))
  }
})

test("the refusal limits are the team's settings when given", async () => {
  const { turn, call } = await session({ repeatLimit: 4, cycleLimit: 3 })
  await turn("ses_main", "nurel", "msg_1")
  for (let index = 0; index < 3; index++) await call("ses_main", "read", { filePath: "a.js" })
  await assert.rejects(call("ses_main", "read", { filePath: "a.js" }), /4 times in a row/)
  await turn("ses_main", "nurel", "msg_2")
  for (let index = 0; index < 5; index++) await call("ses_main", index % 2 ? "grep" : "read", {})
  await assert.rejects(call("ses_main", "grep", {}), /your last 6 calls repeat the same 2 calls/)
})

test("a coder's repeated call reaches team supervision as looping once it reaches the 5th time", async (t) => {
  const setup = await team(t)
  const { turn, call } = await session({ team: true, workspace: setup.workspace }, setup.task.worktree)
  await turn("ses_coder", WRITER, "msg_1")
  const looping = async () => anomaliesOf(await setup.store.task(setup.task.id), { modelRequests: 1000 }).filter((anomaly) => anomaly.kind === "looping")
  for (let index = 0; index < 4; index++) await call("ses_coder", "workflow_task_test", {})
  assert.deepEqual(await looping(), [], "a reminder to the coder first; main is not told yet")
  await call("ses_coder", "workflow_task_test", {})
  assert.deepEqual((await looping()).map((anomaly) => anomaly.evidence), ["workflow_task_test was called the same way 5 times in a row in one turn"])
})

test("a shell command is the same call whatever description it gives, and a result that changes is progress, never a loop", async () => {
  const { turn, call } = await session()
  await turn("ses_main", "nurel", "msg_1")
  // A weak model reruns the same tests, describing them anew each time.
  for (let index = 0; index < 9; index++) await call("ses_main", "bash", { command: "npm test", description: `Run the tests, attempt ${index + 1}` })
  await assert.rejects(call("ses_main", "bash", { command: "npm test", description: "Run the tests once more" }), /this exact bash call 10 times in a row this turn, and its result has not changed/)
  // A coder polls a build: the same command, a growing log.
  await turn("ses_coder", WRITER, "msg_2")
  const polled = []
  for (let index = 0; index < 15; index++) polled.push(await call("ses_coder", "bash", { command: "sleep 30; tail -5 build.log" }, { result: `line ${index}` }))
  assert.deepEqual(polled, Array.from({ length: 15 }, (_, index) => `line ${index}`), "every poll ran, and none was told it repeats itself")
  // Or alternates a wait and a look: a two-call cycle whose look changes.
  await turn("ses_coder", WRITER, "msg_3")
  const cycled = []
  for (let index = 0; index < 12; index++) {
    cycled.push(await call("ses_coder", "bash", { command: "sleep 30" }, { result: "" }))
    cycled.push(await call("ses_coder", "bash", { command: "tail -5 build.log" }, { result: `line ${index}` }))
  }
  assert.ok(cycled.every((result) => !/NurelCode/.test(result)), cycled.find((result) => /NurelCode/.test(result)))
  // Once the log stops changing, the same polling is a loop like any other.
  await turn("ses_coder", WRITER, "msg_4")
  for (let index = 0; index < 9; index++) await call("ses_coder", "bash", { command: "tail -5 build.log" }, { result: "stuck" })
  await assert.rejects(call("ses_coder", "bash", { command: "tail -5 build.log" }), /10 times in a row this turn, and its result has not changed/)
})

test("solo verification follows only the first write on the selected route per user turn", async () => {
  const { plugin, call } = await session({ verifyEdits: "local/model" })
  const turn = (id, providerID) => plugin["chat.params"]({ sessionID: "s", agent: "nurel", model: { providerID, id: "model" }, message: { id } }, {})
  await turn("a", "local")
  assert.equal(await call("s", "read", { filePath: "a" }), "result")
  assert.match(await call("s", "edit", { filePath: "a" }), /executable assertion/)
  assert.equal(await call("s", "write", { filePath: "b" }), "result")
  const print = async (command) => {
    const output = { output: "42", metadata: { exit: 0 } }
    await plugin["tool.execute.after"]({ sessionID: "s", tool: "bash", args: { command } }, output)
    return output.output
  }
  assert.equal(await print('node -e "assert.equal(f(),42);console.log(42)"'), "42")
  assert.match(await print('node -e "console.log(f())"'), /only confirms execution/)
  assert.equal(await print('node -e "console.log(f())"'), "42")
  await turn("b", "other")
  assert.equal(await call("s", "edit", { filePath: "a" }), "result")
  await turn("c", "local")
  assert.match(await call("s", "apply_patch", {}), /executable assertion/)
})
