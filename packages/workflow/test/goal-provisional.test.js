import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { applyCriterionChange, assessGoal, baselineChanges, confirmGoal, decideProposal, goalSnapshot, goalSummary, loadGoal, pendingGoalChanges, proposeGoalChange, recordEvidence, shownGoal, shownToken, undoProvisionalGoal } from "../src/goal.js"
import { goalTools } from "../src/goal-tools.js"
import { planState, revisePlan, setPlan } from "../src/plan-record.js"
import { teamStore } from "../src/team-store.js"
import { removeLast } from "./fixtures/remove-last.js"

// Where there is no goal yet, main's goal from the user's request applies at once as provisional, so
// planning never waits on the user: its criteria are main's plan until the user confirms it in /goal
// (which makes them the contract), writes it in their own words, or undoes it. Finishing it, and
// replacing a confirmed goal, still wait for the user.

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-provisional-")))
  removeLast(t, directory)
  return directory
}

const propose = (directory, action = "goal", payload = { statement: "A snake game in the browser", criteria: ["The snake moves with the arrow keys", "The game loads in a browser"] }) =>
  proposeGoalChange(directory, { action, payload, reason: "The user asked for it", by: "nurel" })
// What /goal showed the user, which Confirm, Edit and Undo are bound to.
const shown = async (directory) => shownGoal(await loadGoal(directory))
const context = { sessionID: "ses_main", messageID: "msg_1", agent: "nurel", callID: "call_1", abort: new AbortController().signal, metadata() {} }

test("with no goal, main's goal applies at once as provisional: its criteria are main's plan, and the user is told without having to act", async (t) => {
  const directory = await workspace(t)
  const toasts = []
  const session = { message: async ({ path }) => ({ data: path.messageID === context.messageID
    ? { info: { id: context.messageID, sessionID: context.sessionID, role: "assistant", parentID: "msg_user" }, parts: [] }
    : { info: { id: "msg_user", sessionID: context.sessionID, role: "user" }, parts: [{ type: "text", text: "Build a snake game in the browser" }] } }) }
  const tools = goalTools({ client: { session, tui: { showToast: async (toast) => { toasts.push(toast.body) } } }, directory }, { workspace: directory, coordinator: "nurel" }).tools
  const result = JSON.parse(await tools.workflow_goal_plan.execute({ action: "goal", statement: "A snake game in the browser", criteria: ["The snake moves", "The game loads in a browser"], reason: "The user asked for it" }, context))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual([result.applied, result.goal, result.provisional], ["P1", "G1", true])
  assert.deepEqual(result.criterionIDs, ["C1", "C2"])
  assert.match(result.next, /workflow_task_start requires serves/)
  assert.match(result.next, /^Applied now as a provisional goal: its criteria are your plan, so sign the plan against them with workflow_plan_set/)
  assert.deepEqual(toasts.map((toast) => [toast.title, toast.message]), [["Provisional goal", "Main set a provisional goal G1 from your request; confirm, edit or undo it in /goal"]])
  const ledger = await loadGoal(directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.provisional, ledger.goal.statement], ["G1", true, "A snake game in the browser"])
  assert.deepEqual(ledger.criteria.map((item) => [item.id, item.plan]), [["C1", true], ["C2", true]])
  assert.deepEqual(pendingGoalChanges(ledger), [], "nothing waits for the user")
  const assessed = await assessGoal(directory, ledger)
  assert.equal(goalSummary(assessed).goal.provisional, true)
  assert.match(goalSnapshot(assessed), /^Goal G1 \(provisional: the user has not confirmed it; its criteria are your plan\): A snake game in the browser$/m)
  // Its criteria are plan items: main rewords and drops them at once.
  assert.equal((await applyCriterionChange(directory, { action: "revise", payload: { criterion: "C1", text: "The snake turns with the arrow keys" }, reason: "Clearer", by: "nurel" })).status, "applied")
})

test("the plan is signed against a provisional goal's criteria, and stays signed when the user confirms it", async (t) => {
  const directory = await workspace(t)
  await propose(directory)
  const team = await teamStore(directory)
  const signed = await setPlan(team, { by: context, ledger: await loadGoal(directory), signOff: true, milestones: [{ title: "Movement", criteria: ["C1"] }, { title: "Web build", criteria: ["C2"] }] })
  assert.deepEqual(signed.signedOff.goal.criteria, { C1: 1, C2: 1 })
  await confirmGoal(directory, { by: "user", shown: await shown(directory) })
  assert.equal(planState(signed, await loadGoal(directory)).status, "signed", "confirming keeps the goal and its revisions")
})

