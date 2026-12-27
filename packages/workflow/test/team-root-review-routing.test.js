import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { getReviewRunner } from "../src/team-review-runner.js"
import { buildConfig } from "../src/config.js"
import { readTeamLog } from "../src/team-log.js"
import { readInbox, sendMail } from "../src/team-mail.js"
import { reviewTask } from "./fixtures/review-task.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { mailStatus } from "../src/team-mail.js"
import { saveRegistry } from "../src/registry.js"
import { attachSession } from "../src/team-attach.js"
import { commandResult } from "./fixtures/command-result.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { reviewRoundsUsed } from "../src/team-review-refunds.js"
import { reviewCheckTask } from "./fixtures/review-check-task.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { saveStartCost, startCostFile } from "../src/start-cost.js"
import { pauseTeam, readTeamPause, resumeTeam } from "../src/team-pause.js"
import { removeLast } from "./fixtures/remove-last.js"

// A coder that submitted with workflow_task_done, under a root whose coordinator is
// idle (or busy), with the team's registry on disk as the launcher writes it.
async function submitted(t, coordinator, { reviewer = true, brokenReviewer = false } = {}) {
  const setup = await reviewTask(t, { request: false })
  if (!reviewer) setup.registry.specialists["code-review"].enabled = false
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-root-routing-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  const prompts = []
  const client = { session: { status: async () => ({ data: { [setup.coordinator.sessionID]: { type: coordinator } } }),
    promptAsync: async (input) => { prompts.push(input); return { data: true } } } }
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // Simulate a registry updated after launch with an unresolvable reviewer model so review admission fails cleanly.
  const onDisk = brokenReviewer ? { ...setup.registry, specialists: { ...setup.registry.specialists, "code-review": { ...setup.registry.specialists["code-review"], model: "missing/model" } } } : setup.registry
  await writeFile(filename, JSON.stringify(onDisk))
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  return { ...setup, hooks, prompts, options, client, idle: async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) } }
}

test("a review that cannot start notifies and wakes its coordinator once, without repeating admission after root reload", { timeout: 120000 }, async (t) => {
  const setup = await submitted(t, "idle", { brokenReviewer: true })
  const before = await setup.store.task(setup.task.id)
  await setup.idle()
  await setup.idle()
  assert.equal(setup.prompts.length, 1)
  await setup.hooks.dispose()
  await attachSession(setup.store, setup.coordinator.sessionID)
  const reloaded = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, setup.options)
  t.after(() => reloaded.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  await reloaded.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  assert.equal(setup.prompts.length, 1)
  const actor = await setup.store.actor(setup.coordinator)
  const inbox = await readInbox(setup.store, actor)
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].urgent, true)
  assert.match(inbox.messages[0].body, /review.*could not start.*Unknown model alias.*workflow_task_review/)
  const attempts = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && /root could not start one/.test(entry.detail))
  assert.equal(attempts.length, 1)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
})

test("under auto-merge the root starts the review a coder skipped, once, with the first enabled reviewer", { timeout: 120000 }, async (t) => {
  const setup = await submitted(t, "idle")
  try {
    await setup.idle()
    const task = await setup.store.task(setup.task.id)
    assert.ok(task.reviewID, "the submitted candidate is under review")
    const review = await setup.store.records("reviews").read(`${task.reviewID}.json`)
    assert.equal(review.reviewer.agent, "code-review")
    assert.deepEqual(review.candidate, setup.task.candidate)
    await setup.idle()
    assert.equal((await setup.store.records("reviews").list()).length, 1, "a later sweep never requests another review")
    const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note")
    assert.deepEqual(notes.map((entry) => [entry.from, entry.task]), [["root", setup.task.id]])
    assert.match(notes[0].detail, new RegExp(`started review ${task.reviewID} by code-review`))
  } finally {
    // Stop new sweeps, then join the detached review before fixture cleanup.
    await setup.hooks.dispose?.()
    const reviewID = (await setup.store.task(setup.task.id).catch(() => undefined))?.reviewID
    if (reviewID) await getReviewRunner(setup.workspace)?.wait(reviewID).catch(() => {})
  }
})

