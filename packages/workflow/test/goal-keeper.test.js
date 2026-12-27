import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { controlRun, runLimits, runReport } from "../src/relentless.js"
import { createGoalKeeper } from "../src/goal-keeper.js"
import { GOAL_QUIET_MS, keeperView, readKeeper, reconcileKeeper } from "../src/goal-keeper-state.js"
import { teamStore } from "../src/team-store.js"
import { attachSession, detachSession } from "../src/team-attach.js"
import { applyCriterionChange, assessGoal, setUserGoal, decideProposal, goalMovedAt, goalRunClock, goalSnapshot, goalSummary, loadGoal, setGoalSwarm, shownGoal, proposeGoalChange, recordCheckpoint, recordEvidence } from "../src/goal.js"
import { cancelRecord } from "../src/cancel-record.js"
import { swarmWork } from "../src/team-swarm.js"
import { directionLabel, focusLine, goalFocus, taskGoalRefusal } from "../src/goal-focus.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { createTaskRunner } from "../src/team-runner.js"
import { sendMail } from "../src/team-mail.js"
import { pauseTeam } from "../src/team-pause.js"
import { goalTools, runManifest } from "../src/goal-tools.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t, { headless = true, attach = false, drafting = false, provisional = false } = {}) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-keeper-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Finish all the work", criteria: ["First requirement", "Second requirement", "Third requirement", "Fourth requirement"] }, reason: "test", by: "nurel" })
  if (!provisional) await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  const state = { at: Date.now(), statuses: { ses_main: { type: "idle" } }, children: [], permissions: [], questions: [], sent: [], messages: [], sends: "pass" }
  const client = { session: {
    status: async () => { await state.beforeStatus?.(); return { data: state.statuses } },
    get: async () => ({ data: { id: "ses_main" } }),
    messages: async () => ({ data: state.messages }),
    children: async () => ({ data: state.children }),
    async promptAsync(request) {
      state.sent.push(request.body)
      if (state.sends === "uncertain") throw new Error("answer lost after admission")
      if (state.sends === "refused") return { error: { name: "Refused" } }
      state.messages.push({ info: { id: request.body.messageID, sessionID: "ses_main", role: "user", time: { created: state.at } }, parts: request.body.parts })
      return { data: null }
    },
  }, permission: { list: async () => ({ data: state.permissions }) }, question: { list: async () => ({ data: state.questions }) } }
  const keeper = () => createGoalKeeper({ store, client, directory, headless, reviewer: state.reviewer, swarm: state.swarm, capacity: state.capacity, agent: "nurel", workPending: () => state.workPending, now: () => state.at })
  const user = async (id = "msg_user", text = "Continue this goal") => {
    const message = { info: { id, sessionID: "ses_main", role: "user", time: { created: state.at } }, parts: [{ type: "text", text }] }
    state.messages.push(message)
    await keeper().user({ sessionID: "ses_main" }, { message: message.info, parts: message.parts })
  }
  await user()
  const refresh = async () => {
    if (!attach) return
    await attachSession(store, "ses_main", drafting)
    for (const name of await store.records("attached").list({ namesOnly: true })) {
      const record = await store.records("attached").read(name)
      await store.records("attached").write(name, { ...record, at: state.at })
    }
  }
  const step = async () => { await refresh(); return keeper().step() }
  const advance = async (ms = GOAL_QUIET_MS) => { state.at += ms; return step() }
  const finish = (text = "I will work on this next") => {
    const sent = state.sent.at(-1)
    state.messages.push({ info: { id: `msg_reply_${state.sent.length}`, sessionID: "ses_main", role: "assistant", parentID: sent.messageID,
      finish: "stop", tokens: { total: 0 }, time: { created: state.at, completed: state.at + 1 } }, parts: [{ type: "text", text }] })
  }
  const task = async (request) => store.createTask({ snapshot: { ...snapshot(), ...request && { request }, goal: { version: 1, goal: "G1", serves: "C1", priority: "main", finish: "solid", at: state.at } },
    coordinator: { sessionID: "ses_main", directory }, title: "Do remaining work", prompt: "Complete C1", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  return { directory, store, state, client, keeper, step, advance, finish, user, task }
}

test("passing criteria hold a signed plan and both status views until active work settles", async (t) => {
  const { setPlan, completePlan } = await import("../src/plan-record.js")
  const f = await fixture(t)
  const by = { sessionID: "ses_main", agent: "nurel" }
  const task = await f.task()
  const goal = goalTools({ client: f.client, directory: f.directory }, { workspace: f.directory })
  const status = async (detail) => JSON.parse(await goal.tools.workflow_goal_status.execute({ detail }, by))
  for (const criterion of (await loadGoal(f.directory)).criteria)
    await recordEvidence(f.directory, { criterion: criterion.id, kind: "check", outcome: "pass", command: "npm test", summary: "Passed", source: "observed", by: "nurel" })
  const ledger = await loadGoal(f.directory)
  const signed = await setPlan(f.store, { by, ledger, signOff: true, milestones: [{ title: "Delivery", status: "done", criteria: ledger.criteria.map((item) => item.id) }] })
  const close = () => completePlan(f.store, { by, ledger, expected: signed.number, summary: "All checked" })
  await assert.rejects(close(), /settle active work/)
  for (const detail of [true, false]) assert.ok((await status(detail)).completionHold.includes(task.id))
  await f.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended", lastError: "already covered" })
  assert.equal((await status(false)).completionHold, undefined)
  assert.equal((await close()).kind, "complete")
})

test("evidence clock boundary: a real file at the command's exact start tick is uncertain", async (t) => {
  const f = await fixture(t)
  const file = path.join(f.directory, "evidence.txt")
  await writeFile(file, "Actual inspected bytes\n")
  const metadata = await stat(file)
  assert.equal((await runManifest(f.directory, "evidence.txt", { at: metadata.ctimeMs, dev: metadata.dev })).provenance, "uncertain")
  assert.equal((await runManifest(f.directory, "evidence.txt", { at: metadata.ctimeMs + 1, dev: metadata.dev })).provenance, "run-bracketed")
  assert.equal((await runManifest(f.directory, "evidence.txt", { at: metadata.ctimeMs + 1, dev: metadata.dev + 1 })).provenance, "uncertain")
  assert.equal((await runManifest(f.directory, "evidence.txt")).provenance, "uncertain")
})

test("evidence filesystem clock: a real write after the command boundary stays uncertain even when the wall clock is ahead", async (t) => {
  const f = await fixture(t)
  const file = path.join(f.directory, "during.txt")
  const samples = []
  for (let i = 0; i < 20; i++) {
    await writeFile(file, `ready ${i}\n`)
    const wall = Date.now()
    const clock = await goalRunClock(f.directory)
    assert.equal((await runManifest(f.directory, "during.txt", clock)).provenance, "run-bracketed", "a save immediately before dispatch is covered")
    await writeFile(file, `edit ${i}\n`)
    const metadata = await stat(file)
    const result = await runManifest(f.directory, "during.txt", clock)
    assert.equal(result.provenance, "uncertain")
    samples.push({ wall, boundary: clock.at, file: metadata.ctimeMs, wallWouldAccept: metadata.ctimeMs <= wall })
  }
  t.diagnostic(JSON.stringify({ filesystemClockSamples: samples }))
  assert.deepEqual((await readdir(path.join(f.directory, ".nurel"))).filter((name) => name.startsWith(".goal-clock-")), [])
})

test("keeper lifecycle: four unmet criteria and empty evidence wake after five quiet minutes; two promises pause durably", async (t) => {
  const f = await fixture(t)
  await f.step()
  await f.advance(GOAL_QUIET_MS - 1)
  assert.equal(f.state.sent.length, 0)
  await f.advance(1)
  assert.equal(f.state.sent.length, 1)
  assert.ok(f.state.sent[0].parts[0].synthetic)
  assert.match(f.state.sent[0].parts[0].text, /workflow_goal_record \(type: evidence\)/)
  assert.match(f.state.sent[0].parts[0].text, /C4 open/)
  f.finish()
  await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  await f.advance()
  assert.equal(f.state.sent.length, 2)
  f.finish("I promise to check it")
  await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 2)
  assert.equal((await readKeeper(f.store)).paused, true)
  for (let i = 0; i < 4; i++) await f.advance()
  assert.equal(f.state.sent.length, 2, "new keeper instances and later time do not reset the pause")
  const restarted = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { teamStore } from ${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)}
    import { createGoalKeeper } from ${JSON.stringify(new URL("../src/goal-keeper.js", import.meta.url).href)}
    import { readKeeper } from ${JSON.stringify(new URL("../src/goal-keeper-state.js", import.meta.url).href)}
    const store = await teamStore(${JSON.stringify(f.directory)})
    const calls = { sent: 0 }
    await createGoalKeeper({ store, directory: store.workspace, client: { session: { promptAsync() { calls.sent++; throw new Error("unexpected wake") } } } }).step()
    const record = await readKeeper(store)
    console.log(JSON.stringify({ idleRounds: record.idleRounds, paused: record.paused, sent: calls.sent }))
  `], { encoding: "utf8", timeout: 10000 })
  assert.equal(restarted.status, 0, restarted.stderr)
  assert.deepEqual(JSON.parse(restarted.stdout), { idleRounds: 2, paused: true, sent: 0 }, "a separate OS process preserves the pause")
  assert.match(directionLabel(await goalFocus(f.store)), /Paused for direction/)
  assert.match(taskGoalRefusal(await goalFocus(f.store), { serves: "C1" }), /two keeper turns/)
  assert.match(focusLine(await goalFocus(f.store)), /C4 open/)
  const tools = goalTools({ client: f.client, directory: f.directory }, { workspace: f.directory })
  const status = JSON.parse(await tools.tools.workflow_goal_status.execute({}, { agent: "nurel", sessionID: "ses_main" }))
  assert.equal(status.keeper.state, "paused")
  assert.equal(status.keeper.idleRounds, 2)
  assert.equal((await loadGoal(f.directory)).criteria.flatMap((item) => item.evidence).length, 0)
  await f.user("msg_new_direction")
  assert.equal((await readKeeper(f.store)).idleRounds, 0)
  assert.equal(taskGoalRefusal(await goalFocus(f.store), { serves: "C1" }), undefined)
})

test("keeper wakes: a new wake's record stays, and settled ones nothing wrote for long go", async (t) => {
  const f = await fixture(t)
  const wakes = path.join(f.store.directory, "goal-keeper-wakes")
  await mkdir(wakes, { recursive: true })
  const ago = (Date.now() - 61 * 24 * 60 * 60 * 1000) / 1000
  await writeFile(path.join(wakes, "00000000-0000-0000-0000-000000000000.json"), JSON.stringify({ status: "sent" }))
  await utimes(path.join(wakes, "00000000-0000-0000-0000-000000000000.json"), ago, ago)
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.deepEqual(await readdir(wakes), [`${(await readKeeper(f.store)).pending.id}.json`])
})

test("keeper lifecycle: recorded file evidence and a new task reset idle rounds; synthetic messages and plan prose do not", async (t) => {
  const f = await fixture(t)
  await f.step(); await f.advance(); f.finish(); await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  for (const prefix of ["Team", "Council", "Bridge"]) await f.keeper().user({ sessionID: "ses_main" }, {
    message: { role: "user", id: `msg_${prefix}`, time: { created: f.state.at } }, parts: [{ type: "text", text: `[${prefix}] continue` }] })
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  await writeFile(path.join(f.directory, "proof.txt"), "inspected content\n")
  await recordEvidence(f.directory, { criterion: "C1", kind: "review", outcome: "pass", summary: "Inspected proof.txt", files: ["proof.txt"], source: "attested", by: "nurel" })
  await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 0)
  await f.advance(); f.finish(); await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  await f.task(); await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 0)
  assert.match((await readKeeper(f.store)).note, /task .*active/)
})

test("keeper user ownership: an image resets the rounds; automatic messages carrying an image do not", async (t) => {
  const f = await fixture(t)
  await f.step(); await f.advance(); f.finish(); await f.step()
  for (const tag of ["Team", "Council", "Bridge"]) await f.keeper().user({ sessionID: "ses_main" }, {
    message: { id: `msg_image_${tag}`, role: "user", time: { created: f.state.at } },
    parts: [{ type: "text", text: `[${tag}] a generated attachment` }, { type: "file", url: "file:///owned/fixture.png", mime: "image/png" }],
  })
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  await f.keeper().user({ sessionID: "ses_main" }, { message: { id: "msg_actual_image", role: "user", time: { created: f.state.at } },
    parts: [{ type: "file", url: "file:///owned/fixture.png", mime: "image/png" }, { type: "text", text: "[Team] an appended note", synthetic: true }] })
  assert.equal((await readKeeper(f.store)).idleRounds, 0)
})

test("the owner's own reply restarts the progress breaker's count; a wake does not, and a reply while it does not hold writes nothing", async (t) => {
  const f = await fixture(t)
  // A task of the goal its review rejected: an end that counts whole toward the breaker.
  const rejected = async (title) => {
    const task = await f.store.createTask({ snapshot: { ...snapshot(), goal: { version: 1, goal: "G1", serves: "C1", priority: "main", finish: "solid", at: Date.now() } },
      coordinator: { sessionID: "ses_main", directory: f.directory }, title, prompt: "Complete C1", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
    await mkdir(task.worktree, { recursive: true })
    const bound = await f.store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${task.id.slice(5, 17)}` })
    return [{ state: "running" }, { state: "waiting-review" }, { state: "reviewing", reviewID: `review-${"e".repeat(32)}` }, { state: "rejected" }]
      .reduce(async (current, change) => f.store.transition(task.id, { revision: (await current).revision, ...change }), bound)
  }
  const quiet = await loadGoal(f.directory)
  await f.user("msg_before")
  assert.deepEqual([(await loadGoal(f.directory)).revision, goalMovedAt(await loadGoal(f.directory))], [quiet.revision, goalMovedAt(quiet)], "no breaker, no write")
  for (const title of ["First try", "Second try", "Third try"]) await rejected(title)
  assert.equal(directionLabel(await goalFocus(f.store)), "Paused for direction: no progress in 3 tasks")
  const held = await loadGoal(f.directory)
  // A wake NurelCode wrote is no direction of the owner's.
  await f.keeper().user({ sessionID: "ses_main" }, { message: { id: "msg_wake", role: "user", time: { created: f.state.at } },
    parts: [{ type: "text", text: "[Team] Urgent mail from glm-coder. Read it with workflow_inbox and act on it.", synthetic: true }] })
  assert.deepEqual([(await loadGoal(f.directory)).revision, directionLabel(await goalFocus(f.store))], [held.revision, "Paused for direction: no progress in 3 tasks"])
  // The owner's reply: the tasks admitted before it no longer count.
  f.state.at = Date.now()
  await f.user("msg_answer")
  const answered = await loadGoal(f.directory)
  assert.equal(goalMovedAt(answered), f.state.at)
  assert.equal(directionLabel(await goalFocus(f.store)), undefined)
  assert.deepEqual((await goalFocus(f.store)).progress.idle, [])
  assert.equal(taskGoalRefusal(await goalFocus(f.store), { serves: "C1" }), undefined)
  // A second reply, its clock behind, finds no breaker: nothing moves, backwards or at all.
  f.state.at -= 60000
  await f.user("msg_again")
  assert.deepEqual([(await loadGoal(f.directory)).revision, goalMovedAt(await loadGoal(f.directory))], [answered.revision, goalMovedAt(answered)])
  // Held again with a clock behind the last movement, a reply still moves it forward.
  for (const title of ["Fourth try", "Fifth try", "Sixth try"]) await rejected(title)
  assert.equal(directionLabel(await goalFocus(f.store)), "Paused for direction: no progress in 3 tasks")
  await f.user("msg_behind")
  assert.ok(goalMovedAt(await loadGoal(f.directory)) > goalMovedAt(answered), "the goal's movement never goes backwards")
})

