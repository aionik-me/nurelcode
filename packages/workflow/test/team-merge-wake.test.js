import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { buildConfig } from "../src/config.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { integrate } from "../src/team-integrate.js"
import { mailNotice, mailStatus, readInbox, sendMail } from "../src/team-mail.js"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate } from "../src/team-worktree.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { attachSession } from "../src/team-attach.js"

const settled = async () => {}

async function root(setup, availability = () => "idle") {
  const prompts = []
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: availability() } } })
  setup.client.session.promptAsync = async (input) => { prompts.push(input); return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-merge-wake-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // A terminal UI shows the coordinator: the root starts turns only for attached sessions.
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  return { hooks, prompts, options, idle: async () => { await attachSession(setup.store, setup.coordinator.sessionID); return hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) } }
}

// Reproduce the previous version's successful Git/task/queue publication without
// invoking the new worker's initialization or notification behavior.
async function legacyMerge(setup) {
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const task = await setup.store.transition(setup.task.id, { revision: (await setup.store.task(setup.task.id)).revision, state: "integrating" })
  const result = await integrate(setup.store, { taskID: task.id, target: request.target,
    base: { commit: task.baseCommit, tree: task.baseTree }, candidate: task.candidate })
  assert.equal(result.outcome, "merged")
  await setup.store.transition(task.id, { revision: task.revision, state: "merged", phase: "ended" })
  await setup.store.records("integration-queue").write(`${task.id}.json`, { ...request, status: "merged", outcome: "merged", intentID: result.intentID })
}

// A second candidate gives cutover recovery a real later Git merge to distinguish
// from the exact historical task set frozen before the initialization crash.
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
  return { ...setup, task }
}

test("the first root load silently records historical merges without waking an old coordinator", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await legacyMerge(setup)
  await sendMail(setup.store, await setup.store.actor(setup.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: "Historical unread finding" }, { noticeTask: setup.task.id })
  const running = await root(setup)
  try {
    const cutover = await setup.store.records("merge-notices").read("cutover.json")
    assert.equal(cutover?.status, "complete")
    assert.deepEqual(cutover.tasks, [setup.task.id])
    await running.idle()
    assert.equal(running.prompts.length, 0)
    assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 1, "old urgent mail is retained without reviving its completed session")
    assert.equal((await setup.store.records("merge-notices").read(`${setup.task.id}.json`)).silent, true)
  } finally { await running.hooks.dispose() }
})

test("a merge after root load survives a crash before mail and wakes exactly once on reload", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const running = await root(setup, () => "busy")
  try {
    assert.deepEqual((await setup.store.records("merge-notices").read("cutover.json")).tasks, [])
    await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
    await createIntegrationWorker({ ...setup.store, actor: async () => { throw new Error("Simulated stop before merge mail") } }, { settled }).drain()
    assert.equal((await setup.store.task(setup.task.id)).state, "merged")
    assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0)
    await running.hooks.dispose()
    const reloaded = await root(setup)
    try {
      await reloaded.idle()
      await reloaded.idle()
      assert.equal(reloaded.prompts.length, 1)
      const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
      assert.equal(inbox.messages.length, 1)
      assert.ok(inbox.messages[0].body.includes(setup.task.id))
      assert.equal((await setup.store.records("merge-notices").read("cutover.json")).tasks.length, 0)
    } finally { await reloaded.hooks.dispose() }
  } finally { await running.hooks.dispose() }
})

test("a damaged cutover refuses new merges without replacing its evidence", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const damaged = { version: 99, at: Date.now(), status: "complete", tasks: [] }
  await setup.store.records("merge-notices").write("cutover.json", damaged)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await assert.rejects(createIntegrationWorker(setup.store, { settled }).drain(), /Damaged merge notice cutover/)
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  assert.deepEqual(await setup.store.records("merge-notices").read("cutover.json"), damaged)
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0)
})

test("concurrent first-load workers establish one cutover and never backfill historical mail", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await legacyMerge(setup)
  await Promise.all(Array.from({ length: 8 }, () => createIntegrationWorker(setup.store, { settled }).drain()))
  const cutover = await setup.store.records("merge-notices").read("cutover.json")
  assert.equal(cutover?.status, "complete")
  assert.deepEqual(cutover.tasks, [setup.task.id])
  assert.equal((await setup.store.records("merge-notices").read(`${setup.task.id}.json`)).cutoverAt, cutover.at)
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0)
})

