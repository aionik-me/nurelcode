import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { createTaskRunner } from "../src/team-runner.js"
import { commitWork, createTaskWorktree, runGit, salvageWork } from "../src/team-worktree.js"
import { readInbox } from "../src/team-mail.js"
import { budgetChange, checkpointContinuation, checkpointDecision, continueAtCheckpoint, deadlineStopText, openWindow, readBudget, requestBudget, reviewCheckpoint, salvageNote, taskLimits, windowCheckpoint, WRAP_UPS } from "../src/team-budget.js"
import { budgetCeiling, updateTeam } from "../src/team-config.js"
import { validateRegistry } from "../src/registry.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

// A running task with its worktree, its coder's runner claim and a bound first input.
async function fixture(t, bounds = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-budget-")))
  removeLast(t, workspace)
  await runGit(workspace, ["init", "-q"])
  await runGit(workspace, ["config", "user.name", "Fixture"])
  await runGit(workspace, ["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/account.js"), "base\n")
  await runGit(workspace, ["add", "."])
  await runGit(workspace, ["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const oid = async (value) => (await runGit(workspace, ["rev-parse", value])).toString().trim()
  const frozen = snapshot()
  Object.assign(frozen.bounds, bounds)
  const created = await store.createTask({ coordinator, snapshot: frozen, title: "Model the ship", prompt: "Build the ship", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, created)
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_coder" })
  const running = await store.transition(created.id, { revision: bound.revision, state: "running", phase: "executing" })
  // The coder already spent part of its budget.
  await store.transition(created.id, { revision: running.revision, state: "running", counters: { modelRequests: 30, toolCalls: 40 } })
  const runner = createTaskRunner(store)
  const owner = await runner.acquire(created.id)
  t.after(() => runner.release(owner.ticket).catch(() => {}))
  const actor = { sessionID: "ses_coder", directory: created.worktree }
  let turn = 0
  const admit = async (kind) => {
    const admission = await runner.admit(owner.ticket, { kind, text: `Input ${++turn}`, system: "Frozen profile" })
    await runner.bind(actor, { partID: admission.payload.parts[0].id, messageID: `msg_user_${turn}` })
  }
  await admit("task")
  // The broker's save of a stopped coder's work (team-broker.js saveWork), recorded as it is asked.
  const saves = []
  // A turn that wrapped up at a budget completes as that checkpoint, and the broker decides once.
  const checkpoint = async (kind, calls) => {
    const active = (await runner.check(owner.ticket)).admission
    const completed = await runner.complete(owner.ticket, active.id, { assistantID: `msg_final_${turn}`, checkpoint: kind })
    const created = Date.now()
    const messages = async () => [{ info: { role: "assistant", time: { created } }, parts: calls.map(([tool, input]) => ({ type: "tool", tool, state: { status: "completed", input } })) }]
    const task = await store.task(completed.payload.taskID)
    const save = async (why) => { saves.push(why); return commitWork(workspace, task, `WIP: saved by NurelCode at its ${why}`) }
    const settings = { store, messages, ceiling: budgetCeiling(teamRegistry()), current: async () => ["running", "fixing"].includes((await store.task(task.id)).state), save }
    const decision = await continueAtCheckpoint(settings, task, completed)
    // Asked again (a status call, a reloaded root), the same checkpoint decides and sends nothing new.
    assert.deepEqual(await continueAtCheckpoint(settings, task, completed), decision)
    return { completed, decision, next: await checkpointContinuation(store, task, completed) }
  }
  return { store, task: created, admit, checkpoint, coordinator, workspace, saves }
}

test("a turn's requests wrap up at its step and request budgets, count again on a resumed turn, and a turn that ignores its wrap-ups is refused", () => {
  const task = { id: "task-1", snapshotDigest: "d", snapshot: { bounds: { steps: 3, modelRequests: 10, toolCalls: 40 } }, counters: { modelRequests: 4 } }
  const owner = { activeAdmissionID: "admission-a", token: "token-1" }
  const first = requestBudget(task, undefined, { owner, assistantID: "msg_1" })
  assert.equal(first.kind, undefined)
  assert.deepEqual(first.record.turn, { key: "admission-a:token-1", start: 4 }, "a new turn starts counting at its first request")
  let saved = first.record
  assert.deepEqual(requestBudget({ ...task, counters: { modelRequests: 5 } }, saved, { owner, assistantID: "msg_2" }), {}, "nothing to save mid-turn")
  const third = requestBudget({ ...task, counters: { modelRequests: 6 } }, saved, { owner, assistantID: "msg_3" })
  assert.equal(third.kind, "steps", "the third request of a three-step turn wraps it up")
  assert.deepEqual(third.record.limit, { turn: "admission-a:token-1", admissionID: "admission-a", assistantID: "msg_3", kind: "steps", count: 1 })
  saved = third.record
  assert.equal(requestBudget({ ...task, counters: { modelRequests: 7 } }, saved, { owner, assistantID: "msg_3" }).record.limit.count, 1, "a retried request is the same wrap-up")
  saved = requestBudget({ ...task, counters: { modelRequests: 7 } }, saved, { owner, assistantID: "msg_4" }).record
  assert.equal(saved.limit.count, WRAP_UPS)
  assert.deepEqual(requestBudget({ ...task, counters: { modelRequests: 8 } }, saved, { owner, assistantID: "msg_5" }), { kind: "steps", refused: true })
  assert.equal(requestBudget({ ...task, counters: { modelRequests: 8 } }, saved, { owner, assistantID: "msg_5", compaction: true }).refused, undefined, "a compaction is never a step to wrap up")
  const resumed = requestBudget({ ...task, counters: { modelRequests: 8 } }, saved, { owner: { ...owner, token: "token-2" }, assistantID: "msg_6" })
  assert.equal(resumed.kind, undefined, "a resumed turn counts its steps again, as the runtime does")
  assert.equal(requestBudget({ ...task, counters: { modelRequests: 9 } }, resumed.record, { owner: { ...owner, token: "token-2" }, assistantID: "msg_7" }).kind, "requests",
    "the last request the task may send wraps the turn up")
  assert.equal(requestBudget(task, { ...resumed.record, tools: "admission-a:token-2" }, { owner: { ...owner, token: "token-2" }, assistantID: "msg_8" }).kind, "tools",
    "a turn whose tool calls ran out wraps up")
  assert.equal(requestBudget(task, saved, { owner: { activeAdmissionID: "admission-b", token: "token-3" }, assistantID: "msg_9", runtimeNotice: true }).kind, "steps",
    "the runtime's own step-limit notice is a step checkpoint")
})

test("a checkpoint continues a coder that made progress, stops one that repeats itself with a notice to main, and holds the continuation cap", async (t) => {
  const { store, task, admit, checkpoint, coordinator, saves } = await fixture(t)
  // Turn 1: a file changed and new calls. Continued in a fresh turn, with one more original allowance ahead.
  await writeFile(path.join(task.worktree, "src/api/account.js"), "hull\n")
  const first = await checkpoint("steps", [["read", { filePath: "src/api/account.js" }], ["edit", { filePath: "src/api/account.js", oldString: "base", newString: "hull" }]])
  assert.equal(first.completed.checkpoint, "steps")
  assert.equal(first.decision.action, "continue")
  assert.equal(first.next, first.decision.body, "the broker starts the coder's next turn with the continuation")
  assert.match(first.next, /^Automatic team continuation 1 of 4: you reached your step budget for this turn; continue from where you stopped, with all your tools available again\. Your last state: last tool calls: read src\/api\/account\.js; edit src\/api\/account\.js; files changed and not committed: src\/api\/account\.js; last commit: none yet on this task\./)
  assert.match(first.next, /This task now allows 94 model requests and 296 tool calls in all\./)
  assert.equal((await readBudget(store, task)).used, 1)
  // Turn 2: nothing changed, and the same call over and over. Main hears why; no turn follows.
  await admit("mail")
  await timers.setTimeout(5)
  const second = await checkpoint("steps", Array(4).fill(["bash", { command: "blender -b ship.blend" }]))
  assert.deepEqual([second.decision.action, second.decision.reason, second.next], ["stop", "no-progress", undefined])
  assert.ok(second.decision.messageID, "the notice is delivered once")
  const [stopped] = (await readInbox(store, await store.actor(coordinator))).messages
  assert.match(stopped.body, new RegExp(`^Automatic team notice: backend task ${task.id} \\(Model the ship\\) reached its step budget for a turn and NurelCode did not continue it: it made no new commit, file change or new tool call since its last checkpoint \\(it repeated bash blender -b ship\\.blend 4 times\\)\\.`))
  assert.match(stopped.body, /It has used 30 of 94 model requests, 40 of 296 tool calls and 1 of 4 continuations; it is idle .* raise its budget with workflow_task_budget .* then send it workflow_message/)
  // Its uncommitted edit from turn 1 is committed once, before main hears, and the notice names that commit.
  const wip = (await runGit(task.worktree, ["rev-parse", "HEAD"])).toString().trim()
  assert.equal((await runGit(task.worktree, ["log", "-1", "--format=%s"])).toString().trim(), "WIP: saved by NurelCode at its checkpoint without progress")
  assert.match(stopped.body, new RegExp(`Its last state: last tool calls: .*; files changed and not committed: src/api/account\\.js; last commit: none yet on this task\\. NurelCode committed its uncommitted work as WIP ${wip.slice(0, 12)} \\(1 file: src/api/account\\.js\\)\\. It has used .*; it is idle and its work is on branch ${task.branch}\\.`))
  assert.equal((await readBudget(store, task)).baseline.head, wip, "NurelCode's own commit is the next checkpoint's baseline, not progress")
  // Main lowers its continuations to the one used; progress then still stops at the cap.
  const lowered = budgetChange(await store.task(task.id), await readBudget(store, task), { continuations: 1 }, budgetCeiling(teamRegistry()))
  await store.records("budgets").write(`${task.id}.json`, lowered.record)
  await admit("mail")
  await timers.setTimeout(5)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "deck\n")
  await runGit(task.worktree, ["commit", "-qam", "Hull shape"])
  const third = await checkpoint("requests", [["bash", { command: "blender -b ship.blend --render" }], ["read", { filePath: "src/api/account.js" }]])
  assert.deepEqual([third.decision.reason, third.next], ["cap", undefined])
  const [capped] = (await readInbox(store, await store.actor(coordinator))).messages
  assert.match(capped.body, /reached its task's model-request budget and NurelCode did not continue it: all 1 automatic continuations are used\. Its last state: .*last commit: [a-f0-9]{12} "Hull shape"\. It had no uncommitted work to save\. /)
  assert.equal((await runGit(task.worktree, ["log", "-1", "--format=%s"])).toString().trim(), "Hull shape", "nothing to save makes no commit")
  assert.deepEqual((await readBudget(store, task)).decisions.map((item) => [item.action, item.reason]), [["continue", null], ["stop", "no-progress"], ["stop", "cap"]])
  assert.deepEqual(saves, ["checkpoint without progress", "continuation budget"], "each stop saves once, however often it is asked")
})

test("checkpoint decisions: progress is a commit, changed files or two new calls; the user's ceiling stops a continuation", () => {
  const base = { modelRequests: 64, toolCalls: 256 }
  const budget = { steps: 32, modelRequests: 64, toolCalls: 256, continuations: 4, used: 0 }
  const ceiling = budgetCeiling(teamRegistry())
  const evidence = (calls, extra = {}) => ({ head: "a", base: "a", files: "clean", calls: calls.map((signature) => ({ signature, label: signature })), ...extra })
  const decide = (calls, extra, baseline = { head: "a", files: "clean", seen: ["s1"] }, counters = { modelRequests: 64, toolCalls: 100 }, limit = ceiling) =>
    checkpointDecision({ budget, baseline, evidence: calls === null ? extra : evidence(calls, extra), counters, base, ceiling: limit })
  assert.equal(decide(["s1", "s2", "s3"]).action, "continue", "two new distinct calls")
  assert.equal(decide(["s1", "s2", "s2", "s2"]).reason, "no-progress", "one new call repeated is a loop")
  assert.equal(decide(["s1"], { head: "b" }).action, "continue", "a new commit")
  assert.equal(decide([], { files: "edited" }).action, "continue", "changed files")
  const granted = decide(["s2", "s3"])
  assert.deepEqual([granted.used, granted.modelRequests, granted.toolCalls], [1, 128, 356], "one more original allowance ahead of what was used")
  assert.equal(decide(["s2", "s3"], {}, undefined, { modelRequests: 64, toolCalls: 100 }, { ...ceiling, modelRequests: 64 }).reason, "ceiling", "no room under the user's ceiling")
  assert.deepEqual(granted.baseline.seen, ["s1", "s2", "s3"], "the calls seen so far become the next baseline")
  // The user's team maxContinuations holds the task's own continuations; at both, the user's ceiling is named.
  assert.equal(decide(["s2", "s3"], {}, undefined, undefined, { ...ceiling, continuations: 0 }).reason, "max-continuations", "a ceiling of 0 continues nothing")
  assert.equal(checkpointDecision({ budget: { ...budget, used: 2 }, baseline: undefined, evidence: evidence(["s2", "s3"]), counters: { modelRequests: 64, toolCalls: 100 }, base, ceiling: { ...ceiling, continuations: 2 } }).reason, "max-continuations")
  assert.equal(checkpointDecision({ budget: { ...budget, continuations: 2, used: 2 }, baseline: undefined, evidence: evidence(["s2", "s3"]), counters: { modelRequests: 64, toolCalls: 100 }, base, ceiling }).reason, "cap", "the task's own budget, below the user's ceiling, is main's to raise")
})

test("main's budget change stays within the user's ceiling, which the user sets with team set", () => {
  const registry = validateRegistry(updateTeam(teamRegistry(), { "max-steps": "64", "max-continuations": "2" }))
  const ceiling = budgetCeiling(registry)
  assert.deepEqual(ceiling, { steps: 64, continuations: 2, modelRequests: 384, toolCalls: 1536, minutes: null }, "no time ceiling unless the user sets team maxTaskMinutes")
  const task = { id: "task-1", snapshotDigest: "d", snapshot: { bounds: { steps: 32, modelRequests: 64, toolCalls: 256 } }, counters: { modelRequests: 70, toolCalls: 90 } }
  assert.deepEqual(budgetChange(task, undefined, { steps: 64, continuations: 2, model_requests: 200 }, ceiling).record,
    { version: 1, taskID: "task-1", snapshotDigest: "d", steps: 64, continuations: 2, modelRequests: 200 })
  assert.match(budgetChange(task, undefined, { steps: 65 }, ceiling).refused, /steps 65 is above the user's ceiling of 64 \(team maxSteps\)\. Ask the user: they can raise it with nurelcode team set --max-steps N/)
  assert.match(budgetChange(task, undefined, { continuations: 3 }, ceiling).refused, /above the user's ceiling of 2 \(team maxContinuations\)/)
  assert.match(budgetChange(task, undefined, { model_requests: 60 }, ceiling).refused, /above the 70 this task already used/)
  assert.match(budgetChange(task, { version: 1, taskID: "task-1", snapshotDigest: "d", used: 2 }, { continuations: 1 }, ceiling).refused, /at least the 2 already used/)
  assert.match(budgetChange(task, undefined, {}, ceiling).refused, /at least one of/)
  assert.throws(() => validateRegistry(updateTeam(teamRegistry(), { "max-steps": "0" })), /team\.maxSteps/)
  assert.deepEqual(budgetCeiling(validateRegistry(updateTeam(registry, { "max-steps": "default", "max-continuations": "default" }))), budgetCeiling(teamRegistry()))
})

// Its time window, as the broker opens it for a turn, ended: back-dated rather than waited for.
async function endWindow(store, task) {
  const saved = await readBudget(store, task)
  await store.records("budgets").write(`${task.id}.json`, { ...saved, window: { ...saved.window, endsAt: Date.now() - 1 } })
}

test("the end of a coder's time window gives a progressing coder a fresh window and stops one without progress, at the cap or at the task's time limit", async (t) => {
  const { store, task } = await fixture(t, { windowMs: 600000 })
  const running = await store.task(task.id)
  const quiet = await store.signature()
  const window = await openWindow(store, running)
  assert.ok(window.endsAt - window.start === 600000, "a window lasts the agent's --timeout-ms")
  assert.notEqual(await store.signature(), quiet, "a window or budget change wakes the root's change-only sweep")
  assert.equal(await openWindow(store, running).then((open) => open.start), window.start, "a turn in the open window keeps it")
  // A file changed in the window: a fresh window, counted as a continuation.
  await writeFile(path.join(task.worktree, "src/api/account.js"), "hull\n")
  await endWindow(store, running)
  const extended = await windowCheckpoint({ store, messages: async () => [], ceiling: budgetCeiling(teamRegistry()) }, running)
  assert.equal(extended.action, "extend")
  const after = await readBudget(store, running)
  assert.equal(after.used, 1)
  assert.ok(after.window.endsAt > Date.now() + 590000)
  // Nothing new in the next window but one call over and over: stopped, and why.
  await endWindow(store, running)
  const looping = [{ info: { role: "assistant", time: { created: Date.now() } }, parts: Array(3).fill({ type: "tool", tool: "bash", state: { status: "completed", input: { command: "blender -b ship.blend" } } }) }]
  const stopped = await windowCheckpoint({ store, messages: async () => looping, ceiling: budgetCeiling(teamRegistry()) }, running)
  assert.deepEqual([stopped.action, stopped.reason, stopped.repeated?.count], ["stop", "no-progress", 3])
  assert.equal((await readBudget(store, running)).stopped.reason, "no-progress")
  const text = deadlineStopText(running, stopped, { commit: "a".repeat(40), files: ["src/api/account.js"], outside: ["src/other.js"] }, budgetCeiling(teamRegistry()))
  assert.match(text, /^Task deadline reached: backend task task-\w+ \(Model the ship\) reached the end of its time window \(10 min, from the agent's --timeout-ms or workflow_task_budget minutes; .*\) without progress in that window: no new commit, file change or new tool call \(it repeated bash blender -b ship\.blend 3 times\)\. NurelCode committed its uncommitted work as WIP aaaaaaaaaaaa \(1 file: src\/api\/account\.js\)\. 1 changed file outside its paths stayed uncommitted: src\/other\.js\. It is stopped, not ended; .* Next: workflow_task_resume continues it in a fresh window/)
  // The next turn (main resumed it) opens a fresh window and clears the stop.
  const reopened = await openWindow(store, running)
  assert.ok(reopened.start > window.start)
  assert.equal((await readBudget(store, running)).stopped, undefined)
  // With its continuations used, progress no longer earns a window.
  const capped = budgetChange(running, await readBudget(store, running), { continuations: 1 }, budgetCeiling(teamRegistry()))
  await store.records("budgets").write(`${task.id}.json`, capped.record)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "deck\n")
  await endWindow(store, running)
  assert.equal((await windowCheckpoint({ store, messages: async () => [], ceiling: budgetCeiling(teamRegistry()) }, running)).reason, "cap")
  // Close to the task's time limit no fresh window fits.
  const late = await fixture(t, { windowMs: 120000, timeoutMs: 180000 })
  const lateTask = await late.store.task(late.task.id)
  await openWindow(late.store, lateTask)
  await writeFile(path.join(late.task.worktree, "src/api/account.js"), "mast\n")
  await endWindow(late.store, lateTask)
  t.mock.method(Date, "now", () => lateTask.deadlineAt - 30000)
  assert.equal((await windowCheckpoint({ store: late.store, messages: async () => [], ceiling: budgetCeiling(teamRegistry()) }, lateTask)).reason, "task-limit")
})

test("the user's team maxContinuations holds a coder's fresh windows too: at it a progressing coder is stopped, and raising it is the user's decision", async (t) => {
  const { store, task } = await fixture(t, { windowMs: 600000 })
  const running = await store.task(task.id)
  await openWindow(store, running)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "hull\n")
  await endWindow(store, running)
  const ceiling = budgetCeiling(validateRegistry(updateTeam(teamRegistry(), { "max-continuations": "0" })))
  const stopped = await windowCheckpoint({ store, messages: async () => [], ceiling }, running)
  assert.deepEqual([stopped.action, stopped.reason], ["stop", "max-continuations"], "progress earns no window past the user's ceiling")
  assert.equal((await readBudget(store, running)).stopped.reason, "max-continuations")
  assert.match(deadlineStopText(running, stopped, { files: [], outside: [] }, ceiling),
    /\) and the user's ceiling allows it no more fresh windows \(team maxContinuations 0; it has used 0\)\. It had no uncommitted work to save\. .* Next: workflow_task_resume continues it in a fresh window; it gets no further fresh window after that one unless the user raises team maxContinuations \(nurelcode team set --max-continuations N\), which is the user's decision: workflow_task_budget cannot raise continuations past it/)
  assert.equal(taskLimits(running, await readBudget(store, running), ceiling).continuations,
    "0 of 0 used (workflow_task_budget continuations, up to team maxContinuations 0, which holds this task's 4 to 0)")
})

test("at a window's end team settings that cannot be read hold the coder to the last ceiling confirmed for it, named as such; with none it gets no fresh window", async (t) => {
  const { store, task } = await fixture(t, { windowMs: 600000 })
  const running = await store.task(task.id)
  const unread = "Unexpected end of JSON input"
  const edit = async (text) => { await writeFile(path.join(task.worktree, "src/api/account.js"), text); await endWindow(store, running) }
  // No ceiling was ever confirmed for it: no fresh window, and the stop says why.
  await openWindow(store, running)
  await edit("hull\n")
  const none = await windowCheckpoint({ store, messages: async () => [], unread }, running)
  assert.deepEqual([none.action, none.reason, none.unread, none.ceiling], ["stop", "unread-settings", unread, undefined])
  assert.match(deadlineStopText(running, none, { files: [], outside: [] }, none.ceiling),
    /\) and NurelCode could not read the team settings \(Unexpected end of JSON input\) and never read a ceiling for this task, so it gave it no fresh window\. It had no uncommitted work to save\. .* Next: workflow_task_resume continues it in a fresh window; once the team settings read again/)
  // Resumed, and the settings read again: their ceiling (team maxContinuations 1) is confirmed, and progress earns a window.
  await openWindow(store, running)
  await edit("deck\n")
  const one = budgetCeiling(validateRegistry(updateTeam(teamRegistry(), { "max-continuations": "1" })))
  assert.equal((await windowCheckpoint({ store, messages: async () => [], ceiling: one }, running)).action, "extend")
  assert.equal((await readBudget(store, running)).ceiling.continuations, 1)
  // Unreadable again: the confirmed 1 holds, never the default 8.
  await edit("mast\n")
  const held = await windowCheckpoint({ store, messages: async () => [], unread }, running)
  assert.deepEqual([held.reason, held.ceiling.continuations], ["max-continuations", 1])
  const text = deadlineStopText(running, held, { files: [], outside: [] }, held.ceiling)
  assert.match(text, /\) and the last ceiling NurelCode read for this task \(at [\d-]+ [\d:]+ UTC\) allows it no more fresh windows \(team maxContinuations 1; it has used 1\)\. NurelCode could not read the team settings \(Unexpected end of JSON input\), so it used the last ceiling it read for this task, at [\d-]+ [\d:]+ UTC: team maxSteps \d+, maxContinuations 1\./)
  assert.doesNotMatch(text, /the user's ceiling allows/)
})

test("while the team settings cannot be read, task limits show the task's confirmed ceiling as last confirmed, and with none, no continuation", async (t) => {
  const { store, task } = await fixture(t)
  const running = await store.task(task.id)
  const unread = "Unexpected end of JSON input"
  const confirmed = { ...budgetCeiling(validateRegistry(updateTeam(teamRegistry(), { "max-continuations": "0", "max-steps": "96" }))), at: Date.parse("2026-10-25T03:00:00Z") }
  const limits = taskLimits(running, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, ceiling: confirmed }, confirmed, unread)
  assert.equal(limits.continuations, "0 of 0 used (workflow_task_budget continuations, up to team maxContinuations 0 (last confirmed), which holds this task's 4 to 0)")
  assert.equal(limits.ceiling, "NurelCode could not read the team settings (Unexpected end of JSON input), so the task is held to the last ceiling NurelCode confirmed for it, at 2026-10-25 03:00 UTC: team maxSteps 96, maxContinuations 0.")
  const none = taskLimits(running, undefined, undefined, unread)
  assert.equal(none.continuations, "0 of 0 used (workflow_task_budget continuations, up to team maxContinuations unknown (the team settings could not be read), which holds this task's 4 to 0)")
  assert.match(none.ceiling, /no ceiling was ever confirmed for this task, and its next checkpoint stops it without continuing it\.$/)
  assert.equal(taskLimits(running, undefined, budgetCeiling(teamRegistry())).ceiling, undefined, "settings that read name no fallback")
})

test("a request near its window's end asks the coder once to commit, and main's minutes move the open window within the task's time limit", () => {
  const now = 1_000_000_000_000
  const task = { id: "task-1", snapshotDigest: "d", deadlineAt: now + 3600000, snapshot: { bounds: { steps: 32, modelRequests: 64, toolCalls: 256, timeoutMs: 10800000, windowMs: 1800000 } }, counters: { modelRequests: 3, toolCalls: 4 } }
  const owner = { activeAdmissionID: "admission-a", token: "token-1" }
  const saved = { version: 1, taskID: "task-1", snapshotDigest: "d", turn: { key: "admission-a:token-1", start: 0 }, window: { start: now - 1710000, endsAt: now + 90000, head: "h", files: "f", warned: false } }
  const warned = requestBudget(task, saved, { owner, assistantID: "msg_1", now })
  assert.equal(warned.warn, 2)
  assert.equal(warned.record.window.warned, true)
  assert.deepEqual(requestBudget(task, warned.record, { owner, assistantID: "msg_2", now: now + 1000 }), {}, "once per window")
  const ceiling = budgetCeiling(validateRegistry(updateTeam(teamRegistry(), { "max-task-minutes": "180" })))
  assert.match(budgetChange(task, saved, { minutes: 200 }, ceiling, now).refused, /minutes 200 is above the user's ceiling of 180 \(team maxTaskMinutes\)\. Ask the user: they can raise it with nurelcode team set --max-task-minutes N/)
  const longer = budgetChange(task, saved, { minutes: 45 }, ceiling, now).record
  assert.equal(longer.windowMs, 2700000)
  assert.equal(longer.window.endsAt, now + 2700000, "the open window now ends 45 minutes from now")
  assert.equal(budgetChange(task, saved, { minutes: 120 }, ceiling, now).record.window.endsAt, task.deadlineAt - 60000, "never past the task's time limit, less its stop margin")
  // A coder without a window the user set has none for main to add.
  const windowless = { ...task, snapshot: { bounds: { steps: 32, modelRequests: 64, toolCalls: 256, timeoutMs: 2147483647, timeLimited: false } } }
  assert.match(budgetChange(windowless, undefined, { minutes: 30 }, budgetCeiling(teamRegistry()), now).refused, /has no time window: time alone never stops it/)
})

test("NurelCode commits a stopped coder's work within its paths, and a new task continues an ended one's committed work", async (t) => {
  const { store, task, workspace } = await fixture(t)
  await writeFile(path.join(task.worktree, "src/api/account.js"), "runway\n")
  await writeFile(path.join(task.worktree, "src/api/lights.js"), "export const lights = 1\n")
  await writeFile(path.join(task.worktree, "src/other.js"), "outside the task's paths\n")
  const running = await store.task(task.id)
  const saved = await commitWork(workspace, running, "WIP: saved by NurelCode")
  assert.deepEqual(saved.files.sort(), ["src/api/account.js", "src/api/lights.js"])
  assert.deepEqual(saved.outside, ["src/other.js"])
  assert.equal((await runGit(task.worktree, ["log", "-1", "--format=%H %s"])).toString().trim(), `${saved.commit} WIP: saved by NurelCode`)
  assert.deepEqual(await commitWork(workspace, running, "WIP: again"), { files: [], outside: ["src/other.js"] }, "nothing left to save")
  // The task ends; a new task for the same work starts from what it committed.
  await rm(path.join(task.worktree, "src/other.js"))
  const ended = await store.transition(task.id, { revision: running.revision, state: "cancelled", phase: "ended" })
  const next = await store.createTask({ coordinator: { sessionID: "ses_main", directory: workspace }, snapshot: snapshot(), title: "Model the ship, continued", prompt: "Finish the ship",
    baseCommit: ended.baseCommit, baseTree: ended.baseTree })
  await createTaskWorktree(workspace, next)
  const salvaged = await salvageWork(workspace, ended, next)
  assert.deepEqual([salvaged.files.sort(), salvaged.outside, salvaged.rejected, salvaged.commit, salvaged.error], [["src/api/account.js", "src/api/lights.js"], [], [], saved.commit, undefined])
  assert.equal(await readFile(path.join(next.worktree, "src/api/lights.js"), "utf8"), "export const lights = 1\n")
  assert.match((await runGit(next.worktree, ["status", "--porcelain"])).toString(), / M src\/api\/account\.js\n\?\? src\/api\/lights\.js/, "uncommitted, for its coder to finish")
  assert.match(salvageNote({ status: "applied", ...salvaged }, ended), /^This task continues task task-\w+ \(Model the ship\): its committed work is already in your worktree, uncommitted \(2 files: .*\)\. Check it, finish the task, then commit\.$/)
  // A file that no longer applies leaves the rest of the work: the new task's own change to it stays
  // as it is, and the carry names that file with git's reason, for its coder to redo.
  const clash = await store.createTask({ coordinator: { sessionID: "ses_main", directory: workspace }, snapshot: snapshot("other"), title: "Clash", prompt: "Clash",
    baseCommit: ended.baseCommit, baseTree: ended.baseTree })
  await createTaskWorktree(workspace, clash)
  await writeFile(path.join(clash.worktree, "src/api/account.js"), "different\n")
  const partial = await salvageWork(workspace, ended, clash)
  assert.deepEqual([partial.files, partial.rejected.map((item) => item.file), partial.error], [["src/api/lights.js"], ["src/api/account.js"], undefined])
  assert.match(partial.rejected[0].reason, /src\/api\/account\.js: patch does not apply/)
  assert.equal(await readFile(path.join(clash.worktree, "src/api/account.js"), "utf8"), "different\n", "the new task's own change is never written over")
  assert.equal(await readFile(path.join(clash.worktree, "src/api/lights.js"), "utf8"), "export const lights = 1\n")
  assert.match(salvageNote({ status: "partial", ...partial }, ended), /^This task continues task task-\w+ \(Model the ship\): part of its committed work is already in your worktree, uncommitted \(1 file: src\/api\/lights\.js\)\. 1 of its files did not come in, as it no longer applies here, and your worktree keeps its own version: src\/api\/account\.js \([^)]*patch does not apply\)\. Read what you need with git show [a-f0-9]{12}:PATH and redo it here\. Check it, finish the task, then commit\.$/)
  // Main changed a file of that work since it started (a task merged meanwhile): a task on the newer
  // main gets the rest and redoes that file on top of main's version.
  await writeFile(path.join(workspace, "src/api/account.js"), "main moved on\n")
  await runGit(workspace, ["commit", "-qam", "main changes the account"])
  const head = async (revision) => (await runGit(workspace, ["rev-parse", revision])).toString().trim()
  const later = await store.createTask({ coordinator: { sessionID: "ses_main", directory: workspace }, snapshot: snapshot("later"), title: "Later", prompt: "Later",
    baseCommit: await head("HEAD"), baseTree: await head("HEAD^{tree}") })
  await createTaskWorktree(workspace, later)
  const carried = await salvageWork(workspace, ended, later)
  assert.deepEqual([carried.files, carried.rejected.map((item) => item.file), carried.error], [["src/api/lights.js"], ["src/api/account.js"], undefined])
  assert.equal(await readFile(path.join(later.worktree, "src/api/account.js"), "utf8"), "main moved on\n")
  // Nothing that applies: none of it came in, and each file is named.
  const none = salvageNote({ status: "failed", files: [], outside: [], rejected: partial.rejected, commit: partial.commit }, ended)
  assert.match(none, /^This task continues task task-\w+ \(Model the ship\), whose work is on branch nurel-\w+: none of it came into your worktree\. 1 of its files did not come in, .*src\/api\/account\.js \(/)
})

test("task status explains every limit in plain words, the setup's own bound included", async (t) => {
  const { store, task } = await fixture(t, { windowMs: 600000 })
  const running = await store.task(task.id)
  const ceiling = budgetCeiling(validateRegistry(updateTeam(teamRegistry(), { "max-task-minutes": "180" })))
  const limits = taskLimits(running, undefined, ceiling)
  assert.match(limits.timeWindow, /^10 min windows \(the agent's --timeout-ms, set by the user; workflow_task_budget minutes changes it, up to team maxTaskMinutes 180\)\. At a window's end a coder that made progress gets a fresh one/)
  assert.match(limits.timeLimit, /after its start \(team maxTaskMinutes when it started, or the agent's --timeout-ms if longer\); nothing extends it/)
  // A default coder: no window and no time limit.
  const open = await fixture(t, { timeoutMs: 2147483647, timeLimited: false })
  const unlimited = taskLimits(await open.store.task(open.task.id), undefined, budgetCeiling(teamRegistry()))
  assert.match(unlimited.timeWindow, /^none: time alone never stops this coder/)
  assert.match(unlimited.timeLimit, /^none: no team maxTaskMinutes is set/)
  assert.equal(limits.setup, "done: its coder session exists")
  const queued = { ...running, sessionID: null }
  assert.equal(taskLimits(queued, undefined, budgetCeiling(teamRegistry())).setup,
    "its setup command may run 10 min (team setupTimeoutMs) from when it starts; one that runs longer is stopped, and its coder starts with its output. A wait for a machine slot, or a restart, never ends the task")
  assert.match(limits.modelRequests, /^30 of 64 used/)
})

test("L65 Item 2: budgetChange validates effort against current live capabilities for frozen route identity and handles default truthfully", async () => {
  const { liveEffortProfile } = await import("../src/effort-policy.js")
  const { writerParams } = await import("../src/team-writer.js")
  const gateway = { kind: "nurel", baseURL: "http://gateway.test:8088/v1", apiKeyEnv: "NUREL_CONNECT_KEY" }
  const frozenModel = { id: "@coder", gateway: { role: "coder", serves: "glm" }, effort: { levels: ["low", "high", "max"], default: "max" } }
  const taskStaleMax = {
    id: `task-${"a".repeat(32)}`, snapshotDigest: "b".repeat(64),
    counters: { modelRequests: 2, toolCalls: 1 },
    snapshot: {
      effort: "max",
      bounds: { steps: 12, modelRequests: 20, toolCalls: 40, continuations: 2, timeoutMs: 3600000 },
      model: { providerID: "nurel", alias: "coder", upstreamID: "@coder", provider: { ...gateway, models: { coder: frozenModel } } },
    },
  }
  const ceiling = { steps: 40, continuations: 4, modelRequests: 100, toolCalls: 200, minutes: 120 }

  // Live registry updated capabilities for the SAME frozen route identity to ["low", "medium", "high", "xhigh"].
  const liveModelXhigh = { id: "@coder", gateway: { role: "coder", serves: "glm" }, effort: { levels: ["low", "medium", "high", "xhigh"], default: "high" } }
  const liveRegistry = { providers: { nurel: { ...gateway, models: { coder: liveModelXhigh } } } }
  const live = liveEffortProfile(liveRegistry, taskStaleMax.snapshot.model)
  assert.deepEqual(live?.levels, ["low", "medium", "high", "xhigh"])

  // Accepts xhigh under live capabilities and refuses stale max.
  const okXhigh = budgetChange(taskStaleMax, undefined, { effort: "xhigh" }, ceiling, Date.now(), { effortProfile: live })
  assert.equal(okXhigh.record?.effort, "xhigh")
  assert.ok(budgetChange(taskStaleMax, undefined, { effort: "max" }, ceiling, Date.now(), { effortProfile: live }).refused)
  const outXhigh = { options: {} }
  writerParams({ ...taskStaleMax, snapshot: { ...taskStaleMax.snapshot, effort: okXhigh.record.effort } }, outXhigh, { effortProfile: live })
  assert.equal(outXhigh.options.reasoningEffort, "xhigh")

  // effort: "default" falls back to model default ("default") when frozen "max" is unsupported,
  // and keeps the starting level ("high") when that starting level remains valid!
  const resetUnsupported = budgetChange(taskStaleMax, okXhigh.record, { effort: "default" }, ceiling, Date.now(), { effortProfile: live })
  assert.equal(resetUnsupported.record?.effort, "default", "unsupported frozen max must reset to model default, not reapply max")
  const outDefault = { options: {} }
  writerParams({ ...taskStaleMax, snapshot: { ...taskStaleMax.snapshot, effort: resetUnsupported.record.effort } }, outDefault, { effortProfile: live })
  assert.equal(outDefault.options.reasoningEffort, undefined, "model default must not send stale max")

  const taskValidHigh = { ...taskStaleMax, snapshot: { ...taskStaleMax.snapshot, effort: "high" } }
  const resetValid = budgetChange(taskValidHigh, okXhigh.record, { effort: "default" }, ceiling, Date.now(), { effortProfile: live })
  assert.equal(resetValid.record?.effort, "high", "valid frozen starting level is preserved on effort: default")

  // When live gateway role now omits capabilities (e.g. fallback dropped them), liveEffortProfile returns undefined:
  // named levels are refused, effort: "default" resets to "default", and writerParams sends no reasoningEffort.
  const liveRegistryNoCaps = { providers: { nurel: { ...gateway, models: { coder: { id: "@coder", gateway: { role: "coder", serves: "glm" } } } } } }
  const liveNone = liveEffortProfile(liveRegistryNoCaps, taskStaleMax.snapshot.model)
  assert.equal(liveNone, undefined)
  assert.ok(budgetChange(taskStaleMax, undefined, { effort: "high" }, ceiling, Date.now(), { effortProfile: liveNone }).refused)
  const resetNone = budgetChange(taskStaleMax, undefined, { effort: "default" }, ceiling, Date.now(), { effortProfile: liveNone })
  assert.equal(resetNone.record?.effort, "default")
  const outNone = { options: {} }
  writerParams({ ...taskStaleMax, snapshot: { ...taskStaleMax.snapshot, effort: resetNone.record.effort } }, outNone, { effortProfile: liveNone })
  assert.equal(outNone.options.reasoningEffort, undefined)

  // Different route identity (different baseURL) must NOT adopt another route's capabilities.
  const movedRegistry = { providers: { nurel: { ...gateway, baseURL: "http://other.test:8088/v1", models: { coder: liveModelXhigh } } } }
  assert.deepEqual(liveEffortProfile(movedRegistry, taskStaleMax.snapshot.model)?.levels, ["low", "high", "max"])
})

test("L71 #5: budgetChangeNote tells coordinator in one sentence that a checkpoint-stopped task is still stopped and names workflow_task_resume", async () => {
  const { budgetChangeNote } = await import("../src/team-budget.js")
  const task = {
    id: `task-${"c".repeat(32)}`, snapshotDigest: "d".repeat(64),
    state: "running", phase: "executing", candidate: null, deadlineAt: Date.now() + 600000,
    counters: { modelRequests: 2, toolCalls: 1 },
    snapshot: { bounds: { steps: 12, modelRequests: 20, toolCalls: 40, continuations: 1, timeoutMs: 3600000 } },
  }
  const ceiling = { steps: 40, continuations: 4, modelRequests: 100, toolCalls: 200, minutes: 120 }
  const stop = { admissionID: "adm-1", sequence: 2, writeEpoch: 0, checkpoint: "steps", reason: "cap", at: Date.now() }
  const stillExhausted = budgetChangeNote(task, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, used: 1, continuations: 1 }, ceiling, { steps: 20 }, stop)
  assert.match(stillExhausted, /still stopped at its checkpoint \(cap\)/)
  assert.match(stillExhausted, /continuations.*exhausted/i)
  const raised = budgetChangeNote(task, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, used: 1, continuations: 3 }, ceiling, { continuations: 3 }, stop)
  assert.match(raised, new RegExp(`^Task ${task.id} is still stopped at its checkpoint \\(cap\\) and did not resume automatically; call workflow_task_resume with task_id "${task.id}" to continue it now\\.$`))
})

test("review checkpoints flag repeated inspection or large batches without replacing the final verdict request", () => {
  const calls = Array.from({ length: 16 }, (_, i) => ({ function: { name: "read", arguments: JSON.stringify({ offset: i * 200 }) } }))
  const messages = [{ role: "assistant", tool_calls: calls }]
  assert.equal(reviewCheckpoint(7, 64, messages), undefined)
  assert.match(reviewCheckpoint(8, 64, messages), /16 tool calls/)
  const repeated = [{ tool_calls: Array(3).fill(calls[0]) }]
  assert.match(reviewCheckpoint(5, 64, repeated), /same check/)
  assert.equal(reviewCheckpoint(64, 64, repeated), undefined)
  assert.equal(reviewCheckpoint(8, 64, []), undefined)
})
