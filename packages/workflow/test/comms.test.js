import { test } from "node:test"
import assert from "node:assert/strict"
import { fromLog, fromParts, mergeEvents, links } from "../src/comms.js"
import { cellWidth } from "../src/ui/cells.js"

const at = "2026-10-14T10:00:00.000Z"
const context = { taskIDs: new Set(["task-a"]), tasks: new Map([["task-a", { agent: "coder", review: { id: "review-a", agent: "reviewer" } }]]),
  coordinator: "nurel", sessionIDs: new Set(["ses_main", "ses_child"]) }
const message = (changes = {}) => ({ source: "log:day:1:0", at, type: "message", id: "task-a/000000000001", task: "task-a", from: "coordinator", to: "task-a", body: "Check this", ...changes })

test("mail uses admitted task/review actors and never scopes by shared agent names", () => {
  const event = fromLog(message(), context)
  assert.equal(event.from, "nurel")
  assert.equal(event.to, "coder")
  assert.equal(event.key, "mail:task-a/000000000001")
  assert.equal(fromLog(message({ task: "task-other", from: "coder", to: "coordinator" }), context), undefined)
  assert.equal(fromLog(message({ task: "task-other", tasks: ["task-other", "task-a"], to: "review-a" }), context).to, "reviewer")
  assert.equal(fromLog(message({ from: "unknown actor" }), context).from, "unknown actor")
  assert.equal(fromLog(message({ task: undefined }), context), undefined)
})

test("messages bound body and cell-measured labels without admitting bad timestamps", () => {
  const event = fromLog(message({ body: "中文".repeat(2000) + "\nother", intent: "question" }), context)
  assert.ok(cellWidth(event.label) <= 120)
  assert.ok(event.body.length <= 2000)
  assert.equal(event.intent, "question")
  assert.ok(event.label.startsWith("? "))
  assert.equal(fromLog(message({ at: "not a date" }), context), undefined)
})

test("review cycles remain separate without a transition revision; verdicts use review identity", () => {
  const first = fromLog(message({ type: "task", to: "reviewing", agent: "coder", body: undefined }), context)
  const second = fromLog(message({ source: "log:day:1:100", type: "task", to: "reviewing", agent: "coder" }), context)
  assert.equal(first.kind, "review")
  assert.equal(first.key, undefined)
  assert.equal(mergeEvents([], [first, second]).length, 2)
  const verdict = fromLog(message({ type: "verdict", review: "review-a", approved: false, findings: "Add a test" }), context)
  assert.equal(verdict.from, "reviewer")
  assert.equal(verdict.to, "coder")
  assert.equal(verdict.kind, "findings")
  assert.equal(verdict.key, "verdict:review-a")
  assert.equal(fromLog(message({ type: "task", to: "running" }), context), undefined)
  const tested = fromLog(message({ type: "task", to: "testing", agent: "coder" }), context)
  assert.deepEqual([tested.kind, tested.from, tested.to], ["test", "coder", "reviewer"], "the test run after a review goes from the coder to its reviewer")
})

test("native calls retain request and result phases and reject another session's parts", () => {
  const part = { id: "prt_1", sessionID: "ses_main", type: "tool", tool: "task", state: { status: "completed",
    input: { subagent_type: "helper", prompt: "Inspect auth" }, output: "Found a bug", time: { start: 1000, end: 2000 } } }
  const events = fromParts([part, { ...part, id: "prt_other", sessionID: "ses_other" }], context)
  assert.deepEqual(events.map(event => [event.source, event.from, event.to, event.kind]), [
    ["part:prt_1:start", "nurel", "helper", "task"], ["part:prt_1:end", "helper", "nurel", "result"],
  ])
  assert.equal(mergeEvents([], events).length, 2)
  assert.equal(fromParts([{ ...part, tool: "read" }], context).length, 0)
  const odd = fromParts([{ ...part, state: { ...part.state, input: { subagent_type: { name: "x" } } } }, { ...part, id: "prt_esc", state: { ...part.state, input: { subagent_type: "\u001b[31mhelper" } } }], context)
  assert.deepEqual(odd.filter((event) => event.phase === "start").map((event) => event.to), ["unknown", "[31mhelper"], "raw tool input never reaches the screen as a non-string or escape")
  const vision = fromParts([{ ...part, tool: "workflow_specialist_image_to_text" }], context)
  assert.equal(vision[0].kind, "vision")
  assert.equal(vision[0].to, "image-to-text")
  assert.deepEqual(fromParts([{ ...part, state: { ...part.state, time: { start: 1e20 } } }], context), [])
})

test("background dispatch is a request, not a finished review; only done collection emits its result", () => {
  const start = { id: "start", sessionID: "ses_main", type: "tool", tool: "workflow_agent_start", state: {
    status: "completed", input: { agent: "reviewer", prompt: "Review auth" }, output: "running", metadata: { agent: "reviewer", status: "running" }, time: { start: 1, end: 2 } } }
  const waiting = { ...start, id: "waiting", tool: "workflow_agent_result" }
  const done = { ...waiting, id: "done", state: { ...waiting.state, metadata: { agent: "reviewer", status: "done" }, output: "Findings" } }
  assert.deepEqual(fromParts([start, waiting, done], context).map(event => [event.source, event.kind]), [["part:start:start", "task"], ["part:done:end", "result"]])
})

test("source updates keep their place, proven correlation prefers logs, equal text stays distinct", () => {
  const first = fromLog(message(), context)
  const same = fromLog(message({ id: "task-a/000000000002", source: "log:day:1:100" }), context)
  const native = { ...first, source: "part:p:start" }
  const stream = mergeEvents([], [native, same])
  const merged = mergeEvents(stream, [first])
  assert.deepEqual(merged.map(event => event.source), [first.source, same.source])
  const updated = mergeEvents(merged, [{ ...same, label: "updated" }])
  assert.equal(updated[1].label, "updated")
  assert.equal(stream[0].source, native.source, "inputs are unchanged")
  const retained = mergeEvents([], Array.from({ length: 250 }, (_, index) => ({ ...first, key: undefined, source: `s:${index}` })))
  assert.equal(retained.length, 200)
  assert.equal(retained[0].source, "s:50")
  assert.deepEqual(mergeEvents(merged, [], { limit: 0 }), [])
  assert.deepEqual(links(merged, { window: 0 }), [])
})

test("events sort by time then arrival; graph combines recent traffic in both directions", () => {
  const first = fromLog(message(), context)
  const second = { ...first, key: undefined, source: "other", from: "coder", to: "nurel" }
  const late = { ...first, key: undefined, source: "late", at: "2026-10-14T11:00:00Z" }
  assert.deepEqual(mergeEvents([], [late, first, second]).map(event => event.source), [first.source, second.source, "late"])
  const graph = links([first, second, late], { window: 2 })
  assert.deepEqual(graph.map(link => [link.a, link.b, link.count]), [["coder", "nurel", 2]])
  assert.equal(graph[0].last, late, "the newest event retains its actual direction")
  assert.ok(graph.every(link => link.heat > 0 && link.heat <= 1))
})

test("a harness notice about a task is drawn from that task's coder to the coordinator", () => {
  const notice = fromLog(message({ id: "coordinator-ses_main/000000000004", to: "coordinator", urgent: true, intent: "update",
    body: "Automatic team notice: coder task task-a merged into main" }), context)
  assert.deepEqual([notice.from, notice.to, notice.kind], ["coder", "nurel", "mail"])
})
