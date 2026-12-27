import { test } from "node:test"
import assert from "node:assert/strict"
import { agentTitle } from "../src/appearance.js"

test("an agent's name reads as words only when its parts are words, so coder2-3-6 stays one agent", () => {
  assert.deepEqual(["nurel", "code-review", "coder-1", "live-review", "coder2-3-6", "qwen36-a"].map(agentTitle),
    ["Main", "Code review", "coder 1", "live review", "coder2-3-6", "qwen36-a"])
})
