import { test } from "node:test"
import assert from "node:assert/strict"
import { QUIET_MS, SETTLE_MS, serverIdle, staleStep, turnSignature } from "../src/ui/stale-busy.js"

test("a session the screen shows busy with nothing changing is checked with the server after a quiet spell, and a reload waits before the next", () => {
  const busy = { sessionID: "ses_a", shown: "busy", signature: "s1" }
  const first = staleStep({ ...busy, now: 0 })
  assert.deepEqual(first, { watched: { id: "ses_a", signature: "s1", since: 0, until: undefined }, ask: false })
  assert.equal(staleStep({ ...busy, watched: first.watched, now: QUIET_MS - 1 }).ask, false)
  assert.equal(staleStep({ ...busy, watched: first.watched, now: QUIET_MS }).ask, true, "quiet for the whole spell")
  // Anything arriving (a part, more text, a tool's progress) starts the spell again.
  const moved = staleStep({ ...busy, signature: "s2", watched: first.watched, now: QUIET_MS })
  assert.deepEqual([moved.ask, moved.watched.since], [false, QUIET_MS])
  // An idle session, another session or none is not checked.
  for (const other of [{ shown: "idle" }, { sessionID: undefined }]) assert.equal(staleStep({ ...busy, ...other, watched: first.watched, now: QUIET_MS * 2 }).ask, false)
  assert.equal(staleStep({ ...busy, shown: "retry", watched: first.watched, now: QUIET_MS }).ask, true)
  // After a reload it waits SETTLE_MS before it may reload again.
  const settled = { until: 1000 + SETTLE_MS }
  const again = staleStep({ ...busy, watched: settled, now: 1000 })
  assert.equal(staleStep({ ...busy, watched: again.watched, now: 1000 + QUIET_MS }).ask, false)
  assert.equal(staleStep({ ...busy, watched: again.watched, now: 1000 + SETTLE_MS }).ask, true)
})

test("only a server running nothing in the project counts as the screen being stale; a turn's signature follows its last part", () => {
  assert.equal(serverIdle({}), true)
  assert.equal(serverIdle({ ses_a: "idle" }), true)
  assert.equal(serverIdle({ ses_b: "busy" }), false, "another session of the project runs: reloading would cut into it")
  assert.equal(serverIdle({ ses_a: "retry" }), false)
  const message = { info: { id: "msg_1", time: {} }, parts: [{ id: "p1", type: "text", text: "Hel" }] }
  assert.notEqual(turnSignature(message), turnSignature({ ...message, parts: [{ id: "p1", type: "text", text: "Hello" }] }))
  assert.notEqual(turnSignature(message), turnSignature({ ...message, info: { id: "msg_1", time: { completed: 5 } } }))
  assert.equal(turnSignature(undefined), "none")
})