for (const boundary of ["cutover-plan", "silent-marker", "cutover-complete"]) test(`cutover recovers a crash at ${boundary} without suppressing a later merge`, { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await legacyMerge(setup)
  let interrupted = false
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    if (folder !== "merge-notices") return records
    return { ...records, async write(name, value) {
      if (!interrupted && (boundary === "cutover-plan" && name === "cutover.json" && value.status === "preparing"
        || boundary === "silent-marker" && value.silent === true
        || boundary === "cutover-complete" && name === "cutover.json" && value.status === "complete")) {
        interrupted = true
        if (boundary === "cutover-plan") await records.write(name, value)
        throw new Error(`Simulated crash at ${boundary}`)
      }
      return records.write(name, value)
    } }
  } }
  await assert.rejects(createIntegrationWorker(store, { settled }).drain(), /Simulated crash/)
  const cutover = await setup.store.records("merge-notices").read("cutover.json")
  assert.equal(cutover.status, "preparing")
  assert.deepEqual(cutover.tasks, [setup.task.id])
  const later = await laterTask(setup)
  await legacyMerge(later)
  const reloaded = await teamStore(setup.workspace)
  await createIntegrationWorker(reloaded, { settled }).drain()
  await createIntegrationWorker(reloaded, { settled }).drain()
  const inbox = await readInbox(reloaded, await reloaded.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.ok(inbox.messages[0].body.includes(later.task.id))
  assert.equal((await reloaded.records("merge-notices").read(`${setup.task.id}.json`)).silent, true)
  assert.equal((await reloaded.records("merge-notices").read(`${later.task.id}.json`)).messageID, inbox.messages[0].id)
})

test("a successful auto merge wakes its owning coordinator even when it was the final active task", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const running = await root(setup)
  try {
    await running.idle()
    assert.equal((await setup.store.task(setup.task.id)).state, "merged")
    assert.equal(running.prompts.length, 1)
    assert.equal(running.prompts[0].path.id, setup.coordinator.sessionID)
    await running.hooks.dispose()
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    t.mock.timers.tick(60001)
    await attachSession(setup.store, setup.coordinator.sessionID)
    const reloaded = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, running.options)
    try {
      await reloaded.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
      assert.equal(running.prompts.length, 1, "a reload past the cooldown never repeats a delivered merge wake")
    } finally { await reloaded.dispose() }
    const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
    assert.equal(inbox.messages.length, 1)
    assert.equal(inbox.messages[0].urgent, true)
    assert.equal(inbox.messages[0].intent, "update")
    assert.ok(inbox.messages[0].body.includes(setup.task.agent))
    assert.ok(inbox.messages[0].body.includes(setup.task.id))
    assert.ok(inbox.messages[0].body.includes(setup.task.candidate.commit))
    assert.match(inbox.messages[0].body, /merged into .+ at [a-f0-9]+.*0 tasks still active/)
    assert.match(inbox.messages[0].body, /follow-up work only if this merge unblocks a remaining requirement/)
    await running.idle()
    assert.equal(running.prompts.length, 1)
  } finally { await running.hooks.dispose() }
})

test("merge notices count only active tasks belonging to their coordinator and never address another coordinator", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const input = { snapshot: setup.task.snapshot, title: "Side work", prompt: "Prepare", baseCommit: setup.task.baseCommit, baseTree: setup.task.baseTree }
  await setup.store.createTask({ ...input, coordinator: setup.coordinator, snapshot: { ...input.snapshot, agent: "side-coder" } })
  const other = { sessionID: "ses_other", directory: setup.workspace }
  await setup.store.registerCoordinator(other)
  await setup.store.createTask({ ...input, coordinator: other, snapshot: { ...input.snapshot, agent: "other-coder" } })
  const cancelled = await setup.store.createTask({ ...input, coordinator: setup.coordinator, snapshot: { ...input.snapshot, agent: "cancelled-coder" } })
  await setup.store.transition(cancelled.id, { revision: cancelled.revision, state: "cancelled" })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await createIntegrationWorker(setup.store, { settled }).drain()
  assert.equal((await mailStatus(setup.store, await setup.store.actor(other))).unread, 0)
  const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.match(inbox.messages[0].body, /1 tasks still active/)
})

