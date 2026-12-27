import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { freezeTask } from "../src/team-config.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { unreadUrgent } from "../src/team-mail.js"
import { decideStep } from "../src/production-guard.js"
import { approvedMerge, mergeWait, productionMergeGate } from "../src/production-merge.js"
import { listActions, readAction } from "../src/production-records.js"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"

// A candidate that changes files able to take an instance down merges only once its production
// impact is decided, the same in auto and manual merge: it waits outside the merge queue (nothing is
// queued, so no lock or drain waits on main), the decision binds to the exact candidate, target and
// settings, and one approval allows one publication. Ordinary candidates merge as before.

const settled = async () => {}

async function readyWith(t, files, { merge = "auto" } = {}) {
  const repo = await repository(t)
  const coordinator = { sessionID: "ses_coord", directory: repo.directory }
  await repo.store.registerCoordinator(coordinator)
  const base = repo.head()
  const registry = teamRegistry()
  registry.team = { ...registry.team, merge }
  let task = await repo.store.createTask({ coordinator, snapshot: freezeTask(registry, "glm-coder"), title: "Edge config", prompt: "Tune the proxy", baseCommit: base.commit, baseTree: base.tree })
  const candidate = { ...repo.commit(base.commit, files), files: Object.keys(files) }
  await mkdir(task.worktree, { recursive: true })
  task = await repo.store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  for (const change of [{ state: "running" }, { state: "waiting-review", candidate }, { state: "reviewing", reviewID: `review-${"b".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }])
    task = await repo.store.transition(task.id, { revision: task.revision, ...change })
  const urgent = async () => (await unreadUrgent(repo.store, await repo.store.actor(coordinator))).urgent.length
  return { repo, coordinator, task, candidate, urgent, ctx: { store: repo.store, client: { tui: { showToast: async () => { throw new Error("no terminal") } } } } }
}

test("a production candidate waits outside the queue for its decision, then merges once, and its record says where it landed", async (t) => {
  const { repo, coordinator, task, candidate, urgent, ctx } = await readyWith(t, { "deploy/nginx.conf": "server { listen 4100; }\n", "src/app.js": "export const app = 3\n" })
  const worker = createIntegrationWorker(repo.store, { settled })
  const held = await enqueueIntegration(repo.store, coordinator, task.id, { client: ctx.client })
  assert.equal(held.status, "production-review")
  assert.match(held.detail, /^Waiting for main's production review \(pa-\w+\) before it merges/)
  assert.equal(await repo.store.records("integration-queue").read(`${task.id}.json`), undefined, "nothing is queued, so no merge lock waits on main")
  assert.deepEqual(await worker.drain(), [])
  assert.equal(await urgent(), 1, "main is told once, urgently")
  const record = await readAction(repo.directory, held.review)
  assert.deepEqual([record.kind, record.action.candidate.commit, record.action.target, record.action.files], ["merge", candidate.commit, "main", ["deploy/nginx.conf"]])
  assert.equal((await enqueueIntegration(repo.store, coordinator, task.id)).review, held.review, "asking again changes nothing")
  assert.equal(await urgent(), 1)
  assert.equal((await mergeWait(repo.store, task.id))?.id, held.review, "views can show what it waits for")

  await decideStep(ctx, { id: held.review, by: "main", who: "ses_coord", approve: true, reason: "nginx -t output in the review; rollback is reverting the merge" })
  assert.equal(await approvedMerge(repo.store, await repo.store.task(task.id)), true, "the root's sweep queues an approved merge in either merge mode")
  const queued = await enqueueIntegration(repo.store, coordinator, task.id)
  assert.equal(queued.status, "queued")
  assert.equal((await readAction(repo.directory, held.review)).state, "started", "the approval is used by this merge")
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
  const done = await readAction(repo.directory, held.review)
  assert.deepEqual([done.state, done.outcome.note], ["completed", "merged into main"])
  assert.equal(await approvedMerge(repo.store, await repo.store.task(task.id)), false)
})

test("a denied candidate stays out until a new one; an ordinary candidate merges as before", async (t) => {
  const prod = await readyWith(t, { "Dockerfile": "FROM node:22\n" }, { merge: "manual" })
  const held = await enqueueIntegration(prod.repo.store, prod.coordinator, prod.task.id)
  await decideStep(prod.ctx, { id: held.review, by: "user", approve: false, reason: "Base image is unpinned" })
  const denied = await enqueueIntegration(prod.repo.store, prod.coordinator, prod.task.id)
  assert.deepEqual([denied.status, denied.detail], ["production-denied", `The user denied merging this candidate (${held.review}): Base image is unpinned`])
  assert.equal(await prod.repo.store.records("integration-queue").read(`${prod.task.id}.json`), undefined)

  const plain = await readyWith(t, { "src/app.js": "export const app = 4\n" })
  assert.equal((await enqueueIntegration(plain.repo.store, plain.coordinator, plain.task.id)).status, "queued")
  assert.deepEqual(await listActions(plain.repo.directory), [], "no record for an ordinary candidate")
})

test("a rebased candidate, another target or changed production settings ask again; the old decision is retired", async (t) => {
  const { repo, task, ctx } = await readyWith(t, { "k8s/api.yaml": "kind: Deployment\n" })
  const first = await productionMergeGate(ctx, task, "main")
  await decideStep(ctx, { id: first.review, by: "main", who: "ses_coord", approve: true, reason: "dry run clean" })
  const rebased = { ...task, candidate: { ...task.candidate, commit: "c".repeat(40), tree: "d".repeat(40) } }
  const again = await productionMergeGate(ctx, rebased, "main")
  assert.equal(again.status, "production-review")
  assert.notEqual(again.review, first.review)
  assert.equal((await readAction(repo.directory, first.review)).state, "cancelled", "an approval never carries over to another candidate")
  const elsewhere = await productionMergeGate(ctx, rebased, "release")
  assert.notEqual(elsewhere.review, again.review, "another target")
  await writeFile(path.join(repo.directory, ".nurel", "production.json"), JSON.stringify({ hosts: ["prod.example.com"] }))
  const changed = await productionMergeGate(ctx, rebased, "release")
  assert.notEqual(changed.review, elsewhere.review, "changed production settings")
  await decideStep(ctx, { id: changed.review, by: "main", who: "ses_coord", approve: true, reason: "checked" })
  await writeFile(path.join(repo.directory, ".nurel", "production.json"), JSON.stringify({ hosts: ["prod.example.com"], approval: "user" }))
  const authority = await productionMergeGate(ctx, rebased, "release")
  assert.equal(authority.status, "production-review", "an approval made before who decides changed no longer counts")
  assert.equal((await readAction(repo.directory, changed.review)).state, "cancelled")
})

test("a grant decides at once, and a queued merge is not asked about again", async (t) => {
  const { repo, coordinator, task } = await readyWith(t, { "fly.toml": "app = 'shop'\n" })
  await writeFile(path.join(repo.directory, ".nurel", "production.json"), JSON.stringify({ paths: ["nothing/**"] }))
  const { addGrant } = await import("../src/production-records.js")
  await addGrant(repo.directory, { tasks: [task.id], categories: ["deploy"] })
  const queued = await enqueueIntegration(repo.store, coordinator, task.id)
  assert.equal(queued.status, "queued", "the user's grant approved it")
  const [record] = await listActions(repo.directory)
  assert.deepEqual([record.decision.by, record.state], ["grant", "started"])
  assert.equal((await enqueueIntegration(repo.store, coordinator, task.id)).status, "queued", "a queued merge is not asked about again")
})

test("concurrent merge checks publish one approval request and one notice", async (t) => {
  const { repo, task, ctx, urgent } = await readyWith(t, { "deploy/nginx.conf": "server { listen 4100; }\n" })
  const held = await Promise.all(Array.from({ length: 3 }, () => productionMergeGate(ctx, task, "main")))
  assert.equal(held[0].status, "production-review")
  assert.deepEqual(held.map((item) => item.review), Array(3).fill(held[0].review))
  assert.equal((await listActions(repo.directory)).length, 1)
  assert.equal(await urgent(), 1)
})
