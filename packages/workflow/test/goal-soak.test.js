import { test } from "node:test"
import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { applyCriterionChange, goalMet, loadGoal, recordEvidence, setUserGoal } from "../src/goal.js"
import { directionLabel, focusLine, followUpRefusal, goalFocus, goalLink, taskGoalRefusal } from "../src/goal-focus.js"
import { goalTools } from "../src/goal-tools.js"
import { recheckGoal } from "../src/goal-recheck.js"
import { runBoundedCommand } from "../src/team-command.js"
import { teamStore } from "../src/team-store.js"
import { readTeamView } from "../src/team-view.js"
import { teamPanel } from "../src/team-panel.js"
import { goalStateReader } from "../src/ui/goal-state.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

// Long-running goals, deterministically: a stand-in main admits tasks through goal admission
// (goalFocus, taskGoalRefusal, goalLink, as workflow_task_start does), a stand-in coder's merge
// writes its files into the main checkout and moves the task to merged in the real team store,
// NurelCode re-runs the goal's recorded checks in real processes after every merge
// (src/goal-recheck.js), and main records what it checked with real runs. No model and no mocks:
// what is under test decides every start. A run must end, either with the goal met or with the
// team paused for the user's direction and main told what to report, never by running on.

const node = JSON.stringify(process.execPath)
// A check that passes when the file holds the word and does not say "broken".
const CHECK = "const fs = require('fs'); const [file, word] = process.argv.slice(2); let text = ''; try { text = fs.readFileSync(file, 'utf8') } catch {} process.exit(text.includes(word) && !text.includes('broken') ? 0 : 1)\n"
// Rounds a run may take at most: far more than either converging run needs, so reaching it is a failure.
const ROUNDS = 20

// A project with its team store and a goal of main's plan criteria, each checked by one command.
async function project(t, criteria, { finish } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-soak-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, "src", "api"), { recursive: true })
  await mkdir(path.join(workspace, "tools"), { recursive: true })
  await writeFile(path.join(workspace, "tools", "check.cjs"), CHECK)
  await writeFile(path.join(workspace, "src", "api", "app.js"), "export const routes = ['/']\n")
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  await setUserGoal(workspace, "A small API that answers and logs its errors")
  for (const item of criteria) await applyCriterionChange(workspace, { action: "add", payload: { text: item.text }, reason: "Plan", by: "nurel" })
  if (finish) await applyCriterionChange(workspace, { action: "level", payload: { finish }, reason: "Set by the user", by: "user" })
  const checks = Object.fromEntries(criteria.map((item, index) => [`C${index + 1}`, { file: item.file, command: `${node} tools/check.cjs ${item.file} ${item.word}` }]))
  return { workspace, store, coordinator, checks, coders: 0, running: [], merged: [], ended: [] }
}

// Stand-in main's start: admitted or refused exactly as workflow_task_start decides.
async function start(team, ask, title) {
  const focus = await goalFocus(team.store)
  const refusal = taskGoalRefusal(focus, ask)
  if (refusal) return { refusal }
  const task = await team.store.createTask({ coordinator: team.coordinator, snapshot: { ...snapshot(`coder-${++team.coders}`), goal: goalLink(focus, ask) },
    title, prompt: title, baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  team.running.push(task)
  return { task }
}

// The stand-in coder's work merges: its files land in the main checkout and the task ends merged,
// through every state a reviewed, tested task passes. NurelCode then re-checks the goal.
async function merge(team, task, files) {
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(team.workspace, file), text)
  // Where its coder worked, which a bound session requires.
  await mkdir(task.worktree, { recursive: true })
  let current = await team.store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${task.id.slice(5, 17)}` })
  for (const change of [{ state: "running" }, { state: "waiting-review" }, { state: "reviewing", reviewID: `review-${"c".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }, { state: "integrating" }, { state: "merged" }])
    current = await team.store.transition(task.id, { revision: current.revision, ...change })
  team.running = team.running.filter((item) => item.id !== task.id)
  team.merged.push(task)
  return recheckGoal(team.workspace)
}