test("the root leaves a skipped review to a coordinator that is still working", { timeout: 120000 }, async (t) => {
  const setup = await submitted(t, "busy")
  await setup.idle()
  assert.equal((await setup.store.task(setup.task.id)).reviewID, null)
  assert.equal((await setup.store.records("reviews").list()).length, 0)
})

test("a rebased candidate keeps the reviewer who approved it, even when another reviewer comes first", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { runCheck: async () => commandResult() })
  await setup.advance()
  const operation = await setup.run((await setup.prepare()).id)
  assert.deepEqual([operation.phase, (await setup.store.task(setup.task.id)).state], ["done", "waiting-review"])
  const prior = await setup.store.records("reviews").read(`${operation.core.priorReviewID}.json`)
  setup.registry.specialists = { "project-check": { ...setup.registry.specialists["code-review"], description: "Different independent reviewer" }, ...setup.registry.specialists }
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-root-routing-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } }) } } }, options)
  // Fixture cleanup hooks were registered first. Stop the root's periodic writer
  // before those hooks remove its store, including when an assertion throws.
  try {
    await attachSession(setup.store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    const review = await setup.store.records("reviews").read(`${(await setup.store.task(setup.task.id)).reviewID}.json`)
    assert.equal(review.reviewer.agent, prior.reviewer.agent)
  } finally {
    // Routing starts the review job detached: join it, so it stops writing before the
    // fixture removes the store.
    const reviewID = (await setup.store.task(setup.task.id).catch(() => undefined))?.reviewID
    if (reviewID) await getReviewRunner(setup.workspace)?.wait(reviewID).catch(() => {})
    await hooks.dispose?.()
  }
})

// The team fixture's registry with the given team.merge, which its task freezes.
function mergeRegistry(merge) {
  const registry = teamRegistry()
  registry.team = { ...registry.team, merge }
  return registry
}

for (const merge of ["auto", "manual"]) test(`urgent team mail wakes an idle ${merge}-merge coordinator once per message, never a busy one, and starts no review or merge`, { timeout: 120000 }, async (t) => {
  const setup = await team(t, mergeRegistry(merge))
  let coordinator = "busy"
  const prompts = []
  const client = { session: {
    status: async () => ({ data: { [setup.coordinator.sessionID]: { type: coordinator } } }),
    promptAsync: async (args) => { prompts.push(args); return { data: true } },
  } }
  const options = buildConfig(teamRegistry(), "/tmp/unused-root-wake-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Progress note", intent: "update" })
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked: test/ is outside my paths", intent: "finding", urgent: true })
  await idle()
  assert.equal(prompts.length, 0, "a working coordinator is never interrupted")
  coordinator = "idle"
  await idle()
  assert.equal(prompts.length, 1)
  assert.deepEqual([prompts[0].path.id, prompts[0].body.agent], [setup.coordinator.sessionID, "nurel"])
  assert.match(prompts[0].body.parts[0].text, /^\[Team\] Urgent mail from glm-coder\. Read it with workflow_inbox/)
  await idle()
  assert.equal(prompts.length, 1, "the same unread message never wakes it again")
  assert.equal((await readInbox(setup.store, setup.coordinator)).messages.length, 2, "waking reads nothing on the coordinator's behalf")
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.type === "note" && /Woke the idle coordinator for urgent mail from glm-coder/.test(entry.detail)))
  assert.deepEqual([await setup.store.records("reviews").list(), await setup.store.records("integration-queue").list()], [[], []], "a wake starts no review or merge")
  assert.equal((await setup.store.task(setup.task.id)).state, "running")
})

test("under manual merge routine team mail does not wake the idle coordinator", { timeout: 120000 }, async (t) => {
  const setup = await team(t, mergeRegistry("manual"))
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Progress note", intent: "update" })
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Which port should the server use?", intent: "question" })
  const prompts = []
  const root = await wakingRoot(t, setup, async (args) => { prompts.push(args); return { data: true } })
  await root.idle()
  await root.idle()
  assert.equal(prompts.length, 0)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 2, "the mail waits in the inbox")
})