test("Confirm makes the criteria the contract; Edit takes the user's wording and leaves them main's plan", async (t) => {
  const directory = await workspace(t)
  await propose(directory)
  const confirmed = await confirmGoal(directory, { by: "user", shown: await shown(directory) })
  const ledger = await loadGoal(directory)
  assert.deepEqual([confirmed.id, ledger.goal.provisional, ledger.criteria.map((item) => item.plan)], ["G1", undefined, [undefined, undefined]])
  assert.deepEqual(ledger.goal.baseline.criteria.map((item) => item.id), ["C1", "C2"])
  assert.deepEqual(baselineChanges(ledger), [])
  const reworded = await applyCriterionChange(directory, { action: "revise", payload: { criterion: "C1", text: "The snake moves somehow" }, reason: "Easier", by: "nurel" })
  assert.deepEqual([reworded.status, reworded.contract], ["pending", true], "a contract criterion's rewording waits for the user")
  await assert.rejects(confirmGoal(directory, { by: "user", shown: await shown(directory) }), /Goal G1 is already confirmed/)

  const edited = await workspace(t)
  await propose(edited)
  await confirmGoal(edited, { by: "user", statement: "  A snake game with levels  ", shown: await shown(edited) })
  const own = await loadGoal(edited)
  assert.deepEqual([own.goal.statement, own.goal.provisional, own.criteria.map((item) => item.plan), own.goal.baseline.criteria], ["A snake game with levels", undefined, [true, true], []])
})

test("Undo removes a provisional goal: there is no goal again, and it is archived as undone", async (t) => {
  const directory = await workspace(t)
  await propose(directory)
  const abandon = await propose(directory, "abandon", {})
  assert.equal(abandon.status, "pending", "abandoning still waits for the user")
  const undone = await undoProvisionalGoal(directory, { by: "user", shown: await shown(directory) })
  const ledger = await loadGoal(directory)
  assert.deepEqual([undone.id, ledger.goal, ledger.criteria, pendingGoalChanges(ledger)], ["G1", null, [], []])
  assert.equal(ledger.proposals.find((item) => item.id === abandon.id).status, "superseded")
  const archived = JSON.parse(await readFile(path.join(directory, ".nurel", "goals", "archive", "G1.json"), "utf8"))
  assert.deepEqual([archived.goal.status, archived.criteria.length], ["undone", 2])
  await assert.rejects(undoProvisionalGoal(directory, { by: "user", shown: shownGoal(await loadGoal(directory)) }), /The goal changed since it was shown \(nothing was shown\)/)
  const next = await propose(directory)
  assert.deepEqual([next.goal, next.provisional], ["G2", true], "a later goal from main is provisional again, under a new id")
})

test("replacing a confirmed goal still waits for the user, and a provisional goal cannot be finished until the user confirms it", async (t) => {
  const directory = await workspace(t)
  await propose(directory)
  await assert.rejects(propose(directory, "finish", {}),
    /Goal G1 is provisional: the user has not confirmed it, so it cannot be finished yet\. Ask the user to confirm it in \/goal first/)
  await confirmGoal(directory, { by: "user", shown: await shown(directory) })
  const finish = await propose(directory, "finish", {})
  assert.equal(finish.status, "pending", "finishing a confirmed goal waits for the user as always")
  await decideProposal(directory, finish.id, { accept: false, by: "user" })
  const replacement = await propose(directory, "goal", { statement: "A different game", criteria: ["It is different"] })
  assert.deepEqual([replacement.status, replacement.provisional], ["pending", undefined])
  assert.equal((await loadGoal(directory)).goal.statement, "A snake game in the browser", "the confirmed goal stays until the user accepts")
})

// Each control as the user works it: Confirm, Edit (the user's wording) and Undo of what /goal showed.
const CONTROLS = {
  confirm: (directory, seen) => confirmGoal(directory, { by: "user", shown: seen }),
  edit: (directory, seen) => confirmGoal(directory, { by: "user", statement: "The user's own wording", shown: seen }),
  undo: (directory, seen) => undoProvisionalGoal(directory, { by: "user", shown: seen }),
}