// The stand-in coder's work never merges: its review rejects it, through every state a reviewed task
// passes. NurelCode then re-checks the goal.
async function reject(team, task) {
  await mkdir(task.worktree, { recursive: true })
  let current = await team.store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${task.id.slice(5, 17)}` })
  for (const change of [{ state: "running" }, { state: "waiting-review" }, { state: "reviewing", reviewID: `review-${"d".repeat(32)}` }, { state: "rejected" }])
    current = await team.store.transition(task.id, { revision: current.revision, ...change })
  team.running = team.running.filter((item) => item.id !== task.id)
  team.ended.push(task)
  return recheckGoal(team.workspace)
}

// Stand-in main runs a criterion's check itself and records what it saw.
async function verify(team, criterion) {
  const check = team.checks[criterion]
  const ran = await runBoundedCommand({ directory: team.workspace, command: check.command, deadline: Date.now() + 60000 })
  const present = await access(path.join(team.workspace, check.file)).then(() => true, () => false)
  return recordEvidence(team.workspace, { criterion, kind: "check", outcome: ran.code === 0 ? "pass" : "fail", command: check.command, summary: `exit ${ran.code}`,
    files: present ? [check.file, "tools/check.cjs"] : ["tools/check.cjs"], absent: present ? [] : [check.file], source: "attested", by: "nurel" })
}

const states = async (team) => Object.fromEntries((await goalFocus(team.store)).criteria.map((item) => [item.id, item.state]))

test("a team that keeps reworking what already passes is paused for direction after 9 merged tasks, reports, and finishes once the user redirects it", { timeout: 120000 }, async (t) => {
  const team = await project(t, [{ text: "The API answers every route", file: "src/api/app.js", word: "routes" }, { text: "Errors are logged", file: "src/api/errors.js", word: "log" }])
  await verify(team, "C1")
  await verify(team, "C2")
  assert.deepEqual(await states(team), { C1: "met", C2: "failing" })
  // Today's shape: main keeps proposing the passing C1 first, then work on C2 and side work, and
  // every merge rewrites the route table C1's check reads (C1 goes stale, its re-check passes again)
  // while nothing ever makes C2 pass.
  const asks = [[{ serves: "C1" }, "Harden the route table"], [{ serves: "C2" }, "Wire error handling"], [{ serves: "side", sideReason: "The route table needs tidying while C2 is worked on" }, "Tidy the routes"]]
  // Each round main starts what admission takes, and the oldest running task merges. Once nothing is
  // admitted main stops starting and reports; the tasks still running finish later.
  const rounds = []
  for (let round = 1; round <= ROUNDS; round++) {
    const outcomes = []
    for (const [ask, title] of asks) outcomes.push(await start(team, ask, `${title} (round ${round})`))
    const admitted = outcomes.filter((item) => item.task).length
    rounds.push({ admitted, refusals: outcomes.flatMap((item) => item.refusal ?? []) })
    if (!admitted) break
    const rechecked = await merge(team, team.running[0], { "src/api/app.js": `export const routes = ['/', '/v${round}']\n` })
    assert.deepEqual(rechecked.results.map((item) => [item.criterion, item.outcome]), [["C1", "pass"]], "each merge left C1 stale and its re-check passed")
    rounds.at(-1).paused = directionLabel(await goalFocus(team.store))
  }
  // A merge counts a third of an end that delivered nothing: the breaker held once the ninth merged
  // task moved nothing, solid's three whole ends, and nothing was admitted after it.
  assert.deepEqual(rounds.map((item) => [item.admitted, item.paused]), [[2, undefined], [1, undefined], [2, undefined], [1, undefined], [1, undefined], [2, undefined],
    [1, undefined], [1, undefined], [1, "Paused for direction: no progress in 9 tasks"], [0, undefined]])
  assert.equal(team.merged.length, 9)
  assert.match(rounds[0].refusals[0], /^Not started: C1 is met/, "the passing criterion is closed to new tasks")
  const titles = `${team.merged.slice(-5).map((task) => `"${task.title}" merged`).join(", ")}, …`
  const paused = `Not started: the last 9 tasks moved no criterion (${titles}), so new tasks are paused for the user's direction. Report to the user now: what those tasks did, each criterion's state (C1 met, C2 failing; workflow_goal_status has the evidence), and the specific question or decision you need from them. Their reply resumes the team. A result that moves a criterion resumes it too: if one of these tasks met a criterion or passed its check for the first time, record that with workflow_goal_record. Running tasks finish as usual.`
  assert.deepEqual(rounds.at(-1).refusals, [paused, paused, paused], "every start is refused with why and what main reports")
  // Main's wakes and starts say so; the running tasks admitted before the breaker held run on.
  const focus = await goalFocus(team.store)
  assert.equal(focusLine(focus), `Goal focus: C2 failing, 3 active, 6 merged · met, closed to new tasks: C1. Paused for direction: the last 9 tasks moved no criterion (${titles}), so no new task starts. Report to the user what they did, each criterion's state and the question you need answered; their reply resumes the team, and so does a result that moves a criterion.`)
  assert.deepEqual(team.running.map((task) => task.title), ["Wire error handling (round 7)", "Wire error handling (round 8)", "Wire error handling (round 9)"])
  // The user sees it in the sidebar and Mission control (the goal poll) ...
  const summaries = []
  const reader = goalStateReader({ workspace: team.workspace, onSummary: (summary) => summaries.push(summary), onReview: () => {} })
  t.after(() => reader.dispose())
  await reader.refresh()
  assert.equal(summaries.at(-1).direction, "Paused for direction: no progress in 9 tasks")
  // ... and an automatic follow-up waits in the same admission, labelled.
  const parent = team.merged[0]
  await team.store.records("follow-ups").write(`${parent.id}.json`, { version: 2, kind: "merged", key: "k", parent: parent.id, agent: parent.agent, title: parent.title, status: "pending", depth: 1, root: parent.id,
    child: null, children: [], note: null, gaps: [{ id: "I1", text: "Log the request id with each error", kind: "todo", reason: "needs the logger" }] })
  assert.equal(followUpRefusal(focus, await team.store.task(parent.id)).text, paused)
  const panel = teamPanel({ main: { id: "nurel", enabled: true, role: "primary" }, specialists: [] }, [], {}, (await readTeamView(team.store, { sessionID: "ses_main" })).followUps)
  assert.equal(panel.find((group) => group.title === "Open gaps").items[0].label, "1 open gap · follow-up held: paused for direction: no progress in 9 tasks")
  // Main's own plan change in a wake's turn is not the user's direction: still paused.
  const tools = (messages) => goalTools({ client: { session: { messages: async () => ({ data: messages }),
    message: async ({ path }) => ({ data: messages.find((message) => message.info.id === path.messageID) }) } }, directory: team.workspace }, { workspace: team.workspace, coordinator: "nurel" }).tools
  const turn = (id, text, synthetic) => [{ info: { id: `msg_${id}_ask`, role: "user", sessionID: "ses_main" }, parts: [{ type: "text", text, ...synthetic ? { synthetic } : {} }] }, { info: { id: `msg_${id}_reply`, role: "assistant", parentID: `msg_${id}_ask`, sessionID: "ses_main" }, parts: [] }]
  await tools(turn("wake", "[Team] Urgent mail from coder-3. Read it with workflow_inbox and act on it.", true)).workflow_goal_plan.execute({ action: "add", text: "Error pages are styled", priority: "secondary", reason: "More to do" },
    { sessionID: "ses_main", messageID: "msg_wake_reply", agent: "nurel", callID: "call_wake" })
  assert.match(taskGoalRefusal(await goalFocus(team.store), { serves: "C2" }), /^Not started: the last 9 tasks moved no criterion/)
  // The user answers; main records their direction in that turn, which resumes the team.
  await tools(turn("user", "Log errors as JSON lines on stderr, nothing fancier")).workflow_goal_plan.execute({ action: "revise", criterion: "C2", text: "Errors are logged as JSON lines on stderr", reason: "The user's direction" },
    { sessionID: "ses_main", messageID: "msg_user_reply", agent: "nurel", callID: "call_user" })
  assert.equal(directionLabel(await goalFocus(team.store)), undefined)
  // The tasks admitted before the breaker held finish as usual and never count against the new direction.
  for (const [index, task] of [...team.running].entries()) await merge(team, task, { "src/api/app.js": `export const routes = ['/', '/v${10 + index}']\n` })
  assert.deepEqual((await goalFocus(team.store)).progress.idle, [])
  const fix = await start(team, { serves: "C2" }, "Log errors as JSON lines")
  assert.ok(fix.task, fix.refusal)
  await merge(team, fix.task, { "src/api/errors.js": "export const report = (error) => console.error(JSON.stringify({ log: error.message }))\n" })
  await verify(team, "C2")
  assert.deepEqual(await states(team), { C1: "met", C2: "met", C3: "open" })
  assert.ok(goalMet((await goalFocus(team.store)).criteria))
  assert.match(taskGoalRefusal(await goalFocus(team.store), { serves: "side", sideReason: "Anything else that comes to mind" }), /^Not started: goal G1 is met/, "the goal finished; nothing runs on")
})

