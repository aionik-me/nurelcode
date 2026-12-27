import { test } from "node:test"
import assert from "node:assert/strict"
import { BODY_LIMIT, KINDS, STAGES, WORKFLOW_KEYS, cycle, healthSegments, scopedRows, span, taskHistory, who, workflowHealth, workflowPipeline, workflowThreads, workflowTimeline } from "../src/ui/workflow-model.js"
import { cancelRecord } from "../src/cancel-record.js"

const NOW = Date.parse("2026-10-19T12:00:00Z")
const at = (minutes) => new Date(NOW - minutes * 60000).toISOString()
const tasks = [
  { id: "task-a", title: "Build the API", agent: "backend", state: "running", phase: "executing", review: null, tier: { tier: "T2" } },
  { id: "task-b", title: "Write docs", agent: "docs", state: "testing", phase: "testing",
    review: { id: "review-b", agent: "code-review", round: 1, test: { status: "running", gate: { id: "g1", state: "waiting" } } } },
  { id: "task-c", title: "Fix login", agent: "frontend", state: "testing", phase: "testing",
    review: { id: "review-c", agent: "code-review", round: 2, test: { status: "running", command: "npm test", gate: { id: "g2", state: "running" } } } },
  { id: "task-d", title: "Refactor", agent: "backend", state: "fixing", phase: "interrupted" },
  { id: "task-e", title: "Old work", agent: "docs", state: "merged", phase: "ended",
    review: { id: "review-e", agent: "code-review", round: 1, test: { status: "passed", command: "npm test", exitCode: 0 } } },
  { id: "task-f", title: "Broken setup", agent: "frontend", state: "cancelled", phase: "ended", error: "Setup failed: npm ci needs a lockfile" },
  { id: "task-g", title: "Queued one", agent: "frontend", state: "queued", phase: "admitted", queue: { position: 2 } },
  { id: "task-h", title: "Under review", agent: "backend", state: "reviewing", phase: "reviewing", review: { id: "review-h", agent: "code-review", round: 1, queue: { position: 1 } } },
  { id: "task-i", title: "Gate failed", agent: "docs", state: "tests-failed", phase: "testing",
    review: { id: "review-i", agent: "code-review", round: 1, test: { status: "failed", command: "npm test", exitCode: 1, detail: "2 failing" } } },
]
const rows = [
  { source: "log:1", type: "task", at: at(30), task: "task-a", agent: "backend", from: null, to: "queued", detail: "Build the API" },
  { source: "log:2", type: "task", at: at(25), task: "task-a", agent: "backend", from: "queued", to: "running" },
  { source: "log:3", type: "message", at: at(20), id: "task-a/000000000001", task: "task-a", tasks: ["task-a"], from: "coordinator", to: "backend", intent: "request", urgent: false, body: "Please expose /users\nwith paging" },
  { source: "log:4", type: "message", at: at(18), id: "coordinator-ses/000000000001", task: "task-a", tasks: ["task-a"], from: "backend", to: "coordinator", intent: "question", re: "task-a/000000000001", urgent: true, body: "Which auth scheme?" },
  { source: "log:5", type: "message", at: at(17), id: "task-a/000000000002", task: "task-a", tasks: ["task-a"], from: "coordinator", to: "task-a", intent: "reply", re: "coordinator-ses/000000000001", urgent: false, body: "Use tokens" },
  { source: "log:6", type: "message", at: at(15), id: "task-c/000000000001", task: "task-c", tasks: ["task-a", "task-c"], from: "backend", to: "frontend", intent: "handoff", urgent: false, body: "The API is ready" },
  { source: "log:7", type: "verdict", at: at(12), task: "task-c", review: "review-c1", reviewer: "code-review", approved: false, findings: "Missing a test for logout" },
  { source: "log:8", type: "verdict", at: at(8), task: "task-c", review: "review-c", reviewer: "code-review", approved: true, findings: "" },
  { source: "log:9", type: "task", at: at(6), task: "task-c", agent: "frontend", from: "approved", to: "testing" },
  { source: "log:10", type: "task", at: at(4), task: "task-b", agent: "docs", from: "approved", to: "testing" },
  { source: "log:18", type: "task", at: at(5), task: "task-i", agent: "docs", from: "testing", to: "tests-failed" },
  { source: "log:11", type: "note", at: at(3), task: "task-d", from: "root", detail: "The root could not resume the interrupted task (attempt 1 of 3): busy" },
  { source: "log:12", type: "integration-lock", at: at(2), task: "task-e", phase: "queued", target: "main", waitedMs: 60000, timeoutMs: 60000 },
  { source: "log:13", type: "note", at: at(1), from: "root", detail: "Woke the idle coordinator for urgent mail from backend" },
  // Another coordinator's task in the same workspace: never shown here.
  { source: "log:14", type: "message", at: at(1), id: "task-x/000000000001", task: "task-x", tasks: ["task-x"], from: "coordinator", to: "intruder", intent: "request", body: "Not ours" },
  { source: "log:15", type: "message", at: at(0.5), id: "coordinator-ses/000000000002", task: "task-f", tasks: ["task-f"], from: "coordinator", to: "coordinator", intent: "finding", urgent: true, body: "Automatic team notice: setup failed" },
  { source: "log:16", type: "task", at: at(0.2), task: "task-f", agent: "frontend", from: "running", to: "cancelled" },
  { source: "log:17", type: "message", at: at(0.1), id: "coordinator-ses/000000000003", task: "task-h", tasks: ["task-h"], from: "code-review", to: "coordinator", intent: "reply", re: "review-h/000000000009", body: "Answering an older question" },
]