test("explicit manual integration leaves normal mail for a busy coordinator and wakes it once when idle after reload", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { merge: "manual" })
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.snapshot.team.merge, "manual")
  let availability = "busy"
  const running = await root(setup, () => availability)
  try {
    const response = JSON.parse(await running.hooks.tool.workflow_task_integrate.execute({ task_id: task.id }, setup.coordinator))
    assert.equal(response.queued, true)
    await running.idle()
    assert.equal((await setup.store.task(task.id)).state, "merged")
    assert.equal(running.prompts.length, 0)
    const actor = await setup.store.actor(setup.coordinator)
    assert.equal((await mailStatus(setup.store, actor)).unread, 1)
    assert.match(await mailNotice(setup.store, actor, "call_after_merge"), /1 new message/)
    await running.hooks.dispose()
    availability = "idle"
    await attachSession(setup.store, setup.coordinator.sessionID)
    const reloaded = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, running.options)
    try {
      await reloaded.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
      await reloaded.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
      assert.equal(running.prompts.length, 1)
      assert.equal((await mailStatus(setup.store, actor)).unread, 1)
    } finally { await reloaded.dispose() }
  } finally { await running.hooks.dispose() }
})

test("an explicit manual integration wakes an already idle coordinator on the same observation", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { merge: "manual" })
  const running = await root(setup)
  try {
    await running.hooks.tool.workflow_task_integrate.execute({ task_id: setup.task.id }, setup.coordinator)
    await running.idle()
    assert.equal((await setup.store.task(setup.task.id)).state, "merged")
    assert.equal(running.prompts.length, 1)
  } finally { await running.hooks.dispose() }
})

for (const boundary of ["mail-publication", "delivery-receipt", "delivered-marker"]) test(`merge mail recovers a crash at ${boundary} with its frozen count and no duplicate`, { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  let interrupted = false
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    const owner = `mail/coordinator-${setup.coordinator.sessionID}`
    if (boundary === "mail-publication" && folder === owner || boundary === "delivery-receipt" && folder === `${owner}/deliveries`)
      return { ...records, async publish(name, value) {
        if (!interrupted) {
          interrupted = true
          throw new Error(`Simulated crash at ${boundary}`)
        }
        return records.publish(name, value)
      } }
    if (boundary !== "delivered-marker" || folder !== "merge-notices") return records
    return { ...records, async write(name, value) {
      if (value.messageID && !interrupted) {
        interrupted = true
        throw new Error("Simulated crash before merge notice acknowledgment")
      }
      return records.write(name, value)
    } }
  } }
  await enqueueIntegration(store, setup.coordinator, setup.task.id)
  await createIntegrationWorker(store, { settled }).drain()
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.equal(interrupted, true)
  const record = await setup.store.records("merge-notices").read(`${setup.task.id}.json`)
  assert.equal(record.messageID, undefined)
  await setup.store.createTask({ coordinator: setup.coordinator, snapshot: setup.task.snapshot, title: "Follow-up", prompt: "Continue", baseCommit: setup.task.candidate.commit, baseTree: setup.task.candidate.tree })
  const reloaded = await teamStore(setup.workspace)
  await createIntegrationWorker(reloaded, { settled }).drain()
  await createIntegrationWorker(reloaded, { settled }).drain()
  const inbox = await readInbox(reloaded, await reloaded.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.match(inbox.messages[0].body, /0 tasks still active/)
  assert.equal((await reloaded.records("merge-notices").read(`${setup.task.id}.json`)).messageID, inbox.messages[0].id)
})

test("an unproven merged queue entry cannot publish a successful-merge notice", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...request, status: "merged", outcome: "merged", intentID: `int-${"f".repeat(32)}` })
  await createIntegrationWorker(setup.store, { settled }).drain()
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0)
  assert.equal((await setup.store.records("merge-notices").list()).filter(name => name !== "cutover.json").length, 0)
})

test("a crash after task merge but before queue publication recovers its merge notice", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  let interrupted = false
  const store = { ...setup.store, records(folder) {
    const records = setup.store.records(folder)
    if (folder !== "integration-queue") return records
    return { ...records, async write(name, value) {
      if (value.status === "merged" && !interrupted) {
        interrupted = true
        throw new Error("Simulated stop before merged queue record")
      }
      return records.write(name, value)
    } }
  } }
  await enqueueIntegration(store, setup.coordinator, setup.task.id)
  const worker = createIntegrationWorker(store, { settled })
  await worker.drain()
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "running")
  await worker.drain()
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "merged")
  assert.equal((await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages.length, 1)
})