// Each criterion takes failed attempts before the one that makes its check pass: drafts that merge,
// or, with rejected, attempts their review rejects.
async function converging(t, { finish, misses, rejected = false }) {
  const team = await project(t, ["alpha", "beta", "gamma"].map((word, index) => ({ text: `Module ${word} exports its ${word}`, file: `src/api/m${index + 1}.js`, word })), { finish })
  const run = { idle: [], paused: undefined, rounds: 0 }
  const tries = new Map()
  for (; run.rounds < ROUNDS; run.rounds++) {
    const focus = await goalFocus(team.store)
    if (goalMet(focus.criteria)) break
    const next = focus.criteria.find((item) => item.state !== "met")
    const attempt = (tries.get(next.id) ?? 0) + 1
    const started = await start(team, { serves: next.id }, `${next.id} attempt ${attempt}`)
    if (started.refusal) {
      run.paused = started.refusal
      break
    }
    tries.set(next.id, attempt)
    const file = team.checks[next.id].file
    const word = attempt > misses ? next.text.split(" ").at(-1) : "draft"
    await (rejected && attempt <= misses ? reject(team, started.task) : merge(team, started.task, { [file]: `export const value = "${word}"\n` }))
    await verify(team, next.id)
    run.idle.push((await goalFocus(team.store)).progress.idle.length)
  }
  return { team, run }
}