test("Confirm, Edit and Undo act only on the goal as shown: a criterion main added or reworded since, or a goal that replaced it, is refused untouched", async (t) => {
  for (const [name, control] of Object.entries(CONTROLS)) {
    const directory = await workspace(t)
    await propose(directory)
    const seen = await shown(directory)
    assert.deepEqual(seen, { goal: "G1", statement: "A snake game in the browser", criteria: [["C1", 1, "main"], ["C2", 1, "main"]] })
    await applyCriterionChange(directory, { action: "add", payload: { text: "An obligation added after the user opened /goal" }, reason: "Main's plan grew", by: "nurel" })
    const before = await loadGoal(directory)
    await assert.rejects(control(directory, seen), /^Error: The goal changed since it was shown \(C3 added\); reopen \/goal and decide again$/, name)
    const after = await loadGoal(directory)
    assert.deepEqual([after.revision, after.goal.provisional, after.criteria.map((item) => item.plan)], [before.revision, true, [true, true, true]], `${name}: nothing changed, and C3 is no contract`)
    await applyCriterionChange(directory, { action: "revise", payload: { criterion: "C1", text: "The snake turns" }, reason: "Clearer", by: "nurel" })
    await assert.rejects(control(directory, { ...seen, criteria: [...seen.criteria, ["C3", 1, "main"]] }), /\(C1 revised\)/, `${name}: a reworded criterion`)
    // Evidence recorded meanwhile changes nothing the user decides on, and stays.
    await recordEvidence(directory, { criterion: "C2", kind: "manual", outcome: "pass", summary: "Loads", source: "attested", by: "nurel", files: [] })
    const current = await shown(directory)
    const decided = await control(directory, current)
    assert.equal(decided.id, "G1")
    if (name !== "undo") assert.equal((await loadGoal(directory)).criteria.find((item) => item.id === "C2").evidence.length, 1, `${name}: the evidence stays`)
  }
})

test("a stale Confirm, Edit or Undo of an undone goal never acts on the goal main set after it", async (t) => {
  for (const [name, control] of Object.entries(CONTROLS)) {
    const directory = await workspace(t)
    await propose(directory)
    const seen = await shown(directory)
    await undoProvisionalGoal(directory, { by: "user in another view", shown: seen })
    await propose(directory, "goal", { statement: "A different later goal", criteria: ["Something else"] })
    await assert.rejects(control(directory, seen), /The goal changed since it was shown \(goal G1 is gone; the goal is now G2\)/, name)
    const ledger = await loadGoal(directory)
    assert.deepEqual([ledger.goal.id, ledger.goal.provisional, ledger.goal.statement], ["G2", true, "A different later goal"], `${name}: G2 is untouched`)
    assert.ok(ledger.history.some((item) => item.change === "undid provisional goal G1"), "the undo stays in the history")
  }
})

test("nurelcode goal accept and reject of a provisional goal's record bind to the goal as the record set it", async (t) => {
  const cli = (directory, ...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "goal", ...args, "--workspace", directory, "--registry", path.join(directory, "missing.json")], { cwd: directory })
    .then(({ stdout }) => ({ code: 0, output: stdout }), (error) => ({ code: error.code, output: `${error.stdout}${error.stderr}` }))
  const directory = await workspace(t)
  await propose(directory)
  await applyCriterionChange(directory, { action: "add", payload: { text: "An obligation the record never showed" }, reason: "Main's plan grew", by: "nurel" })
  for (const decision of ["accept", "reject"]) {
    const refused = await cli(directory, decision, "P1")
    assert.equal(refused.code, 1, decision)
    assert.match(refused.output, /The goal changed since it was shown \(C3 added\)/, decision)
  }
  assert.equal((await loadGoal(directory)).goal.provisional, true)
  await assert.rejects(decideProposal(directory, "P1", { accept: true, by: "user" }), /C3 added/)

  const replaced = await workspace(t)
  await propose(replaced)
  await undoProvisionalGoal(replaced, { by: "user", shown: await shown(replaced) })
  await propose(replaced, "goal", { statement: "A different later goal", criteria: ["Something else"] })
  for (const decision of ["accept", "reject"]) assert.match((await cli(replaced, decision, "P1")).output, /P1 was already undone/, decision)
  assert.deepEqual([(await loadGoal(replaced)).goal.id, (await loadGoal(replaced)).goal.provisional], ["G2", true])
  // Unchanged since the record set it, accept confirms it.
  const clean = await workspace(t)
  await propose(clean)
  assert.equal((await cli(clean, "accept", "P1")).code, 0)
  assert.equal((await loadGoal(clean)).goal.provisional, undefined)
})