test("the pipeline groups every task by stage with its time there, gate state and why it is stuck", () => {
  const stages = workflowPipeline({ tasks, rows, now: NOW })
  assert.deepEqual(stages.map((stage) => stage.key), STAGES.map((stage) => stage.key), "every stage stays, for the counts")
  const of = (key) => stages.find((stage) => stage.key === key).tasks
  assert.deepEqual(Object.fromEntries(stages.map((stage) => [stage.key, stage.tasks.map((task) => task.id)])), {
    queued: ["task-g"], coding: ["task-a", "task-d"], review: ["task-h"], gate: ["task-b", "task-c", "task-i"], ready: [], merged: ["task-e"], ended: ["task-f"] })
  const api = of("coding")[0]
  assert.equal(api.age, 25 * 60000, "time in the stage comes from its last transition into the state")
  assert.equal(api.coder, "backend")
  assert.equal(api.tier, "T2")
  assert.equal(api.reason, undefined, "a task at work has no reason")
  assert.equal(of("coding")[1].age, undefined, "no logged transition: no age")
  assert.match(of("coding")[1].reason, /^Interrupted/, "an interrupted phase says so")
  assert.match(of("coding")[1].note, /^NurelCode: The root could not resume/, "the root's latest note about it")
  const [docs, login, failed] = of("gate")
  assert.deepEqual(docs.gate, { state: "queued", age: 4 * 60000, tone: "warning" })
  assert.equal(docs.reason, "Waiting for workspace test capacity")
  assert.deepEqual(login.gate, { state: "running", age: 6 * 60000, tone: "accent" })
  assert.equal(login.reviewer, "code-review")
  assert.equal(failed.gate.state, "failed")
  assert.equal(failed.reason, "Tests failed on the candidate")
  assert.deepEqual(of("merged")[0].gate, { state: "passed", age: undefined, tone: "success" })
  assert.equal(of("ended")[0].reason, "Setup failed: npm ci needs a lockfile", "an ended task keeps its last error")
  assert.equal(of("ended")[0].ended, true)
  assert.equal(workflowPipeline({ tasks: [{ id: "task-z", title: "", agent: "x", state: "running", coordination: { pending: true } }], now: NOW })[1].tasks[0].reason,
    "Waiting for the coordinator's answer")
})

test("a task main cancelled, or a later main session released, says so in a muted note instead of a problem", () => {
  const ended = (id, error) => ({ id, title: id, agent: "backend", state: "cancelled", phase: "ended", error })
  const shown = workflowPipeline({ tasks: [ended("task-m", cancelRecord({ reason: "The plan changed" })), ended("task-r", cancelRecord({ released: true })),
    ended("task-p", cancelRecord()), ended("task-s", "Setup failed: npm ci needs a lockfile")], now: NOW }).find((stage) => stage.key === "ended").tasks
  assert.deepEqual(shown.map((task) => [task.id, task.state, task.tone, task.reason, task.note]), [
    ["task-m", "cancelled", "textMuted", undefined, "cancelled by main · The plan changed"],
    ["task-r", "cancelled", "textMuted", undefined, "released · earlier session"],
    ["task-p", "cancelled", "textMuted", undefined, "cancelled by main"],
    ["task-s", "cancelled", "textMuted", "Setup failed: npm ci needs a lockfile", undefined],
  ])
})

