import { test } from "node:test"
import assert from "node:assert/strict"
import { agentActivity, livePart } from "../src/activity.js"

test("activity follows the first matching signal", () => {
  const running = { status: "running" }
  assert.equal(agentActivity({ status: "disabled" }), "off")
  assert.equal(agentActivity({ status: "unavailable" }), "off")
  assert.equal(agentActivity({ status: "waiting for you", part: { type: "tool", state: { status: "running" } } }), "waiting")
  assert.equal(agentActivity({ status: "cut off" }), "error")
  assert.equal(agentActivity({ status: "error" }), "error")
  assert.equal(agentActivity({ ...running, part: { type: "tool", state: { status: "running" } }, slot: { phase: "prompt" } }), "tool")
  assert.equal(agentActivity({ ...running, slot: { phase: "prompt" }, part: { type: "reasoning" } }), "reading")
  assert.equal(agentActivity({ ...running, part: { type: "reasoning" } }), "thinking")
  assert.equal(agentActivity({ ...running, part: { type: "text" } }), "writing")
  assert.equal(agentActivity({ ...running, role: "reviewer" }), "reviewing")
  assert.equal(agentActivity(running), "thinking")
  assert.equal(agentActivity({ status: "retrying" }), "thinking")
  assert.equal(agentActivity({ status: "idle" }), "idle")
  assert.equal(agentActivity({ status: "done" }), "idle")
  assert.equal(agentActivity({ status: "enabled" }), "idle")
})

test("the live part is the newest part of the newest assistant message", () => {
  const messages = [{ id: "m1", role: "assistant" }, { id: "m2", role: "user" }, { id: "m3", role: "assistant" }]
  const parts = { m1: [{ type: "text" }], m3: [{ type: "reasoning" }, { type: "tool", state: { status: "running" } }] }
  assert.deepEqual(livePart(messages, (id) => parts[id] ?? []), { type: "tool", state: { status: "running" } })
  assert.equal(livePart([], () => []), undefined)
})