test("a goal whose tasks keep moving criteria completes without ever pausing, though some tasks moved nothing", { timeout: 120000 }, async (t) => {
  const { team, run } = await converging(t, { misses: 2 })
  assert.equal(run.paused, undefined)
  assert.deepEqual(await states(team), { C1: "met", C2: "met", C3: "met" })
  assert.equal(team.merged.length, 9, "three tasks per criterion, two of which moved nothing")
  // Idle runs grew to two, one short of solid's three, and every pass started the count again.
  assert.deepEqual(run.idle, [1, 2, 0, 1, 2, 0, 1, 2, 0])
})

test("the same run at finish level ship pauses after two tasks that moved nothing; at polish it completes", { timeout: 120000 }, async (t) => {
  const ship = await converging(t, { finish: "ship", misses: 2, rejected: true })
  assert.match(ship.run.paused, /^Not started: the last 2 tasks moved no criterion \("C1 attempt 1" rejected, "C1 attempt 2" rejected\)/)
  assert.deepEqual([ship.team.ended.length, ship.team.merged.length], [2, 0])
  // Two merges that moved nothing weigh less than one rejected task: at ship the merging run completes.
  const merging = await converging(t, { finish: "ship", misses: 2 })
  assert.equal(merging.run.paused, undefined)
  assert.deepEqual(await states(merging.team), { C1: "met", C2: "met", C3: "met" })
  assert.deepEqual(merging.run.idle, [1, 2, 0, 1, 2, 0, 1, 2, 0])
  const polish = await converging(t, { finish: "polish", misses: 3, rejected: true })
  assert.equal(polish.run.paused, undefined)
  assert.deepEqual(await states(polish.team), { C1: "met", C2: "met", C3: "met" })
  assert.deepEqual(polish.run.idle, [1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0])
})

// TE7: the breaker counted merged tasks only, so a goal whose every task its review rejected never
// paused: the team started task after task, without end.
test("a team whose every task is rejected in review is paused for direction after its level's run of them, and main is told what to report", { timeout: 120000 }, async (t) => {
  for (const [finish, pauseAfter] of [["ship", 2], [undefined, 3], ["polish", 4]]) {
    const team = await project(t, [{ text: "The API answers every route", file: "src/api/app.js", word: "routes" }, { text: "Errors are logged", file: "src/api/errors.js", word: "log" }], { finish })
    await verify(team, "C1")
    await verify(team, "C2")
    assert.deepEqual(await states(team), { C1: "met", C2: "failing" })
    // Main keeps starting the failing criterion's work, and each attempt is rejected.
    const run = { rounds: 0, refusal: undefined }
    for (; run.rounds < ROUNDS; run.rounds++) {
      const started = await start(team, { serves: "C2" }, `Wire error handling (try ${run.rounds + 1})`)
      if (started.refusal) {
        run.refusal = started.refusal
        break
      }
      await reject(team, started.task)
    }
    assert.equal(run.rounds, pauseAfter, `${finish ?? "solid"}: the breaker held after ${pauseAfter} rejected tasks`)
    const titles = team.ended.map((task) => `"${task.title}" rejected`).join(", ")
    assert.equal(run.refusal, `Not started: the last ${pauseAfter} tasks moved no criterion (${titles}), so new tasks are paused for the user's direction. Report to the user now: what those tasks did, each criterion's state (C1 met, C2 failing; workflow_goal_status has the evidence), and the specific question or decision you need from them. Their reply resumes the team. A result that moves a criterion resumes it too: if one of these tasks met a criterion or passed its check for the first time, record that with workflow_goal_record. Running tasks finish as usual.`)
    assert.equal(directionLabel(await goalFocus(team.store)), `Paused for direction: no progress in ${pauseAfter} tasks`)
    assert.deepEqual(await states(team), { C1: "met", C2: "failing" }, "nothing moved")
  }
})