test("a task's history lists its transitions, verdicts with findings, notes, mail and its gate check", () => {
  const history = taskHistory({ task: tasks[2], tasks, rows, main: "nurel" })
  assert.deepEqual(history.map((entry) => entry.kind), ["mail", "verdict", "verdict", "task", "gate"])
  assert.equal(history[0].title, "backend → frontend · handoff")
  assert.deepEqual([history[1].title, history[1].text, history[1].tone], ["Code review found problems", "Missing a test for logout", "error"])
  assert.equal(history[2].title, "Code review approved")
  assert.equal(history[3].title, "approved → testing")
  assert.deepEqual([history[4].title, history[4].text], ["gate running", "npm test"])
  assert.deepEqual(taskHistory({ task: tasks[8], rows }).at(-1).text, "npm test · exit 1 · 2 failing")
  const notes = taskHistory({ task: tasks[3], rows })
  assert.deepEqual(notes.map((entry) => [entry.kind, entry.title, entry.tone]), [["note", "NurelCode", "warning"]])
  assert.deepEqual(taskHistory({ task: tasks[4], rows }).map((entry) => entry.kind), ["lock", "gate"])
  assert.deepEqual(taskHistory({ task: undefined, rows }), [])
})

test("mail becomes threads by what each reply answers, with reviews and the council board beside them", () => {
  const council = { consultation: { id: "council-1", question: "Is the plan sound?" },
    posts: [{ seq: 2, at: NOW - 1000, member: "skeptic", kind: "rebuttal", verdict: "object", text: "Logout is untested", points: ["no test"] },
      { seq: 1, at: NOW - 2000, member: "auditor", kind: "position", text: "Looks fine" }] }
  const view = workflowThreads({ rows, tasks, main: "nurel", council })
  const byID = Object.fromEntries(view.threads.map((thread) => [thread.id, thread]))
  assert.deepEqual(view.threads.map((thread) => thread.id), ["council:council-1", "coordinator-ses/000000000003", "coordinator-ses/000000000002",
    "review:task-c", "task-c/000000000001", "task-a/000000000001"], "newest activity first")
  const chat = byID["task-a/000000000001"]
  assert.deepEqual(chat.messages.map((item) => [item.from, item.to, item.intent]), [["nurel", "backend", "request"], ["backend", "nurel", "question"], ["nurel", "backend", "reply"]],
    "a question and its reply join the request they answer; coordinator and task ids name their agents")
  assert.equal(chat.subject, "Please expose /users with paging")
  assert.equal(chat.urgent, true, "one urgent message marks the thread")
  assert.deepEqual(chat.participants, ["nurel", "backend"])
  assert.equal(chat.taskTitle, "Build the API")
  assert.deepEqual(byID["task-c/000000000001"].messages.map((item) => [item.from, item.to]), [["backend", "frontend"]], "coder to coder")
  assert.deepEqual(byID["review:task-c"].messages.map((item) => [item.from, item.to, item.intent, item.body]),
    [["code-review", "frontend", "finding", "Missing a test for logout"], ["code-review", "frontend", "approved", "Review approved"]])
  assert.equal(byID["review:task-c"].subject, "Review of Fix login")
  assert.deepEqual([byID["coordinator-ses/000000000002"].from, byID["coordinator-ses/000000000002"].intent], ["root", "notice"], "the coordinator mailing itself is the root's notice")
  assert.equal(byID["coordinator-ses/000000000003"].continued, true, "a reply to a message out of view says so")
  const board = byID["council:council-1"]
  assert.deepEqual(board.messages.map((item) => [item.from, item.to, item.intent]), [["council:auditor", "board", "position"], ["council:skeptic", "board", "rebuttal · object"]])
  assert.equal(board.messages[1].body, "Logout is untested\n\nPoints:\n- no test")
  assert.equal(board.subject, "Council council-1: Is the plan sound?")
  assert.ok(!view.threads.some((thread) => thread.messages.some((item) => item.body === "Not ours")), "another coordinator's mail stays out")
  assert.deepEqual(view.agents.toSorted(), ["backend", "code-review", "council:auditor", "council:skeptic", "frontend", "nurel", "root"].toSorted())
  assert.deepEqual(view.tasks.toSorted(), ["task-a", "task-c", "task-f", "task-h"])
  assert.equal(view.total, 6)
})