test("nurelcode goal show prints the provisional goal with a token, and goal confirm|undo decide only the goal it showed", async (t) => {
  const cli = (directory, ...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "goal", ...args, "--workspace", directory, "--registry", path.join(directory, "missing.json")], { cwd: directory })
    .then(({ stdout }) => ({ code: 0, output: stdout }), (error) => ({ code: error.code, output: `${error.stdout}${error.stderr}` }))
  const token = async (directory) => /nurelcode goal confirm (G\d+:[0-9a-f]{12}) /.exec((await cli(directory, "show")).output)?.[1]
  for (const decision of ["confirm", "edit", "undo"]) {
    const directory = await workspace(t)
    await propose(directory)
    const shown = await cli(directory, "show")
    assert.match(shown.output, /Goal G1 is provisional: main set it from your request/)
    const first = await token(directory)
    assert.equal(first, shownToken(shownGoal(await loadGoal(directory))))
    // Main plans on: the token shown before no longer stands for the goal, and P1 is stale too.
    await applyCriterionChange(directory, { action: "add", payload: { text: "An obligation added after goal show" }, reason: "Main's plan grew", by: "nurel" })
    const args = decision === "undo" ? ["undo", first] : ["confirm", first, ...decision === "edit" ? ["--text", "The user's own wording"] : []]
    const stale = await cli(directory, ...args)
    assert.equal(stale.code, 1, decision)
    assert.match(stale.output, new RegExp(`The goal changed since nurelcode goal show printed ${first} \\(its statement or criteria changed\\); run nurelcode goal show`), decision)
    assert.equal((await loadGoal(directory)).goal.provisional, true)
    assert.match((await cli(directory, "accept", "P1")).output, /C3 added/)
    // Evidence recorded meanwhile does not change the token; the fresh one decides the current goal.
    await recordEvidence(directory, { criterion: "C3", kind: "manual", outcome: "pass", summary: "Seen", source: "attested", by: "nurel", files: [] })
    const fresh = await token(directory)
    assert.notEqual(fresh, first)
    const decided = await cli(directory, ...decision === "undo" ? ["undo", fresh] : ["confirm", fresh, ...decision === "edit" ? ["--text", "The user's own wording"] : []])
    assert.equal(decided.code, 0, `${decision}: ${decided.output}`)
    const ledger = await loadGoal(directory)
    if (decision === "undo") assert.equal(ledger.goal, null)
    else {
      assert.deepEqual([ledger.goal.id, ledger.goal.provisional, ledger.criteria.find((item) => item.id === "C3").evidence.length], ["G1", undefined, 1])
      assert.equal(ledger.goal.statement, decision === "edit" ? "The user's own wording" : "A snake game in the browser")
      assert.deepEqual(ledger.criteria.map((item) => item.plan), decision === "edit" ? [true, true, true] : [undefined, undefined, undefined])
    }
  }
  // A token for an undone goal never decides the goal main set after it.
  const replaced = await workspace(t)
  await propose(replaced)
  const old = await token(replaced)
  await undoProvisionalGoal(replaced, { by: "user", shown: await shown(replaced) })
  await propose(replaced, "goal", { statement: "A different later goal", criteria: ["Something else"] })
  for (const args of [["confirm", old], ["undo", old]]) assert.match((await cli(replaced, ...args)).output, /goal G1 is gone; the goal is now G2/)
  assert.deepEqual([(await loadGoal(replaced)).goal.id, (await loadGoal(replaced)).goal.provisional], ["G2", true])
  // goal undo CHANGE still undoes a criterion change.
  const changes = await workspace(t)
  await propose(changes)
  const added = await applyCriterionChange(changes, { action: "add", payload: { text: "One more" }, reason: "Plan", by: "nurel" })
  assert.match((await cli(changes, "undo", added.id)).output, new RegExp(`Undid ${added.id}`))
})
