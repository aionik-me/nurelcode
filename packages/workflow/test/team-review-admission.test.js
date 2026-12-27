import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { createTaskWorktree, commitTask, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { createReviewWorktree } from "../src/team-review-worktree.js"
import { createReviewAdmissions } from "../src/team-review-admission.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { holdLane, liveLoad } from "../src/team-placement.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t, { empty = false } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-admit-")))
  removeLast(t, workspace)
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/app.js"), "base\n")
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_coord", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot()
  frozen.team.artifacts = ["node_modules"]
  let task = await store.createTask({ coordinator, snapshot: frozen, title: "API", prompt: "Implement API", baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
  await createTaskWorktree(workspace, task)
  let candidate
  if (empty) {
    // Reproduce a previously published empty candidate without using the fixed
    // submission API, which must now refuse to create one.
    const commit = await git(["commit-tree", task.baseTree, "-p", task.baseCommit, "-m", "legacy empty candidate"])
    const ref = `refs/nurel/candidates/${task.id}/${commit}`
    await git(["update-ref", ref, commit])
    candidate = { commit, tree: task.baseTree, writerCommit: task.baseCommit, files: [], ref }
  } else {
    await writeFile(path.join(task.worktree, "src/api/app.js"), "candidate\n")
    await commitTask(workspace, task, "feat: candidate")
    candidate = await prepareTaskCandidate(workspace, task)
  }
  task = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  task = await store.transition(task.id, { revision: task.revision, state: "running" })
  task = await store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate })
  const registry = teamRegistry()
  const coder = { sessionID: task.sessionID, directory: task.worktree }
  const admissions = createReviewAdmissions({ store, readRegistry: async () => registry })
  return { workspace, store, coordinator, coder, task, registry, admissions, git }
}

test("review admission refuses a legacy pinned empty candidate without charging a review round", async (t) => {
  const setup = await fixture(t, { empty: true })
  await assert.rejects(setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /Empty task candidate/)
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.state, "waiting-review")
  assert.equal(task.counters.reviewRounds, 0)
  assert.equal(task.reviewID, null)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), setup.task.baseCommit)
})

test("concurrent owner/coder requests adopt one exact frozen review without spending another round", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const [first, second] = await Promise.all([setup.admissions.request(setup.coordinator, input), setup.admissions.request(setup.coder, input)])
  assert.equal(first.id, second.id)
  assert.deepEqual(first.candidate, setup.task.candidate)
  assert.deepEqual(first.artifacts, ["node_modules"])
  assert.equal(first.sessionID, null)
  assert.equal(first.reviewer.snapshot.model.reference, setup.registry.specialists["code-review"].model)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
  const captured = structuredClone(first.reviewer.snapshot)
  setup.registry.specialists["code-review"].enabled = false
  setup.registry.specialists["code-review"].profile = "Future profile"
  assert.deepEqual((await setup.admissions.request(setup.coordinator, input)).reviewer.snapshot, captured)
  await createReviewWorktree(setup.workspace, first)
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: first.directory, agent: "code-review", parentSessionID: setup.coordinator.sessionID })
  assert.equal((await setup.admissions.request(setup.coder, input)).sessionID, "ses_review")
})

test("a request naming another reviewer refuses even when placement is enabled", async (t) => {
  const setup = await fixture(t)
  setup.registry.specialists["other-review"] = { ...setup.registry.specialists["code-review"] }
  const admitted = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  await assert.rejects(setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "other-review" }), /already assigned to a different reviewer/,
    "an exact request for another reviewer keeps its refusal")
  await assert.rejects(setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "other-review", place: true }), /already assigned to a different reviewer/)
  await assert.rejects(setup.admissions.preflight(setup.coder, { taskID: setup.task.id, reviewer: "other-review" }), /already assigned to a different reviewer/)
  assert.equal((await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review", place: true })).id, admitted.id)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("a detached review admission freezes automatic compaction off without changing the caller registry", async (t) => {
  const setup = await fixture(t)
  setup.registry.compaction = { ...setup.registry.compaction, auto: true }
  const [provider, alias] = setup.registry.specialists["code-review"].model.split("/")
  setup.registry.providers[provider].models[alias].contextMode = "manual"
  const before = JSON.stringify(setup.registry)
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry, env: {},
    discoveryFetch: async () => assert.fail("the manual-context fixture must not contact a provider") })
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const review = await admissions.request(setup.coordinator, input)
  assert.equal(review.reviewer.snapshot.compaction.auto, false)
  assert.equal(JSON.stringify(setup.registry), before)
  assert.deepEqual((await admissions.request(setup.coder, input)).reviewer.snapshot, review.reviewer.snapshot)
})