test("under manual merge a ready task alone wakes no one and queues no merge", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { merge: "manual", runCheck: async () => commandResult() })
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  const head = await setup.git(["rev-parse", "HEAD"])
  const prompts = []
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } })
  setup.client.session.promptAsync = async (input) => { prompts.push(input); return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-manual-ready-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  // Stop the root before the fixture's cleanup removes its store, including when an assertion throws.
  try {
    const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
    await idle()
    await idle()
    assert.equal(prompts.length, 0, "nothing wakes main for a ready task under manual merge")
    assert.equal(await setup.store.records("integration-queue").read(`${setup.task.id}.json`), undefined, "nothing queued its merge")
    assert.equal((await setup.store.task(setup.task.id)).state, "ready")
    assert.equal(await setup.git(["rev-parse", "HEAD"]), head)
    assert.equal((await setup.store.records("reviews").list()).length, 1, "no other review started")
  } finally {
    await hooks.dispose?.()
  }
})

test("under manual merge a paused team wakes no coordinator for urgent mail; once it resumes, one wake delivers it", { timeout: 120000 }, async (t) => {
  const setup = await team(t, mergeRegistry("manual"))
  await pauseTeam(setup.store, { reason: "GPU maintenance" })
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked: the checkout setup failed (exit 7)", intent: "request", urgent: true })
  const prompts = []
  const root = await wakingRoot(t, setup, async (args) => { prompts.push(args); return { data: true } })
  await root.idle()
  await root.idle()
  assert.equal((await readTeamPause(setup.store)).state, "paused")
  assert.equal(prompts.length, 0, "no wake while the team is paused")
  await resumeTeam(setup.store)
  await root.idle()
  await root.idle()
  assert.equal(await readTeamPause(setup.store), undefined, "the resume was carried out")
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].body.parts[0].text, /^\[Team\] Urgent mail from .*glm-coder.*\. Read it with workflow_inbox/)
})

test("under manual merge old urgent mail wakes neither an unattached coordinator nor one whose tasks have ended", { timeout: 120000 }, async (t) => {
  const setup = await team(t, mergeRegistry("manual"))
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked: the checkout setup failed (exit 7)", intent: "request", urgent: true })
  const prompts = []
  let passes = 0
  const options = buildConfig(teamRegistry(), "/tmp/unused-root-wake-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, onReconcile: () => passes++, client: { session: { status: async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } }),
    promptAsync: async (args) => { prompts.push(args); return { data: true } } } } }, options)
  t.after(() => hooks.dispose?.())
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await idle()
  assert.ok(passes > 0, "the root passed over the running task")
  assert.equal(prompts.length, 0, "an unattached coordinator's mail waits until its session is opened")
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "cancelled", phase: "ended" })
  await attachSession(setup.store, setup.coordinator.sessionID)
  await idle()
  await idle()
  assert.equal(prompts.length, 0, "an ended task does not revive its coordinator for old mail")
  assert.equal((await setup.store.records("root-wakes").list()).length, 0)
})

test("under manual merge mail a wake already answered costs later passes no status lookup", { timeout: 120000 }, async (t) => {
  const setup = await team(t, mergeRegistry("manual"))
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked: the checkout setup failed (exit 7)", intent: "request", urgent: true })
  const counts = { lookups: 0, passes: 0, prompts: 0 }
  const options = buildConfig(teamRegistry(), "/tmp/unused-root-wake-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, onReconcile: () => counts.passes++, client: { session: {
    status: async () => { counts.lookups++; return { data: { [setup.coordinator.sessionID]: { type: "idle" } } } },
    promptAsync: async () => { counts.prompts++; return { data: true } } } } }, options)
  t.after(() => hooks.dispose?.())
  // Status lookups per pass of the root over one idle event.
  const perPass = async () => {
    const before = { ...counts }
    await attachSession(setup.store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    assert.ok(counts.passes > before.passes, "the idle event started a pass")
    return (counts.lookups - before.lookups) / (counts.passes - before.passes)
  }
  await perPass()
  assert.equal(counts.prompts, 1)
  await expireWakeMinute(setup.store)
  const answered = await perPass()
  await readInbox(setup.store, setup.coordinator)
  const read = await perPass()
  assert.equal(counts.prompts, 1)
  assert.equal(answered, read, "an answered, still unread message adds no status lookup to a pass")
})

