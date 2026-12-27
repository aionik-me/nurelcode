import assert from "node:assert/strict"
import { test } from "node:test"
import { handoff, verifyBoard } from "../acceptance/handoff.js"

test("the handoff check accepts different persistent formats and detects incompatible briefs", () => {
  const snapshot = (events) => Object.fromEntries(events.toSorted((a, b) => a.revision - b.revision).map((event) => [event.id, event.status]))
  const report = (state) => Object.keys(state).filter((id) => state[id] === "open").sort().join(",")
  verifyBoard(snapshot, report)
  verifyBoard((events) => Object.entries(snapshot(events)), (pairs) => report(Object.fromEntries(pairs)))
  assert.throws(() => verifyBoard((events) => Object.entries(snapshot(events)), report), assert.AssertionError)
  assert.throws(() => verifyBoard((events) => Object.fromEntries(events.map((event) => [event.id, event.status])), report), assert.AssertionError)
  assert.throws(() => verifyBoard((events) => snapshot(events.reverse()), report), TypeError)
})

test("the handoff scenario flags a run using only one coder", () => {
  const tasks = [{ agent: "coder-a" }, { agent: "coder-b" }]
  assert.equal(handoff.exercised({ tasks }), true)
  assert.equal(handoff.exercised({ tasks: [tasks[0], tasks[0]] }), "only one coder ran")
})
