import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { readInbox } from "../src/team-mail.js"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate } from "../src/team-worktree.js"
import { applyCriterionChange, assessGoal, loadGoal, recordEvidence, setUserGoal } from "../src/goal.js"
import { rebaseTask } from "./fixtures/rebase-task.js"

// After a merge, main hears which goal criteria went stale and what to re-run, inside the one keyed
// merge notice it already gets: never a second wake, never lost, never in the way of the merge.

const settled = async () => {}

// The task's candidate rewrites src/api/app.js; C1's recorded check read it.
async function goalBeforeMerge(setup) {
  await setUserGoal(setup.workspace, "Ship the API")
  await applyCriterionChange(setup.workspace, { action: "add", payload: { text: "The API answers every route" }, reason: "Plan", by: "nurel" })
  await applyCriterionChange(setup.workspace, { action: "add", payload: { text: "Docs are current" }, reason: "Plan", by: "nurel" })
  await recordEvidence(setup.workspace, { criterion: "C1", kind: "test", outcome: "pass", command: "node --test test/app.test.js", summary: "routes pass", files: ["src/api/app.js"], source: "attested", by: "nurel" })
}

async function laterTask(setup) {
  let task = await setup.store.createTask({ coordinator: setup.coordinator, snapshot: setup.task.snapshot,
    title: "Later work", prompt: "Add later module", baseCommit: setup.task.candidate.commit, baseTree: setup.task.candidate.tree })
  await createTaskWorktree(setup.workspace, task)
  await writeFile(path.join(task.worktree, "src/api/later.js"), "export const later = true\n")
  await commitTask(setup.workspace, task, "feat: later candidate")
  const candidate = await prepareTaskCandidate(setup.workspace, task)
  task = await setup.store.bindSession(task.id, { revision: task.revision, sessionID: "ses_later" })
  for (const change of [{ state: "running" }, { state: "waiting-review", candidate }, { state: "reviewing", reviewID: `review-${"c".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }])
    task = await setup.store.transition(task.id, { revision: task.revision, ...change })
  return task
}

const inbox = async (store, setup) => (await readInbox(store, await store.actor(setup.coordinator))).messages

test("a merge that leaves a criterion stale adds one goal section to its one notice, a crash after the frozen record replays it unchanged, and a later merge with nothing new adds none", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await goalBeforeMerge(setup)
  const revision = (await loadGoal(setup.workspace)).revision
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await createIntegrationWorker({ ...setup.store, actor: async () => { throw new Error("Simulated stop before merge mail") } }, { settled }).drain()
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.equal((await assessGoal(setup.workspace, await loadGoal(setup.workspace))).criteria[0].state, "stale", "the merge rewrote the file C1's check read")
  const frozen = await setup.store.records("merge-notices").read(`${setup.task.id}.json`)
  assert.deepEqual(frozen.goal, { id: "G1", revision, commit: setup.task.candidate.commit })
  assert.ok(frozen.body.endsWith(`\n\nGoal check after this merge (goal G1 r${revision} at ${setup.task.candidate.commit.slice(0, 12)}): 1 criterion went stale. C1 (The API answers every route): src/api/app.js changed; NurelCode re-runs \`node --test test/app.test.js\`. A stale criterion takes no new task: NurelCode re-runs its recorded checks on the current tree itself and tells you each result; a failing one reopens it. Do not revise criteria for it.`))
  // Meanwhile the goal moves on; the replay keeps the frozen words.
  await applyCriterionChange(setup.workspace, { action: "add", payload: { text: "Errors are logged" }, reason: "Plan", by: "nurel" })
  const reloaded = await teamStore(setup.workspace)
  await createIntegrationWorker(reloaded, { settled }).drain()
  await createIntegrationWorker(reloaded, { settled }).drain()
  const messages = await inbox(reloaded, setup)
  assert.equal(messages.length, 1, "exactly one keyed notice")
  assert.equal(messages[0].body, frozen.body)
  // The next merge touches nothing a criterion read: its notice has no goal section.
  const later = await laterTask({ ...setup, store: reloaded })
  await enqueueIntegration(reloaded, setup.coordinator, later.id)
  await createIntegrationWorker(reloaded, { settled }).drain()
  assert.equal((await reloaded.task(later.id)).state, "merged", JSON.stringify(await reloaded.records("integration-queue").read(`${later.id}.json`)))
  const next = await inbox(reloaded, setup)
  assert.equal(next.length, 1, "reading the inbox took the first notice")
  assert.ok(next[0].body.includes(later.id))
  assert.doesNotMatch(next[0].body, /Goal check/)
  assert.equal((await reloaded.records("merge-notices").read(`${later.id}.json`)).goal, undefined)
})