test("a moved approved task retains its content-review allowance for the fresh candidate", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, runCheck: async () => commandResult() })
  const before = await setup.store.task(setup.task.id)
  assert.equal(before.counters.reviewRounds, 1, "the native approval remains in the attempt history")
  assert.equal(reviewRoundsUsed(before), 0, "an approval is not a completed content rejection")
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await createIntegrationWorker(setup.store, { rebases: setup.publisher, settled: (identity, id) => setup.broker.verifySettled(identity, id) }).drain()
  const after = await setup.store.task(setup.task.id)
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "rebased")
  assert.equal(after.state, "waiting-review", "the changed candidate still needs a fresh native review")
  assert.equal(reviewRoundsUsed(after), 0)
  assert.deepEqual(after.counters, before.counters)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal((await setup.store.records("reviews").list()).length, 1, "a manual worker invents no native review")
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0, "remaining review allowance is not a failure")
})

test("an unconfirmed integration sends one durable urgent finding and wakes its auto coordinator once across reloads", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, runCheck: async () => commandResult() })
  await setup.advance()
  // An earlier worker observed a moved target but left no settled Git outcome.
  // Unlike one approved review, this retained uncertainty is a genuine hold.
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "integrating", phase: "integrating" })
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...request, status: "unknown", outcome: "moved", owner: null })
  const before = await setup.store.task(setup.task.id)
  const head = await setup.git(["rev-parse", "HEAD"])
  let status = "idle"
  const prompts = []
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: status } } })
  setup.client.session.promptAsync = async (input) => { prompts.push(input); return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-blocked-integration-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const root = async () => {
    await attachSession(setup.store, setup.coordinator.sessionID)
    const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
    t.after(() => hooks.dispose?.())
    return { hooks, idle: async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) } }
  }
  const first = await root()
  await first.idle()
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "unknown")
  assert.equal(prompts.length, 1, "the observation of the held integration also delivers its wake")
  const coordinator = await setup.store.actor(setup.coordinator)
  assert.equal((await mailStatus(setup.store, coordinator)).unread, 1, "the blocking finding is durable and has not been consumed by the wake")
  status = "busy"
  await first.idle()
  assert.equal(prompts.length, 1, "a working coordinator is not interrupted")
  assert.equal(prompts[0].path.id, setup.coordinator.sessionID)
  await first.hooks.dispose()
  status = "idle"
  await expireWakeMinute(setup.store)
  const reloaded = await root()
  await reloaded.idle()
  await reloaded.idle()
  assert.equal(prompts.length, 1, "even past the wake cooldown, the same unread blocked notice is not repeated")
  const inbox = await readInbox(setup.store, coordinator)
  assert.equal(inbox.messages.length, 1, "root reload and repeated sweeps publish only one message")
  assert.equal(inbox.messages[0].urgent, true)
  assert.equal(inbox.messages[0].intent, "finding")
  assert.match(inbox.messages[0].body, /Automatic team notice: integration.*unconfirmed.*held for inspection/)
  assert.match(inbox.messages[0].body, new RegExp(`NurelCode has not merged it\\. workflow_task_status ${setup.task.id} shows the step that stopped`))
  assert.match(inbox.messages[0].body, /cancel the task with workflow_task_cancel and start a new task for it with workflow_task_start/)
  assert.equal((await setup.store.records("reviews").list()).length, 1)
  assert.deepEqual(await setup.store.task(setup.task.id), before, "notice delivery does not release or renew the held task")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), head)
})

