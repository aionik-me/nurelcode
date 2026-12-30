import { test } from "node:test"
import assert from "node:assert/strict"
import { QUIET_MS, staleStep, turnSignature } from "../src/ui/stale-busy.js"

test("quiet turns are checked sparingly and completed turns immediately", () => {
  const busy = { sessionID: "ses_a", shown: "busy", signature: "s1" }
  const first = staleStep({ ...busy, now: 0 })
  assert.deepEqual(first, { watched: { id: "ses_a", signature: "s1", since: 0 }, ask: false })
  assert.equal(staleStep({ ...busy, watched: first.watched, now: QUIET_MS - 1 }).ask, false)
  assert.equal(staleStep({ ...busy, watched: first.watched, now: QUIET_MS }).ask, true, "quiet for the whole spell")
  // Anything arriving (a part, more text, a tool's progress) starts the spell again.
  const moved = staleStep({ ...busy, signature: "s2", watched: first.watched, now: QUIET_MS })
  assert.deepEqual([moved.ask, moved.watched.since], [false, QUIET_MS])
  // An idle session, another session or none is not checked.
  for (const other of [{ shown: "idle" }, { sessionID: undefined }]) assert.equal(staleStep({ ...busy, ...other, watched: first.watched, now: QUIET_MS * 2 }).ask, false)
  assert.equal(staleStep({ ...busy, shown: "retry", watched: first.watched, now: QUIET_MS }).ask, true)
  const final = { ...busy, signature: "finished", completed: true }
  const completed = staleStep({ ...final, watched: first.watched, now: 1000 })
  assert.equal(completed.ask, true)
  assert.equal(staleStep({ ...final, watched: completed.watched, now: 2000 }).ask, false)
  assert.equal(staleStep({ ...final, watched: completed.watched, now: 1000 + QUIET_MS }).ask, true)
  assert.equal(staleStep({ ...final, shown: "idle", now: 1000 }).ask, false)
})

test("a turn's signature follows its last part", () => {
  const message = { info: { id: "msg_1", time: {} }, parts: [{ id: "p1", type: "text", text: "Hel" }] }
  assert.notEqual(turnSignature(message), turnSignature({ ...message, parts: [{ id: "p1", type: "text", text: "Hello" }] }))
  assert.notEqual(turnSignature(message), turnSignature({ ...message, info: { id: "msg_1", time: { completed: 5 } } }))
  assert.equal(turnSignature(undefined), "none")
})