test("two roots draining at once deliver one notice with one goal section", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await goalBeforeMerge(setup)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const other = await teamStore(setup.workspace)
  await Promise.all([createIntegrationWorker(setup.store, { settled }).drain(), createIntegrationWorker(other, { settled }).drain()])
  await createIntegrationWorker(other, { settled }).drain()
  const messages = await inbox(setup.store, setup)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].body.match(/Goal check after this merge/g).length, 1)
})

test("a goal that cannot be read never holds back the merge notice or the cleanup after it", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await mkdir(path.join(setup.workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(setup.workspace, ".nurel", "goal.json"), "{ not json")
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const cleaned = []
  await createIntegrationWorker(setup.store, { settled, cleanup: async (_, taskID) => { cleaned.push(taskID) } }).drain()
  const messages = await inbox(setup.store, setup)
  assert.equal(messages.length, 1)
  assert.match(messages[0].body, /merged into .+ at [a-f0-9]+/)
  assert.doesNotMatch(messages[0].body, /Goal check/)
  assert.deepEqual(cleaned, [setup.task.id])
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).cleanup?.status, "done")
})

test("a goal the user replaces between the assessment and the notice is named as the one assessed", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await goalBeforeMerge(setup)
  // The user sets a new goal while the notice is being frozen.
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    return folder !== "goal-notes" ? records : { ...records, async read(name) { await setUserGoal(setup.workspace, "A new direction"); return records.read(name) } }
  } }
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await createIntegrationWorker(store, { settled }).drain()
  const messages = await inbox(setup.store, setup)
  assert.equal(messages.length, 1)
  assert.match(messages[0].body, /Goal check after this merge \(goal G1 r\d+ at [a-f0-9]{12}\): 1 criterion went stale\. C1 /)
  assert.equal((await loadGoal(setup.workspace)).goal.id, "G2")
})

test("assessing a large goal for the merge note stays quick", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await setUserGoal(setup.workspace, "A large goal")
  await mkdir(path.join(setup.workspace, "big"), { recursive: true })
  await Promise.all(Array.from({ length: 600 }, (_, index) => writeFile(path.join(setup.workspace, "big", `f${index}.js`), `export const v${index} = ${"x".repeat(2000)}\n`)))
  for (const criterion of Array.from({ length: 12 }, (_, index) => index)) {
    await applyCriterionChange(setup.workspace, { action: "add", payload: { text: `Criterion ${criterion}` }, reason: "Plan", by: "nurel" })
    for (const run of Array.from({ length: 20 }, (_, index) => index))
      await recordEvidence(setup.workspace, { criterion: `C${criterion + 1}`, kind: "check", outcome: "pass", command: `npm run check-${run}`, summary: "ok", files: Array.from({ length: 50 }, (_, file) => `big/f${(criterion * 50 + file) % 600}.js`), source: "attested", by: "nurel" })
  }
  // Each criterion's sources are checked on their own: timed against assessing a quarter of the
  // criteria of the same goal, the whole takes about 4 times as long, and work that grows with the
  // whole goal for each criterion 16 times.
  const goal = await loadGoal(setup.workspace)
  const assessed = async (criteria) => {
    const started = performance.now()
    await assessGoal(setup.workspace, { ...goal, criteria })
    return performance.now() - started
  }
  // Warm both paths and compare interleaved medians so one scheduling delay cannot dominate.
  const subset = goal.criteria.slice(0, goal.criteria.length / 4)
  await assessed(goal.criteria)
  await assessed(subset)
  const all = []
  const few = []
  for (let sample = 0; sample < 3; sample++) {
    all.push(await assessed(goal.criteria))
    few.push(await assessed(subset))
  }
  const warm = all.toSorted((a, b) => a - b)[1]
  const quarter = few.toSorted((a, b) => a - b)[1]
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const merge = performance.now()
  await createIntegrationWorker(setup.store, { settled }).drain()
  const drained = performance.now() - merge
  t.diagnostic(`large goal: 12 criteria x 20 sources x 50 files; assessment ${warm.toFixed(0)} ms, of 3 criteria ${quarter.toFixed(0)} ms, whole merge drain ${drained.toFixed(0)} ms`)
  assert.ok(warm < 10 * quarter, `assessing 12 criteria took ${warm.toFixed(0)} ms, 3 of them ${quarter.toFixed(0)} ms`)
  assert.equal((await inbox(setup.store, setup)).length, 1)
})