for (const availability of ["busy", "malformed", "unanswered"]) test(`the root rechecks coordinator availability after integration: ${availability}`, { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { reviewRounds: 1, runCheck: async () => commandResult() })
  let afterDrain = false
  let allowIdle = false
  let rootObservations = 0
  const prompts = []
  setup.client.session.status = async (args) => {
    // The original coder's settlement remains idle. Coordinator availability
    // changes only after the real merge was published, before its notice wakes main.
    if (args.query.directory !== setup.workspace) return { data: {} }
    rootObservations++
    afterDrain ||= (await setup.store.records("integration-queue").read(`${setup.task.id}.json`))?.status === "merged"
    if (!afterDrain || allowIdle) return { data: { [setup.coordinator.sessionID]: { type: "idle" } } }
    if (availability === "busy") return { data: { [setup.coordinator.sessionID]: { type: "busy" } } }
    if (availability === "malformed") return { data: [] }
    return new Promise(() => {})
  }
  setup.client.session.promptAsync = async (args) => { prompts.push(args); return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-fresh-coordinator-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  // The native host normally keeps its server/UI alive. Its observation timeout
  // intentionally does not keep an otherwise finished process open by itself.
  const host = availability === "unanswered" ? setInterval(() => {}, 1000) : undefined
  t.after(async () => { await hooks.dispose?.(); clearInterval(host) })
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await idle()
  assert.equal(afterDrain, true, "availability changed after actual integration publication")
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "merged")
  assert.equal(await setup.git(["rev-parse", "HEAD"]), setup.task.candidate.commit)
  const coordinator = await setup.store.actor(setup.coordinator)
  assert.equal((await mailStatus(setup.store, coordinator)).unread, 1, "the urgent finding remains durable")
  assert.equal(prompts.length, 0, "a pre-drain idle snapshot cannot authorize a wake after availability changes")
  assert.ok(rootObservations >= 2, "availability is freshly observed after integration")
  assert.equal((await setup.store.records("root-wakes").list()).length, 0, "an unattempted wake does not spend the delivery allowance")
  allowIdle = true
  await idle()
  await idle()
  assert.equal(prompts.length, 1, "a later fresh idle observation permits exactly one wake")
  assert.equal((await mailStatus(setup.store, coordinator)).unread, 1, "a wake neither reads nor duplicates the notice")
})

// A root over the team fixture whose coordinator is idle; promptAsync is the SDK call.
async function wakingRoot(t, setup, promptAsync) {
  const options = buildConfig(teamRegistry(), "/tmp/unused-root-wake-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } }), promptAsync } } }, options)
  t.after(() => hooks.dispose?.())
  return { hooks, idle: async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) } }
}

// Advance only the fixture's cooldown evidence; task deadlines and the host clock stay real.
async function expireWakeMinute(store) {
  const records = store.records("root-wakes")
  await Promise.all((await records.list()).map(async (name) => records.write(name, { ...await records.read(name), at: 0 })))
}

