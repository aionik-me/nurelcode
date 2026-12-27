import { test } from "node:test"
import assert from "node:assert/strict"
import { buildConfig } from "../src/config.js"
import { COLD_PERMISSION } from "../src/council-engine.js"
import { writerConfig, WRITER } from "../src/team-writer.js"
import { reviewerConfig } from "../src/team-review-config.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { team } from "./fixtures/team-mail.js"
import { reviewTask } from "./fixtures/review-task.js"

// Agents whose chat the user does not watch never wait on a permission prompt: every rule they run
// under allows or denies, and their catch-all denies, so the runtime refuses at once, with its reason
// as the tool's result, whatever would otherwise ask (a plugin tool's own ask included). Main and the
// chat agents talk in the user's chat, where the runtime draws its prompt; a council member that runs
// as main is refused by the council plugin (test/council-plugin.test.js).
const actions = (permission) => Object.values(permission).flatMap((value) => typeof value === "string" ? [value] : Object.values(value))

test("subagents, background agents and cold council members ask nothing: each rule allows or denies, under a deny catch-all", () => {
  const registry = teamRegistry()
  registry.specialists.helper = { enabled: true, kind: "agent", model: registry.specialists["code-review"].model, description: "Foreground helper" }
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp/project")
  const delegates = Object.entries(config.agent).filter(([, agent]) => agent.mode === "subagent" || agent.mode === "all")
  assert.ok(delegates.some(([id]) => id === "helper") && delegates.some(([id]) => id === "code-review") && delegates.some(([id]) => id === "council"))
  for (const [id, agent] of delegates) {
    assert.equal(agent.permission["*"], "deny", id)
    assert.ok(!actions(agent.permission).includes("ask"), `${id} could wait on a prompt nobody sees`)
  }
  // A cold member's session rules come after its agent's: allows and denies only.
  assert.ok(COLD_PERMISSION.every((rule) => rule.action !== "ask"))
  // Main itself keeps its asks, in the chat the user watches.
  assert.ok(actions(config.agent.nurel.permission).includes("ask"))
})

test("coders and reviewers, in their own instances, ask nothing: a deny catch-all refuses whatever would ask", async (t) => {
  const setup = await team(t)
  const coder = writerConfig(setup.task, setup.workspace, {}).agent[WRITER].permission
  assert.equal(coder["*"], "deny")
  assert.ok(!actions(coder).includes("ask"))
  const review = await reviewTask(t)
  const reviewer = reviewerConfig(review.review, review.workspace, {}).agent[review.review.reviewer.agent].permission
  assert.equal(reviewer["*"], "deny")
  assert.ok(!actions(reviewer).includes("ask"))
})