test("threads filter by agent and by task, and long bodies are marked for a full read", () => {
  assert.deepEqual(workflowThreads({ rows, tasks, filter: { agent: "frontend" } }).threads.map((thread) => thread.id), ["review:task-c", "task-c/000000000001"])
  assert.deepEqual(workflowThreads({ rows, tasks, filter: { task: "task-a" } }).threads.map((thread) => thread.id), ["task-a/000000000001"])
  assert.deepEqual(workflowThreads({ rows, tasks, filter: { agent: "backend", task: "task-c" } }).threads.map((thread) => thread.id), ["task-c/000000000001"])
  const long = workflowThreads({ rows: [{ ...rows[2], body: "x".repeat(BODY_LIMIT) }], tasks }).threads[0].messages[0]
  assert.equal(long.truncated, true)
  assert.equal(workflowThreads({ rows, tasks }).threads.at(-1).messages[0].truncated, false)
})

test("the timeline lists the log newest first and filters by kind, agent and task", () => {
  const all = workflowTimeline({ rows, tasks, main: "nurel" })
  assert.equal(all[0].source, "log:17")
  assert.equal(all.at(-1).source, "log:1")
  assert.ok(!all.some((event) => event.source === "log:14"), "another coordinator's rows stay out")
  const kinds = Object.fromEntries(all.map((event) => [event.source, event.kind]))
  assert.deepEqual([kinds["log:2"], kinds["log:7"], kinds["log:3"], kinds["log:11"], kinds["log:12"], kinds["log:13"]], ["task", "verdict", "mail", "note", "lock", "wake"])
  const only = (kind) => workflowTimeline({ rows, tasks, filter: { kind } }).map((event) => event.source)
  assert.deepEqual(only("warnings"), ["log:12", "log:11", "log:18"], "a merge lock timeout, the root's failed resume and failed tests, never a cancellation")
  assert.deepEqual(only("reviews"), ["log:8", "log:7"])
  assert.deepEqual(only("mail"), ["log:17", "log:15", "log:6", "log:5", "log:4", "log:3"])
  assert.deepEqual(only("tasks"), ["log:16", "log:10", "log:18", "log:9", "log:2", "log:1"])
  assert.deepEqual(only("notes"), ["log:13", "log:12", "log:11"])
  assert.equal(KINDS.length, 6)
  assert.deepEqual(workflowTimeline({ rows, tasks, filter: { agent: "frontend" } }).map((event) => event.source), ["log:16", "log:9", "log:8", "log:7", "log:6"])
  assert.deepEqual(workflowTimeline({ rows, tasks, filter: { task: "task-a" } }).map((event) => event.source), ["log:5", "log:4", "log:3", "log:2", "log:1"])
  const byID = Object.fromEntries(all.map((event) => [event.source, event]))
  assert.deepEqual(byID["log:5"].target, { tab: "conversations", thread: "task-a/000000000001" }, "a reply opens its thread")
  assert.deepEqual(byID["log:7"].target, { tab: "conversations", thread: "review:task-c" })
  assert.deepEqual(byID["log:2"].target, { tab: "pipeline", task: "task-a" })
  assert.equal(byID["log:13"].target, undefined, "a note about no task goes nowhere")
  assert.equal(byID["log:2"].text, "queued → running")
  assert.equal(byID["log:12"].text, "merge lock · wait timed out 1m of 1m on main")
})

test("health counts the gate, slots, lanes, stuck tasks, the root's notice and the latest lock wait", () => {
  const providers = [{ slots: [{ n: 0, state: "busy" }, { n: 1, state: "reading" }, { n: 2, state: "free" }, { n: 3, state: "unknown" }] }]
  const health = workflowHealth({ tasks, rows, providers, gate: { title: "Merge gate slow", summary: "Merge gate slow: frontend's gate test has run 6 min" }, now: NOW })
  assert.deepEqual(health.gate, { running: [{ agent: "frontend", age: 6 * 60000, state: "running" }], queued: 1, oldest: 4 * 60000 })
  assert.deepEqual(health.slots, { busy: 2, total: 3 }, "unknown slots are not counted")
  assert.equal(health.lanes, 2, "a coder and a reviewer wait for a lane")
  assert.equal(health.stuck, 3, "the queued gate, the failed gate and the interrupted task")
  assert.deepEqual(health.lock, { timedOut: true, text: "wait timed out 1m of 1m on main", age: 2 * 60000 })
  assert.deepEqual(healthSegments(health).map((segment) => [segment.label, segment.text]), [
    ["GATE", "running frontend 6m · 1 queued (oldest 4m)"], ["SLOTS", "2/3 busy"], ["LANES", "2 waiting"],
    ["LOCK", "wait timed out 1m of 1m on main · 2m ago"], ["STUCK", "3 tasks · Interrupted: the root resumes it, or main cancels it"], ["!", "Merge gate slow: frontend's gate test has run 6 min"]])
  const quiet = workflowHealth({ tasks: [], rows: [], now: NOW })
  assert.deepEqual(healthSegments(quiet).map((segment) => [segment.label, segment.text]), [["GATE", "idle"], ["SLOTS", "—"], ["LANES", "free"]])
  const waiting = workflowHealth({ tasks: [tasks[1]], rows, now: NOW })
  assert.equal(healthSegments(waiting)[0].text, "none running · 1 queued (oldest 4m)", "a queue with nothing running says so")
  assert.equal(workflowHealth({ tasks, rows, now: NOW + 2 * 3600000 }).lock, undefined, "an old lock wait is no longer news")
})

