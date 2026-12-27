import { test } from "node:test"
import assert from "node:assert/strict"
import { confirmOnce, restartPlan, stopNotice } from "../src/ui/restart-model.js"
import { watchTarget } from "../src/ui/watch-model.js"
import { agentActions } from "../src/ui/mission-model.js"

// A team as the terminal UI sees it: main and a chat agent in the chat, a team coder and reviewer
// on one task, a helper main started and a council member in a consultation.
const status = { main: { id: "nurel" }, specialists: [{ id: "thinker", role: "primary" }, { id: "coder-2", role: "coder" }, { id: "code-review", role: "reviewer" },
  { id: "eyes", role: "reviewer", kind: "vision" }] }
const task = (changes = {}) => ({ id: "task-1", agent: "coder-2", title: "Fix the parser", state: "running", phase: "executing", sessionID: "ses_task",
  review: { id: "review-0123456789abcdef0123456789abcdef", agent: "code-review", sessionID: "ses_review" }, ...changes })
const plan = (id, { tasks = [task()], busy = [], activity = "idle", owner, children = { eyes: ["ses_eyes"] } } = {}) => {
  const target = watchTarget({ id, status, sessionID: "ses_main", tasks, children, busy: (session) => busy.includes(session),
    council: [{ name: "sir", consultation: "council-1" }], consultations: [{ id: "council-1", members: [{ name: "sir", sessionID: "ses_seat" }] }] })
  return restartPlan({ card: { id, title: id === "nurel" ? "Main" : id, activity }, target, task: tasks.find((item) => item.id === target.task?.id),
    busy: Boolean(target.sessionID) && busy.includes(target.sessionID), owner, leads: ["nurel", "thinker"], workspace: "/project" })
}

