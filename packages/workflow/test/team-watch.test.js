import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { createTaskWorktree, runGit } from "../src/team-worktree.js"
import { freezeTask, NO_TIME_LIMIT_MS } from "../src/team-config.js"
import { anomaliesOf, inactiveFor, milestoneTimeline, noteActivity, noteCall, noteLongOutage, noteRefusal, noteResult, readMilestones, recordMilestone, takeWatchNotes, turnStall, watchCoder, WATCH } from "../src/team-watch.js"
import { OUTAGE } from "../src/model-outage.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

// A running coder task in a fresh team store; frozen is its snapshot (the shared fixture's by default).
async function fixture(t, frozen = snapshot()) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-watch-")))
  removeLast(t, workspace)
  await runGit(workspace, ["init", "-q"])
  await runGit(workspace, ["config", "user.name", "Fixture"])
  await runGit(workspace, ["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "src"), { recursive: true })
  await writeFile(path.join(workspace, "src/index.js"), "base\n")
  await runGit(workspace, ["add", "."])
  await runGit(workspace, ["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const oid = async (value) => (await runGit(workspace, ["rev-parse", value])).toString().trim()
  const created = await store.createTask({ coordinator, snapshot: frozen, title: "Model the ship", prompt: "Build the ship", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, created)
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_coder" })
  const running = await store.transition(created.id, { revision: bound.revision, state: "running", phase: "executing" })
  // The coder's model requests so far, as dispatch counts them.
  const spend = async (count) => {
    const current = await store.task(created.id)
    return store.transition(created.id, { revision: current.revision, state: current.state, counters: { modelRequests: current.counters.modelRequests + count } })
  }
  return { store, task: running, spend, coordinator }
}

test("a coder has no time limit unless the user sets one, and an old task's default deadline is lifted", async (t) => {
  const registry = teamRegistry()
  const { task } = await fixture(t, freezeTask(registry, "glm-coder"))
  assert.equal(task.deadlineAt - task.startedAt, NO_TIME_LIMIT_MS, "time alone never stops a default coder")
  // A task frozen before this change kept the old 30-minute default without the user setting it.
  const old = snapshot()
  delete old.bounds.timeLimited
  const earlier = await fixture(t, old)
  assert.equal(earlier.task.deadlineAt - earlier.task.startedAt, NO_TIME_LIMIT_MS, "a new start of an old snapshot gets no default deadline")
  const file = path.join(earlier.store.directory, "tasks", `${earlier.task.id}.json`)
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), deadlineAt: earlier.task.startedAt + 1800000 }))
  const lifted = await earlier.store.liftDeadline(earlier.task.id, { revision: earlier.task.revision })
  assert.equal(lifted.deadlineAt - lifted.startedAt, NO_TIME_LIMIT_MS)
  // A limit the user set stays (the shared fixture's coder has one).
  const limited = await fixture(t)
  assert.equal(limited.task.deadlineAt - limited.task.startedAt, 1800000)
  await assert.rejects(limited.store.liftDeadline(limited.task.id, { revision: limited.task.revision }), /Only a coder's default deadline is lifted/)
})

test("a healthy long task produces no notes, however long it runs", async (t) => {
  const { store, task, spend, coordinator } = await fixture(t)
  for (const step of Array.from({ length: 30 }, (_, index) => index)) {
    const current = await spend(5)
    noteCall(task.id, { signature: `read ${step}`, label: `read src/${step}.js` }, current.counters.modelRequests)
    noteResult(task.id, { key: `edit ${step}`, label: `edit src/${step}.js`, wrote: true }, current.counters.modelRequests)
    if (step % 4 === 3) await recordMilestone(store, current, { commit: step.toString(16).padStart(40, "0"), message: `feat: part ${step}\n\nNext: part ${step + 1}`, files: ["src/a.js"] })
    assert.deepEqual(await watchCoder(store, task.id), [], `step ${step}`)
  }
  assert.equal((await store.task(task.id)).counters.modelRequests, 150)
  assert.equal(await takeWatchNotes(store, coordinator.sessionID), undefined)
})

test("each anomaly is noted to main once, with its evidence and what main can do, then cools down", async (t) => {
  const { store, task, spend, coordinator } = await fixture(t)
  // No progress: one call over and over while requests are spent.
  for (const _ of Array(WATCH.idleRequests + 1)) noteCall(task.id, { signature: "bash ls", label: "bash ls" }, (await spend(1)).counters.modelRequests)
  const [idle] = await watchCoder(store, task.id)
  assert.match(idle, /^\[Team watch\] backend task task-\w+ \(Model the ship\): no progress\. 15 model requests without a commit, a file change or a new tool call; last calls: bash ls; bash ls; bash ls; bash ls; bash ls; last milestone: none yet\. Suggested: look at its milestones with workflow_task_status; send it a narrower next step with workflow_message .* or stop it with workflow_task_stop, which saves its work and can be resumed\.$/)
  await spend(5)
  assert.deepEqual(await watchCoder(store, task.id), [], "the same stretch is noted once")
  assert.equal(await takeWatchNotes(store, coordinator.sessionID), idle, "main takes it with its next tool result or team wake")
  assert.equal(await takeWatchNotes(store, coordinator.sessionID), undefined, "and only once")
  // Looping: one failing command, edits in between notwithstanding.
  const requests = (await store.task(task.id)).counters.modelRequests
  for (const attempt of [1, 2, 3]) {
    noteResult(task.id, { key: "bash npm test", label: "bash npm test", failed: true }, requests)
    noteResult(task.id, { key: `edit ${attempt}`, label: "edit src/a.js", wrote: true }, requests)
  }
  const looping = await watchCoder(store, task.id)
  assert.equal(looping.length, 1)
  assert.match(looping[0], /: looping\. bash npm test failed 3 times since its last milestone; .* Suggested: tell it what it keeps missing/)
  noteResult(task.id, { key: "bash npm test", label: "bash npm test", failed: true }, requests)
  assert.deepEqual(await watchCoder(store, task.id), [])
  // Writing outside its paths.
  for (const file of ["a", "b", "c"]) noteRefusal(task.id, `Task path is outside its permission scope: lib/${file}.js`)
  const [scope] = await watchCoder(store, task.id)
  assert.match(scope, /: writing outside its paths\. 3 writes refused outside its paths \(Task path is outside its permission scope: lib\/c\.js\);/)
  // Burning: half its model requests since its last milestone, while it seems busy.
  await recordMilestone(store, await store.task(task.id), { commit: "c".repeat(40), message: "feat: hull\n\nNext: deck; criteria: hull renders", files: ["src/hull.js"] })
  for (const step of Array.from({ length: 32 }, (_, index) => index)) noteCall(task.id, { signature: `grep ${step}`, label: `grep ${step}` }, (await spend(1)).counters.modelRequests)
  const [burning] = await watchCoder(store, task.id)
  assert.match(burning, /: burning budget without a milestone\. 32 of its 64 model requests since its last milestone; .* last milestone: "feat: hull · Next: deck; criteria: hull renders" \(cccccccccccc\)\. Suggested: check its milestones/)
  // A new stretch of the same kind within the cooldown is not noted; after it, it is.
  for (const _ of Array(WATCH.idleRequests + 1)) noteCall(task.id, { signature: "bash ls", label: "bash ls" }, (await spend(1)).counters.modelRequests)
  assert.deepEqual(await watchCoder(store, task.id), [], "within the cooldown")
  const later = Date.now() + WATCH.cooldownMs + 1000
  t.mock.method(Date, "now", () => later)
  // The burning stretch is the one already noted (no milestone since), so only the new idle stretch is.
  assert.deepEqual((await watchCoder(store, task.id)).map((note) => note.match(/: ([a-z ]+)\./)[1]), ["no progress"])
  assert.match(await takeWatchNotes(store, coordinator.sessionID), /looping[\s\S]*writing outside its paths[\s\S]*burning[\s\S]*no progress/)
})

test("milestones: each commit with its message, newest last, for workflow_task_status", async (t) => {
  const { store, task, spend } = await fixture(t)
  await recordMilestone(store, await spend(12), { commit: "a".repeat(40), message: "feat: hull mesh\n\nNext: materials\nCriteria: silhouette from four views", files: ["src/hull.js", "src/hull.test.js"] })
  await recordMilestone(store, await spend(8), { commit: "a".repeat(40), message: "the same commit again", files: [] })
  await recordMilestone(store, await spend(9), { commit: "b".repeat(40), message: "WIP: saved", files: ["src/deck.js"], by: "nurelcode" })
  assert.deepEqual((await readMilestones(store, task.id)).map((entry) => [entry.commit[0], entry.requests, entry.files, entry.by]), [["a", 12, 2, "coder"], ["b", 29, 1, "nurelcode"]])
  const timeline = await milestoneTimeline(store, task)
  assert.equal(timeline.length, 2)
  assert.match(timeline[0], /^\d{4}-\d\d-\d\d \d\d:\d\d UTC · aaaaaaaaaaaa · 2 files · 12 requests used: feat: hull mesh · Next: materials · Criteria: silhouette from four views$/)
  assert.match(timeline[1], /· bbbbbbbbbbbb · 1 file · 29 requests used · saved by NurelCode: WIP: saved$/)
})

test("a turn is quiet only while nothing happens: a request waiting for its lane or a running tool is activity", (t) => {
  const taskID = `task-${"f".repeat(32)}`
  // Quiet is measured on this process's own clock, never the wall clock.
  // A whole millisecond, so that (start + 60000) - start is exactly 60000 in floating point.
  const start = Math.floor(performance.now())
  t.mock.method(performance, "now", () => start)
  noteActivity(taskID, "output")
  assert.equal(inactiveFor(taskID, start + 60000), 60000)
  noteActivity(taskID, "waiting", "request-1")
  assert.equal(inactiveFor(taskID, start + 600000), 0, "waiting for a lane or a team resume is no stall")
  noteActivity(taskID, "sent", "request-1")
  noteActivity(taskID, "tool-start", "call-1")
  assert.equal(inactiveFor(taskID, start + 600000), 0, "a running tool is activity")
  noteActivity(taskID, "tool-end", "call-1")
  assert.equal(inactiveFor(taskID, start + 600000), 600000)
  assert.deepEqual(anomaliesOf({ id: taskID, counters: { modelRequests: 0 } }, { modelRequests: 64 }), [])
})

test("a wall clock set forward is no quiet: a coder that just answered is not stalled however far it jumps", (t) => {
  const taskID = `task-${"d".repeat(32)}`
  noteActivity(taskID, "output")
  const jumped = Date.now() + 3600000
  t.mock.method(Date, "now", () => jumped)
  assert.equal(turnStall(taskID, "ses_none", 10), undefined)
  assert.ok(inactiveFor(taskID) < 60000)
})

test("main hears once per outage of the coders a model keeps failing, with what it can do, and not before the outage is long", async (t) => {
  const { store, coordinator } = await fixture(t)
  const registry = teamRegistry()
  const reference = registry.specialists["glm-coder"].model
  const model = { reference, name: "flashnext", upstream: "@coder" }
  const now = Date.now()
  const waits = [{ model, agent: "glm-coder", taskID: "task-3", title: "Hangar scene", coordinator: coordinator.sessionID, tries: 4, since: now - 7 * 60000 },
    { model, agent: "glm-coder-2", taskID: "task-5", title: "Props", coordinator: coordinator.sessionID, tries: 1, since: now - 60000 }]
  // Not yet: the model has failed for less than OUTAGE.noticeMs.
  assert.equal(await noteLongOutage(store, waits, now - OUTAGE.noticeMs + 30000, { registry, now }), undefined)
  assert.equal(await takeWatchNotes(store, coordinator.sessionID), undefined)
  const since = now - 7 * 60000
  const text = await noteLongOutage(store, waits, since, { registry, now })
  assert.match(text, /^\[Team watch\] flashnext \(.+\) has failed every try since \d\d:\d\d \(7 min\): glm-coder task task-3 \(Hangar scene, 4 failed tries\); glm-coder-2 task task-5 \(Props, 1 failed try\) wait for it/)
  assert.match(text, /move a task to an equivalent coder on another model \(.+\): workflow_task_stop saves its work/)
  // Every later try of the same outage says nothing more.
  assert.equal(await noteLongOutage(store, waits, since, { registry, now: now + 60000 }), undefined)
  assert.equal(await takeWatchNotes(store, coordinator.sessionID), text, "exactly one note")
  assert.equal(await takeWatchNotes(store, coordinator.sessionID), undefined)
  // Another outage of the model, later, is another note.
  assert.match(await noteLongOutage(store, waits, now + 60000, { registry, now: now + 60000 + OUTAGE.noticeMs }), /^\[Team watch\] flashnext/)
  const network = await noteLongOutage(store, waits.map((wait) => ({ ...wait, outage: { kind: "unanswered" } })), since - 10, { registry, now })
  assert.match(network, /No gateway reply.*Delivery is unconfirmed/)
  assert.doesNotMatch(network, /failed every try|move a task/)
  // A wait without a task (main's own, a chat agent's) is the user's to see: no note.
  assert.equal(await noteLongOutage(store, [{ model, agent: "nurel", since, tries: 9 }], since - 1, { registry, now }), undefined)
})
