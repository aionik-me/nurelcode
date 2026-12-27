import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import teamActorsPlugin from "../src/team-actors-plugin.js"
import { freezeReviewer } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { activeReview } from "./fixtures/team-review.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-actors-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  return { directory, store }
}

const reviewers = { "code-review": freezeReviewer(teamRegistry(), "code-review") }
const client = (parents = {}) => ({ session: { async get(input) { return { data: { id: input.path.id, parentID: parents[input.path.id] } } } } })
const message = (agent, sessionID, id) => [{ agent, sessionID, messageID: id }, { message: { id, role: "user" }, parts: [{ type: "text", text: "go" }] }]

test("a root reviewer session registers with its frozen snapshot and admits one job per user message", async (t) => {
  const { directory, store } = await workspace(t)
  const hooks = await teamActorsPlugin({ directory, client: client({ ses_review: "ses_main" }) }, { workspace: directory, reviewers })
  await hooks["chat.message"](...message("code-review", "ses_review", "msg_1"))
  const actor = await store.actor({ sessionID: "ses_review", directory })
  assert.deepEqual([actor.role, actor.agent, actor.parentSessionID], ["reviewer", "code-review", "ses_main"])
  assert.deepEqual([...await store.reviewerJobs("ses_review")], ["msg_1"])
  await hooks["chat.message"](...message("code-review", "ses_review", "msg_2"))
  assert.deepEqual([...await store.reviewerJobs("ses_review")].sort(), ["msg_1", "msg_2"])
  await hooks["chat.message"]({ sessionID: "ses_default_review" }, { message: { id: "msg_default", role: "user", agent: "code-review" }, parts: [] })
  assert.equal((await store.actor({ sessionID: "ses_default_review", directory })).role, "reviewer", "a resolved reviewer remains a reviewer")
  assert.deepEqual([...await store.reviewerJobs("ses_default_review")], ["msg_default"])
  for (const [agent, session] of [["nurel", "ses_main"], ["glm-coder", "ses_other"], ["unknown", "ses_unknown"]]) await hooks["chat.message"](...message(agent, session, `msg_${agent}`))
  await assert.rejects(store.actor({ sessionID: "ses_other", directory }), /Unknown|identity/)
  assert.equal((await store.actor({ sessionID: "ses_main", directory })).role, "coordinator")
})

test("a detached review session registers from its review admission but admits no job; other worktrees get no hooks", async (t) => {
  const { store, reviewID, folder } = await activeReview(t)
  const hooks = await teamActorsPlugin({ directory: folder, client: client() }, { workspace: store.workspace, reviewers })
  await hooks["chat.message"](...message("code-review", "ses_detached", "msg_1"))
  assert.equal((await store.actor({ sessionID: "ses_detached", directory: folder })).reviewID, reviewID)
  assert.deepEqual([...await store.reviewerJobs("ses_detached")], [], "only binding the review's frozen input admits its job")
  const worktree = path.join(store.workspace, ".nurel", "worktrees", `task-${"a".repeat(32)}`)
  await mkdir(worktree, { recursive: true })
  assert.deepEqual(await teamActorsPlugin({ directory: worktree, client: client() }, { workspace: store.workspace, reviewers }), {})
})

test("with a coder the team registers reviewers and turns title generation off; the runtime's native agents are off with or without one", () => {
  const plugin = (config) => config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("/team-actors-plugin.js"))
  const team = buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project")
  assert.deepEqual(Object.keys(plugin(team)[1].reviewers), ["code-review"])
  assert.equal(plugin(team)[1].reviewers["code-review"].model.lane, "192.168.231.21:8080#1")
  assert.deepEqual(team.agent.title, { disable: true })
  for (const name of ["build", "plan", "general", "explore"]) assert.deepEqual(team.agent[name], { disable: true }, name)
  // The coordinator learns the coder's own submission tools, so it never tells a coder to bypass them.
  for (const text of ["workflow_review_request submits the committed candidate", "Keep how to commit, submit and get a review out of the brief", "workflow_task_integrate"]) assert.ok(team.agent.nurel.prompt.includes(text), text)
  const solo = teamRegistry()
  solo.specialists["glm-coder"].enabled = false
  for (const item of Object.values(solo.providers.lan.models)) delete item.slot
  delete solo.specialists["code-review"]
  const config = buildConfig(solo, "/tmp/registry.json", "/tmp/project")
  assert.equal(plugin(config), undefined)
  assert.notDeepEqual(config.agent.title, { disable: true }, "an unpinned solo setup keeps native titles")
  for (const name of ["build", "plan", "general", "explore"]) assert.deepEqual(config.agent[name], { disable: true }, `${name}: never beside nurel in the picker or Tab's cycle`)
  assert.ok(!config.agent.nurel.prompt.includes("workflow_review_request"), "no coding-task guide without a coder")
})