for (const state of ["cancelled", "failed"]) test(`${state} tasks never publish a merge notice`, { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state })
  await createIntegrationWorker(setup.store, { settled }).drain()
  assert.equal((await mailStatus(setup.store, await setup.store.actor(setup.coordinator))).unread, 0)
  assert.equal((await setup.store.records("merge-notices").list()).filter(name => name !== "cutover.json").length, 0)
})

test("the last merge checks the approved view on integrated main and reports a regression once", { timeout: 90000 }, async (t) => {
  const { testBrowser } = await import("./fixtures/browser.js")
  if (!await testBrowser()) return t.skip("needs Chromium")
  const { privateStateHome } = await import("./fixtures/vision-frames.js")
  await privateStateHome()
  const { baselineDecision, baselineStatus, integratedPlay } = await import("../src/visual-baseline.js")
  const setup = await rebaseTask(t, { baseText: "blue", candidateText: "red", baseFiles: {
    "package.json": JSON.stringify({ scripts: { dev: "node serve.cjs" } }),
    "serve.cjs": `const color = require("node:fs").readFileSync("src/api/app.js","utf8").trim()
require("node:http").createServer((req,res)=>{res.writeHead(200,{"Content-Type":"text/html"})
res.end('<body style="background:'+color+'"><button id="a" onclick="this.hidden=true;document.querySelector(\\x27p\\x27).hidden=false">Launch</button><p hidden>Running</p>')}).listen(+process.env.PORT, "127.0.0.1")`,
    "test/journey.json": JSON.stringify({ version: 1, width: 480, height: 320, steps: [
      { name: "launch", expect: { visible: ["button"] }, visual: { keep: "blue banner", region: [120, 0, 240, 40] } },
      { name: "start", actions: [{ type: "click", selector: "button" }], expect: { visible: ["p"] } },
    ] }),
  } })
  const first = await integratedPlay(setup.workspace)
  assert.ok(first.passed, first.summary)
  await baselineDecision(setup.workspace, first.visual.id)
  const running = await root(setup)
  try {
    await running.idle()
    assert.equal((await setup.store.task(setup.task.id)).state, "merged")
    const status = await baselineStatus(setup.workspace)
    assert.equal(status.passed, false)
    assert.equal(status.commit, setup.task.candidate.commit)
    assert.equal(status.check.checks[0].changed, 9600)
    assert.equal(status.approved, first.visual.id)
    const { loadGoal, assessGoal, recordEvidence, proposeGoalChange, decideProposal } = await import("../src/goal.js")
    const created = await proposeGoalChange(setup.workspace, { action: "goal", payload: { statement: "Check launch", criteria: ["Launch works"] }, reason: "Test", by: "nurel" })
    await decideProposal(setup.workspace, created.id, { accept: true, by: "user" })
    await recordEvidence(setup.workspace, { criterion: "C1", kind: "test", outcome: "pass", command: "node --test", summary: "Launch works", source: "attested", by: "nurel", files: ["package.json"] })
    const assessed = await assessGoal(setup.workspace, await loadGoal(setup.workspace))
    assert.equal(assessed.criteria[0].state, "met")
    assert.match(assessed.completionHold, /blue banner/)
    const finish = await proposeGoalChange(setup.workspace, { action: "finish", payload: {}, reason: "Done", by: "nurel" })
    await assert.rejects(decideProposal(setup.workspace, finish.id, { accept: true, by: "user" }), /blue banner/)
    await running.idle()
    const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
    assert.equal(inbox.messages.length, 1)
    assert.match(inbox.messages[0].body, /blue banner.*Hold completion/)
    assert.equal((await baselineStatus(setup.workspace)).check.id, status.check.id)
  } finally { await running.hooks.dispose() }
})

test("last merge without a baseline directs Main to verify the integrated journey", { timeout: 60000 }, async (t) => {
  const setup = await rebaseTask(t, { baseFiles: { "test/journey.json": "{}" } })
  const running = await root(setup)
  try {
    await running.idle()
    const inbox = await readInbox(setup.store, await setup.store.actor(setup.coordinator))
    assert.equal(inbox.messages.length, 1)
    assert.match(inbox.messages[0].body, /combined build with nurelcode testing play/)
  } finally { await running.hooks.dispose() }
})