test("health names merges that wait on uncommitted work in the main checkout, with the files and who acts", () => {
  const ready = (id, checkout, agent = "backend") => ({ id, title: `Ready ${id}`, agent, state: "ready", phase: "ready",
    integration: { status: "dirty", currentCandidate: true, detail: "package.json has uncommitted changes in the main checkout, and this task changes it too", checkout } })
  const health = workflowHealth({ tasks: [ready("task-r1", { kind: "overlap", files: ["package.json"], count: 1 }), ready("task-r2", { kind: "untracked", files: ["src/new.js"], count: 1 }, "frontend")], rows: [], now: NOW })
  assert.deepEqual(health.blocked && [health.blocked.text, health.blocked.waiting], ["backend's task waits: package.json has your uncommitted change and the task changes it too", 2])
  assert.deepEqual(healthSegments(health).at(-1), { label: "MERGES", tone: "warning", text: "2 waiting: package.json uncommitted (+1 more) · commit, stash or revert it" })
  assert.equal(health.stuck, 2, "each waiting task is held up, with the reason")
  assert.equal(health.reason, "Merge waits: package.json uncommitted · commit, stash or revert it")
  assert.match(health.blocked.body, /backend's task waits: package\.json has your uncommitted change[\s\S]*frontend's task waits: it adds src\/new\.js, which exists untracked in the main checkout[\s\S]*Other tasks keep merging/)
  const many = workflowHealth({ tasks: [ready("task-r3", { kind: "overlap", files: ["a.js", "b.js", "c.js"], count: 7 })], rows: [], now: NOW })
  assert.equal(many.blocked.short, "a.js, b.js +5 uncommitted")
  const earlier = { ...ready("task-r4", { kind: "overlap", files: ["a.js"], count: 1 }), integration: { status: "dirty", currentCandidate: false, checkout: { kind: "overlap", files: ["a.js"], count: 1 } } }
  assert.equal(workflowHealth({ tasks: [earlier], rows: [], now: NOW }).blocked, undefined, "a refusal of an earlier candidate is history")
})

test("scoping, names, filter cycling and durations", () => {
  assert.deepEqual(scopedRows([...rows, { source: "bad", type: "note", at: "not a time" }, null], tasks).map((row) => row.source).includes("log:14"), false)
  assert.equal(scopedRows([{ source: "c", type: "council", at: at(1), event: "opened" }], []).length, 1, "council events name no task")
  assert.deepEqual([who("root"), who("board"), who("council:skeptic"), who("nurel"), who("code-review"), who("docs-coder")],
    ["NurelCode", "council board", "skeptic", "Main", "Code review", "docs coder"])
  assert.deepEqual([cycle(["a", "b"], undefined), cycle(["a", "b"], "a"), cycle(["a", "b"], "b"), cycle([], undefined), cycle(["a"], "gone")], ["a", "b", undefined, undefined, undefined])
  assert.deepEqual([span(4000), span(125000), span(3 * 3600000 + 5 * 60000), span(2 * 86400000), span(undefined)], ["4s", "2m", "3h 5m", "2d", "—"])
})

test("Workflow's help lists every key it acts on", async () => {
  const { readFile } = await import("node:fs/promises")
  // The letter keys its key handler acts on (its `const actions = { … }`), as its source has them.
  const source = await readFile(new URL("../src/ui/workflow.jsx", import.meta.url), "utf8")
  const block = source.slice(source.indexOf("const actions = {"), source.indexOf("\n    }\n", source.indexOf("const actions = {")))
  const letters = [...new Set([...block.matchAll(/(?:^|[\s{,])"?([a-z?])"?: \(\) =>/g)].map((match) => match[1]))]
  assert.ok(letters.includes("i") && letters.includes("x"), `the actions read: ${letters}`)
  const listed = new Set(WORKFLOW_KEYS.flatMap((line) => line.split(/ {2,}/)[0].split(/[ ,]+/)))
  assert.deepEqual(letters.filter((key) => !listed.has(key)), [])
})
