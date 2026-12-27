import { test } from "node:test"
import assert from "node:assert/strict"
import { oversizedSavedReasoning, thinkingChosen, thinkingFor } from "../src/history-view.js"

test("saved oversized reasoning is hidden without altering the session or hiding live thinking", () => {
  const messages = [{ id: "old", role: "assistant", error: { name: "MessageAbortedError" } }]
  const text = "Let me run.\n\n".repeat(22000)
  const parts = [{ type: "reasoning", text }]
  assert.equal(oversizedSavedReasoning(messages, () => parts), true)
  assert.equal(parts[0].text, text)
  assert.equal(oversizedSavedReasoning([{ id: "live", role: "assistant", time: { created: 1 } }], () => parts), false)
  assert.equal(oversizedSavedReasoning([{ id: "done", role: "assistant", time: { completed: 2 } }], () => parts), true)
  assert.equal(oversizedSavedReasoning(messages, () => [{ type: "reasoning", text: "Normal useful thinking." }]), false)
  assert.equal(oversizedSavedReasoning(messages, () => [{ type: "text", text }]), false)
})

test("line count also bounds saved reasoning made of short repeated lines", () => {
  const messages = [{ id: "old", role: "assistant", time: { completed: 2 } }]
  assert.equal(oversizedSavedReasoning(messages, () => [{ type: "reasoning", text: "x\n".repeat(4096) }]), true)
  assert.equal(oversizedSavedReasoning(messages, () => [{ type: "reasoning", text: "x\n".repeat(4095) }]), false)
})

test("oversized saved thinking collapses thinking for its session only, gives the user's choice back on leaving it, and is checked once a session has loaded", () => {
  const scans = []
  const seen = (sessionID, { big = false, loaded = true, hidden = false } = {}) => ({ sessionID, loaded, hidden, check: () => { scans.push(sessionID); return big } })
  const start = { verdicts: new Map() }
  const big = thinkingFor(start, seen("ses_big", { big: true }))
  assert.deepEqual([big.hide, big.show, big.told], [true, false, true], "shown thinking collapses on entering it, and the user is told")
  const stay = thinkingFor(big.state, seen("ses_big", { big: true, hidden: true }))
  assert.deepEqual([stay.hide, stay.show, stay.told], [false, false, false], "a message arriving there changes nothing")
  const left = thinkingFor(stay.state, seen("ses_clean", { hidden: true }))
  assert.deepEqual([left.hide, left.show], [false, true], "leaving it gives back the thinking the user had shown")
  assert.deepEqual(scans, ["ses_big", "ses_clean"], "each session's transcript is scanned once")
  thinkingFor(left.state, seen("ses_clean"))
  thinkingFor(left.state, seen("ses_big"))
  assert.deepEqual(scans, ["ses_big", "ses_clean"], "a verdict is kept: clean sessions too")
  const expanded = thinkingFor(big.state, seen("ses_big", { big: true, hidden: false }))
  assert.deepEqual([expanded.hide, expanded.show], [false, false], "the user expanding it there (/thinking) is respected")
  assert.equal(thinkingFor(expanded.state, seen("ses_clean", { hidden: false })).show, false)
  const chosen = thinkingFor(start, seen("ses_big", { big: true, hidden: true }))
  assert.deepEqual([chosen.hide, chosen.told], [false, false], "thinking the user collapsed already")
  assert.equal(thinkingFor(chosen.state, seen("ses_clean", { hidden: true })).show, false, "stays collapsed after: it was the user's choice")
  const loading = thinkingFor(start, seen("ses_late", { loaded: false }))
  assert.equal(loading.state.verdicts.has("ses_late"), false, "no verdict before the session's messages arrive")
  const arrived = thinkingFor(loading.state, seen("ses_late", { big: true }))
  assert.deepEqual([arrived.hide, arrived.told], [true, true], "its saved thinking, once arrived, collapses")
  assert.equal(thinkingFor(arrived.state, seen(undefined, { hidden: true })).show, true, "the home screen has no session: the user's choice is back")
  const own = thinkingChosen(stay.state)
  assert.equal(thinkingFor(own, seen("ses_clean", { hidden: true })).show, false, "collapsed by the user's own command while the guard held it: it stays collapsed on leaving")
  assert.equal(thinkingFor(thinkingChosen(big.state), seen("ses_big", { big: true, hidden: false })).hide, false, "expanded by the user's own command there: not collapsed again")
})

test("long-lived terminals keep bounded thinking verdicts and revisit evicted sessions safely", () => {
  let state = { verdicts: new Map() }
  for (let index = 0; index < 10000; index++) {
    state = thinkingFor(state, { sessionID: "session-" + index, loaded: true, hidden: false, check: () => false }).state
    assert.ok(state.verdicts.size <= 128)
  }
  assert.equal(state.verdicts.has("session-0"), false)
  const next = thinkingFor(state, { sessionID: "session-0", loaded: true, hidden: false, check: () => true })
  assert.equal(next.hide, true)
  assert.equal(next.state.verdicts.size, 128)
})