test("a replayed owner reply does not reopen a later pause; a new reply does", async (t) => {
  const f = await fixture(t)
  const rejected = async (title) => {
    const task = await f.store.createTask({ snapshot: { ...snapshot(), goal: { version: 1, goal: "G1", serves: "C1", priority: "main", finish: "solid", at: Date.now() } },
      coordinator: { sessionID: "ses_main", directory: f.directory }, title, prompt: "Complete C1", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
    await mkdir(task.worktree, { recursive: true })
    const bound = await f.store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${task.id.slice(5, 17)}` })
    return [{ state: "running" }, { state: "waiting-review" }, { state: "reviewing", reviewID: `review-${"e".repeat(32)}` }, { state: "rejected" }]
      .reduce(async (current, change) => f.store.transition(task.id, { revision: (await current).revision, ...change }), bound)
  }
  for (const title of ["First try", "Second try", "Third try"]) await rejected(title)
  assert.equal(directionLabel(await goalFocus(f.store)), "Paused for direction: no progress in 3 tasks")
  f.state.at = Date.now()
  const answer = { id: "msg_answer", sessionID: "ses_main", role: "user", time: { created: f.state.at } }
  const parts = [{ type: "text", text: "Continue this goal" }]
  await f.keeper().user({ sessionID: "ses_main" }, { message: answer, parts })
  assert.equal(directionLabel(await goalFocus(f.store)), undefined)
  // The breaker counts tasks admitted strictly after the goal moved: let the millisecond clock pass the reply.
  await new Promise((resolve) => setTimeout(resolve, 5))
  for (const title of ["Fourth try", "Fifth try", "Sixth try"]) await rejected(title)
  assert.equal(directionLabel(await goalFocus(f.store)), "Paused for direction: no progress in 3 tasks")
  const held = await loadGoal(f.directory)
  // The same callback delivered again, later: the same message, so no new direction.
  f.state.at = Date.now()
  await f.keeper().user({ sessionID: "ses_main" }, { message: { ...answer, time: { ...answer.time } }, parts })
  assert.equal(directionLabel(await goalFocus(f.store)), "Paused for direction: no progress in 3 tasks")
  assert.deepEqual([(await loadGoal(f.directory)).revision, (await loadGoal(f.directory)).goal.movedAt], [held.revision, held.goal.movedAt])
  await f.user("msg_new_answer")
  assert.equal(directionLabel(await goalFocus(f.store)), undefined)
})

test("keeper background work: busy children suppress wakes, and a new child is no progress until what it did moves the goal", async (t) => {
  const f = await fixture(t)
  await f.step(); await f.advance(); f.finish(); await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  f.state.children.push({ id: "ses_background", parentID: "ses_main", time: { created: f.state.at } })
  f.state.statuses.ses_background = { type: "busy" }
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.equal((await readKeeper(f.store)).idleRounds, 1, "a child started in a keeper turn buys no more turns by itself")
  assert.match((await readKeeper(f.store)).note, /background child session/)
  assert.equal((await readKeeper(f.store)).attention, false)
  delete f.state.statuses.ses_background
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 2)
  f.finish(); await f.step()
  assert.deepEqual([(await readKeeper(f.store)).idleRounds, (await readKeeper(f.store)).paused], [2, true])
})

test("keeper lifecycle: evidence that moves no criterion is no progress, so failing checks recorded every wake still pause", async (t) => {
  const f = await fixture(t)
  await f.step(); await f.advance()
  await recordEvidence(f.directory, { criterion: "C1", kind: "test", outcome: "fail", summary: "npm test: 3 failing", command: "npm test", source: "attested", by: "nurel" })
  f.finish("The tests still fail"); await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 1)
  await f.advance()
  assert.equal(f.state.sent.length, 2)
  await recordEvidence(f.directory, { criterion: "C1", kind: "test", outcome: "fail", summary: "npm test: 3 failing again", command: "npm test", source: "attested", by: "nurel" })
  f.finish("The tests still fail"); await f.step()
  assert.deepEqual([(await readKeeper(f.store)).idleRounds, (await readKeeper(f.store)).paused], [2, true])
  for (let i = 0; i < 3; i++) await f.advance()
  assert.equal(f.state.sent.length, 2, "paused for direction: no wake every five minutes")
})

for (const mode of ["busy", "unknown-idle", "question", "permission", "unknown-asks", "draft", "unattached", "active-task", "urgent-mail", "paused-team", "goal-check"]) {
  test(`keeper guard: ${mode} leaves a visible next action and sends no wake`, async (t) => {
    const f = await fixture(t, { headless: mode !== "draft" && mode !== "unattached", attach: mode === "draft", drafting: mode === "draft" })
    if (mode === "busy") f.state.statuses.ses_main = { type: "busy" }
    if (mode === "unknown-idle") f.state.statuses = undefined
    if (mode === "question") f.state.questions.push({ id: "que_one", sessionID: "ses_main" })
    if (mode === "permission") f.state.permissions.push({ id: "per_one", sessionID: "ses_main" })
    if (mode === "unknown-asks") f.state.permissions = undefined
    if (mode === "draft") await attachSession(f.store, "ses_main", true)
    if (mode === "active-task") await f.task()
    if (mode === "urgent-mail") {
      const task = await f.task()
      await sendMail(f.store, await f.store.actor({ sessionID: "ses_main", directory: f.directory }),
        { to: "coordinator", intent: "finding", body: "A decision needs attention", urgent: true }, { noticeTask: task.id })
    }
    if (mode === "paused-team") await pauseTeam(f.store, { reason: "A planned outage", by: "user" })
    if (mode === "goal-check") f.state.workPending = true
    await f.step(); await f.advance()
    assert.equal(f.state.sent.length, 0)
    const attention = !["busy", "goal-check"].includes(mode)
    assert.equal((await readKeeper(f.store)).attention, attention)
    assert.equal(Boolean(directionLabel(await goalFocus(f.store))), attention)
    const expected = { busy: /busy/, "unknown-idle": /idle status is unknown/, question: /question or permission/, permission: /question or permission/,
      "unknown-asks": /pending asks/, draft: /draft is being written/, unattached: /unattached/, "active-task": /task .*active/, "urgent-mail": /urgent team mail/, "paused-team": /team is paused/, "goal-check": /goal checks are running/ }
    assert.match((await readKeeper(f.store)).note, expected[mode])
  })
}

for (const confirmed of [true, false]) test(`keeper stopped coder: ${confirmed ? "confirmed released" : "unknown retained"} ownership is checked`, async (t) => {
  const f = await fixture(t)
  const task = await f.task()
  await mkdir(task.worktree, { recursive: true })
  const bound = await f.store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  const runner = createTaskRunner(f.store)
  const claimed = await runner.acquire(task.id)
  await runner.markStop(claimed.ticket, { status: confirmed ? "confirmed" : "unconfirmed", detail: "controlled SDK boundary" })
  if (confirmed) await runner.release(claimed.ticket, { interrupted: true })
  if (!confirmed) await assert.rejects(runner.release(claimed.ticket), /stop is unconfirmed/)
  await f.store.transition(task.id, { revision: bound.revision, state: "running", phase: "stopped" })
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, confirmed ? 1 : 0)
  if (confirmed) {
    assert.match(f.state.sent[0].parts[0].text, /continue_from/)
    assert.match(f.state.sent[0].parts[0].text, /Stopped coders: task-/)
    assert.doesNotMatch(f.state.sent[0].parts[0].text, /C1 open, 1 active/)
    assert.equal((await loadGoal(f.directory)).criteria.flatMap((item) => item.evidence).length, 0)
  }
  if (!confirmed) assert.match((await readKeeper(f.store)).note, /stop is unconfirmed/)
})

test("keeper source race: a real task admitted during final observation cancels the reserved wake", async (t) => {
  const f = await fixture(t)
  await f.step()
  f.state.at += GOAL_QUIET_MS
  const calls = { count: 0 }
  f.state.beforeStatus = async () => { if (++calls.count === 2) await f.task() }
  await f.step()
  assert.equal(f.state.sent.length, 0)
  assert.equal((await readKeeper(f.store)).pending, null)
  assert.match((await readKeeper(f.store)).note, /activity changed/)
})

test("keeper typing race: a draft started during final SDK observation cancels the reserved wake", async (t) => {
  const f = await fixture(t, { headless: false, attach: true })
  await f.step()
  f.state.at += GOAL_QUIET_MS
  const calls = { count: 0 }
  f.state.beforeStatus = async () => {
    if (++calls.count !== 2) return
    for (const name of await f.store.records("attached").list({ namesOnly: true })) {
      const record = await f.store.records("attached").read(name)
      await f.store.records("attached").write(name, { ...record, drafting: true })
    }
  }
  await f.step()
  assert.equal(f.state.sent.length, 0)
  assert.equal((await readKeeper(f.store)).pending, null)
})

test("keeper checkpoint: an explicit recorded blocker pauses after its exact reply", async (t) => {
  const f = await fixture(t)
  f.state.at = Date.now() - GOAL_QUIET_MS
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 1)
  await recordCheckpoint(f.directory, { summary: "The remaining work needs a choice", blockers: "Choose the supported platform", by: "nurel" })
  f.finish("Choose the supported platform before I continue")
  await f.step()
  assert.equal((await readKeeper(f.store)).paused, true)
  assert.match(directionLabel(await goalFocus(f.store)), /Choose the supported platform/)
  await f.advance()
  assert.equal(f.state.sent.length, 1)
})

test("keeper checkpoint with progress: genuine evidence does not erase an explicit blocker for the remaining work", async (t) => {
  const f = await fixture(t)
  f.state.at = Date.now() - GOAL_QUIET_MS
  await f.step(); await f.advance()
  await writeFile(path.join(f.directory, "inspected.txt"), "Fulfilled part of the work\n")
  await recordEvidence(f.directory, { criterion: "C1", kind: "review", outcome: "pass", summary: "Inspected actual file", files: ["inspected.txt"], source: "attested", by: "nurel" })
  f.state.statuses.ses_main = { type: "busy" }
  await f.step()
  assert.equal((await readKeeper(f.store)).pending?.progressed, true, "progress during a busy turn retains its exact intent")
  await recordCheckpoint(f.directory, { summary: "C1 has evidence; the remainder needs direction", blockers: "Choose the remaining platform", by: "nurel" })
  f.finish("I checked the completed work; choose the remaining platform")
  f.state.statuses.ses_main = { type: "idle" }
  await f.step()
  assert.equal((await readKeeper(f.store)).paused, true)
  assert.match(directionLabel(await goalFocus(f.store)), /Choose the remaining platform/)
  const ledger = await loadGoal(f.directory)
  assert.equal(await keeperView(f.store, { ...ledger, criteria: ledger.criteria.map((item) => ({ ...item, state: "met" })) }, []), undefined,
    "an assessed met goal never inherits an old keeper pause")
})

test("keeper in-turn progress: a delivered turn that records evidence while busy never counts as an idle round when it later finishes", async (t) => {
  const f = await fixture(t)
  await f.step(); await f.advance()
  f.state.statuses.ses_main = { type: "busy" }
  await writeFile(path.join(f.directory, "completed.txt"), "Inspected while the keeper turn was running\n")
  await recordEvidence(f.directory, { criterion: "C1", kind: "review", outcome: "pass", summary: "Actual file inspected", files: ["completed.txt"], source: "attested", by: "nurel" })
  await f.step()
  assert.equal((await readKeeper(f.store)).pending?.progressed, true)
  f.finish("The evidence is recorded")
  f.state.statuses.ses_main = { type: "idle" }
  await f.step()
  assert.equal((await readKeeper(f.store)).pending, null)
  assert.equal((await readKeeper(f.store)).idleRounds, 0)
})

test("keeper presence: attached main wakes, and detach leaves an actionable note on next attach", async (t) => {
  const f = await fixture(t, { headless: false, attach: true })
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 1)
  f.finish(); await f.step()
  await detachSession(f.store)
  await f.keeper().step()
  assert.match(directionLabel(await goalFocus(f.store)), /unattached/)
  const output = { message: { role: "user", id: "msg_attach", time: { created: f.state.at } }, parts: [{ type: "text", text: "I am back" }] }
  await f.keeper().user({ sessionID: "ses_main" }, output)
  assert.ok(output.parts.some((part) => part.synthetic && /unattached/.test(part.text)))
})

test("keeper backend contract: an omitted idle key wakes only after its main session and asks are verified", async (t) => {
  const f = await fixture(t)
  f.state.statuses = {}
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 1)
  f.finish(); await f.step()
  f.client.session.get = async () => ({ error: { name: "NotFound" } })
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.match((await readKeeper(f.store)).note, /cannot be read|cannot be verified/)
})

test("keeper damaged state: an incomplete intent is retained and closes admission rather than inventing a completed turn", async (t) => {
  const f = await fixture(t)
  await f.step()
  const record = { ...await readKeeper(f.store), pending: { status: "sent" } }
  await f.store.records("goal-keeper").write("current.json", record)
  await assert.rejects(f.step(), /Goal keeper state cannot be read/)
  assert.equal(f.state.sent.length, 0)
  assert.match(taskGoalRefusal(await goalFocus(f.store), { serves: "C1" }), /unreadable/)
  assert.deepEqual(await f.store.records("goal-keeper").read("current.json"), record)
})

for (const outcome of ["uncertain", "refused"]) test(`keeper delivery: ${outcome} is persisted and never retried`, async (t) => {
  const f = await fixture(t)
  f.state.sends = outcome
  await f.step(); await f.advance()
  for (let i = 0; i < 3; i++) await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.equal((await readKeeper(f.store)).pending.status, outcome)
  assert.equal((await readKeeper(f.store)).paused, true)
})

test("keeper duplicate roots reserve one exact wake and an unrelated completed assistant does not finish it", async (t) => {
  const f = await fixture(t)
  await f.step()
  f.state.at += GOAL_QUIET_MS
  await Promise.all([f.keeper().step(), f.keeper().step()])
  assert.equal(f.state.sent.length, 1)
  f.state.messages.push({ info: { id: "msg_unrelated", sessionID: "ses_main", role: "assistant", parentID: "msg_other", finish: "stop", time: { completed: f.state.at } }, parts: [] })
  await f.step()
  assert.equal((await readKeeper(f.store)).idleRounds, 0)
  await f.advance()
  assert.equal((await readKeeper(f.store)).paused, true)
  assert.equal(f.state.sent.length, 1)
})

async function completedStoppedCoder(t) {
  const f = await fixture(t)
  const created = await f.task()
  await mkdir(created.worktree, { recursive: true })
  const bound = await f.store.bindSession(created.id, { revision: created.revision, sessionID: "ses_completed_coder" })
  const task = await f.store.transition(created.id, { revision: bound.revision, state: "running", phase: "executing" })
  const runner = createTaskRunner(f.store)
  const owned = await runner.acquire(task.id)
  const input = await runner.admit(owned.ticket, { kind: "task", text: "Inspect the owned requirement", system: "Frozen coder profile" })
  await runner.bind(await f.store.actor({ sessionID: task.sessionID, directory: task.worktree }), { partID: input.payload.parts[0].id, messageID: "msg_coder_input" })
  await runner.complete(owned.ticket, input.id, { assistantID: "msg_coder_complete" })
  await runner.release(owned.ticket)
  await f.store.transition(task.id, { revision: task.revision, state: "running", phase: "stopped" })
  f.state.children.push({ id: task.sessionID, parentID: "ses_main", time: { created: f.state.at } })
  return { f, task, runner, input }
}

for (const mode of ["completed", "missing-child", "busy-child", "pending-child", "unconfirmed-stop", "new-input", "corrupt-input"]) {
  test(`keeper completed coder: ${mode} requires a released exact final and freshly idle child`, async (t) => {
    const { f, task, runner, input } = await completedStoppedCoder(t)
    if (mode === "missing-child") f.state.children.length = 0
    if (mode === "busy-child") f.state.statuses[task.sessionID] = { type: "busy" }
    if (mode === "pending-child") f.state.questions.push({ id: "que_coder", sessionID: task.sessionID })
    const owned = mode === "unconfirmed-stop" ? await runner.acquire(task.id) : undefined
    if (owned) await runner.markStop(owned.ticket, { status: "unconfirmed", detail: "The runtime has not answered the later stop" })
    if (mode === "new-input") {
      const next = await runner.acquire(task.id)
      await runner.admit(next.ticket, { kind: "mail", text: "A newer input is not complete", system: "Frozen coder profile" })
      await runner.release(next.ticket, { interrupted: true })
    }
    if (mode === "corrupt-input") {
      const records = f.store.records(`admissions/${task.id}`)
      const old = await records.read(`${input.id}.json`)
      await records.write(`${input.id}.json`, { ...old, payload: { ...old.payload, system: "Changed after the input was frozen" } })
    }
    await f.step(); await f.advance()
    assert.equal(f.state.sent.length, mode === "completed" ? 1 : 0)
    if (mode === "completed") {
      assert.equal((await f.store.records("runners").read(`${task.id}.json`)).nativeStop, undefined, "a verified completed turn needs no redundant abort")
      assert.match(f.state.sent[0].parts[0].text, /Stopped coders:/)
      assert.match(f.state.sent[0].parts[0].text, /continue_from/)
    }
    if (mode !== "completed") assert.ok((await readKeeper(f.store)).attention)
    if (owned) { await runner.withdrawStop(owned.ticket); await runner.release(owned.ticket) }
  })
}

test("keeper completed coder: changed completion evidence after the final SDK observation cancels the reserved wake", async (t) => {
  const { f, task, input } = await completedStoppedCoder(t)
  await f.step()
  const observed = { count: 0 }
  f.state.beforeStatus = async () => {
    if (++observed.count !== 2) return
    const records = f.store.records(`admissions/${task.id}`)
    await records.write(`${input.id}.json`, { ...await records.read(`${input.id}.json`), assistantID: "msg_changed_completion" })
  }
  await f.advance()
  assert.equal(f.state.sent.length, 0)
  assert.match((await readKeeper(f.store)).note, /activity changed before its keeper wake/)
})

test("a late callback outside the deduplication window cannot take ownership or erase a pending wake", async (t) => {
  const f = await fixture(t)
  for (let i = 1; i <= 34; i++) {
    f.state.at++
    await f.user(`msg_owner_${i}`)
  }
  await f.step()
  await f.advance()
  const before = await readKeeper(f.store)
  assert.equal(before.pending.status, "sent")
  assert.ok(!before.seenUsers.includes("msg_user"))
  const original = f.state.messages[0]
  await f.keeper().user({ sessionID: "ses_main" }, { message: original.info, parts: original.parts })
  assert.deepEqual(await readKeeper(f.store), before)
})

test("two user messages on the same clock tick do not block the next keeper wake", async (t) => {
  const f = await fixture(t)
  await f.user("msg_same_tick")
  await f.step()
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.equal((await readKeeper(f.store)).owner.messageID, "msg_same_tick")
})

test("a completed wake for a replaced goal cannot pause the new goal with its checkpoint", async (t) => {
  const f = await fixture(t)
  f.state.at = Date.now() - GOAL_QUIET_MS
  await f.step()
  await f.advance()
  const proposal = await proposeGoalChange(f.directory, { action: "goal", payload: { statement: "Make a new project", criteria: ["The new game loads"] }, reason: "new project", by: "nurel" })
  await decideProposal(f.directory, proposal.id, { accept: true, by: "user" })
  await recordCheckpoint(f.directory, { summary: "Initial planning", blockers: "Waiting for the first build", by: "nurel" })
  f.finish()
  await f.step()
  const record = await readKeeper(f.store)
  assert.equal(record.goal, "G2")
  assert.equal(record.pending, null)
  assert.equal(record.paused, false)
  assert.equal(record.idleRounds, 0)
  await f.advance(1000)
  assert.equal((await readKeeper(f.store)).paused, false, "the old synthetic parent is never an owner answer")
})

for (const stage of ["inspect", "validate"]) test(`a failure in final ${stage} releases the unsent reservation and allows one retry`, async (t) => {
  const f = await fixture(t)
  await f.step()
  const start = await readKeeper(f.store)
  f.state.at += GOAL_QUIET_MS
  let validations = 0
  const sent = []
  await reconcileKeeper(f.store, {
    now: () => f.state.at,
    makeMessageID: () => "msg_unsent",
    inspect: (record) => {
      if (record.pending && stage === "inspect") throw new Error("failed to observe")
      return { goal: start.goal, generation: start.generation, progress: start.progress, sessionID: start.owner.sessionID, source: "unchanged" }
    },
    validate: () => {
      if (++validations === 2 && stage === "validate") throw new Error("failed to validate")
      return true
    },
    dispatch: (pending) => sent.push(pending),
  })
  assert.deepEqual(sent, [])
  assert.equal((await readKeeper(f.store)).pending, null)
  await f.advance()
  assert.equal(f.state.sent.length, 1)
})

test("an exhausted provisional build can wrap up once and waits for real capacity before another idle wake", async (t) => {
  const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
  const f = await fixture(t, { provisional: true })
  const send = (id) => recordCoordinatorMessage(f.store, { sessionID: "ses_main", message: { id, role: "user" }, parts: [{ type: "text", text: "Create a game" }],
    settings: { investigationTaskLimit: 4, buildTaskLimit: 1, refill: { investigation: "explicit", build: "human-message" } } })
  const request = (await send("msg_user")).batch
  const task = await f.store.createTask({ snapshot: { ...snapshot(), request },
    coordinator: { sessionID: "ses_main", directory: f.directory }, title: "Play test", prompt: "Check input", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await f.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended", lastError: "done" })
  await f.step()
  await f.advance()
  f.finish()
  await f.step()
  await f.advance()
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.match((await readKeeper(f.store)).note, /Request task limit reached.*continue/)
  await f.user("msg_again")
  await send("msg_again")
  await f.step()
  await f.advance()
  assert.equal(f.state.sent.length, 2)
})

test("an owner goal missing criteria gets a focused recovery after a completed answer, even if the initial ask was consumed", async (t) => {
  const { setUserGoal, takeCriteriaAsk } = await import("../src/goal.js")
  const f = await fixture(t)
  await setUserGoal(f.directory, "Build a playable game", "ses_main")
  await takeCriteriaAsk(f.directory, "ses_main")
  f.state.messages.push({ info: { id: "msg_stopped", role: "assistant", sessionID: "ses_main", parentID: "msg_user",
    finish: "stop", time: { created: f.state.at, completed: f.state.at + 1 } }, parts: [{ type: "text", text: "I'll start." }] })
  await f.step()
  await f.advance(30000)
  assert.equal(f.state.sent.length, 0)
  await f.advance(1)
  assert.match(f.state.sent[0].parts[0].text, /Goal G2.*workflow_goal_plan.*Start the work now/)
  f.finish()
  await f.step()
  await f.advance(30001)
  assert.match(f.state.sent[1].parts[0].text, /Change approach/)
  f.finish()
  await f.step()
  assert.equal((await readKeeper(f.store)).paused, true)
  await f.advance()
  assert.equal(f.state.sent.length, 2)
})

test("a different main session cannot take an unanswered goal setup", async (t) => {
  const { setUserGoal } = await import("../src/goal.js")
  const f = await fixture(t)
  await setUserGoal(f.directory, "New owner's goal", "ses_other")
  await f.step()
  await f.advance()
  assert.equal(f.state.sent.length, 0)
})

test("an owner turn that already recorded a blocker waits for input before another automatic turn", async (t) => {
  const f = await fixture(t)
  const checkpoint = await recordCheckpoint(f.directory, { summary: "Needs a platform choice", blockers: "Select a platform", by: "nurel" })
  f.state.at = Date.parse(checkpoint.at) + 1
  f.state.messages.push({ info: { id: "msg_blocked", role: "assistant", sessionID: "ses_main", parentID: "msg_user",
    finish: "stop", time: { created: f.state.at - 1, completed: f.state.at } }, parts: [{ type: "text", text: "Which platform?" }] })
  await f.step()
  assert.equal((await readKeeper(f.store)).paused, true)
  await f.advance()
  assert.equal(f.state.sent.length, 0)
  await f.user("msg_solution")
  await f.step()
  await f.advance()
  assert.equal(f.state.sent.length, 1)
})

async function stoppedMerge(t) {
  const { f, task } = await completedStoppedCoder(t)
  const commit = "a".repeat(40)
  const candidate = { commit, tree: "b".repeat(40), writerCommit: "c".repeat(40), ref: `refs/nurel/candidates/${task.id}/${commit}`, files: ["src/api/app.js"] }
  const ready = await [{ state: "waiting-review", candidate }, { state: "reviewing", reviewID: `review-${"a".repeat(32)}` },
    { state: "approved" }, { state: "testing" }, { state: "ready", phase: "ready" }]
    .reduce(async (current, change) => f.store.transition(task.id, { revision: (await current).revision, ...change }), f.store.task(task.id))
  const request = { version: 1, coordinator: "ses_main", taskID: task.id, candidate, target: "main", status: "moved",
    outcome: "moved", detail: "untrusted text from the checkout", requestedAt: f.state.at, owner: null }
  const write = (change) => f.store.records("integration-queue").write(`${task.id}.json`, { ...request, ...change })
  await write({})
  return { f, ready, request, write }
}

test("a failed rebase with a frozen coder wakes main for diagnosis and stops after two empty turns", async (t) => {
  const { f, ready } = await stoppedMerge(t)
  await f.step()
  assert.match((await readKeeper(f.store)).note, /Merge stopped/)
  await f.advance(29999)
  assert.equal(f.state.sent.length, 0)
  await f.advance(1)
  assert.equal(f.state.sent.length, 1)
  const text = f.state.sent[0].parts[0].text
  assert.ok(text.includes(ready.id))
  assert.match(text, /workflow_task_integrate/)
  assert.match(text, /workflow_task_start.*read-only/)
  assert.doesNotMatch(text, /untrusted text/)
  f.finish("Waiting for the coder to resubmit")
  await f.advance(5)
  await f.advance(30000)
  assert.equal(f.state.sent.length, 2)
  assert.match(f.state.sent[1].parts[0].text, /Change approach/)
  f.finish()
  await f.advance()
  assert.equal((await readKeeper(f.store)).paused, true)
  await f.advance()
  assert.equal(f.state.sent.length, 2)
  assert.deepEqual(await f.store.task(ready.id), ready)
})

test("a claimed, stale or requeued integration and a pending child ask prevent merge recovery", async (t) => {
  const { f, ready, request, write } = await stoppedMerge(t)
  for (const change of [{ owner: { pid: process.pid } }, { status: "unknown" }, { status: "queued" },
    { candidate: { ...request.candidate, writerCommit: "d".repeat(40) } }, { coordinator: "ses_other" }]) {
    await write(change)
    await f.advance()
  }
  await write({})
  f.state.questions.push({ sessionID: ready.sessionID, id: "ask" })
  await f.advance()
  f.state.questions.length = 0
  await f.step()
  let observations = 0
  f.state.beforeStatus = async () => { if (++observations === 2) await write({ status: "queued" }) }
  await f.advance()
  assert.equal(observations, 2)
  assert.equal(f.state.sent.length, 0)
  assert.equal((await readKeeper(f.store)).pending, null)
})

test("main can resolve local obstruction or recover exhausted review work without reordering a frozen coder", async (t) => {
  for (const [change, guidance] of [
    [{ status: "dirty", outcome: "dirty" }, /Preserve user edits/],
    [{ status: "blocked", reason: "review-rounds-exhausted" }, /continue_from/],
  ]) {
    const { f, write } = await stoppedMerge(t)
    await write(change)
    await f.step()
    await f.advance(30000)
    assert.equal(f.state.sent.length, 1)
    assert.match(f.state.sent[0].parts[0].text, guidance)
  }
})

test("the goal keeper identifies the current review outage without reviving or duplicating work", async (t) => {
  const { f, task } = await completedStoppedCoder(t)
  const commit = "a".repeat(40)
  const candidate = { commit, tree: "b".repeat(40), writerCommit: "c".repeat(40), ref: `refs/nurel/candidates/${task.id}/${commit}`, files: ["src/api/app.js"] }
  const waiting = await f.store.transition(task.id, { revision: (await f.store.task(task.id)).revision, state: "waiting-review", candidate })
  const reviewID = `review-${"e".repeat(32)}`
  await f.store.transition(task.id, { revision: waiting.revision, state: "reviewing", reviewID })
  const { HOST } = await import("../src/lock.js")
  const outages = f.store.records("outages")
  await outages.write(`${reviewID}.json`, { version: 1, reviewID, pid: process.pid, host: HOST, model: "gateway/review",
    name: "flashnext", since: f.state.at, kind: "refused", code: "unreachable" })
  await f.step()
  assert.match((await readKeeper(f.store)).note, /reviewer .*flashnext.*unreachable.*retries automatically/)
  await outages.remove(`${reviewID}.json`)
  await f.step()
  assert.doesNotMatch((await readKeeper(f.store)).note, /flashnext/)
  assert.equal(f.state.sent.length, 0)
})

async function passingWithMilestone(f, signOff = true) {
  const { setPlan } = await import("../src/plan-record.js")
  const by = { sessionID: "ses_main", agent: "nurel" }
  const ledger = await loadGoal(f.directory)
  await setPlan(f.store, { by, ledger, signOff, milestones: [{ title: "Verify the delivered result", status: "active", criteria: ["C1"] }] })
  for (const item of ledger.criteria)
    await recordEvidence(f.directory, { criterion: item.id, kind: "check", outcome: "pass", command: "npm test", summary: "Unit checks pass", source: "observed", by: "nurel" })
  return by
}

for (const signed of [true, false]) test(`goal continuity: passing checks still wake Main for an unfinished ${signed ? "signed" : "draft"} milestone`, async (t) => {
  const { assessGoal, goalSummary, goalSnapshot } = await import("../src/goal.js")
  const { revisePlan, setPlan } = await import("../src/plan-record.js")
  const f = await fixture(t)
  const by = await passingWithMilestone(f, signed)
  await f.step()
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  const prompt = f.state.sent[0].parts[0].text
  assert.match(prompt, /Finish all the work/)
  assert.match(prompt, /M1.*Verify the delivered result/)
  assert.doesNotMatch(prompt, /wait for their next ask|Tell the user it is done/)
  const ledger = await loadGoal(f.directory)
  const assessed = await assessGoal(f.directory, ledger)
  assert.equal(goalSummary(assessed).done, false)
  assert.doesNotMatch(goalSnapshot(assessed), /Goal met:/)
  const focus = await goalFocus(f.store)
  assert.match(taskGoalRefusal(focus, { serves: "C1" }), /M1/)
  assert.doesNotMatch(focusLine(focus), /goal G1 is met/)
  const status = goalTools({ client: f.client, directory: f.directory }, { workspace: f.directory }).tools.workflow_goal_status
  for (const detail of [false, true]) assert.match(JSON.parse(await status.execute({ detail }, by)).completionHold, /M1/)
  const edit = { by, expected: 1, signOff: true, ledger, reason: "Inspected the result", milestones: [{ id: "M1", title: "Verify the delivered result", status: "done", criteria: ["C1"] }] }
  await (signed ? revisePlan : setPlan)(f.store, edit)
  f.finish()
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  assert.equal(goalSummary(await assessGoal(f.directory, ledger)).done, true)
})

test("goal continuity: a different goal's unfinished plan cannot hold the new goal", async (t) => {
  const { setUserGoal, applyCriterionChange, assessGoal, goalSummary } = await import("../src/goal.js")
  const f = await fixture(t)
  await passingWithMilestone(f)
  await setUserGoal(f.directory, "Only ship the manual")
  await applyCriterionChange(f.directory, { action: "add", payload: { text: "Manual verified" }, reason: "New request", by: "nurel" })
  await recordEvidence(f.directory, { criterion: "C1", kind: "check", outcome: "pass", command: "npm test", summary: "Verified", source: "observed", by: "nurel" })
  assert.equal(goalSummary(await assessGoal(f.directory, await loadGoal(f.directory))).done, true)
  await f.step(); await f.advance()
  assert.equal(f.state.sent.length, 0)
})

test("goal continuity: an automatic turn cannot prompt the user to replace or retire an active goal", async (t) => {
  const f = await fixture(t)
  await f.step(); await f.advance()
  const wake = f.state.sent[0]
  f.client.session.message = async ({ path }) => ({ data: path.messageID === "msg_reply"
    ? { info: { id: path.messageID, role: "assistant", parentID: wake.messageID, sessionID: "ses_main" }, parts: [] }
    : f.state.messages.find((message) => message.info.id === path.messageID) })
  const tool = goalTools({ client: f.client, directory: f.directory }, { workspace: f.directory }).tools.workflow_goal_plan
  const ledger = await loadGoal(f.directory)
  for (const action of ["goal", "finish", "abandon"])
    await assert.rejects(tool.execute({ action, statement: "Change scope", criteria: ["Different result"], reason: "Team turn" },
      { sessionID: "ses_main", messageID: "msg_reply", agent: "nurel" }), /Continue goal G1/)
  assert.deepEqual(await loadGoal(f.directory), ledger)
  await f.user("msg_change", "Please propose a new deliverable")
  f.client.session.message = async ({ path }) => ({ data: path.messageID === "msg_real"
    ? { info: { id: path.messageID, role: "assistant", parentID: "msg_change", sessionID: "ses_main" }, parts: [] }
    : f.state.messages.find((message) => message.info.id === path.messageID) })
  const proposed = JSON.parse(await tool.execute({ action: "goal", statement: "New deliverable", criteria: ["New result"], reason: "User requested a replacement" },
    { sessionID: "ses_main", messageID: "msg_real", agent: "nurel" }))
  assert.equal(proposed.status, "pending")
  assert.equal((await loadGoal(f.directory)).goal.id, "G1")
})

test("goal continuity: closing a milestone during observation prevents a stale wake", async (t) => {
  const { revisePlan } = await import("../src/plan-record.js")
  const f = await fixture(t)
  const by = await passingWithMilestone(f)
  await f.step()
  f.state.beforeStatus = async () => {
    delete f.state.beforeStatus
    await revisePlan(f.store, { by, expected: 1, ledger: await loadGoal(f.directory),
      milestones: [{ id: "M1", status: "done" }], reason: "Final review passed" })
  }
  await f.advance()
  assert.equal(f.state.beforeStatus, undefined)
  assert.equal(f.state.sent.length, 0)
  assert.equal((await readKeeper(f.store)).pending, null)
  await f.advance()
  assert.equal(f.state.sent.length, 0)
})

test("goal continuity: a wake cannot make the goal pass by discarding the last unmet main requirement", async (t) => {
  const f = await fixture(t, { provisional: true })
  for (const criterion of ["C1", "C2", "C3"])
    await recordEvidence(f.directory, { criterion, kind: "check", outcome: "pass", command: "npm test", summary: "Passed", source: "observed", by: "nurel" })
  await f.step(); await f.advance()
  f.client.session.message = async ({ path }) => ({ data: path.messageID === "msg_reply"
    ? { info: { id: path.messageID, role: "assistant", parentID: f.state.sent[0].messageID, sessionID: "ses_main" }, parts: [] }
    : f.state.messages.find((message) => message.info.id === path.messageID) })
  const tool = goalTools({ client: f.client, directory: f.directory }, { workspace: f.directory }).tools.workflow_goal_plan
  const context = { sessionID: "ses_main", messageID: "msg_reply", agent: "nurel" }
  const omit = (action) => tool.execute({ action, criterion: "C4", ...action === "revise" ? { priority: "secondary" } : {}, reason: "Reduce scope" }, context)
  await assert.rejects(omit("drop"), /last unmet main criterion/)
  await assert.rejects(omit("revise"), /last unmet main criterion/)
  const added = JSON.parse(await tool.execute({ action: "add", text: "Replacement requirement", reason: "Make C4 measurable" }, context))
  assert.equal(added.criterion, "C5")
  assert.equal(JSON.parse(await omit("drop")).criterion, "C4")
})

test("goal continuity: revising a draft preserves its goal until sign-off", async (t) => {
  const { revisePlan } = await import("../src/plan-record.js")
  const f = await fixture(t)
  const by = await passingWithMilestone(f, false)
  await revisePlan(f.store, { by, expected: 1, ledger: await loadGoal(f.directory),
    milestones: [{ id: "M1", title: "Verify the final export" }], reason: "Clarify the draft" })
  const focus = await goalFocus(f.store)
  assert.match(focus.completionHold, /M1 active.*final export/)
})

test("goal continuity: a changed same-goal sign-off needs reconciliation even with settled milestones", async (t) => {
  const { revisePlan } = await import("../src/plan-record.js")
  const { applyCriterionChange } = await import("../src/goal.js")
  const f = await fixture(t)
  const by = await passingWithMilestone(f)
  await revisePlan(f.store, { by, expected: 1, ledger: await loadGoal(f.directory),
    milestones: [{ id: "M1", status: "done" }], reason: "Inspected result" })
  await applyCriterionChange(f.directory, { action: "add", payload: { text: "Verify export" }, reason: "Missing output", by: "nurel" })
  await recordEvidence(f.directory, { criterion: "C5", kind: "check", outcome: "pass", command: "npm test", summary: "Export verified", source: "observed", by: "nurel" })
  assert.match((await goalFocus(f.store)).completionHold, /stale sign-off/)
  await revisePlan(f.store, { by, expected: 2, ledger: await loadGoal(f.directory), signOff: true, reason: "Verified added requirement" })
  assert.equal((await goalFocus(f.store)).completionHold, undefined)
})

test("Swarm can refill spare slots without waking Main during work, and respects questions, pause and the off switch", async (t) => {
  const f = await fixture(t)
  const calls = []
  f.state.swarm = (focus, session) => calls.push([focus.goal, session])
  await setGoalSwarm(f.directory, true, shownGoal(await loadGoal(f.directory)))
  await f.user()
  await f.task()
  f.state.children.push({ id: "ses_background", parentID: "ses_main", time: { created: f.state.at } })
  f.state.statuses.ses_background = { type: "busy" }
  await f.step()
  assert.deepEqual(calls, [["G1", "ses_main"]])
  f.state.questions = [{ sessionID: "ses_background" }]
  await f.advance()
  f.state.questions = []
  await setGoalSwarm(f.directory, false, shownGoal(await loadGoal(f.directory)))
  await f.advance()
  await setGoalSwarm(f.directory, true, shownGoal(await loadGoal(f.directory)))
  await pauseTeam(f.store, { by: "user", reason: "Planned pause" })
  await f.advance()
  assert.equal(calls.length, 1)
  assert.equal(f.state.sent.length, 0)
})

async function parallelPlan(t, { provisional = false, limit = 12, unassigned = false, fixing = false, signOff = true, criterion = "C2", status = "active", paths = ["docs/**"], after = [] } = {}) {
  const { setPlan } = await import("../src/plan-record.js")
  const f = await fixture(t, { provisional })
  const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
  const request = provisional && await recordCoordinatorMessage(f.store, {
    sessionID: "ses_main", message: { id: "msg_user", role: "user" }, parts: [{ type: "text", text: "Create a game" }],
    settings: { investigationTaskLimit: 4, buildTaskLimit: limit, refill: { investigation: "explicit", build: "human-message" } },
  })
  const created = await f.task(request?.batch)
  await mkdir(created.worktree, { recursive: true })
  const bound = await f.store.bindSession(created.id, { revision: created.revision, sessionID: "ses_worker" })
  const task = await f.store.transition(created.id, { revision: bound.revision, state: "running", phase: "executing" })
  const runner = createTaskRunner(f.store)
  const owned = await runner.acquire(task.id)
  const input = await runner.admit(owned.ticket, { kind: "task", text: "Complete C1", system: "Frozen profile" })
  if (fixing) {
    await runner.bind(await f.store.actor({ sessionID: task.sessionID, directory: task.worktree }), { partID: input.payload.parts[0].id, messageID: "msg_initial" })
    await runner.complete(owned.ticket, input.id, { assistantID: "msg_submitted" })
    const waiting = await f.store.transition(task.id, { revision: task.revision, state: "waiting-review" })
    const reviewing = await f.store.transition(task.id, { revision: waiting.revision, state: "reviewing" })
    await f.store.transition(task.id, { revision: reviewing.revision, state: "fixing", phase: "executing" })
    await runner.admit(owned.ticket, { kind: "fix", text: "Fix the blocker", system: "Frozen profile" })
  }
  await setPlan(f.store, { by: { sessionID: "ses_main", agent: "nurel" }, ledger: await loadGoal(f.directory), signOff,
    milestones: unassigned ? [
      { title: "Playable core", status: "active", criteria: ["C1"] },
      { title: "Art", criteria: ["C2"] }, { title: "Audio", criteria: ["C3"] },
      { title: "Journey tests", criteria: ["C4"] }, { title: "Integration", criteria: ["C1", "C4"] },
    ] : [{ title: "Parallel work", status, criteria: [criterion], tasks: [{ title: "Add guide", agent: "writer", paths, after }] }] })
  f.state.children.push({ id: task.sessionID, parentID: "ses_main", time: { created: f.state.at } })
  f.state.statuses[task.sessionID] = { type: "busy" }
  f.state.messages.push({ info: { id: "msg_wait", sessionID: "ses_main", role: "assistant", parentID: "msg_user", finish: "stop",
    time: { created: f.state.at, completed: f.state.at } }, parts: [{ type: "text", text: "Waiting for C1" }] })
  f.state.capacity = (plans) => plans[0]
  return f
}

test("a signed provisional build can use an available lane for a scoped task", async t => {
  const f = await parallelPlan(t, { provisional: true })
  await f.step()
  await f.advance(30000)
  assert.equal(f.state.sent.length, 1)
  assert.match(f.state.sent[0].parts[0].text, /Add guide/)
  assert.equal((await loadGoal(f.directory)).goal.provisional, true)
})

for (const mode of ["running", "fixing", "separate", "exhausted", "paused", "unavailable", "draft", "question"]) {
  test(`a signed plan with five empty task lists revisits capacity after a committed baseline: ${mode}`, async t => {
    const f = await parallelPlan(t, { provisional: true, unassigned: true, fixing: mode === "fixing", limit: mode === "exhausted" ? 1 : 12, signOff: mode !== "draft" })
    if (mode === "separate") {
      f.state.children = []
      delete f.state.statuses.ses_worker
    }
    if (mode === "paused") await pauseTeam(f.store, { by: "user", reason: "hold" })
    if (mode === "unavailable") f.state.capacity = () => undefined
    if (mode === "question") f.state.questions.push({ sessionID: "ses_worker", id: "ask" })
    await f.step()
    await f.advance(60000)
    assert.equal(f.state.sent.length, 0)
    const [writer] = await f.store.tasks()
    await f.store.records("milestones").write(writer.id + ".json", { version: 1, taskID: writer.id,
      entries: [{ by: "coder", commit: "c".repeat(40), at: f.state.at, message: "First baseline" }] })
    await f.step()
    await f.advance(30000)
    if (!["running", "fixing", "separate"].includes(mode)) return assert.equal(f.state.sent.length, 0)
    assert.equal(f.state.sent.length, 1, (await readKeeper(f.store)).note)
    assert.match(f.state.sent[0].parts[0].text, /workflow_plan_revise.*non-overlapping/)
    assert.equal((await f.store.tasks()).length, 1)
    f.finish()
    await f.advance(10000)
    await f.advance(60000)
    assert.equal(f.state.sent.length, 1)
    assert.equal((await readKeeper(f.store)).paused, false)
    assert.equal((await readKeeper(f.store)).idleRounds, 0)
  })
}

test("the keeper offers an unclaimed signed task to Main once while another coder works", async (t) => {
  const f = await parallelPlan(t)
  await f.step()
  await f.advance(29000)
  assert.equal(f.state.sent.length, 0)
  await f.advance(1000)
  assert.equal(f.state.sent.length, 1)
  assert.match(f.state.sent[0].parts[0].text, /writer.*M1.*C2.*Add guide.*dependencies and file ownership.*independent/)
  assert.equal((await readKeeper(f.store)).pending.idleMs, 30000)
  f.finish()
  await f.advance(5000)
  assert.equal((await readKeeper(f.store)).pending, null)
  await f.advance()
  await f.advance()
  assert.equal(f.state.sent.length, 1)
})

for (const reason of ["lane taken", "overlap", "dependency", "draft", "planned", "claimed", "child ask", "other child", "no final", "team pause"]) {
  test(`the keeper leaves parallel work alone on ${reason}`, async (t) => {
    const f = await parallelPlan(t, { ...reason === "overlap" && { paths: ["src/api/account.js"] }, ...reason === "dependency" && { after: ["M2"] },
      signOff: reason !== "draft", status: reason === "planned" ? "planned" : "active", criterion: reason === "claimed" ? "C1" : "C2" })
    if (reason === "child ask") f.state.questions.push({ sessionID: "ses_worker", id: "ask" })
    if (reason === "no final") f.state.messages.pop()
    if (reason === "other child") {
      f.state.children.push({ id: "ses_other", parentID: "ses_main" })
      f.state.statuses.ses_other = { type: "busy" }
    }
    if (reason === "team pause") await pauseTeam(f.store, { by: "user", reason: "hold" })
    await f.step()
    let observed = 0
    if (reason === "lane taken") f.state.capacity = (plans) => ++observed === 1 ? plans[0] : undefined
    await f.advance(60000)
    if (reason === "lane taken") assert.equal(observed, 2)
    if (reason === "overlap") assert.match((await readKeeper(f.store)).note, /overlap/)
    if (reason === "dependency") assert.match((await readKeeper(f.store)).note, /prerequisite/)
    assert.equal(f.state.sent.length, 0)
    assert.equal((await readKeeper(f.store)).pending, null)
  })
}

test("Relentless is explicit, bound to a confirmed Main owner and off leaves ordinary follow-up paused", async (t) => {
  const f = await fixture(t, { headless: false })
  const at = f.state.at
  const provisional = await fixture(t, { provisional: true })
  await assert.rejects(controlRun(provisional.directory, "on"), /confirm/)
  await assert.rejects(controlRun(f.directory, "on", { sessionID: "ses_other" }), /owner/)
  await assert.rejects(controlRun(f.directory, "on", { minutes: 1441 }), /minutes/)
  await assert.rejects(controlRun(f.directory, "on", { retries: 13 }), /retries/)
  await controlRun(f.directory, "on", { at })
  await f.step()
  await f.advance(35000)
  assert.equal(f.state.sent.length, 0)
  assert.match((await readKeeper(f.store)).note, /unattached/)
  await controlRun(f.directory, "off", { at: f.state.at })
  await attachSession(f.store, "ses_main")
  await f.advance()
  assert.ok((await readKeeper(f.store)).paused)
  assert.equal((await loadGoal(f.directory)).goal.relentless, undefined)
  await f.user("msg_resume")
  assert.equal((await readKeeper(f.store)).paused, false)
})

test("overnight has its own preset and accepts independent overrides, with a finite stall guard", () => {
  assert.deepEqual(runLimits({}), { minutes: 120, turns: 24, tokens: 1000000, retries: 4 })
  assert.deepEqual(runLimits({ overnight: true }), { minutes: 480, turns: 96, tokens: 4000000, retries: 6 })
  assert.deepEqual(runLimits({ overnight: true, turns: "0" }), { minutes: 480, turns: 0, tokens: 4000000, retries: 6 })
  for (const invalid of [{ retries: "0" }, { minutes: -1 }, { turns: "00" }, { tokens: "0.0" }, { minutes: "" }, { turns: 201 }, { tokens: 100000001 }])
    assert.throws(() => runLimits(invalid), /Choose/)
})

test("overnight stays eligible after two hours and expires exactly eight hours after starting", async (t) => {
  const f = await fixture(t, { headless: false })
  const { run } = await controlRun(f.directory, "on", { at: f.state.at, overnight: true })
  assert.equal(run.until - run.started, 480 * 60000)
  await f.step()
  f.state.at = run.until - 1
  assert.deepEqual(await f.keeper().overnight(), { sessionID: "ses_main", goal: "G1" })
  await f.advance(1)
  assert.equal(await f.keeper().overnight(), undefined)
  assert.match((await runReport(f.directory, f.state.at)).lines.join(" "), /Time budget reached/)
  assert.equal(f.state.sent.length, 0)
})

test("an open-ended run keeps counting past every preset, then pauses for lack of progress and can be stopped", async (t) => {
  const f = await fixture(t, { headless: false })
  const { run } = await controlRun(f.directory, "on", { at: f.state.at, overnight: true, minutes: 0, turns: 0, tokens: 0, retries: 2 })
  assert.equal(run.until, null)
  await f.step()
  const stored = await readKeeper(f.store)
  stored.run.used = 200
  await f.store.records("goal-keeper").write("current.json", stored)
  f.state.permissions.push({ sessionID: "ses_main" })
  await f.advance(2 * 86400000)
  assert.equal(f.state.sent.length, 0)
  f.state.permissions = []
  assert.equal((await f.advance(30000)).outcome, "sent")
  f.finish()
  f.state.messages.at(-1).info.tokens = { total: 100000001 }
  await f.advance(100)
  assert.equal((await f.advance(30000)).outcome, "sent")
  f.finish()
  await f.advance(100)
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.status, "paused")
  assert.match(report.lines.join(" "), /202\/unlimited automatic turns · 100,000,001\/unlimited budget tokens · 2\/2 without progress · no deadline/)
  assert.match(report.lines.join(" "), /no progress in 2/)
  assert.equal(await f.keeper().overnight(), undefined)
  await f.user("msg_again")
  assert.deepEqual(await f.keeper().overnight(), { sessionID: "ses_main", goal: "G1" })
  await controlRun(f.directory, "off", { at: f.state.at })
  await f.advance()
  assert.equal(f.state.sent.length, 2)
  assert.equal(await f.keeper().overnight(), undefined)
})

test("without a token cap, a long-running chat only reads back to its last counted page", async (t) => {
  const f = await fixture(t, { headless: false })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, minutes: 0, tokens: 0, turns: 0 })
  await f.step()
  await f.advance(30000)
  f.finish()
  f.state.messages.at(-1).info.tokens = { total: 17 }
  await f.advance(100)
  assert.equal((await readKeeper(f.store)).run.tokens, 17)
  const previous = f.state.messages.at(-1)
  const reads = []
  f.client.session.messages = async ({ query }) => {
    reads.push(query.before)
    return { data: query.before ? [previous] : f.state.messages.slice(3),
      response: { headers: new Headers({ "x-next-cursor": query.before ? "older" : "overlap" }) } }
  }
  assert.equal((await f.advance(30000)).outcome, "sent")
  f.finish()
  f.state.messages.at(-1).info.tokens = { total: 25 }
  await f.advance(100)
  assert.ok(reads.includes("overlap"))
  assert.ok(!reads.includes("older"))
  assert.equal((await readKeeper(f.store)).run.tokens, 42)
})

test("a capped run rechecks unfinished replies before skipping settled history on restart", async (t) => {
  const f = await fixture(t, { headless: false })
  const { run } = await controlRun(f.directory, "on", { at: f.state.at, overnight: true, tokens: 51 })
  const older = { info: { id: "msg_late", role: "assistant", sessionID: "ses_main", time: { created: run.started } }, parts: [] }
  const latest = { info: { id: "msg_ready", role: "assistant", sessionID: "ses_main",
    time: { created: run.started + 1, completed: run.started + 2 }, tokens: { total: 120, cache: { read: 100 } } }, parts: [] }
  let pages = 0
  f.client.session.messages = async ({ query }) => {
    if (query.before) {
      pages++
      return { data: [older] }
    }
    return { data: [latest], response: { headers: new Headers({ "x-next-cursor": "history" }) } }
  }
  await f.advance(100)
  assert.equal((await readKeeper(f.store)).run.tokens, 20)
  older.info.time.completed = f.state.at
  older.info.tokens = { input: 10, output: 20, cache: { read: 200 } }
  await f.advance(100)
  await f.advance(100)
  assert.equal(pages, 2, "revisit the old page once for late usage, then stop at the settled reply")
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.current.tokens, 50)
  assert.equal(report.current.cacheRead, 300)
  assert.equal((await f.advance(30000)).outcome, "sent")
  assert.equal(pages, 2)
})

test("a broken or missing deadline cannot make a finite run open-ended", async (t) => {
  const f = await fixture(t, { headless: false })
  const { updateGoal } = await import("../src/goal.js")
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true })
  for (const until of [null, undefined, f.state.at + 86500000]) {
    await updateGoal(f.directory, (ledger) => { ledger.goal.relentless.until = until })
    assert.match((await runReport(f.directory, f.state.at)).lines.join(" "), /limits or clock are invalid/)
    assert.equal(await f.keeper().overnight(), undefined)
  }
})

test("Relentless continues overnight after restart, rotates strategies and respects the unchanged-turn limit", async (t) => {
  const f = await fixture(t, { headless: false })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, retries: 3 })
  await f.step()
  for (let index = 0; index < 3; index++) {
    assert.equal((await f.advance(30000)).outcome, "sent")
    f.finish()
    await f.advance(10)
  }
  await f.advance()
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.status, "paused")
  assert.match(report.lines.join(" "), /no progress in 3/)
  assert.equal(report.current.used, 3)
  assert.equal(f.state.sent.length, 3)
  assert.equal(new Set(f.state.sent.map((item) => item.parts[0].text)).size, 3)
  await f.user("msg_resume")
  assert.equal((await f.advance(30000)).outcome, "sent")
  assert.equal((await readKeeper(f.store)).run.used, 4)
})

test("a cache-heavy manual turn leaves the first automatic turn available after restart and compaction", async (t) => {
  const f = await fixture(t, { headless: false, attach: true })
  const { run } = await controlRun(f.directory, "on", { at: f.state.at })
  const step = (index) => ({ info: { id: "msg_step_" + index, sessionID: "ses_main", role: "assistant", parentID: "msg_user",
    time: { created: run.started + 2 * index, completed: run.started + 2 * index + 1 }, finish: index === 14 ? "stop" : "tool-calls",
    tokens: { total: 302000, input: 1000, output: 500, reasoning: 500, cache: { read: 300000 } } }, parts: [] })
  f.state.messages.push(step(-1), ...Array.from({ length: 15 }, (_, index) => step(index)))
  await f.advance(100)
  await f.step()
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.status, "on", report.lines.join(" "))
  assert.equal(report.current.used, 0)
  assert.match(report.lines.join(" "), /30,000\/1,000,000 budget tokens/)
  assert.match(report.lines.join(" "), /4,500,000 cached input tokens excluded/)
  assert.match(report.lines.join(" "), /15 model replies \(15 in Main, 0 in child sessions\)/)
  const tools = goalTools({ client: f.client, directory: f.directory }, { workspace: f.directory })
  const status = JSON.parse(await tools.tools.workflow_goal_status.execute({}, { agent: "nurel", sessionID: "ses_main" }))
  assert.equal(status.keeper.tokens, 30000)
  assert.equal(status.keeper.excludedCacheReads, 4500000)
  f.state.messages.splice(1, 15)
  assert.equal((await f.advance(30000)).outcome, "sent")
  f.finish()
  f.state.messages.at(-1).info.tokens = { total: 970000 }
  await f.advance(100)
  await f.advance(30000)
  const stopped = await runReport(f.directory, f.state.at)
  assert.equal(stopped.current.tokens, 1000000)
  assert.equal(stopped.current.cacheRead, 4500000)
  assert.equal(stopped.status, "paused")
  assert.match(stopped.lines.join(" "), /Token budget reached/)
  assert.equal(f.state.sent.length, 1)
})

test("a run started before cache separation keeps its original token limit until restarted by the user", async (t) => {
  const { updateGoal } = await import("../src/goal.js")
  const f = await fixture(t, { headless: false })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, tokens: 50 })
  await updateGoal(f.directory, (ledger) => { delete ledger.goal.relentless.tokenBasis })
  await f.step()
  await f.advance(30000)
  f.finish()
  f.state.messages.at(-1).info.tokens = { total: 50, output: 10, cache: { read: 40 } }
  await f.advance(100)
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.status, "paused")
  assert.equal(report.current.tokens, 50)
  assert.match(report.lines.join(" "), /reported tokens \(cache included\)/)
  await controlRun(f.directory, "off", { at: f.state.at })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, tokens: 50 })
  await f.step()
  assert.equal((await f.advance(30000)).outcome, "sent")
  f.finish()
  f.state.messages.at(-1).info.tokens = { total: 50, output: 10, cache: { read: 40 } }
  await f.advance(100)
  assert.equal((await readKeeper(f.store)).run.tokens, 10)
})

test("the last check before sending keeps a child's usage even if the child disappears", async (t) => {
  const f = await fixture(t, { headless: false })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, tokens: 50 })
  await f.step()
  const child = { id: "ses_worker", parentID: "ses_main" }
  const replies = [{ info: { id: "msg_final", sessionID: child.id, role: "assistant", finish: "stop",
    time: { created: f.state.at, completed: f.state.at + 1 }, tokens: { total: 2050, cache: { read: 2000 } } }, parts: [] }]
  f.client.session.messages = async ({ path }) => ({ data: path.id === child.id ? replies : f.state.messages })
  let checks = 0
  f.state.beforeStatus = () => { if (++checks === 2) f.state.children.push(child) }
  await f.advance(30000)
  const saved = await readKeeper(f.store)
  assert.equal(saved.pending, null)
  assert.equal(saved.run.used, 0)
  assert.equal(saved.run.tokens, 50)
  assert.equal(saved.run.cacheRead, 2000)
  f.state.children = []
  await f.user("msg_continue")
  await f.advance(30000)
  assert.match((await readKeeper(f.store)).note, /Token budget reached/)
  assert.equal(f.state.sent.length, 0)
})

test("Relentless waits on unconfirmed usage, recovers when corrected and rejects damaged saved counts", async (t) => {
  const f = await fixture(t, { headless: false })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, tokens: 100 })
  await f.step()
  await f.advance(30000)
  f.finish()
  const info = f.state.messages.at(-1).info
  for (const tokens of [undefined, {}, { total: 50, cache: { read: -1 } }, { total: 50, cache: { read: 60 } }, { total: 50, input: 1.5 }]) {
    info.tokens = tokens
    await f.advance(30000)
    assert.match((await readKeeper(f.store)).note, /could not verify token usage/)
    assert.equal(f.state.sent.length, 1)
  }
  info.tokens = { total: 99 }
  await f.advance(100)
  const saved = await readKeeper(f.store)
  assert.equal(saved.run.tokens, 99)
  saved.run.counted = {}
  await f.store.records("goal-keeper").write("current.json", saved)
  await f.advance(30000)
  assert.match((await readKeeper(f.store)).note, /token counts are inconsistent/)
  assert.equal(f.state.sent.length, 1)
})

test("Relentless checks permission, token, time and automatic turn budgets across restarts", async (t) => {
  for (const limit of ["turns", "tokens", "minutes"]) {
    const f = await fixture(t, { headless: false })
    await controlRun(f.directory, "on", { at: f.state.at, overnight: true, minutes: 0, turns: 0, tokens: 0, [limit]: limit === "tokens" ? 36 : 1 })
    await f.step()
    f.state.permissions.push({ sessionID: "ses_question" })
    await f.advance(10000)
    assert.match((await readKeeper(f.store)).note, /permission/)
    f.state.permissions = []
    assert.equal((await f.advance(30000)).outcome, "sent")
    f.finish()
    f.state.messages.at(-1).info.tokens = { input: 20, output: 10, reasoning: 2, cache: { read: 6, write: 4 } }
    await f.advance(10)
    await f.advance(30000)
    await f.user("msg_again")
    await f.advance()
    const report = await runReport(f.directory, f.state.at)
    assert.equal(report.status, "paused")
    assert.match(report.lines.join(" "), /budget reached/)
    assert.equal(report.current.tokens, 36)
    assert.equal(report.current.cacheRead, 6)
    assert.equal(f.state.sent.length, 1)
  }
})

test("the goal relentless CLI applies explicit limits and refuses ignored or extra values", async (t) => {
  const f = await fixture(t)
  const cli = (...args) => spawnSync(process.execPath, [path.resolve("src/entry.js"), "goal", "relentless", ...args], { encoding: "utf8", cwd: f.directory })
  const start = cli("on", "--run-minutes", "25", "--turns", "7", "--tokens", "999", "--retries", "3", "--overnight")
  assert.equal(start.status, 0, start.stderr)
  assert.match(start.stdout, /overnight[\s\S]*0\/7 automatic turns · 0\/999 budget tokens · 0\/3 without progress · 25 min/)
  assert.match(cli().stdout, /Relentless on/)
  assert.notEqual(cli("clear", "--overnight").status, 0)
  assert.notEqual(cli("status", "--research").status, 0)
  assert.notEqual(cli("queue").status, 0)
  assert.notEqual(cli("off", "G1").status, 0)
  assert.match(cli("off").stdout, /Relentless off/)
  const research = cli("on", "--research", "--overnight", "--turns", "8")
  assert.equal(research.status, 0, research.stderr)
  assert.match(research.stdout, /Relentless Research on.*overnight[\s\S]*0\/8 automatic turns · 0\/4,000,000 budget tokens/)
  assert.equal((await loadGoal(f.directory)).goal.relentless.research, true)
  assert.match(cli().stdout, /Relentless Research on/)
  assert.equal(cli("off").status, 0)
  assert.notEqual(cli("on", "--retries", "0").status, 0)
  assert.match(cli("on", "--overnight").stdout, /overnight[\s\S]*0\/96 automatic turns · 0\/4,000,000 budget tokens · 0\/6 without progress · 480 min/)
  assert.ok(!(await loadGoal(f.directory)).goal.relentless.research)
  assert.equal(cli("off").status, 0)
  assert.match(cli("on", "--overnight", "--run-minutes", "0", "--turns", "0", "--tokens", "0").stdout,
    /0\/unlimited automatic turns · 0\/unlimited budget tokens · 0\/6 without progress · no deadline/)
  assert.match(cli("status").stdout, /no deadline/)
})

async function reviewFixture(t, options = {}) {
  const f = await fixture(t, { headless: false })
  const state = f.state
  const sessionID = "ses_audit"
  state.reviewer = async () => "code-review"
  f.client.session.create = async (request) => {
    const child = { id: sessionID, parentID: request.body.parentID, directory: request.query.directory, time: { created: state.at } }
    state.children.push(child)
    state.permission = request.body.permission
    return { data: child }
  }
  const main = f.client.session.promptAsync
  f.client.session.promptAsync = async (request) => {
    if (request.path.id !== sessionID) return main(request)
    state.audit = request.body
    return { data: null }
  }
  const answers = []
  f.client.session.messages = async (request) => ({ data: request.path.id === sessionID ? answers : state.messages })
  const inspect = (filePath, { status = "completed", truncated = false, entries, totalEntries = entries?.length, ...extra } = {}) => {
    const display = entries && { type: "directory", path: path.resolve(f.directory, filePath), entries, offset: 1, totalEntries, truncated }
    answers.push({ info: { id: "msg_tool_" + answers.length, role: "assistant", sessionID, agent: "code-review", parentID: state.audit.messageID, finish: "tool-calls",
      time: { created: state.at, completed: state.at + 1 }, tokens: { total: 10 }, ...extra },
      parts: [{ type: "tool", tool: "read", state: { status, input: { filePath }, output: "account lookup", metadata: { truncated, display }, time: { start: state.at, end: state.at + 1 } } }] })
    state.at += 2
  }
  const answer = (verdict = "pass", checked = ["C1"], extra = {}) => {
    answers.push({ info: { id: "msg_review", role: "assistant", sessionID, agent: "code-review", parentID: state.audit.messageID, finish: "stop",
      time: { created: state.at, completed: state.at + 1 }, tokens: { total: 50 }, ...extra },
      parts: [{ type: "text", text: JSON.stringify({ verdict, checked, summary: "Compared account lookup against the zero case" }) }] })
  }
  await setUserGoal(f.directory, "Verify account lookup", "ses_main")
  if (options.swarm) await setGoalSwarm(f.directory, true, shownGoal(await loadGoal(f.directory)))
  await applyCriterionChange(f.directory, { action: "add", payload: { text: "Verify zero" }, reason: "Coverage", by: "nurel" })
  const material = options.material ?? (options.research ? { files: ["account.js"] } : {})
  for (const file of material.files ?? []) await writeFile(path.join(f.directory, file), "export const account = 1")
  const evidence = () => recordEvidence(f.directory, { criterion: "C1", kind: "check", outcome: "pass", command: "npm test", summary: "Passed boundary cases", source: "observed", by: "nurel", ...material })
  await evidence()
  state.at = Date.now()
  await controlRun(f.directory, "on", { at: state.at, overnight: true, ...options })
  if (options.queue) await controlRun(f.directory, "queue", { saved: "G1", at: state.at })
  assert.ok((await goalFocus(f.store)).verificationPending)
  await f.step()
  assert.equal((await f.advance(30000)).outcome, "sent", (await readKeeper(f.store)).note)
  assert.ok(state.audit, "A separate review session must receive the final check")
  return { ...f, answer, evidence, inspect }
}

test("a separate read-only audit can pass on the last budgeted turn without sending another turn", async (t) => {
  const f = await reviewFixture(t, { turns: 1, tokens: 51 })
  assert.equal(f.state.audit.agent, "code-review")
  assert.match(f.state.audit.parts[0].text, /Verify account lookup.*Verify zero.*Passed boundary cases/)
  assert.equal(f.state.permission[0].action, "deny")
  assert.deepEqual(f.state.permission.slice(1).map((item) => item.permission), ["read", "glob", "grep", "list"])
  f.answer("pass", ["C1"], { tokens: { total: 1000050, cache: { read: 1000000 } } })
  await f.advance(100)
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.status, "verified", report.lines.join(" "))
  assert.equal(report.current.tokens, 50)
  assert.equal(report.current.cacheRead, 1000000)
  assert.match(report.lines.join(" "), /1 model reply \(0 in Main, 1 in child sessions\)/)
  assert.equal((await assessGoal(f.directory, await loadGoal(f.directory))).completionHold, undefined)
  await f.evidence()
  assert.equal((await runReport(f.directory, f.state.at)).status, "ended")
  assert.match((await goalFocus(f.store)).completionHold, /changed after verification/)
  await f.advance()
  assert.equal(f.state.sent.length, 0)
})

test("a run with no deadline finishes its independent review and hands off the queue after a day", async (t) => {
  const f = await reviewFixture(t, { queue: true, minutes: 0, tokens: 0, turns: 0 })
  f.state.at += 86400000
  f.answer()
  await f.advance(100)
  const ledger = await loadGoal(f.directory)
  assert.equal(ledger.goal.id, "G3", (await readKeeper(f.store)).note)
  assert.equal(ledger.goal.relentless.until, null)
  assert.deepEqual(ledger.goal.relentless.completed, ["G2"])
  await f.step()
  await f.advance(30000)
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.current.used, 2)
  assert.equal(report.current.tokens, 50)
  assert.equal(f.state.sent.length, 1)
})

test("the explicit queue advances only once and starts fresh criteria with the remaining budget", async (t) => {
  const f = await reviewFixture(t, { queue: true })
  const previous = await runReport(f.directory, f.state.at)
  assert.equal(previous.status, "reviewing")
  await assert.rejects(controlRun(f.directory, "queue", { saved: "G1" }), /already queued/)
  f.answer()
  await Promise.all([f.advance(100), f.step()])
  const ledger = await loadGoal(f.directory)
  assert.equal(ledger.goal.id, "G3", (await readKeeper(f.store)).note)
  assert.equal(ledger.goal.statement, "Finish all the work")
  assert.equal(ledger.goal.relentless.until, previous.run.until)
  assert.deepEqual(ledger.goal.relentless.completed, ["G2"])
  assert.equal(ledger.goal.relentless.queue.length, 0)
  assert.equal(ledger.criteria.length, 4)
  assert.ok(ledger.criteria.every((item) => !item.evidence.length))
  await f.step()
  await f.advance(30000)
  assert.equal((await readKeeper(f.store)).run.used, 2)
  assert.equal(f.state.sent.length, 1)
  assert.match(f.state.sent[0].parts[0].text, /Finish all the work/)
})

test("failed review feeds the findings back to Main and cannot advance the queue", async (t) => {
  const f = await reviewFixture(t, { queue: true })
  f.answer("fail")
  await f.advance(100)
  await f.advance(30000)
  assert.equal((await loadGoal(f.directory)).goal.id, "G2")
  assert.match(f.state.sent[0].parts[0].text, /Independent review failed.*zero case/)
  assert.equal(f.state.children.length, 1)
})

test("an incomplete, stale, interrupted or unrelated verdict cannot close the goal", async (t) => {
  for (const mode of ["incomplete", "stale", "interrupted", "unrelated", "expired"]) {
    const f = await reviewFixture(t, { queue: true })
    if (mode === "stale") await f.evidence()
    f.answer("pass", mode === "incomplete" ? [] : ["C1"],
      mode === "interrupted" ? { error: { name: "Aborted" } } : mode === "unrelated" ? { parentID: "msg_other" } : {})
    await f.advance(mode === "expired" ? (await loadGoal(f.directory)).goal.relentless.until - f.state.at : 301000)
    assert.equal((await loadGoal(f.directory)).goal.id, "G2", mode)
    assert.ok((await readKeeper(f.store)).paused, mode)
    assert.equal(f.state.children.length, 1)
  }
})

test("a changed saved template cannot replace the verified target, and the user can discard the queue", async (t) => {
  const f = await reviewFixture(t, { queue: true })
  const file = path.join(f.directory, ".nurel", "goals", "archive", "G1.json")
  const saved = JSON.parse(await readFile(file, "utf8"))
  saved.goal.statement = "Unexpected replacement"
  await writeFile(file, JSON.stringify(saved))
  f.answer()
  await f.advance(100)
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.status, "paused")
  assert.equal((await loadGoal(f.directory)).goal.id, "G2")
  assert.match(report.lines.join(" "), /queued goal changed/)
  await assert.rejects(controlRun(f.directory, "clear", { expected: "outdated" }), /run changed/)
  await controlRun(f.directory, "clear")
  assert.deepEqual((await loadGoal(f.directory)).goal.relentless.queue, [])
})

test("an overnight run meters urgent mail and relinquishes detached work on pause, expiry or an owner change", async (t) => {
  const f = await fixture(t, { headless: false })
  const task = await f.task()
  const actor = await f.store.actor({ sessionID: "ses_main", directory: f.directory })
  await sendMail(f.store, actor, { to: "coordinator", intent: "finding", body: "A decision needs attention", urgent: true }, { noticeTask: task.id })
  assert.equal(await f.keeper().overnight(), undefined)
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true, turns: 1 })
  assert.deepEqual(await f.keeper().overnight(), { sessionID: "ses_main", goal: "G1" })
  await f.step()
  await f.advance(30000)
  assert.match(f.state.sent[0].parts[0].text, /workflow_inbox/)
  assert.equal(await f.keeper().overnight(), undefined)
  f.finish()
  await f.advance(10)
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  await controlRun(f.directory, "off", { at: f.state.at })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true })
  await f.store.registerCoordinator({ sessionID: "ses_other", directory: f.directory })
  await f.keeper().user({ sessionID: "ses_other" }, { message: { role: "user", id: "msg_other", time: { created: f.state.at + 1 } }, parts: [{ type: "text", text: "New user input" }] })
  assert.equal(await f.keeper().overnight(), undefined)
  assert.match((await runReport(f.directory, f.state.at)).lines.join(" "), /owner changed/)
  await f.advance()
  assert.equal(f.state.sent.length, 1)
  await f.user("msg_return")
  await pauseTeam(f.store, { by: "user", reason: "Pause now" })
  assert.equal(await f.keeper().overnight(), undefined)
  await f.advance()
  assert.equal(f.state.sent.length, 1)
})

test("an overnight run still respects drafts, unconfirmed directions, idle uncertainty and a reversed clock", async (t) => {
  const draft = await fixture(t, { headless: false, attach: true, drafting: true })
  await controlRun(draft.directory, "on", { at: draft.state.at, overnight: true })
  await draft.step()
  await draft.advance()
  assert.match((await readKeeper(draft.store)).note, /draft/)
  assert.equal(draft.state.sent.length, 0)
  const f = await fixture(t, { headless: false })
  await controlRun(f.directory, "on", { at: f.state.at, overnight: true })
  f.state.statuses = undefined
  await f.step()
  await f.advance()
  assert.equal(f.state.sent.length, 0)
  f.state.statuses = {}
  await f.advance(-5000)
  const record = await readKeeper(f.store)
  assert.equal(record.paused, true)
  assert.match(record.note, /clock/)
  await f.advance()
  assert.equal(f.state.sent.length, 0)
})

test("a stationary blocker does not churn files or spend the quiet period while blocked", async (t) => {
  const f = await fixture(t)
  f.state.questions.push({ id: "que_one", sessionID: "ses_main" })
  await f.step()
  const saved = await readKeeper(f.store)
  const locks = () => readdir(path.join(f.store.directory, "locks")).then((names) => names.filter((name) => name.startsWith("store.lock.")).sort())
  const initial = await locks()
  for (let index = 0; index < 6; index++) await f.advance(60000)
  assert.deepEqual(await readKeeper(f.store), saved)
  assert.deepEqual(await locks(), initial)
  f.state.questions = []
  await f.step()
  assert.equal(f.state.sent.length, 0)
  await f.advance()
  assert.equal(f.state.sent.length, 1)
})

for (const situation of ["live", "unassigned", "overlap", "stopped", "foreign", "changed candidate", "permission"]) {
  test(`signed parallel work during independent review: ${situation}`, async (t) => {
    const { HOST } = await import("../src/lock.js")
    const { reviewIdentity } = await import("../src/team-review-record.js")
    const { recordDigest } = await import("../src/record-digest.js")
    const unassigned = situation === "unassigned"
    const f = await parallelPlan(t, situation === "overlap" ? { paths: ["src/api/app.js"] } : { provisional: unassigned, unassigned })
    const [task] = await f.store.tasks()
    const commit = "a".repeat(40)
    const candidate = { commit, tree: "b".repeat(40), writerCommit: "c".repeat(40), ref: `refs/nurel/candidates/${task.id}/${commit}`, files: ["src/api/app.js"] }
    const waiting = await f.store.transition(task.id, { revision: task.revision, state: "waiting-review", phase: "waiting-review", candidate })
    const id = `review-${"e".repeat(32)}`
    const snapshot = { role: "reviewer", agent: "check" }
    const review = { version: 2, id, taskID: task.id, coordinator: task.coordinator, directory: path.join(f.directory, ".nurel/reviews", id),
      round: 1, candidate, base: { commit: task.baseCommit, tree: task.baseTree }, baseReceiptID: null, artifacts: task.snapshot.team.artifacts ?? [],
      reviewer: { agent: "check", snapshot, snapshotDigest: recordDigest(snapshot) }, createdAt: f.state.at, sessionID: "ses_review",
      taskSnapshotDigest: task.snapshotDigest, taskDeadlineAt: task.deadlineAt }
    if (situation === "changed candidate") review.candidate = { ...candidate, commit: "d".repeat(40) }
    review.identityHash = reviewIdentity(review)
    await f.store.records("reviews").write(`${id}.json`, { ...review, candidate, identityHash: reviewIdentity({ ...review, candidate }) })
    const admitted = await f.store.transition(task.id, { revision: waiting.revision, state: "waiting-review", reviewID: id, counters: { reviewRounds: 1 } })
    await f.store.transition(task.id, { revision: admitted.revision, state: "reviewing", phase: "reviewing", reviewID: id })
    if (situation === "changed candidate") await f.store.records("reviews").write(`${id}.json`, review)
    await f.store.records("review-runners").write(`${id}.json`, { version: 1, reviewID: id, identityHash: review.identityHash,
      token: "test", pid: process.pid, host: HOST, status: "active", ...situation === "stopped" && { nativeStop: { status: "requested" } } })
    f.state.statuses.ses_worker = { type: "idle" }
    const sessionID = situation === "foreign" ? "ses_other" : review.sessionID
    f.state.children.push({ id: sessionID, parentID: "ses_main", time: { created: f.state.at } })
    f.state.statuses[sessionID] = { type: "busy" }
    if (unassigned) await f.store.records("milestones").write(task.id + ".json", { version: 1, taskID: task.id,
      entries: [{ by: "coder", commit: candidate.writerCommit, at: f.state.at, message: "Submitted baseline" }] })
    if (situation === "permission") f.state.permissions.push({ sessionID, id: "ask" })
    await f.step()
    await f.advance(31000)
    assert.equal(f.state.sent.length, situation === "live" || unassigned ? 1 : 0, (await readKeeper(f.store)).note)
    if (unassigned) assert.match(f.state.sent[0].parts[0].text, /workflow_plan_revise/)
    if (situation === "live") assert.match(f.state.sent[0].parts[0].text, /writer.*C2.*Add guide/)
  })
}

test("Research falls back to Main when no investigators fit, without duplicate bursts or spending a turn on placement", async (t) => {
  const f = await fixture(t)
  const calls = []
  f.state.swarm = (focus, session) => calls.push([focus.swarm.research, session])
  await controlRun(f.directory, "on", { research: true, at: f.state.at })
  f.state.questions = [{ sessionID: "ses_main" }]
  await f.step()
  assert.equal(calls.length, 0)
  f.state.questions = []
  f.state.at += 30000
  await Promise.all([f.step(), f.step()])
  assert.deepEqual(calls, [[true, "ses_main"]])
  assert.equal((await readKeeper(f.store)).run.used, 0)
  await f.advance(10000)
  assert.equal(calls.length, 1)
  assert.equal(f.state.sent.length, 1)
  assert.match(f.state.sent[0].parts[0].text, /Compare the evidence.*Inspect primary sources/)
  assert.doesNotMatch(f.state.sent[0].parts[0].text, /Start independent implementation|one owner per file/)
  assert.equal((await readKeeper(f.store)).run.used, 1)
})

test("research audit preserves the final assertion and observed exit of a long check", async (t) => {
  const command = "node -e 'const sample = " + JSON.stringify("x".repeat(360)) + "; process.exit(sample.length === 360 ? 0 : 1)'"
  const f = await reviewFixture(t, { research: true, material: { files: ["account.js"], command, observed: { exit: 0 } } })
  const prompt = f.state.audit.parts[0].text
  assert.match(prompt, /Skip \.nurel/)
  const evidence = JSON.parse(prompt.split("\n").at(-1)).criteria[0].evidence[0]
  assert.equal(evidence.command, command)
  assert.equal(evidence.exit, 0)
})

test("Research stops at its own goal boundary and keeps the shared queue budget", async (t) => {
  const f = await reviewFixture(t, { research: true, queue: true })
  assert.match(f.state.audit.parts[0].text, /Audit the research synthesis/)
  f.inspect(path.join(f.directory, "account.js"))
  f.answer()
  await f.advance(100)
  const report = await runReport(f.directory, f.state.at)
  assert.deepEqual(report.run.completed, ["G2"])
  assert.equal(report.run.research, undefined)
  assert.equal(report.current.used, 1)
  assert.equal((await goalFocus(f.store)).swarm, undefined)
})

test("Research cannot promote an unsupported verdict or advance the queue on out-of-scope, failed or late reads", async (t) => {
  const f = await reviewFixture(t, { research: true, queue: true, material: { files: ["account.js", "source.js"] } })
  f.inspect("source.js")
  f.inspect("account.js", { parentID: "msg_previous" })
  f.inspect("account.js", { agent: "nurel" })
  f.inspect("account.js", { status: "error" })
  f.answer()
  f.inspect("account.js")
  await f.advance(100)
  const report = await runReport(f.directory, f.state.at)
  assert.equal(report.run.passed, undefined)
  assert.equal(report.run.queue.length, 1)
  assert.match(report.current.feedback.summary, /unverified for C1.*account\.js.*fresh evidence/)
  await f.advance()
  assert.match(f.state.sent[0].parts[0].text, /unverified for C1/)
})

test("Research requires reviewable local material and supports independent checks of absent paths", async (t) => {
  for (const mode of ["no sources", "no read", "partial", "whole"]) {
    const f = await reviewFixture(t, { research: true, material: mode === "no sources" ? {} : { absent: ["old.js"] } })
    if (mode !== "no read") f.inspect(".", { entries: ["account.js"], truncated: mode === "partial" })
    f.answer()
    await f.advance(100)
    const report = await runReport(f.directory, f.state.at)
    if (mode === "whole") assert.equal(report.status, "verified")
    else assert.match(report.current.feedback.summary, mode === "no sources" ? /manifest/ : /nearest existing directory/)
  }
})

test("Research accepts a complete ancestor listing only when it proves a missing component", async (t) => {
  for (const mode of ["root", "nested", "parent exists", "wrong directory", "incomplete", "conflicting listing"]) {
    const f = await reviewFixture(t, { research: true, material: { absent: ["ui/image-model.js", "plugins/godot/index.js"] } })
    const present = ["nested", "parent exists", "conflicting listing"].includes(mode)
    if (present) await mkdir(path.join(f.directory, "ui"))
    const entries = [".nurel/", "visual-targets.js", ...(present ? ["ui/"] : [])]
    f.inspect(mode === "wrong directory" ? "ui-data" : ".", { entries, totalEntries: mode === "incomplete" ? entries.length + 1 : entries.length })
    if (mode === "nested") f.inspect("ui", { entries: [] })
    if (mode === "conflicting listing") f.inspect("ui", { entries: ["image-model.js"] })
    f.answer()
    await f.advance(100)
    const report = await runReport(f.directory, f.state.at)
    if (["root", "nested"].includes(mode)) assert.equal(report.status, "verified", mode)
    else assert.match(report.current.feedback.summary, /nearest existing directory.*ui\/image-model\.js/, mode)
  }
})

test("Research retains older active sources but excludes superseded files from the audit", async (t) => {
  const f = await fixture(t)
  const evidence = async (name, command) => {
    await writeFile(path.join(f.directory, name), "measured")
    await recordEvidence(f.directory, { criterion: "C1", kind: "check", outcome: "pass", command, summary: name, source: "observed", by: "nurel", files: [name] })
  }
  await setUserGoal(f.directory, "Compare five measurements", "ses_main")
  await applyCriterionChange(f.directory, { action: "add", payload: { text: "Verify all observations" }, reason: "Coverage", by: "nurel" })
  await evidence("retired.txt", "verify 1")
  for (let i = 1; i <= 5; i++) await evidence(`source-${i}.txt`, `verify ${i}`)
  await controlRun(f.directory, "on", { research: true })
  const audit = (await goalFocus(f.store)).criteria[0].audit
  assert.equal(audit.evidence.length, 4)
  assert.deepEqual(audit.files.map((file) => file.path).sort(), ["source-1.txt", "source-2.txt", "source-3.txt", "source-4.txt", "source-5.txt"])
})

test("unlimited Research pauses when reworded questions only produce more reports across restarts", async (t) => {
  const f = await fixture(t)
  await setUserGoal(f.directory, "Compare measurements", "ses_main")
  await applyCriterionChange(f.directory, { action: "add", payload: { text: "Inspect the values" }, reason: "Coverage", by: "nurel" })
  // Keep the simulated wake clock behind the real publication clock.
  f.state.at = Date.now() - 120000
  await controlRun(f.directory, "on", { research: true, overnight: true, at: f.state.at, minutes: 0, turns: 0, tokens: 0, retries: 2 })
  f.state.swarm = async (focus, sessionID) => {
    for (const { ticket } of swarmWork(focus, sessionID)) {
      const task = await f.store.createTask({ snapshot: { ...snapshot(), work: { kind: "plan" },
        goal: { version: 1, goal: focus.goal, serves: "C1", priority: "main", finish: "solid", at: f.state.at, swarm: ticket } },
        coordinator: { sessionID, directory: f.directory }, title: "Inspect", prompt: "Inspect values", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
      await f.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended", lastError: cancelRecord({ plan: true }) })
    }
  }
  await f.step()
  for (const wording of ["Compare both values", "Check the measurements"]) {
    await f.advance(6000)
    await f.advance(10000)
    await applyCriterionChange(f.directory, { action: "revise", payload: { criterion: "C1", text: wording }, reason: "Narrow the check", by: "nurel", automatic: true })
    f.finish()
    await f.advance(100)
  }
  assert.equal((await f.store.tasks()).length, 4)
  assert.equal((await readKeeper(f.store)).idleRounds, 2)
  assert.equal((await runReport(f.directory, f.state.at)).status, "paused")
  await f.advance(10000)
  assert.equal(f.state.sent.length, 2)
})

test("completed Research keeps a saved Swarm preference dormant", async (t) => {
  const f = await reviewFixture(t, { research: true, swarm: true })
  f.inspect("account.js")
  f.answer()
  await f.advance(100)
  const checked = await assessGoal(f.directory, await loadGoal(f.directory))
  assert.equal(goalSummary(checked).goal.relentless, "verified")
  assert.ok(checked.goal.swarm)
  assert.equal(goalSummary(checked).goal.swarm, undefined)
  assert.doesNotMatch(goalSnapshot(checked), /Start independent implementation|Research mode/)
  assert.equal((await goalFocus(f.store)).swarm, undefined)
  await assert.rejects(setGoalSwarm(f.directory, true, shownGoal(checked)), /run ended/)
  await controlRun(f.directory, "off")
  const stopped = await assessGoal(f.directory, await loadGoal(f.directory))
  assert.equal(goalSummary(stopped).goal.swarm, true)
  assert.doesNotMatch(goalSnapshot(stopped), /Start independent implementation/)
})