["task-snapshot", "registry"].forEach((fault) => test(`advisory ${fault} failure does not strand an urgent wake`, async (t) => {
  const owned = {}
  // Restore the real faulted file and join the root before the fixture removes its store.
  t.after(async () => {
    if (owned.original !== undefined) await writeFile(owned.target, owned.original)
    await owned.hooks?.dispose?.()
  })
  const setup = await team(t)
  const filename = path.join(setup.workspace, "registry.json")
  await saveRegistry(filename, teamRegistry())
  owned.target = fault === "registry" ? filename : path.join(setup.store.directory, "snapshots", `${setup.task.id}.json`)
  owned.original = await readFile(owned.target, "utf8")
  const mail = await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked by task paths", intent: "finding", urgent: true })
  const state = { observations: 0, injected: false, prompts: [] }
  const options = buildConfig(teamRegistry(), filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  owned.hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {
    async status() {
      // All required task reads precede this fresh availability check. The later
      // capacity read must remain advisory after the wake reservation succeeds.
      if (++state.observations === 2) {
        await writeFile(owned.target, "{invalid private fixture JSON")
        state.injected = true
      }
      return { data: { [setup.coordinator.sessionID]: { type: "idle" } } }
    },
    async promptAsync(input) { state.prompts.push(input); return { data: true } },
  } } }, options)
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return owned.hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await idle()
  assert.equal(state.injected, true)
  const names = await setup.store.records("root-wakes").list()
  assert.equal(names.length, 1, "required authority reads succeeded and the wake was reserved")
  const first = await setup.store.records("root-wakes").read(names[0])
  const delivered = state.prompts.length
  await writeFile(owned.target, owned.original)
  await setup.store.records("root-wakes").write(names[0], { ...first, at: Date.now() - 120000 })
  await idle()
  const latest = await setup.store.records("root-wakes").read(names[0])
  assert.equal(delivered, 1, "unavailable advisory capacity does not prevent urgent delivery")
  assert.equal(state.prompts.length, 1, "file recovery and elapsed cooldown do not duplicate the wake")
  assert.equal(latest.messages[mail.id].status, "sent")
  assert.equal(latest.messages[mail.id].tries, 1)
  assert.equal(latest.messages[mail.id].attempt, first.messages[mail.id].attempt)
  assert.match(state.prompts[0].body.parts[0].text, /^\[Team\] Urgent mail/)
  assert.doesNotMatch(state.prompts[0].body.parts[0].text, /Team now:/)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1, "the wake does not consume the finding")
}))

test("a refused coordinator wake is not logged as woken and is tried again after a minute", { timeout: 120000 }, async (t) => {
  const setup = await team(t)
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked by task paths", intent: "finding", urgent: true })
  let attempts = 0
  const root = await wakingRoot(t, setup, async () => ++attempts === 1 ? { error: { name: "Busy", message: "Temporary admission failure" }, response: { status: 400 } } : { data: true })
  await root.idle()
  await expireWakeMinute(setup.store)
  await root.idle()
  assert.equal(attempts, 2)
  const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note").map((entry) => entry.detail)
  assert.equal(notes.filter((detail) => /^Woke the idle coordinator/.test(detail)).length, 1)
  assert.equal(notes.filter((detail) => /was refused .* tried again/.test(detail)).length, 1)
})

test("a coordinator wake whose outcome is unknown is never repeated", { timeout: 120000 }, async (t) => {
  const setup = await team(t)
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked by task paths", intent: "finding", urgent: true })
  let attempts = 0
  const root = await wakingRoot(t, setup, async () => { attempts++; throw new Error("socket hang up") })
  await root.idle()
  await expireWakeMinute(setup.store)
  await root.idle()
  assert.equal(attempts, 1, "the prompt may have arrived, so it is not sent again")
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.type === "note" && /may not have arrived .* will not be repeated/.test(entry.detail)))
})

test("a reassembled root neither wakes again for the same message nor resets the minute", { timeout: 120000 }, async (t) => {
  const setup = await team(t)
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked by task paths", intent: "finding", urgent: true })
  const prompts = []
  const first = await wakingRoot(t, setup, async (args) => { prompts.push(args); return { data: true } })
  await first.idle()
  await first.hooks.dispose()
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Still blocked", intent: "finding", urgent: true })
  const second = await wakingRoot(t, setup, async (args) => { prompts.push(args); return { data: true } })
  await second.idle()
  assert.equal(prompts.length, 1, "the first message was answered, and the second waits out the minute")
})

test("urgent mail behind fifty routine updates still wakes the idle coordinator", { timeout: 120000 }, async (t) => {
  const setup = await team(t)
  for (let index = 0; index < 50; index++) await sendMail(setup.store, setup.coder, { to: "coordinator", body: `Progress ${index}`, intent: "update" })
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Blocked by task paths", intent: "finding", urgent: true })
  let prompts = 0
  const root = await wakingRoot(t, setup, async () => { prompts++; return { data: true } })
  await root.idle()
  assert.equal(prompts, 1)
})