test("a placed review adopts its original request after restart and refuses a newly named reviewer", async (t) => {
  const setup = await fixture(t)
  const own = setup.registry.specialists["code-review"].model
  const [provider, alias] = own.split("/")
  const model = { ...setup.registry.providers[provider].models[alias], id: "review-alternative", contextMode: "manual" }
  delete model.slot
  setup.registry.providers.alternative = { kind: "openai-compatible", baseURL: "http://alternative.invalid:8081/v1", models: { review: model } }
  setup.registry.specialists["review-alternative"] = { ...setup.registry.specialists["code-review"], model: "alternative/review" }
  const release = holdLane(setup.store, setup.registry, own)
  const input = { taskID: setup.task.id, reviewer: "code-review", place: true }
  const first = await setup.admissions.request(setup.coordinator, input).finally(release)
  assert.deepEqual([first.reviewer.agent, first.reviewer.requested], ["review-alternative", "code-review"])
  assert.equal((await liveLoad(setup.store, setup.registry)).get("alternative.invalid:8081"), 1, "the admitted review counts once after its pending lane hold is released")
  const restarted = createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry })
  const adopted = await restarted.request(setup.coordinator, input)
  assert.equal(adopted.id, first.id)
  assert.equal((await restarted.preflight(setup.coder, input)).reviewer, "review-alternative")
  await assert.rejects(restarted.request(setup.coordinator, { ...input, reviewer: "project-check" }), /already assigned to a different reviewer/)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("review admission refuses wrong owners, coder-as-reviewer, damaged pointers and forged attempt counters", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const stranger = { sessionID: "ses_other", directory: setup.workspace }
  await setup.store.registerCoordinator(stranger)
  await assert.rejects(setup.admissions.request(stranger, input), /owning coordinator/)
  await assert.rejects(setup.admissions.request(setup.coder, { ...input, reviewer: "glm-coder" }), /enabled reviewer/)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 0)
  const admitted = await setup.admissions.request(setup.coordinator, input)
  const records = setup.store.records("reviews")
  await records.write(`${admitted.id}.json`, { ...admitted, artifacts: ["src"] })
  await assert.rejects(setup.admissions.request(setup.coordinator, input), /Damaged/)
  await assert.rejects(setup.store.task(setup.task.id), /Damaged/)
  await records.write(`${admitted.id}.json`, admitted)
  let current = await setup.store.task(setup.task.id)
  current = await setup.store.transition(current.id, { revision: current.revision, state: "fixing" })
  await assert.rejects(setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", candidate: setup.task.candidate,
    counters: { reviewRounds: current.snapshot.team.reviewRounds } }), /attempt history/)
  assert.equal((await records.list()).length, 1)
})

test("candidate movement during reviewer discovery creates no admission, round charge or checkout", async (t) => {
  const setup = await fixture(t)
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => {
    const current = await setup.store.task(setup.task.id)
    await setup.store.transition(current.id, { revision: current.revision, state: "fixing" })
    return setup.registry
  } })
  await assert.rejects(admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" }), /submitted|changed/)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 0)
})

test("adoption rechecks the active task after reading the frozen review", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  await setup.admissions.request(setup.coordinator, input)
  let changed = false
  const store = { ...setup.store, records(name) {
    const records = setup.store.records(name)
    if (name !== "reviews") return records
    return { ...records, async read(filename) {
      const review = await records.read(filename)
      if (!changed) {
        changed = true
        const current = await setup.store.task(setup.task.id)
        await setup.store.transition(current.id, { revision: current.revision, state: "fixing" })
      }
      return review
    } }
  } }
  await assert.rejects(createReviewAdmissions({ store }).request(setup.coordinator, input), /submitted|changed/)
  assert.equal((await setup.store.task(setup.task.id)).reviewID, null)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("a fresh review cycle cannot adopt its previous approval or keep a changed candidate's review pointer", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const first = await setup.admissions.request(setup.coordinator, input)
  let current = await setup.store.task(setup.task.id)
  for (const state of ["reviewing", "approved", "testing", "ready", "waiting-review"])
    current = await setup.store.transition(current.id, { revision: current.revision, state })
  assert.equal(current.reviewID, null, "re-entering review discards the previous exact-candidate review identity")
  const second = await setup.admissions.request(setup.coordinator, input)
  assert.notEqual(second.id, first.id)
  assert.equal(second.round, 2)
  current = await setup.store.task(setup.task.id)
  current = await setup.store.transition(current.id, { revision: current.revision, state: current.state, candidate: null, reviewID: second.id })
  assert.equal(current.reviewID, null, "candidate movement always invalidates the prior review pointer")
})

