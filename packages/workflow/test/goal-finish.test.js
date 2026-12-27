import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { FINISH, finishLabel, finishNote } from "../src/finish.js"
import { applyCriterionChange, applyProjectChange, assessGoal, confirmGoal, criterionChanges, goalSnapshot, goalSummary, loadGoal, proposeGoalChange, recordEvidence, setUserGoal, shownCriterion, shownGoal, undoCriterionChange, undoProjectChange, updateGoal } from "../src/goal.js"
import { goalTools } from "../src/goal-tools.js"
import { focusLine, followUpLink, followUpRefusal, goalFocus, goalLink, taskGoalRefusal } from "../src/goal-focus.js"
import { coderAngles, reviewerAngles } from "../src/review-angles.js"
import { angleSettings, freezeTask } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { readTeamView } from "../src/team-view.js"
import { teamPanel } from "../src/team-panel.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// The finish level (design/finish-level.md, src/finish.js): one finite table whose rows the existing
// decision points read, by one criterion-effective rule (its own level, else the goal's). Every rule is
// checked here at its decision point, on the real goal ledger and team store wherever it reads them.

// A project with the real team store and goal ledger. setup sets the user's goal with main criteria C1
// and C2 and secondary C3, each added by main; projectFinish writes the project's testing.json finish.
async function project(t, { projectFinish } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-finish-")))
  removeLast(t, workspace)
  if (projectFinish) {
    await mkdir(path.join(workspace, ".nurel"), { recursive: true })
    await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ finish: projectFinish }))
  }
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const change = (action, payload, by = "user") => applyCriterionChange(workspace, { action, payload, reason: "Set by the user", by })
  const record = (criterion, outcome) => recordEvidence(workspace, { criterion, kind: "check", outcome, command: `check ${criterion}`, summary: `${outcome}es`, files: [], source: "attested", by: "nurel" })
  const setup = async (statement = "Ship the face rig") => {
    await setUserGoal(workspace, statement, "ses_main")
    for (const [text, priority] of [["The face blinks", "main"], ["Gaze follows the cursor", "main"], ["Docs explain the rig", "secondary"]]) await change("add", { text, priority }, "nurel")
  }
  const task = (title, link, { agent = "coder", paths = ["src/**"] } = {}) => {
    const frozen = { ...snapshot(agent), ...link ? { goal: link } : {} }
    frozen.permission = { ...frozen.permission, taskPaths: paths }
    return store.createTask({ coordinator, snapshot: frozen, title, prompt: "Do the work.", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  }
  const review = async (task, files) => {
    const id = `review-${randomUUID().replaceAll("-", "")}`
    await store.records("reviews").publish(`${id}.json`, { version: 2, id, taskID: task.id, candidate: { files } })
    return id
  }
  const states = async () => Object.fromEntries((await assessGoal(workspace, await loadGoal(workspace))).criteria.map((item) => [item.id, item.state]))
  return { workspace, store, change, pass: (criterion) => record(criterion, "pass"), fail: (criterion) => record(criterion, "fail"), setup, task, review, states, focus: () => goalFocus(store) }
}

// Goal focus as goalFocus reads it, for the rows that read only it: main C1 and C2, secondary C3, each
// with its state and its effective level (its own, else the goal's).
function focus({ states = {}, goal = "solid", levels = {} } = {}) {
  return { goal: "G1", finish: goal,
    criteria: [["C1", "The face blinks", "main"], ["C2", "Gaze follows the cursor", "main"], ["C3", "Docs explain the rig", "secondary"]]
      .map(([id, text, priority]) => ({ id, text, priority, state: states[id] ?? "open", finish: levels[id] ?? goal })),
    links: new Map(), tasks: [], open: [] }
}

const SIDE = { serves: "side", sideReason: "The launcher crashes before anything runs" }
const DONE = 'Not started: goal G1 is met (main C1, C2 pass), so no new task starts. Check workflow_goal_status against the original request. Verify the integrated result before reporting completion. If a requirement is missing, add it as a main criterion with workflow_goal_plan (for example: {"action":"add","text":"<what the user asked for>","reason":"<their request, in their words>"}): it applies at once and reopens the goal. When a criterion has regressed, record the failing test, check or review with workflow_goal_record: that reopens it.'

// Main's goal tools over a session whose user wrote messages: what workflow_goal_plan level checks main's citation against.
function mainTools(workspace, messages) {
  const toasts = []
  const client = { tui: { showToast: async (toast) => { toasts.push(toast.body) } },
    session: { messages: async () => ({ data: messages.map(([text, synthetic], index) => ({ info: { id: `msg_${index}`, role: "user" }, parts: [{ type: "text", text, ...synthetic ? { synthetic: true } : {} }] })) }) } }
  const tools = goalTools({ client, directory: workspace }, { workspace, coordinator: "nurel" }).tools
  const context = (callID) => ({ sessionID: "ses_main", messageID: "msg_9", agent: "nurel", callID, abort: new AbortController().signal, metadata() {} })
  return { toasts, tools, context }
}

const levelChoice = (workspace, payload, shown) => applyCriterionChange(workspace, { action: "level", payload, shown, reason: "Set by the user", by: "user" })

test("a finish choice stays on the goal and criterion it showed, never a replacement goal with the same criterion id", async (t) => {
  const live = await project(t)
  await live.setup()
  const before = await loadGoal(live.workspace)
  await setUserGoal(live.workspace, "A replacement goal", "ses_main")
  await live.change("add", { text: "The replacement responds" }, "nurel")
  const current = JSON.stringify(await loadGoal(live.workspace))
  await assert.rejects(levelChoice(live.workspace, { finish: "polish" }, shownGoal(before)), /changed since it was shown; reopen \/finish-level/)
  await assert.rejects(levelChoice(live.workspace, { criterion: "C1", finish: "polish" }, shownCriterion(before, "C1")), /changed since it was shown; reopen \/finish-level/)
  assert.equal(JSON.stringify(await loadGoal(live.workspace)), current, "neither old choice changes the replacement ledger")
})

test("a finish choice refuses a criterion reworded, dropped or reprioritized since the chooser showed it", async (t) => {
  for (const [action, payload] of [["revise", { criterion: "C1", text: "The face blinks twice" }], ["drop", { criterion: "C1" }], ["revise", { criterion: "C1", priority: "secondary" }]]) {
    const live = await project(t)
    await live.setup()
    const shown = shownCriterion(await loadGoal(live.workspace), "C1")
    await live.change(action, payload, "nurel")
    const current = JSON.stringify(await loadGoal(live.workspace))
    await assert.rejects(levelChoice(live.workspace, { criterion: "C1", finish: "ship" }, shown), /changed since it was shown; reopen \/finish-level/)
    assert.equal(JSON.stringify(await loadGoal(live.workspace)), current, `${action}: a refused choice writes nothing`)
  }
})

test("a finish choice refuses a goal whose statement the user edited while keeping its id", async (t) => {
  const live = await project(t)
  await proposeGoalChange(live.workspace, { action: "goal", payload: { statement: "The original request", criteria: ["The fixture responds"] }, reason: "The user asked for it", by: "nurel" })
  const shown = shownGoal(await loadGoal(live.workspace))
  await confirmGoal(live.workspace, { by: "user", shown, statement: "The user's corrected request" })
  const current = JSON.stringify(await loadGoal(live.workspace))
  assert.equal((await loadGoal(live.workspace)).goal.id, shown.goal)
  await assert.rejects(levelChoice(live.workspace, { finish: "polish" }, shown), /changed since it was shown; reopen \/finish-level/)
  assert.equal(JSON.stringify(await loadGoal(live.workspace)), current)
})

test("a finish choice rejects a missing shown target or another criterion's snapshot", async (t) => {
  const live = await project(t)
  await live.setup()
  const current = await loadGoal(live.workspace)
  for (const shown of [null, shownCriterion(current, "C2"), shownGoal(current)])
    await assert.rejects(levelChoice(live.workspace, { criterion: "C1", finish: "ship" }, shown), /changed since it was shown; reopen \/finish-level/)
  assert.equal(JSON.stringify(await loadGoal(live.workspace)), JSON.stringify(current))
})

test("a fresh finish choice survives new evidence and another level change, including the user's return to inheritance", async (t) => {
  const live = await project(t)
  await live.setup()
  const shown = await loadGoal(live.workspace)
  await live.pass("C1")
  const evidence = JSON.stringify((await loadGoal(live.workspace)).criteria.map((item) => item.evidence))
  await levelChoice(live.workspace, { finish: "polish" }, shownGoal(shown))
  await levelChoice(live.workspace, { criterion: "C1", finish: "ship" }, shownCriterion(shown, "C1"))
  assert.equal((await live.focus()).criteria[0].finish, "ship")
  await levelChoice(live.workspace, { criterion: "C1", finish: null }, shownCriterion(await loadGoal(live.workspace), "C1"))
  assert.equal((await live.focus()).criteria[0].finish, "polish")
  assert.equal((await live.states()).C1, "met")
  assert.equal(JSON.stringify((await loadGoal(live.workspace)).criteria.map((item) => item.evidence)), evidence)
})

test("a finish choice queued behind a goal writer checks what that writer commits before applying", async (t) => {
  const live = await project(t)
  await live.setup()
  const shown = shownGoal(await loadGoal(live.workspace))
  const queued = await updateGoal(live.workspace, (ledger) => {
    const choice = levelChoice(live.workspace, { finish: "polish" }, shown)
    ledger.goal.statement = "The corrected request committed by the earlier writer"
    return { choice }
  })
  const refused = assert.rejects(queued.choice, /changed since it was shown; reopen \/finish-level/)
  const current = JSON.stringify(await loadGoal(live.workspace))
  await refused
  assert.equal(JSON.stringify(await loadGoal(live.workspace)), current, "the queued choice never changes the writer's result")
})

test("the table names each level the way the UI and main read it, the goal's first and only criteria that differ", () => {
  assert.deepEqual(Object.keys(FINISH), ["ship", "solid", "polish"])
  assert.equal(finishLabel({ finish: "solid" }, [{ id: "C1" }, { id: "C4", finish: "polish" }, { id: "C5", finish: "solid" }]), "Finish: Solid · C4 Polish")
  assert.equal(finishLabel({}, [{ id: "C1" }]), "Finish: Solid", "a goal set before levels existed is solid")
  assert.equal(finishLabel({ finish: "polish" }, [{ id: "C1", finish: "ship", dropped: true }]), "Finish: Polish", "a dropped criterion is not named")
  assert.equal(finishNote({ finish: "solid" }, [{ id: "C1" }]), "", "main hears nothing at the default")
  assert.equal(finishNote({ finish: "polish" }, [{ id: "C1", finish: "ship" }, { id: "C2" }]), "finish polish; C1 ship")
})

test("a goal freezes the project's level when it is set: a later project default never alters an existing goal, and the default is a setting undone in /lessons", async (t) => {
  const live = await project(t, { projectFinish: "polish" })
  await live.setup()
  assert.equal((await loadGoal(live.workspace)).goal.finish, "polish", "the project's level when the goal was set")
  await writeFile(path.join(live.workspace, ".nurel/testing.json"), JSON.stringify({ finish: "ship" }))
  assert.equal((await loadGoal(live.workspace)).goal.finish, "polish", "frozen: a later project default never moves it")
  assert.equal((await live.focus()).finish, "polish")
  await writeFile(path.join(live.workspace, ".nurel/testing.json"), "{ not json")
  await setUserGoal(live.workspace, "Another goal", "ses_main")
  assert.equal((await loadGoal(live.workspace)).goal.finish, "solid", "a testing.json that cannot be read never stops a goal: it starts solid")
  // A provisional goal main sets from the user's request starts at the project's level.
  const other = await project(t, { projectFinish: "ship" })
  await proposeGoalChange(other.workspace, { action: "goal", payload: { statement: "Quick fix", criteria: ["It builds", "The face reads well up close"] }, reason: "The user asked for a quick fix", by: "nurel" })
  await other.change("level", { criterion: "C2", finish: "polish" })
  assert.equal(goalSummary(await assessGoal(other.workspace, await loadGoal(other.workspace))).goal.finish, "Finish: Ship · C2 Polish")
  assert.match(goalSnapshot(await assessGoal(other.workspace, await loadGoal(other.workspace))), /^Goal G1 \(provisional: [^\n]*\) \[finish ship; C2 polish\]: Quick fix$/m)
  // The project's default: set at once, undone in /lessons, and only goals set later take it.
  const third = await project(t)
  await third.setup()
  const setting = await applyProjectChange(third.workspace, { action: "setting", payload: { setting: "testing.finish", value: "polish" }, reason: "Set by the user", by: "user" })
  assert.equal(setting.wording, "project finish level for new goals (.nurel/testing.json) = polish, for this project only")
  assert.equal((await loadGoal(third.workspace)).goal.finish, "solid", "the existing goal keeps its level")
  await setUserGoal(third.workspace, "The next goal", "ses_main")
  assert.equal((await loadGoal(third.workspace)).goal.finish, "polish")
  await assert.rejects(applyProjectChange(third.workspace, { action: "setting", payload: { setting: "testing.finish", value: "none" }, reason: "x", by: "user" }), /finish in .*testing\.json must be ship, solid, polish/)
  await undoProjectChange(third.workspace, setting.id, { by: "user" })
  await setUserGoal(third.workspace, "A later goal", "ses_main")
  assert.equal((await loadGoal(third.workspace)).goal.finish, "solid")
})

test("a level applies at once, recorded for /goal, never touches acceptance evidence, and undo puts back only the level", async (t) => {
  const live = await project(t)
  await live.setup()
  await live.pass("C1")
  await live.fail("C2")
  const evidence = JSON.stringify((await loadGoal(live.workspace)).criteria.map((item) => item.evidence))
  const goal = await live.change("level", { finish: "polish" })
  const own = await live.change("level", { criterion: "C1", finish: "ship" })
  const mid = await live.change("level", { criterion: "C2", finish: "polish" })
  assert.deepEqual([goal.status, goal.wording, own.wording], ["applied", "finish level of the goal: polish", "finish level of C1: ship"])
  assert.deepEqual(await live.states(), { C1: "met", C2: "failing", C3: "open" }, "no level makes a met criterion unmet or a failing one met")
  assert.equal(JSON.stringify((await loadGoal(live.workspace)).criteria.map((item) => item.evidence)), evidence, "evidence is neither added, removed nor changed")
  assert.equal(goalSummary(await assessGoal(live.workspace, await loadGoal(live.workspace))).goal.finish, "Finish: Polish · C1 Ship")
  assert.deepEqual(criterionChanges(await loadGoal(live.workspace)).slice(0, 3).map((item) => [item.criterion, item.change, item.by]),
    [["C2", "finish as the goal → Polish", "user"], ["C1", "finish as the goal → Ship", "user"], ["Goal", "finish Solid → Polish", "user"]])
  // Every refusal says what to do instead.
  await assert.rejects(live.change("level", { finish: "polish" }), /Goal G1's finish level is already polish; nothing changed/)
  await assert.rejects(live.change("level", { criterion: "C1", finish: "ship" }), /C1's finish level is already ship; nothing changed/)
  await assert.rejects(live.change("level", { finish: "max" }), /level is ship, solid, polish: the finish level the user chose/)
  await assert.rejects(live.change("level", { criterion: "C1" }), /Action level needs level \(ship, solid, polish\), the finish level the user chose, and criterion \(such as C4\) for a criterion's own; without criterion it is the goal's/)
  await assert.rejects(live.change("level", { finish: null }), /level is ship, solid, polish/, "only a criterion goes back to the goal's level")
  // A later change of the same level goes first; then each undo restores only the level.
  const later = await live.change("level", { criterion: "C1", finish: "solid" })
  await assert.rejects(undoCriterionChange(live.workspace, own.id, { by: "user" }), new RegExp(`C1's finish level changed after ${own.id} \\(${later.id}\\); undo ${later.id} first`))
  for (const id of [later.id, own.id, mid.id, goal.id]) await undoCriterionChange(live.workspace, id, { by: "user" })
  const ledger = await loadGoal(live.workspace)
  assert.deepEqual([ledger.goal.finish, ledger.criteria[0].finish, ledger.criteria[0].rev, ledger.criteria[1].finish], ["solid", undefined, 1, undefined])
  assert.deepEqual(await live.states(), { C1: "met", C2: "failing", C3: "open" })
  const first = await live.change("level", { finish: "ship" })
  const second = await live.change("level", { finish: "polish" })
  await assert.rejects(undoCriterionChange(live.workspace, first.id, { by: "user" }), new RegExp(`Goal G1's finish level changed after ${first.id} \\(${second.id}\\); undo ${second.id} first`))
  // Same as the goal: a criterion's own level is removed, so it follows the goal again.
  await live.change("level", { criterion: "C2", finish: "ship" })
  await live.change("level", { criterion: "C2", finish: null })
  assert.equal((await loadGoal(live.workspace)).criteria[1].finish, undefined)
})

test("main cannot clear a criterion's finish override without a user choice; the user's own inheritance action still works", async (t) => {
  const live = await project(t)
  await live.setup()
  await live.change("level", { finish: "polish" })
  await live.change("level", { criterion: "C1", finish: "ship" })
  const before = JSON.stringify(await loadGoal(live.workspace))
  const session = mainTools(live.workspace, [["Complete the agreed criteria"]])
  await assert.rejects(session.tools.workflow_goal_plan.execute({ action: "level", criterion: "C1", level: null,
    reason: "No user has asked for this change" }, session.context("call_null")), /Main records only ship, solid or polish, quoting the user's choice/)
  assert.equal(JSON.stringify(await loadGoal(live.workspace)), before, "a refused inheritance change writes nothing")
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(session.toasts, [], "a refused change never claims main recorded the user's level")
  await live.change("level", { criterion: "C1", finish: null })
  assert.equal((await loadGoal(live.workspace)).criteria[0].finish, undefined)
  assert.equal((await live.focus()).criteria[0].finish, "polish", "the user's own action still restores inheritance")
})

test("main records only a level the user chose, citing 12 or more characters of one of their messages that name it; a reviewer's or NurelCode's words never count", async (t) => {
  const live = await project(t)
  await live.setup()
  const session = mainTools(live.workspace, [["Ship the face rig"], ["Please make the blink polished; for the docs, ship whatever exists"], ["The eyes can ship"], ["as they are today"],
    ["[Team] Review of task-a: the docs could use more polish"], ["Reviewer: raise C2 to polish quality", true]])
  const plan = (args, callID) => session.tools.workflow_goal_plan.execute({ action: "level", ...args }, session.context(callID))
  const refused = (level) => new RegExp(`^Error: A finish level is the user's choice: record only one they chose, with reason quoting at least 12 characters of one of their messages in this conversation that name it, such as "polish the face for the demo"\\. No recent message of theirs holds such words naming ${level}\\. If they have not chosen one, ask them; they can also set it themselves with /finish-level\\.$`)
  // Valid: a quote, or the reason whole, of one message, naming the level.
  const own = JSON.parse(await plan({ criterion: "C1", level: "polish", reason: 'The user: "make the blink polished"' }, "call_1"))
  assert.equal(own.criterion, "C1")
  assert.match(own.next, /^Applied now\. Tasks admitted from now on take it; running ones keep theirs\. It never reopens a met criterion: more work needs the user's request, as a criterion added or revised\./)
  assert.equal(JSON.parse(await plan({ criterion: "C3", level: "ship", reason: "for the docs, ship whatever exists" }, "call_2")).criterion, "C3", "a reason that is the user's words whole")
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(session.toasts.map((toast) => [toast.title, toast.message.replace(/^P\d+ /, "")]), [["Main recorded your finish level", "finish level of C1: polish · undo in /goal"], ["Main recorded your finish level", "finish level of C3: ship · undo in /goal"]])
  assert.equal(criterionChanges(await loadGoal(live.workspace))[1].reason, 'The user: "make the blink polished"', "the citation shows in /goal")
  // Too short: "the docs, ship" names the level and is the user's, but under 12 characters once trimmed.
  await assert.rejects(plan({ level: "ship", reason: '"docs, ship"' }, "call_3"), refused("ship"), "too short")
  // Missing the level's word: the user's words, long enough, but naming another level.
  await assert.rejects(plan({ criterion: "C2", level: "ship", reason: '"make the blink polished"' }, "call_4"), refused("ship"), "missing the level's word")
  // From the wrong message: words spread over two of their messages, a team wake or a synthetic note.
  await assert.rejects(plan({ criterion: "C2", level: "ship", reason: '"the eyes can ship as they are today"' }, "call_5"), refused("ship"), "a quote never spans two messages")
  await assert.rejects(plan({ criterion: "C3", level: "polish", reason: '"the docs could use more polish"' }, "call_6"), refused("polish"), "a team wake is not the user")
  await assert.rejects(plan({ criterion: "C2", level: "polish", reason: '"raise C2 to polish quality"' }, "call_7"), refused("polish"), "a synthetic note is not the user")
  await assert.rejects(plan({ criterion: "C2", level: "polish", reason: "The reviewer suggested more polish" }, "call_8"), refused("polish"), "main's own idea")
  await assert.rejects(session.tools.workflow_team_propose.execute({ setting: "testing.finish", value: "polish", reason: "Polish reads better" }, session.context("call_9")), refused("polish"), "the project default too")
  // A session whose messages cannot be read says so, and asks again.
  const broken = goalTools({ client: { tui: { showToast: async () => {} } }, directory: live.workspace }, { workspace: live.workspace, coordinator: "nurel" }).tools
  await assert.rejects(broken.workflow_goal_plan.execute({ action: "level", level: "ship", reason: '"the eyes can ship"' }, session.context("call_10")), /Their messages could not be read just now; try again\./)
  assert.deepEqual((await loadGoal(live.workspace)).criteria.map((item) => item.finish), ["polish", undefined, "ship"], "nothing refused was applied")
  // The user's own action (Set finish level, /goal) needs no quote: it is the user's choice itself.
  assert.equal((await applyCriterionChange(live.workspace, { action: "level", payload: { criterion: "C2", finish: "ship" }, reason: "Set by the user", by: "user" })).status, "applied")
})

test("every level closes a met criterion until a failing result reopens it, and only criterion state decides a met goal", () => {
  for (const goal of ["ship", "solid", "polish"]) {
    assert.match(taskGoalRefusal(focus({ goal, states: { C2: "met" } }), { serves: "C2" }), /^Not started: C2 is met \(its evidence passes\), so it takes no new task\./, goal)
    assert.equal(taskGoalRefusal(focus({ goal, states: { C2: "failing" } }), { serves: "C2" }), undefined, `${goal}: a failing result reopens it`)
    const met = focus({ goal, states: { C1: "met", C2: "met" } })
    assert.deepEqual([taskGoalRefusal(met, { serves: "C1" }), taskGoalRefusal(met, { serves: "C3" }), taskGoalRefusal(met, SIDE)], [DONE, DONE, DONE], `${goal}: a met goal stops`)
  }
  // Mixed levels: a polish criterion of a solid goal is met when its polish acceptance passes, and
  // a ship criterion of a polish goal is never reopened by the goal's level.
  const solidGoal = focus({ goal: "solid", levels: { C2: "polish" }, states: { C1: "met", C2: "met" } })
  assert.deepEqual(["C1", "C2", "C3"].map((serves) => taskGoalRefusal(solidGoal, { serves })), [DONE, DONE, DONE], "nothing is eligible")
  const polishGoal = focus({ goal: "polish", levels: { C1: "ship" }, states: { C1: "met" } })
  assert.match(taskGoalRefusal(polishGoal, { serves: "C1" }), /^Not started: C1 is met/)
  assert.equal(focusLine(polishGoal), "Goal focus (finish polish; C1 ship): C2 open, no task · secondary C3 open, no task · met, closed to new tasks: C1. No task serves main C2. Prioritize ready work within capacity. Check integration after dependencies merge.")
  assert.match(focusLine(focus({ states: { C2: "met" } })), /^Goal focus: C1 open/, "the default level is not named")
})

test("on the real ledger: raising a met criterion's level reopens nothing, and more work comes from the user's request as a criterion at that level", async (t) => {
  const live = await project(t)
  await live.setup()
  await live.change("level", { criterion: "C2", finish: "polish" })
  await live.pass("C1")
  await live.pass("C2")
  for (const serves of ["C1", "C2", "C3"]) assert.equal(taskGoalRefusal(await live.focus(), { serves }), DONE, `solid goal, C2 polish, all main met: ${serves} is not eligible`)
  assert.match(goalSnapshot(await assessGoal(live.workspace, await loadGoal(live.workspace))), /Goal met: every main criterion passes .* Check workflow_goal_status for active work/)
  await live.change("level", { finish: "polish" })
  assert.equal(taskGoalRefusal(await live.focus(), { serves: "C1" }), DONE, "a level change never reopens a met criterion")
  // The user's next request: main adds a bounded criterion, recorded at the level the user chose.
  const added = await live.change("add", { text: "The blink eases in and out at the close-up view" }, "nurel")
  assert.equal(taskGoalRefusal(await live.focus(), { serves: added.payload.criterion }), undefined)
  assert.equal((await live.focus()).criteria.find((item) => item.id === added.payload.criterion).finish, "polish")
})

test("each admitted task freezes its criterion's effective level: its review keeps it, while later admissions and follow-ups take the level now", async (t) => {
  const live = await project(t)
  await live.setup()
  await live.change("level", { finish: "polish" })
  await live.change("level", { criterion: "C1", finish: "ship" })
  const shipLink = goalLink(await live.focus(), { serves: "C1" })
  assert.deepEqual([shipLink.finish, goalLink(await live.focus(), { serves: "C2" }).finish, goalLink(await live.focus(), SIDE).finish], ["ship", "polish", "polish"], "the criterion's own level, else the goal's")
  const frozen = freezeTask(teamRegistry(), "glm-coder", { paths: ["src/**"], goal: shipLink })
  assert.equal(frozen.goal.finish, "ship", "the snapshot holds it, for an audit of the review contract")
  const task = await live.task("Wire the blink timer", shipLink)
  await live.change("level", { criterion: "C1", finish: "polish" })
  assert.equal((await live.store.task(task.id)).snapshot.goal.finish, "ship", "running work keeps its level")
  const note = await reviewerAngles(live.store, { reviewID: await live.review(task, ["src/blink.js"]), admissionID: "adm-after-change", settings: angleSettings(undefined) })
  assert.equal(note, FINISH.ship.review, "its review too, even one admitted after the change")
  assert.equal(goalLink(await live.focus(), { serves: "C1" }).finish, "polish", "a new admission takes the level now")
  assert.equal(followUpLink(await live.focus(), await live.store.task(task.id)).finish, "polish", "so does a follow-up")
  assert.equal(followUpLink(undefined, await live.store.task(task.id)).finish, "ship", "outside the active goal a follow-up keeps its parent's link")
})

test("a review's note maps the level onto the angle modes; ship still blocks a regression no criterion names and a failing required check", async (t) => {
  const live = await project(t)
  await live.setup()
  const on = angleSettings(undefined)
  const note = async (task, files, admissionID) => reviewerAngles(live.store, { reviewID: await live.review(task, files), admissionID, settings: on })
  const solid = await live.task("Wire the blink timer", goalLink(await live.focus(), { serves: "C1" }))
  const first = await note(solid, ["src/blink.js"], "adm-solid")
  assert.match(first, /^Review angles for this change \(code\): trace a changed path on normal and boundary inputs\./)
  assert.match(first, /concrete trigger, expected vs actual result and exact location/)
  assert.doesNotMatch(first, /answer each angle explicitly/)
  await live.change("level", { criterion: "C1", finish: "ship" })
  const ship = await live.task("Validate the rig input", goalLink(await live.focus(), { serves: "C1" }), { agent: "coder-b" })
  assert.equal(await note(ship, ["src/input.js"], "adm-ship"),
    "Finish level ship: reject for a failing acceptance criterion, a regression of existing behaviour (even one no criterion names) or a failing required check; style, detail and unrelated issues that regress nothing are not blocking.")
  await live.change("level", { criterion: "C1", finish: "polish" })
  const polish = await note(await live.task("Ease the blink", goalLink(await live.focus(), { serves: "C1" }), { agent: "coder-c" }), ["src/blink.js"], "adm-polish")
  assert.match(polish, /^Finish level polish: also reject when the style and detail its criterion asks for do not hold at the intended view\.\nReview angles for this change: answer each angle explicitly in your findings, one line per angle: pass, fail or needs evidence/)
  assert.match(polish, /\n- Acceptance: every requirement and criterion is met\n- Edge cases/)
  // 3D work: solid gives its first review and its coder the angles; ship gives neither, and its frozen
  // asset targets stay the merge gate's (src/team-review-checks.js), whatever the level.
  const solid3d = await live.task("Model the head", goalLink(await live.focus(), { serves: "C2" }), { agent: "coder-d", paths: ["assets/**"] })
  assert.match(await note(solid3d, ["assets/head.glb"], "adm-3d-solid"), /^Review angles for this change \(3D work\): judge it from each before your verdict/)
  assert.match(await coderAngles(live.store, { taskID: solid3d.id, files: ["assets/head.glb"], key: "call-1", settings: on }), /^\[Review angles\] Before submitting/)
  await live.change("level", { criterion: "C2", finish: "ship" })
  const ship3d = await live.task("Model the eyes", goalLink(await live.focus(), { serves: "C2" }), { agent: "coder-e", paths: ["assets/**"] })
  assert.equal(await note(ship3d, ["assets/eyes.glb"], "adm-3d-ship"), FINISH.ship.review)
  assert.equal(await coderAngles(live.store, { taskID: ship3d.id, files: ["assets/eyes.glb"], key: "call-2", settings: on }), undefined)
  // Work outside the goal keeps the project's angle mode.
  const outside = await live.task("Tidy the build", undefined, { agent: "coder-f" })
  assert.match(await reviewerAngles(live.store, { reviewID: await live.review(outside, ["src/build.js"]), admissionID: "adm-outside", settings: { ...on, mode: "strict" } }),
    /^Review angles for this change: answer each angle explicitly in your findings/)
})

test("a merged task's follow-up is its own unresolved obligations, by its criterion's level now: ship only a criterion's, never side work's; a met criterion's waits at every level", async (t) => {
  const live = await project(t)
  await live.setup()
  const parent = await live.task("Build the face rig", goalLink(await live.focus(), { serves: "C1" }))
  const side = await live.task("Fix the launcher", goalLink(await live.focus(), SIDE), { agent: "coder-b" })
  const follow = (task) => ({ version: 2, kind: "merged", key: `k-${task.id}`, parent: task.id, agent: "coder", title: task.title, status: "pending", depth: 1, root: task.id, child: null, children: [], note: null,
    gaps: [{ id: "I2", text: "Gaze follows the cursor", kind: "todo", reason: "needs the rig" }] })
  await live.store.records("follow-ups").write(`${parent.id}.json`, follow(parent))
  await live.store.records("follow-ups").write(`${side.id}.json`, follow(side))
  const labels = async () => teamPanel({ main: { id: "nurel", enabled: true, role: "primary" }, specialists: [] }, [], {}, (await readTeamView(live.store, { sessionID: "ses_main" })).followUps)
    .find((group) => group.title === "Open gaps").items.map((item) => item.label)
  assert.equal(followUpRefusal(await live.focus(), parent), undefined, "solid: an unmet criterion's gaps follow up")
  assert.doesNotMatch(followUpRefusal(await live.focus(), side)?.held ?? "", /follows up only/, "solid follows up side work, admitted as side work")
  await live.change("level", { finish: "ship" })
  assert.equal(followUpRefusal(await live.focus(), parent), undefined, "ship: an unmet criterion's obligations")
  assert.equal(followUpRefusal(await live.focus(), side).held, "ship follows up only a criterion's gaps")
  assert.ok((await labels()).includes("1 open gap · follow-up held: ship follows up only a criterion's gaps"))
  for (const level of ["ship", "polish"]) {
    if (level === "polish") await live.change("level", { criterion: "C1", finish: "polish" })
    await live.pass("C1")
    assert.equal(followUpRefusal(await live.focus(), parent).held, "C1 is met", `${level}: a met criterion's follow-up waits`)
    await live.fail("C1")
  }
})