test("a refused wake for an unscanned backlog is tried again after the minute", { timeout: 300000 }, async (t) => {
  const setup = await team(t)
  for (let index = 0; index < 1000; index++) await sendMail(setup.store, setup.coder, { to: "coordinator", body: `Routine ${index}`, intent: "update" })
  await sendMail(setup.store, setup.coder, { to: "coordinator", body: "Urgent beyond the first scan", intent: "finding", urgent: true })
  let attempts = 0
  const root = await wakingRoot(t, setup, async () => ++attempts === 1 ? { error: { name: "Busy", message: "retry" }, response: { status: 400 } } : { data: true })
  await root.idle()
  await expireWakeMinute(setup.store)
  await root.idle()
  assert.equal(attempts, 2)
})

test("a merge-gate run past its limit gives the attached coordinator exactly one notice and one wake", { timeout: 120000 }, async (t) => {
  const setup = await reviewCheckTask(t)
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-root-gate-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  const registry = teamRegistry()
  await writeFile(filename, JSON.stringify(registry))
  // The launch measured slow program starts on this machine.
  await saveStartCost(startCostFile(filename), { version: 1, at: Date.now() - 3600000, slowMs: 150, targets: [
    { name: "NurelCode's git", file: "/usr/bin/git", args: ["--version"], ms: 11, runs: 3 },
    { name: "Node.js", file: process.execPath, args: ["--version"], ms: 420, runs: 3 }] })
  // A real gate run whose command does not return until released...
  await setup.store.transition(setup.task.id, { revision: setup.task.revision, state: "testing", phase: "testing" })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const running = createReviewChecks({ store: setup.store, run: async () => { entered.resolve(); await release.promise; return commandResult() } }).execute(setup.review.id, "test")
  void running.catch(() => {})
  await entered.promise
  // ...started 40 minutes ago, with no passing gate run here to compare (told after 30 min).
  const [claim] = (await setup.store.records("test-gates").read("active.json")).claims
  const record = await setup.folder.read("test.json")
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [{ ...claim, requestedAt: claim.requestedAt - 2400000 }] })
  await setup.folder.write("test.json", { ...record, startedAt: record.startedAt - 2400000 })
  const prompts = []
  const client = { session: { status: async () => ({ data: { [setup.task.coordinator.sessionID]: { type: "idle" } } }),
    promptAsync: async (input) => { prompts.push(input); return { data: true } } } }
  const options = buildConfig(registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.task.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  try {
    const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.task.coordinator.sessionID } } })
    await idle()
    await idle()
    const inbox = (await readInbox(setup.store, await setup.store.actor(setup.task.coordinator))).messages
    assert.equal(inbox.length, 1, "one notice")
    assert.equal(inbox[0].urgent, true)
    assert.match(inbox[0].body, new RegExp(`the pre-merge test gate is slow\\. The gate test of ${setup.task.agent}'s task ${setup.task.id} \\("Review"\\) has run for 40 min`))
    assert.match(inbox[0].body, /no passing gate run is recorded here yet to compare with, so main is told after 30 min/)
    assert.match(inbox[0].body, /Slow program starts: at launch \(\d\d:\d\d\) NurelCode's git 11 ms, Node\.js 420 ms \(slow: over 150 ms\)/)
    assert.match(inbox[0].body, /workflow_task_cancel/)
    assert.deepEqual(await setup.store.records("gate-watch").list(), [`${claim.id}.json`, "latest.json"])
    assert.equal(prompts.length, 1, "one wake for it")
    assert.match(prompts[0].body.parts[0].text, /^\[Team\] An urgent NurelCode notice\./)
    const notes = (await readTeamLog(setup.store.directory)).filter((entry) => entry.type === "note" && /Merge gate slow/.test(entry.detail))
    assert.equal(notes.length, 1)
  } finally {
    await hooks.dispose?.()
    release.resolve()
    await running.catch(() => {})
  }
})