test("a native submission's expected candidate and write epoch cannot route a newer review cycle", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review", candidate: setup.task.candidate, writeEpoch: 0 }
  await assert.rejects(setup.admissions.request(setup.coder, { ...input, candidate: { ...input.candidate, commit: "0".repeat(40) } }), /submission.*changed/)
  await assert.rejects(setup.admissions.request(setup.coder, { ...input, writeEpoch: 1 }), /submission.*changed/)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 0)
  const original = await setup.admissions.request(setup.coder, input)
  let current = await setup.store.task(setup.task.id)
  current = await setup.store.transition(current.id, { revision: current.revision, state: "fixing" })
  current = await setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", candidate: input.candidate })
  await assert.rejects(setup.admissions.request(setup.coder, input), /submission.*changed/)
  const newer = await setup.admissions.request(setup.coder, { ...input, writeEpoch: current.writeEpoch })
  assert.notEqual(newer.id, original.id)
  await assert.rejects(setup.admissions.request(setup.coder, input), /submission.*changed/)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 2)
})

test("review preflight freezes reviewer configuration without publishing or charging a round", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const before = await setup.store.task(setup.task.id)
  const prepared = await setup.admissions.preflight(setup.coder, input)
  const frozen = structuredClone(prepared.snapshot)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
  setup.registry.specialists["code-review"].enabled = false
  setup.registry.specialists["code-review"].profile = "Changed after preflight"
  const admitted = await setup.admissions.request(setup.coder, { ...input, prepared })
  assert.deepEqual(admitted.reviewer.snapshot, frozen)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
})

test("a copied, tampered or stale preflight cannot authorize another reviewer snapshot", async (t) => {
  const setup = await fixture(t)
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const prepared = await setup.admissions.preflight(setup.coder, input)
  await assert.rejects(setup.admissions.request(setup.coder, { ...input, prepared: structuredClone(prepared) }), /preflight/)
  prepared.snapshot.profile = "Forged root configuration"
  await assert.rejects(setup.admissions.request(setup.coder, { ...input, prepared }), /preflight/)
  const fresh = await setup.admissions.preflight(setup.coder, input)
  let current = await setup.store.task(setup.task.id)
  current = await setup.store.transition(current.id, { revision: current.revision, state: "fixing" })
  await setup.store.transition(current.id, { revision: current.revision, state: "waiting-review", candidate: setup.task.candidate })
  await assert.rejects(setup.admissions.request(setup.coder, { ...input, prepared: fresh }), /preflight/)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 0)
})

test("task movement during preflight rejects before publishing a prepared review", async (t) => {
  const setup = await fixture(t)
  const admissions = createReviewAdmissions({ store: setup.store, readRegistry: async () => {
    const current = await setup.store.task(setup.task.id)
    await setup.store.transition(current.id, { revision: current.revision, state: "fixing" })
    return setup.registry
  } })
  await assert.rejects(admissions.preflight(setup.coder, { taskID: setup.task.id, reviewer: "code-review" }), /changed during review preflight/)
  assert.equal((await setup.store.task(setup.task.id)).state, "fixing")
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 0)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
})

test("a key-reordered identical candidate preserves its existing review identity", async (t) => {
  const setup = await fixture(t)
  const review = await setup.admissions.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  const current = await setup.store.task(setup.task.id)
  const candidate = Object.fromEntries(Object.entries(current.candidate).reverse())
  const updated = await setup.store.transition(current.id, { revision: current.revision, state: current.state, candidate })
  assert.equal(updated.reviewID, review.id)
})

test("simultaneous preflights share equivalent reviewers and persisted assignments count after restart", async (t) => {
  const setup = await fixture(t)
  const agent = setup.registry.specialists["code-review"]
  setup.registry.specialists.second = { ...agent }
  const input = { taskID: setup.task.id, reviewer: "code-review" }
  const prepared = await Promise.all([1, 2].map(() => setup.admissions.preflight(setup.coder, input)))
  assert.deepEqual(prepared.map((item) => item.reviewer).sort(), ["code-review", "second"])
  const [admitted, other] = await Promise.all(prepared.map((choice) =>
    setup.admissions.request(setup.coder, { ...input, place: true, prepared: choice })))
  assert.equal(admitted.id, other.id)
  assert.equal((await setup.store.task(setup.task.id)).counters.reviewRounds, 1)
  const counts = new Map()
  await liveLoad(setup.store, setup.registry, { reviews: counts })
  assert.deepEqual([...counts], [[admitted.reviewer.agent, 1]])
  const restarted = createReviewAdmissions({ store: setup.store, readRegistry: async () => setup.registry })
  assert.equal((await restarted.request(setup.coder, { ...input, place: true })).id, admitted.id)
})