test("main's restart stops its own running turn in the chat, after asking; idle, there is nothing to stop", () => {
  const running = plan("nurel", { busy: ["ses_main"], owner: "nurel", activity: "writing" })
  assert.equal(running.abort, "ses_main")
  assert.match(running.confirm, /^Stop Main's running turn\?/)
  assert.match(running.done, /Main's turn; it is ready for your next message/)
  assert.equal(running.team, undefined, "the team is not involved")
  assert.match(plan("nurel").refusal, /no turn running; it is ready for your next message/)
  assert.equal(plan("nurel").abort, undefined)
})

test("main and a chat agent share the chat: each stops only its own turn", () => {
  assert.match(plan("nurel", { busy: ["ses_main"], owner: "thinker" }).refusal, /runs thinker's turn, not Main's: restart thinker to stop it/)
  const chat = plan("thinker", { busy: ["ses_main"], owner: "thinker" })
  assert.equal(chat.abort, "ses_main")
  assert.match(plan("thinker", { busy: ["ses_main"], owner: "nurel" }).refusal, /runs Main's turn, not thinker's/)
})

test("a team coder's restart goes to the team, asking first only while its turn runs", () => {
  const working = plan("coder-2", { activity: "writing" })
  assert.deepEqual(working.team, { kind: "coder", taskID: "task-1" })
  assert.equal(working.confirm, "Stop coder-2's running turn and start it again? Its task, worktree and budgets stay as they are.")
  assert.match(plan("coder-2", { activity: "waiting" }).confirm, /^Stop coder-2's running turn/, "a turn may run, stuck or waiting, while its task executes")
  const interrupted = plan("coder-2", { tasks: [task({ phase: "interrupted" })] })
  assert.deepEqual(interrupted.team, { kind: "coder", taskID: "task-1" })
  assert.equal(interrupted.confirm, undefined, "nothing runs, so nothing is interrupted")
  assert.equal(interrupted.abort, undefined, "this UI never stops a team session itself")
})

test("a coder whose task cannot start again says why instead of doing anything", () => {
  assert.match(plan("coder-2", { tasks: [task({ state: "waiting-review" })] }).refusal, /no turn to start again: its task is waiting-review/)
  assert.match(plan("coder-2", { tasks: [task({ state: "merged" })] }).refusal, /its task is merged/)
  assert.match(plan("coder-2", { tasks: [task({ heldBy: "ses_earlier" })] }).refusal, /earlier main session holds coder-2's task.*\/earlier/)
  assert.match(plan("coder-2", { tasks: [] }).refusal, /no task: main gives coders their work/)
})

test("a team reviewer's restart starts its review again through the team", () => {
  const reviewing = task({ state: "reviewing", phase: "reviewing" })
  assert.deepEqual(plan("code-review", { tasks: [reviewing], activity: "reviewing" }).team, { kind: "review", taskID: "task-1", reviewID: reviewing.review.id })
  assert.match(plan("code-review", { tasks: [reviewing] }).confirm, /^Stop code-review's running turn and start its review again\?/)
  assert.equal(plan("code-review", { tasks: [{ ...reviewing, phase: "interrupted" }] }).confirm, undefined)
  assert.match(plan("code-review", { tasks: [task({ state: "approved" })] }).refusal, /no review running: the task is approved/)
})

test("a council member's and a helper's restart stop their running turn only", () => {
  const seat = plan("council:sir", { activity: "thinking" })
  assert.equal(seat.abort, "ses_seat")
  assert.equal(seat.directory, "/project", "a seat runs in the project folder")
  assert.match(seat.done, /the consultation goes on with its next turn/)
  assert.match(plan("council:sir").refusal, /no turn running/)
  const helper = plan("eyes", { busy: ["ses_eyes"] })
  assert.equal(helper.abort, "ses_eyes")
  assert.match(helper.done, /main goes on/)
  assert.match(plan("eyes").refusal, /eyes has no turn running/)
})

test("restart is offered while an agent has a turn, never for one idle or that runs nothing yet", () => {
  assert.ok(agentActions({ enabled: true, restartable: true }).some(([key, label]) => key === "r" && label === "restart"))
  assert.ok(agentActions({ enabled: true, main: true, restartable: true }).some(([key]) => key === "r"))
  assert.ok(!agentActions({ enabled: true }).some(([key]) => key === "r"), "idle: no turn to stop")
  assert.ok(!agentActions({ enabled: true, main: true }).some(([key]) => key === "r"))
  assert.ok(!agentActions({ enabled: true, pending: "start" }).some(([key]) => key === "r"), "added since launch: it starts once the runtime reloads")
  assert.ok(!agentActions({ enabled: false, restartable: true }).some(([key]) => key === "r"))
})

test("a stop is announced only as far as the runtime confirmed it", () => {
  const running = plan("nurel", { busy: ["ses_main"], owner: "nurel" })
  const notice = (reply, settled = false) => stopNotice({ title: "Main", plan: running, reply, settled })
  assert.deepEqual(notice({ data: true }), { message: "Stop requested for Main.", level: "info" }, "an acknowledged stop is a request until the turn is seen ending")
  assert.match(notice({ data: true }, true).message, /^Stopped Main's turn/)
  const unconfirmed = "Stop not confirmed for Main; it may still be running."
  assert.equal(notice({ data: false }).message, unconfirmed)
  assert.equal(notice({}).message, unconfirmed, "no acknowledgement")
  assert.equal(notice(undefined).message, unconfirmed)
  assert.equal(notice({ data: false }, true).message, unconfirmed, "a refused stop is never reported as stopped")
  assert.equal(notice({ error: { data: { message: "boom" } } }).message, `${unconfirmed} boom`)
  assert.equal(notice({ data: false }).level, "warning")
})

test("a confirmed stop acts once, and only on the turn it asked about", () => {
  const asked = plan("nurel", { busy: ["ses_main"], owner: "nurel" })
  const confirm = (current) => {
    const sent = [], said = []
    const run = confirmOnce({ title: "Main", plan: asked, current, send: (target) => sent.push(target), notify: (message) => said.push(message) })
    return { run, sent, said }
  }
  const healthy = confirm(() => plan("nurel", { busy: ["ses_main"], owner: "nurel" }))
  healthy.run()
  healthy.run()
  assert.equal(healthy.sent.length, 1, "a double Enter sends one stop")
  assert.equal(healthy.sent[0].abort, "ses_main")
  const ended = confirm(() => plan("nurel", { owner: "nurel" }))
  ended.run()
  assert.deepEqual(ended.sent, [], "the turn ended while the dialog was open")
  assert.match(ended.said[0], /no turn running.*Nothing was stopped\.$/)
  const handed = confirm(() => plan("nurel", { busy: ["ses_main"], owner: "thinker" }))
  handed.run()
  assert.deepEqual(handed.sent, [], "the chat now runs another agent's turn")
  const moved = confirm(() => ({ ...asked, abort: "ses_other" }))
  moved.run()
  assert.deepEqual(moved.sent, [])
  assert.equal(moved.said[0], "Main's turn changed while you were asked; nothing was stopped.")
  const team = plan("coder-2", { activity: "writing" })
  const retasked = confirmOnce({ title: "coder-2", plan: team, current: () => plan("coder-2", { activity: "writing", tasks: [task({ id: "task-2" })] }),
    send: () => assert.fail("a coder now on another task is not restarted"), notify: () => {} })
  retasked()
})
