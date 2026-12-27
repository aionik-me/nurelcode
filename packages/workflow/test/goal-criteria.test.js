import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { applyCriterionChange, assessGoal, baselineChanges, criterionChanges, decideProposal, decideProposals, goalSnapshot, goalSummary, historyResets, loadGoal, markGoalSeen, pinCriterion, proposeGoalChange, recordEvidence, setUserGoal, shownCriterion, staleNote, undoCriterionChange, waitingCriterionChanges } from "../src/goal.js"
import { goalTools } from "../src/goal-tools.js"
import { removeLast } from "./fixtures/remove-last.js"

// The goal's contract is the user's (its statement and the criteria they accepted); main keeps its own
// plan criteria current by itself, each change undoable; staleness clears by a check passing again or
// an explicit replacement, never by a revision or by other evidence over the same files.

const execute = promisify(execFile)

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-criteria-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/auth.js"), "export const login = 1\n")
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 30\n")
  return directory
}

// A goal the user accepted with its criteria: they are the contract.
async function contractGoal(directory, criteria = ["Login rejects SQL injection", "Sessions expire after 30 minutes"]) {
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship a safe login flow", criteria }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
}

// A goal the user set with /goal, whose criteria main adds: they are main's plan.
async function planGoal(directory, criteria = ["Login rejects SQL injection", "Sessions expire after 30 minutes"]) {
  await setUserGoal(directory, "Ship a safe login flow")
  for (const text of criteria) await change(directory, "add", { text })
}

const change = (directory, action, payload, reason = "The work showed it", call) => applyCriterionChange(directory, { action, payload, reason, by: "nurel", call })
const record = (directory, input) => recordEvidence(directory, { criterion: "C1", by: "nurel", source: "attested", summary: "s", files: [], ...input })
const assessed = async (directory) => assessGoal(directory, await loadGoal(directory))
const state = async (directory, id = "C1") => (await assessed(directory)).criteria.find((item) => item.id === id).state
// Pin, as /goal offers it: bound to the criterion as the dialog showed it.
const pin = async (directory, id) => pinCriterion(directory, id, { by: "user", shown: shownCriterion(await loadGoal(directory), id) })
const shape = (criteria) => criteria.map((item) => ({ id: item.id, rev: item.rev, text: item.text, priority: item.priority ?? "main", dropped: item.dropped }))

test("main's add, revise and drop of its plan apply at once with who, why and the criterion before; undo is a compensating edit under a new revision", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const added = await change(directory, "add", { text: "Failed logins are rate limited", priority: "secondary" }, "Security review found brute force")
  assert.deepEqual([added.status, added.payload.criterion, added.by, added.reason, added.goal, added.undo.before], ["applied", "C3", "nurel", "Security review found brute force", "G1", null])
  await record(directory, { kind: "test", outcome: "pass", command: "node --test", files: ["src/auth.js"] })
  const revised = await change(directory, "revise", { criterion: "C1", text: "Login rejects SQL injection and logs attempts" })
  assert.deepEqual([revised.undo.before.rev, revised.undo.after.rev], [1, 2])
  assert.equal(await state(directory), "open", "an old pass is never proof of new wording")
  const dropped = await change(directory, "drop", { criterion: "C2" }, "Sessions moved to the identity provider")
  assert.deepEqual(shape((await loadGoal(directory)).criteria).map((item) => [item.id, item.rev, item.dropped]), [["C1", 2, false], ["C2", 1, true], ["C3", 1, false]], "a drop is no new wording")
  assert.deepEqual(criterionChanges(await loadGoal(directory)).slice(0, 3).map((item) => [item.id, item.criterion, item.change]), [
    [dropped.id, "C2", 'dropped "Sessions expire after 30 minutes"'],
    [revised.id, "C1", '"Login rejects SQL injection" → "Login rejects SQL injection and logs attempts"'],
    [added.id, "C3", 'added "Failed logins are rate limited" (secondary)']])
  await undoCriterionChange(directory, dropped.id, { by: "user" })
  await undoCriterionChange(directory, revised.id, { by: "user" })
  await undoCriterionChange(directory, added.id, { by: "user" })
  const ledger = await loadGoal(directory)
  assert.deepEqual(shape(ledger.criteria), [
    { id: "C1", rev: 3, text: "Login rejects SQL injection", priority: "main", dropped: false },
    { id: "C2", rev: 1, text: "Sessions expire after 30 minutes", priority: "main", dropped: false },
    { id: "C3", rev: 1, text: "Failed logins are rate limited", priority: "secondary", dropped: true }])
  assert.equal(ledger.criteria[0].evidence.length, 1, "evidence stays for audit")
  assert.equal(await state(directory), "open", "the earlier wording comes back under a new revision: it needs its check again")
  assert.equal(await state(directory, "C2"), "open")
  await assert.rejects(undoCriterionChange(directory, added.id, { by: "user" }), new RegExp(`${added.id} was already undone`))
  assert.equal((await change(directory, "add", { text: "Audit log" })).payload.criterion, "C4", "ids are never reused")
})

test("a priority change keeps the revision and the evidence: a failing criterion stays failing", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  await record(directory, { kind: "test", outcome: "fail", command: "node --test test/acceptance.test.js", files: ["src/auth.js"] })
  await change(directory, "revise", { criterion: "C1", priority: "secondary" })
  const criterion = (await assessed(directory)).criteria[0]
  assert.deepEqual([criterion.state, criterion.rev, criterion.priority], ["failing", 1, "secondary"])
  // The same holds for a priority change the user accepts from before.
  const contract = await workspace(t)
  await contractGoal(contract)
  await record(contract, { kind: "test", outcome: "fail", command: "node --test", files: ["src/auth.js"] })
  const proposal = await proposeGoalChange(contract, { action: "revise", payload: { criterion: "C1", priority: "secondary" }, reason: "Later", by: "nurel" })
  await decideProposal(contract, proposal.id, { accept: true, by: "user" })
  assert.deepEqual([await state(contract), (await loadGoal(contract)).criteria[0].rev], ["failing", 1])
})

test("undo after later changes reverts only its own fields; a later write of the same field is an explicit conflict", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const reworded = await change(directory, "revise", { criterion: "C1", text: "Login rejects SQL injection in every field" })
  const demoted = await change(directory, "revise", { criterion: "C1", priority: "secondary" })
  await change(directory, "revise", { criterion: "C2", text: "Sessions expire after 15 minutes" })
  await record(directory, { kind: "test", outcome: "pass", command: "node --test", files: ["src/auth.js"] })
  // Its wording back; the later priority, the other criterion and the evidence stay.
  await undoCriterionChange(directory, reworded.id, { by: "user" })
  const ledger = await loadGoal(directory)
  assert.deepEqual(shape(ledger.criteria).map((item) => [item.id, item.text, item.priority, item.rev]), [["C1", "Login rejects SQL injection", "secondary", 3], ["C2", "Sessions expire after 15 minutes", "main", 2]])
  assert.equal(ledger.criteria[0].evidence.length, 1)
  const again = await change(directory, "revise", { criterion: "C1", priority: "main" })
  await assert.rejects(undoCriterionChange(directory, demoted.id, { by: "user" }), new RegExp(`C1's priority changed after ${demoted.id} \\(${again.id}\\); undo ${again.id} first`))
  await undoCriterionChange(directory, again.id, { by: "user" })
  await undoCriterionChange(directory, demoted.id, { by: "user" })
  assert.equal((await loadGoal(directory)).criteria[0].priority, "main")
  // A change to a goal the user has since replaced cannot be undone.
  const late = await change(directory, "add", { text: "One more" })
  await setUserGoal(directory, "Another goal")
  await assert.rejects(undoCriterionChange(directory, late.id, { by: "user" }), /changed goal G1, which is no longer the active goal/)
})

test("a retried call after a lost reply applies once, with one toast", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const first = await change(directory, "add", { text: "Audit log" }, "Compliance", "call_1")
  const again = await change(directory, "add", { text: "Audit log" }, "Compliance", "call_1")
  assert.deepEqual([again.id, again.repeated], [first.id, true])
  assert.equal((await loadGoal(directory)).criteria.length, 3)
  await assert.rejects(change(directory, "add", { text: "Another" }, "Compliance", "call_1"), new RegExp(`This tool call already made ${first.id} \\(add C3 "Audit log"\\); a different change needs its own call`))
  const toasts = []
  const tools = goalTools({ client: { tui: { showToast: async (toast) => { toasts.push(toast.body) } } }, directory }, { workspace: directory, coordinator: "nurel" }).tools
  const context = { sessionID: "ses_main", messageID: "msg_1", agent: "nurel", callID: "call_2", abort: new AbortController().signal, metadata() {} }
  const results = [await tools.workflow_goal_plan.execute({ action: "add", text: "Rate limits", reason: "Abuse" }, context), await tools.workflow_goal_plan.execute({ action: "add", text: "Rate limits", reason: "Abuse" }, context)]
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(JSON.parse(results[0]).applied, JSON.parse(results[1]).applied)
  assert.equal((await loadGoal(directory)).criteria.length, 4)
  assert.deepEqual(toasts.map((toast) => toast.title), ["Main changed the goal's plan"])
  assert.match(toasts[0].message, /add C4 "Rate limits" · undo in \/goal$/)
})

// A goal whose first change, made by call_original, has moved to the archive.
async function archivedWorkspace(t) {
  const directory = await workspace(t)
  await planGoal(directory)
  const first = await change(directory, "add", { text: "One criterion from one call" }, "Plan", "call_original")
  for (const index of Array.from({ length: 101 }, (_, item) => item)) await change(directory, "revise", { criterion: "C1", priority: index % 2 ? "main" : "secondary" }, "Plan", `call_${index}`)
  return { directory, first, archive: path.join(directory, ".nurel/goals/changes/G1.jsonl") }
}

const replay = (directory) => change(directory, "add", { text: "One criterion from one call" }, "Plan", "call_original")

test("a retried call finds its first result even after its record moved to the archive", async (t) => {
  const space = await archivedWorkspace(t)
  assert.ok(!(await loadGoal(space.directory)).proposals.some((item) => item.id === space.first.id), "the record left the ledger")
  const again = await replay(space.directory)
  assert.deepEqual([again.id, again.repeated, again.payload.criterion], [space.first.id, true, "C3"])
  assert.equal((await loadGoal(space.directory)).criteria.filter((item) => item.text === "One criterion from one call").length, 1)
  await assert.rejects(change(space.directory, "add", { text: "Something else" }, "Plan", "call_original"), new RegExp(`This tool call already made ${space.first.id}`))
})

test("a damaged change archive refuses the one call that met it, is set aside with its bytes and a reset marker, and calls go on", async (t) => {
  const damage = {
    missing: async (archive) => rename(archive, `${archive}.aside`),
    unreadable: async (archive) => { await rm(archive); await mkdir(archive); await writeFile(path.join(archive, "inside"), "kept") },
    malformed: async (archive) => writeFile(archive, `${await readFile(archive, "utf8")}{ not a record\n`),
    // Valid JSON short of a change record: only the id of the call's own record is left.
    incomplete: async (archive) => {
      const rows = (await readFile(archive, "utf8")).trim().split("\n")
      await writeFile(archive, [JSON.stringify({ id: JSON.parse(rows[0]).id }), ...rows.slice(1)].join("\n") + "\n")
    },
  }
  const reasons = { missing: "it is missing", unreadable: "it cannot be read \\(EISDIR\\)", malformed: "line 5 is damaged", incomplete: "line 1 is damaged" }
  for (const [kind, apply] of Object.entries(damage)) {
    const space = await archivedWorkspace(t)
    await apply(space.archive)
    const damagedBytes = ["malformed", "incomplete"].includes(kind) ? await readFile(space.archive, "utf8") : undefined
    await assert.rejects(replay(space.directory), new RegExp(`Goal G1's archived change history was damaged \\(${reasons[kind]}\\)${kind === "missing" ? "" : " and is set aside as \\.nurel/damaged/\\d+-G1\\.jsonl"}, so this call could not be checked against the 4 changes it held and was not applied`), kind)
    const ledger = await loadGoal(space.directory)
    assert.equal(ledger.criteria.filter((item) => item.text === "One criterion from one call").length, 1, `${kind}: nothing applied`)
    const reset = ledger.goal.historyResets[0]
    assert.match(reset.why, new RegExp(reasons[kind]))
    assert.deepEqual([reset.unchecked, ledger.goal.archivedChanges, typeof reset.at, reset.note], [4, 0, "string", "Retries of tool calls from before this cannot be recognised: such a call no longer in the ledger applies as new."])
    assert.match(historyResets(ledger)[0].wording, /^Older change history was damaged and set aside on .+; retries from before it can't be recognised$/)
    if (["malformed", "incomplete"].includes(kind)) {
      assert.equal(await readFile(path.join(space.directory, reset.kept), "utf8"), damagedBytes, "the damaged bytes are kept")
      assert.equal(await readFile(space.archive, "utf8"), "", "a fresh archive starts")
    }
    if (kind === "unreadable") assert.equal(await readFile(path.join(space.directory, reset.kept, "inside"), "utf8"), "kept")
    // The next call goes on; the retry from before the reset is not recognised and applies as new, as the marker says.
    const next = await replay(space.directory)
    assert.deepEqual([next.status, next.repeated, next.payload.criterion], ["applied", undefined, "C4"], kind)
    assert.equal((await change(space.directory, "add", { text: "A fresh change" }, "Plan", "call_fresh")).status, "applied")
  }
})

test("an archived record from before call receipts, without call or request, is whole: a retry still finds its own", async (t) => {
  const space = await archivedWorkspace(t)
  const rows = (await readFile(space.archive, "utf8")).trim().split("\n").map((row) => JSON.parse(row))
  assert.deepEqual(rows.map((row) => row.call ?? null), [null, null, "call_original", "call_0"], "the criteria planGoal added came without a call")
  const write = (list) => writeFile(space.archive, list.map((row) => JSON.stringify(row)).join("\n") + "\n")
  await write(rows.map((row) => row.call === "call_0" ? Object.fromEntries(Object.entries(row).filter(([key]) => !["call", "request"].includes(key))) : row))
  const again = await replay(space.directory)
  assert.deepEqual([again.id, again.repeated], [space.first.id, true])
  assert.equal((await loadGoal(space.directory)).goal.historyResets, undefined)
  // A receipt with its call but not its request is broken, not old.
  await write(rows.map((row) => row.call === "call_0" ? { ...row, request: undefined } : row))
  await assert.rejects(replay(space.directory), /archived change history was damaged \(line 4 is damaged\)/)
})

test("the user hears of a damaged change history without acting, and nurelcode goal lists it", async (t) => {
  const space = await archivedWorkspace(t)
  await rename(space.archive, `${space.archive}.aside`)
  const toasts = []
  const tools = goalTools({ client: { tui: { showToast: async (toast) => { toasts.push(toast.body) } } }, directory: space.directory }, { workspace: space.directory, coordinator: "nurel" }).tools
  const context = { sessionID: "ses_main", messageID: "msg_9", agent: "nurel", callID: "call_9", abort: new AbortController().signal, metadata() {} }
  await assert.rejects(tools.workflow_goal_plan.execute({ action: "add", text: "After the damage", reason: "Plan" }, context), /archived change history was damaged \(it is missing\)/)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(toasts.map((toast) => [toast.title, toast.variant]), [["Goal history set aside", "warning"]])
  assert.match(JSON.parse(await tools.workflow_goal_plan.execute({ action: "add", text: "After the damage", reason: "Plan" }, { ...context, callID: "call_10" })).next, /Applied now/)
  const shown = await execute(process.execPath, [new URL("../src/entry.js", import.meta.url).pathname, "goal", "show", "--workspace", space.directory, "--registry", path.join(space.directory, "missing.json")], { cwd: space.directory })
  assert.match(shown.stdout, /\nOlder change history was damaged and set aside on .+; retries from before it can't be recognised \(it is missing; 4 archived changes can no longer be checked\)\.\n/)
})

test("rewording, dropping or demoting a criterion the user accepted waits for them; promoting one and changing main's plan do not", async (t) => {
  const directory = await workspace(t)
  await contractGoal(directory)
  for (const [action, payload] of [["revise", { criterion: "C1", text: "Login rejects most SQL injection" }], ["drop", { criterion: "C2" }], ["revise", { criterion: "C2", priority: "secondary" }]]) {
    const proposal = await change(directory, action, payload)
    assert.deepEqual([proposal.status, proposal.contract, proposal.rev], ["pending", true, 1])
  }
  assert.deepEqual(shape((await loadGoal(directory)).criteria).map((item) => [item.text, item.priority, item.dropped]), [["Login rejects SQL injection", "main", false], ["Sessions expire after 30 minutes", "main", false]], "the contract is unchanged")
  assert.deepEqual(waitingCriterionChanges(await loadGoal(directory)), [], "scope changes are decided one at a time, never in bulk")
  // Main's own criteria move freely, until the user pins one into the contract.
  const added = await change(directory, "add", { text: "Audit log", priority: "secondary" })
  assert.equal((await change(directory, "revise", { criterion: added.payload.criterion, priority: "main" })).status, "applied")
  await pin(directory, added.payload.criterion)
  assert.equal((await change(directory, "revise", { criterion: added.payload.criterion, text: "Audit log of logins" })).status, "pending")
  await assert.rejects(pin(directory, "C1"), /C1 is already part of the goal's contract/)
  // The user's accept of a scope change applies it.
  const pending = goalSummary(await assessed(directory)).pending
  await decideProposal(directory, pending[0].id, { accept: true, by: "user" })
  assert.equal((await loadGoal(directory)).criteria[0].text, "Login rejects most SQL injection")
})

test("Pin takes the criterion as /goal showed it: never main's rewording since, nor another goal's criterion with the same id", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const shown = shownCriterion(await loadGoal(directory), "C1")
  assert.deepEqual(shown, { goal: "G1", id: "C1", rev: 1, text: "Login rejects SQL injection", priority: "main" })
  await change(directory, "revise", { criterion: "C1", text: "Login rejects most SQL injection" })
  const before = await loadGoal(directory)
  await assert.rejects(pinCriterion(directory, "C1", { by: "user", shown }), /^Error: The goal changed since it was shown \(C1 was reworded\); reopen \/goal and decide again$/)
  assert.deepEqual([(await loadGoal(directory)).revision, (await loadGoal(directory)).criteria[0].plan], [before.revision, true], "nothing changed and the rewording is no contract")
  await change(directory, "revise", { criterion: "C2", priority: "secondary" })
  await assert.rejects(pinCriterion(directory, "C2", { by: "user", shown: { goal: "G1", id: "C2", rev: 1, text: "Sessions expire after 30 minutes", priority: "main" } }), /C2's priority changed/)
  // Evidence recorded meanwhile is not part of what was shown, and stays.
  const fresh = shownCriterion(await loadGoal(directory), "C1")
  await record(directory, { kind: "manual", outcome: "pass" })
  assert.equal((await pinCriterion(directory, "C1", { by: "user", shown: fresh })).plan, undefined)
  assert.equal((await loadGoal(directory)).criteria[0].evidence.length, 1)
  await assert.rejects(pinCriterion(directory, "C2", { by: "user" }), /nothing was shown/)

  // A goal that replaced the shown one is never pinned through it.
  const replaced = await workspace(t)
  await planGoal(replaced)
  const old = shownCriterion(await loadGoal(replaced), "C1")
  await setUserGoal(replaced, "Another goal")
  await change(replaced, "add", { text: "Main's own C1 of the new goal" })
  await assert.rejects(pinCriterion(replaced, "C1", { by: "user", shown: old }), /goal G1 is gone; the goal is now G2/)
  const ledger = await loadGoal(replaced)
  assert.deepEqual([ledger.criteria[0].plan, ledger.proposals.some((item) => item.action === "pin")], [true, false])
})

test("a revise that changes nothing is refused: a check passing again clears staleness, and a lesson saying otherwise is wrong", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const refusal = /C1 already reads so; nothing was revised\. A stale criterion needs fresh evidence, not a revision.*workflow_goal_record.*replaces.*re-attestation cannot clear a stale flag is now wrong/
  for (const payload of [{ text: "Login rejects SQL injection" }, { text: "  Login rejects SQL injection " }, { priority: "main" }, { text: "Login rejects SQL injection", priority: "main" }])
    await assert.rejects(change(directory, "revise", { criterion: "C1", ...payload }), refusal)
  const ledger = await loadGoal(directory)
  assert.deepEqual([ledger.criteria[0].rev, ledger.proposals.length], [1, 2], "nothing was recorded")
})

test("the last main criterion is never dropped or demoted, a drop needs a reason, and a goal holds at most twelve criteria", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory, ["Login rejects SQL injection"])
  await assert.rejects(change(directory, "drop", { criterion: "C1" }), /C1 is the last main criterion of the user's goal G1; dropping it would leave nothing the goal needs/)
  await assert.rejects(change(directory, "revise", { criterion: "C1", priority: "secondary" }), /demoting it would leave nothing the goal needs/)
  await assert.rejects(applyCriterionChange(directory, { action: "drop", payload: { criterion: "C1" }, reason: " ", by: "nurel" }), /A reason is required: say why the goal no longer needs this criterion/)
  await change(directory, "add", { text: "Secondary polish", priority: "secondary" })
  await assert.rejects(change(directory, "drop", { criterion: "C1" }), /last main criterion/, "a secondary criterion does not count")
  await change(directory, "add", { text: "Sessions expire" })
  await change(directory, "drop", { criterion: "C1" }, "Covered by C3 now")
  for (const index of Array.from({ length: 10 }, (_, item) => item)) await change(directory, "add", { text: `Criterion ${index}` })
  await assert.rejects(change(directory, "add", { text: "One too many" }), /Goal G1 already holds 12 criteria, the most it takes/)
})

test("the goal statement, finish and abandon still wait for the user, and finishing shows the criteria against what the user set", async (t) => {
  const directory = await workspace(t)
  await assert.rejects(change(directory, "add", { text: "Login works" }), /No confirmed goal: the user sets it with \/goal/)
  for (const action of ["goal", "finish", "abandon"]) await assert.rejects(change(directory, action, {}), /action must be add, revise, drop/)
  await contractGoal(directory, ["Login works", "Sessions expire"])
  const restated = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship an easier goal", criteria: ["Anything"] }, reason: "Simpler", by: "nurel" })
  assert.equal((await loadGoal(directory)).goal.statement, "Ship a safe login flow", "a proposed statement is not the goal")
  await decideProposal(directory, restated.id, { accept: false, by: "user" })
  await change(directory, "add", { text: "Audit log" })
  await change(directory, "drop", { criterion: "C2" }, "Not needed")
  const finish = await proposeGoalChange(directory, { action: "finish", reason: "All met", by: "nurel" })
  assert.equal(finish.status, "pending")
  assert.equal((await loadGoal(directory)).goal.id, "G1")
  assert.deepEqual(baselineChanges(await loadGoal(directory)), ['C3 added by main: "Audit log"'], "the contract's C2 is still there: dropping it waits for the user")
})

test("the initial criteria of a goal the user set apply at once, and /goal marks those changed since the user last looked", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const summary = goalSummary(await assessed(directory))
  assert.deepEqual([summary.total, summary.needsCriteria, summary.pending], [2, false, []])
  assert.equal(await markGoalSeen(directory), 0)
  assert.deepEqual(criterionChanges(await loadGoal(directory), { seen: 0 }).map((item) => [item.id, item.unseen]), [["P2", true], ["P1", true]])
  await change(directory, "revise", { criterion: "C2", text: "Sessions expire after 30 minutes of inactivity" })
  const seen = await markGoalSeen(directory)
  assert.equal(seen, 2)
  assert.deepEqual(criterionChanges(await loadGoal(directory), { seen }).filter((item) => item.unseen).map((item) => item.criterion), ["C2"])
  const revision = (await loadGoal(directory)).revision
  assert.equal(await markGoalSeen(directory), 3)
  assert.equal((await loadGoal(directory)).revision, revision, "looking never changes the ledger's revision")
})

test("every change since the goal was set is kept: older records move to an archive the goal counts", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory, ["Login rejects SQL injection", "Sessions expire"])
  for (const index of Array.from({ length: 60 }, (_, item) => item)) await change(directory, "revise", { criterion: "C2", text: `Sessions expire after ${index + 1} minutes` })
  for (const index of Array.from({ length: 50 }, (_, item) => item)) await change(directory, "revise", { criterion: "C1", text: `Login rejects SQL injection, take ${index + 1}` })
  const ledger = await loadGoal(directory)
  assert.equal(criterionChanges(ledger).length, 100)
  assert.equal(ledger.goal.archivedChanges, 12)
  const archived = (await readFile(path.join(directory, ".nurel/goals/changes/G1.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line).id)
  assert.deepEqual(archived, Array.from({ length: 12 }, (_, index) => `P${index + 1}`))
  assert.deepEqual(baselineChanges(ledger), ['C1 added by main: "Login rejects SQL injection, take 50"', 'C2 added by main: "Sessions expire after 60 minutes"'])
})

test("accept all and reject all decide exactly the criterion changes listed, under one lock, with an outcome for each", async (t) => {
  const directory = await workspace(t)
  await contractGoal(directory)
  const add = await proposeGoalChange(directory, { action: "add", payload: { text: "Audit log" }, reason: "Compliance", by: "nurel" })
  const revise = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C1", text: "Login rejects SQL injection and XSS" }, reason: "Scope", by: "nurel" })
  const conflicting = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C1", text: "Login rejects SQL injection everywhere" }, reason: "Scope", by: "nurel" })
  const reset = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C2", text: "Sessions expire after 30 minutes" }, reason: "State reset only", by: "nurel" })
  const finish = await proposeGoalChange(directory, { action: "finish", reason: "Done", by: "nurel" })
  const shown = waitingCriterionChanges(await loadGoal(directory))
  assert.deepEqual(shown.map((item) => item.id), [add.id, revise.id, conflicting.id, reset.id], "finish is never in the list")
  const late = await proposeGoalChange(directory, { action: "add", payload: { text: "Arrived after the list" }, reason: "Later", by: "nurel" })
  const results = await decideProposals(directory, [...shown, { id: finish.id }], { accept: true, by: "user" })
  assert.deepEqual(results.map((item) => [item.id, item.status ?? "refused"]), [[add.id, "accepted"], [revise.id, "accepted"], [conflicting.id, "refused"], [reset.id, "obsolete"], [finish.id, "refused"]])
  assert.match(results[2].refused, /targets revision 1 of G1\/C1, which is now revision 2; propose it again/)
  assert.match(results[4].refused, /is decided on its own/)
  assert.deepEqual(goalSummary(await assessed(directory)).pending.map((item) => item.id), [conflicting.id, finish.id, late.id], "nothing listed later is touched")
  assert.deepEqual(await decideProposals(directory, [{ id: conflicting.id, rev: 2 }], { accept: false, by: "user" }), [{ id: conflicting.id, refused: `${conflicting.id} is not the change that was listed` }])
  assert.deepEqual(await decideProposals(directory, [{ id: conflicting.id, rev: 1 }], { accept: false, by: "user" }), [{ id: conflicting.id, status: "rejected" }])
  assert.deepEqual((await loadGoal(directory)).criteria.map((item) => item.text), ["Login rejects SQL injection and XSS", "Sessions expire after 30 minutes", "Audit log"])
})

test("each accepted change from before keeps the bounds main's changes keep, as the ledger stands after the ones accepted with it", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory, ["First main criterion", "Second main criterion"])
  const first = await proposeGoalChange(directory, { action: "drop", payload: { criterion: "C1" }, reason: "Old", by: "nurel" })
  const second = await proposeGoalChange(directory, { action: "drop", payload: { criterion: "C2" }, reason: "Old", by: "nurel" })
  const results = await decideProposals(directory, waitingCriterionChanges(await loadGoal(directory)), { accept: true, by: "user" })
  assert.deepEqual(results.map((item) => [item.id, item.status ?? "refused"]), [[first.id, "accepted"], [second.id, "refused"]])
  assert.match(results[1].refused, /would leave goal G1 without a main criterion \(C2 is its last\)/)
  await assert.rejects(decideProposal(directory, second.id, { accept: true, by: "user" }), /without a main criterion/, "a single accept keeps it too")
  const capped = await workspace(t)
  await planGoal(capped, Array.from({ length: 11 }, (_, index) => `Main criterion ${index + 1}`))
  await proposeGoalChange(capped, { action: "add", payload: { text: "First pending addition" }, reason: "Old", by: "nurel" })
  await proposeGoalChange(capped, { action: "add", payload: { text: "Second pending addition" }, reason: "Old", by: "nurel" })
  const added = await decideProposals(capped, waitingCriterionChanges(await loadGoal(capped)), { accept: true, by: "user" })
  assert.deepEqual(added.map((item) => item.status ?? "refused"), ["accepted", "refused"])
  assert.match(added[1].refused, /more than the 12 criteria it holds/)
  assert.equal((await loadGoal(capped)).criteria.filter((item) => !item.dropped).length, 12)
})

test("nurelcode goal accept|reject --all decides the listed criterion changes, goal undo takes back main's, and goal show labels them", async (t) => {
  const directory = await workspace(t)
  await contractGoal(directory)
  await proposeGoalChange(directory, { action: "add", payload: { text: "Audit log" }, reason: "Compliance", by: "nurel" })
  await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C2", text: "Sessions expire after 30 minutes" }, reason: "State reset only", by: "nurel" })
  const entry = new URL("../src/entry.js", import.meta.url).pathname
  const run = (...args) => execute(process.execPath, [entry, "goal", ...args, "--workspace", directory, "--registry", path.join(directory, "missing.json")], { cwd: directory })
    .then((result) => result.stdout)
  assert.match(await run("show"), /\n2 criterion changes from before await you: nurelcode goal accept --all or goal reject --all\n/)
  assert.equal(await run("reject", "--all"), "Rejected P2.\nRetired P3 as obsolete: they changed nothing, and fresh evidence clears a stale criterion now.\n")
  assert.equal(await run("reject", "--all"), "No criterion changes from before await you.\n")
  const applied = await change(directory, "add", { text: "Rate limits" }, "Abuse seen in the logs")
  assert.match(await run("show"), new RegExp(`Criteria changes, newest first \\(nurelcode goal undo CHANGE takes back one of main's\\):\\n {2}${applied.id} .* C3 added "Rate limits"\\n {5}Why: Abuse seen in the logs\\n`))
  assert.equal(await run("undo", applied.id), `Undid ${applied.id}: C3 reads as it did before. The coordinator sees it in its next goal snapshot or status call.\n`)
  assert.equal((await loadGoal(directory)).criteria[2].dropped, true)
  await proposeGoalChange(directory, { action: "finish", reason: "Done", by: "nurel" })
  assert.match(await run("show"), /\nBefore you accept P\d+ \(finish\), the criteria against what you set:\n {2}unchanged\n/)
})

test("a stale or failing check clears only when the same check passes again; other evidence over the same files never clears it", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  await record(directory, { kind: "test", outcome: "pass", command: "node --test test/behavior.test.js", files: ["src/auth.js", "src/session.js"] })
  await writeFile(path.join(directory, "src/auth.js"), "export const login = 2\n")
  assert.equal(await state(directory), "stale")
  await record(directory, { kind: "check", outcome: "pass", command: "true", files: ["src/auth.js", "src/session.js"] })
  await record(directory, { kind: "review", outcome: "pass", files: ["src/auth.js", "src/session.js"] })
  await record(directory, { kind: "manual", outcome: "pass", files: ["src/auth.js", "src/session.js"] })
  assert.equal(await state(directory), "stale")
  await record(directory, { kind: "test", outcome: "pass", command: "node --test test/behavior.test.js", files: ["src/auth.js", "src/session.js"] })
  assert.equal(await state(directory), "met")
  // A failure stands through passes of every other source, and clears when its own check passes.
  await record(directory, { criterion: "C2", kind: "test", outcome: "fail", command: "node --test test/session.test.js", files: ["src/session.js"] })
  await record(directory, { criterion: "C2", kind: "test", outcome: "pass", command: "npm run e2e", files: ["src/session.js"] })
  await record(directory, { criterion: "C2", kind: "review", outcome: "pass", files: ["src/session.js"] })
  assert.equal(await state(directory, "C2"), "failing")
  await record(directory, { criterion: "C2", kind: "test", outcome: "pass", command: "node --test test/session.test.js", files: ["src/session.js"] })
  assert.equal(await state(directory, "C2"), "met")
})

test("a different check replaces old evidence only explicitly, for the same purpose and scope, with files read whole; both stay for audit", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const review = await record(directory, { kind: "review", outcome: "pass", summary: "Auth and session interplay reviewed", files: ["src/auth.js", "src/session.js"] })
  await writeFile(path.join(directory, "src/auth.js"), "export const login = 2\n")
  assert.equal(await state(directory), "stale")
  const replace = (input) => record(directory, { kind: "review", outcome: "pass", replaces: [review.id], replaceReason: "The same auth and session interplay, reviewed again after the rewrite", ...input })
  // The auth+session review is not replaced by an auth-only review, even though session's bytes stayed.
  await assert.rejects(replace({ files: ["src/auth.js"] }), new RegExp(`A replacement covers what ${review.id} did: name src/session.js too`))
  await assert.rejects(replace({ kind: "test", command: "node --test", files: ["src/auth.js", "src/session.js"] }), new RegExp(`${review.id} is a review; only a review replaces it`))
  await assert.rejects(record(directory, { kind: "review", outcome: "pass", replaces: [review.id], files: ["src/auth.js", "src/session.js"] }), /A replacement needs replace_reason/)
  await assert.rejects(replace({ files: [{ path: "src/auth.js", sha256: "a".repeat(64), provenance: "read-bracketed", range: { offset: 1, limit: 5 } }, "src/session.js"] }), /src\/auth\.js was not read whole and certain \(a partial read\)/)
  await assert.rejects(replace({ files: [{ path: "src/auth.js", sha256: "a".repeat(64), provenance: "uncertain" }, "src/session.js"] }), /not read whole and certain \(uncertain\)/)
  await assert.rejects(replace({ files: ["src/auth.js", "src/session.js"], replaces: ["E99"] }), /E99 is not evidence of G1\/C1/)
  // The rewrite moved part of auth into a new file: the replacement reviews all three.
  await writeFile(path.join(directory, "src/token.js"), "export const token = 1\n")
  const replacement = await replace({ files: ["src/auth.js", "src/session.js", "src/token.js"] })
  const criterion = (await assessed(directory)).criteria[0]
  assert.equal(criterion.state, "met")
  const old = criterion.sources.find((item) => item.id === review.id)
  assert.deepEqual([old.state, old.replacedBy], ["replaced", replacement.id])
  assert.deepEqual(replacement.replaces, [review.id])
  assert.equal((await loadGoal(directory)).criteria[0].evidence.length, 2, "the old evidence stays")
  // A failing check is replaced only by a check that then passes; a failing replacement still fails.
  const failing = await record(directory, { criterion: "C2", kind: "test", outcome: "fail", command: "node --test test/old-session.test.js", files: ["src/session.js"] })
  const renamed = await record(directory, { criterion: "C2", kind: "test", outcome: "fail", command: "node --test test/session.test.js", files: ["src/session.js"], replaces: [failing.id], replaceReason: "The session test was renamed; same cases" })
  assert.equal(await state(directory, "C2"), "failing")
  await record(directory, { criterion: "C2", kind: "test", outcome: "pass", command: "node --test test/session.test.js", files: ["src/session.js"] })
  assert.equal(await state(directory, "C2"), "met", `the renamed check (${renamed.id}) passing clears the obligation it took over`)
})

test("an attested result of the same check never clears an observed failure or staleness; an observed rerun does", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const command = "node --test test/auth.test.js"
  const observed = (outcome) => record(directory, { kind: "test", outcome, command, source: "observed", observed: { tool: "bash", callID: `call_${outcome}`, exit: outcome === "pass" ? 0 : 1 }, files: ["src/auth.js"] })
  const failed = await observed("fail")
  await record(directory, { kind: "test", outcome: "pass", command, files: ["src/auth.js"] })
  const criterion = (await assessed(directory)).criteria[0]
  assert.deepEqual([criterion.state, criterion.failing], ["failing", [failed.id]], "the observed failure still stands beside the attested pass")
  await observed("pass")
  assert.equal(await state(directory), "met")
  // An observed pass gone stale: an attested pass of the same command does not clear it.
  await writeFile(path.join(directory, "src/auth.js"), "export const login = 2\n")
  await record(directory, { kind: "test", outcome: "pass", command, files: ["src/auth.js"] })
  assert.equal(await state(directory), "stale")
  // An attested failure of the same command still counts.
  await observed("pass")
  await record(directory, { kind: "test", outcome: "fail", command, files: ["src/auth.js"] })
  assert.equal(await state(directory), "failing")
  await observed("pass")
  assert.equal(await state(directory), "met", "an observed rerun supersedes every earlier result of its check")
  // Trimming keeps the observed result standing too.
  const ledger = await loadGoal(directory)
  assert.ok(ledger.criteria[0].evidence.some((item) => item.source === "observed"))
})

test("an observed verification is never replaced by an attested claim, and a deleted path is verified absent explicitly", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  const observed = await record(directory, { kind: "test", outcome: "pass", command: "node --test", source: "observed", observed: { tool: "bash", callID: "call_1", exit: 0 }, files: [{ path: "src/auth.js", sha256: "0".repeat(64), provenance: "run-bracketed" }] })
  await assert.rejects(record(directory, { kind: "check", outcome: "pass", command: "npm test", files: ["src/auth.js"], replaces: [observed.id], replaceReason: "Same suite" }), new RegExp(`${observed.id} was observed by NurelCode; only an observed run or review replaces it`))
  // Absence has its own entry: sha256 null means unknown, never deleted.
  const review = await record(directory, { criterion: "C2", kind: "review", outcome: "pass", files: ["src/auth.js", "src/session.js"] })
  await unlink(path.join(directory, "src/session.js"))
  assert.equal(await state(directory, "C2"), "stale")
  await assert.rejects(record(directory, { criterion: "C2", kind: "review", outcome: "pass", files: ["src/session.js"] }), /src\/session\.js does not exist or is not a file/)
  await assert.rejects(record(directory, { criterion: "C2", kind: "review", outcome: "pass", absent: ["src/auth.js"] }), /src\/auth\.js exists; absent lists only paths that are gone/)
  const gone = await record(directory, { criterion: "C2", kind: "review", outcome: "pass", files: ["src/auth.js"], absent: ["src/session.js"], replaces: [review.id], replaceReason: "Session handling was removed; auth reviewed without it" })
  assert.deepEqual(gone.files.at(-1), { path: "src/session.js", absent: true, provenance: "record" })
  assert.equal(await state(directory, "C2"), "met")
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 5\n")
  assert.equal(await state(directory, "C2"), "stale", "a path verified absent that comes back is a change")
})

test("a wording change carries failing and stale results as obligations of the new wording, and never takes old passes as proof of it", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory)
  await record(directory, { kind: "test", outcome: "fail", command: "node --test test/auth.test.js", files: ["src/auth.js"] })
  await record(directory, { kind: "review", outcome: "pass", files: ["src/auth.js"] })
  const revised = await change(directory, "revise", { criterion: "C1", text: "Login rejects SQL injection and logs attempts" })
  const criterion = (await assessed(directory)).criteria[0]
  assert.deepEqual([criterion.state, criterion.sources.map((item) => [item.kind, item.state, item.rev])], ["failing", [["test", "failing", 1]]], "the old review's pass is not carried")
  await undoCriterionChange(directory, revised.id, { by: "user" })
  assert.equal(await state(directory), "failing", "nor does an undo clear it")
  await record(directory, { kind: "test", outcome: "pass", command: "node --test test/auth.test.js", files: ["src/auth.js"] })
  assert.equal(await state(directory), "met")
  // Stale carries over the same way, also through a revision the user accepts.
  await record(directory, { criterion: "C2", kind: "check", outcome: "pass", command: "npm run session-check", files: ["src/session.js"] })
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 15\n")
  await pin(directory, "C2")
  const proposal = await change(directory, "revise", { criterion: "C2", text: "Sessions expire after 15 minutes" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  assert.equal(await state(directory, "C2"), "stale")
  // A revision that changes nothing, from before, is retired and clears nothing.
  const reset = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C2", text: "Sessions expire after 15 minutes" }, reason: "State reset only", by: "nurel" })
  assert.equal((await decideProposal(directory, reset.id, { accept: true, by: "user" })).status, "obsolete")
  assert.equal(await state(directory, "C2"), "stale")
  await record(directory, { criterion: "C2", kind: "check", outcome: "pass", command: "npm run session-check", files: ["src/session.js"] })
  assert.equal(await state(directory, "C2"), "met")
})

test("after a merge main gets one note naming the criteria that went stale and the recorded commands to re-run, labelled with its goal, and nothing when none did", async (t) => {
  const directory = await workspace(t)
  await planGoal(directory, ["Login rejects SQL injection", "Sessions expire after 30 minutes", "Docs are current"])
  await record(directory, { kind: "test", outcome: "pass", command: "node --test test/auth.test.js", files: ["src/auth.js"] })
  await record(directory, { criterion: "C2", kind: "review", outcome: "pass", files: ["src/session.js"] })
  await record(directory, { criterion: "C3", kind: "check", outcome: "pass", command: "npm run docs", files: ["src/auth.js", "src/session.js"] })
  assert.deepEqual(staleNote(await assessed(directory)), { text: "", keys: [] }, "nothing changed: no note")
  await writeFile(path.join(directory, "src/auth.js"), "export const login = 2\n")
  const revision = (await loadGoal(directory)).revision
  const first = staleNote(await assessed(directory), [], { commit: "0123456789abcdef0123" })
  assert.equal(first.text, `Goal check after this merge (goal G1 r${revision} at 0123456789ab): 2 criteria went stale. C1 (Login rejects SQL injection): src/auth.js changed; NurelCode re-runs \`node --test test/auth.test.js\` · C3 (Docs are current): src/auth.js changed; NurelCode re-runs \`npm run docs\`. A stale criterion takes no new task: NurelCode re-runs its recorded checks on the current tree itself and tells you each result; a failing one reopens it. Do not revise criteria for it.`)
  assert.equal(staleNote(await assessed(directory), first.keys).text, "", "a later merge that changes nothing more says nothing")
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 15\n")
  const second = staleNote(await assessed(directory), first.keys)
  assert.match(second.text, /: 2 criteria went stale\. C2 \(Sessions expire after 30 minutes\): src\/session\.js changed; repeat the review in E2 yourself · C3 /)
  assert.match(second.text, /Repeat a listed review once yourself \(read its files or start a background review\) and record it with workflow_goal_record naming the same files\./)
  assert.doesNotMatch(second.text, /C1 /, "C1 was already named")
})

test("a ledger shaped like a long-running project's upgrades without applying anything, shows bounded, and its reset-only revisions are retired without clearing stale", async (t) => {
  const directory = await workspace(t)
  await mkdir(path.join(directory, ".nurel"), { recursive: true })
  await copyFile(new URL("./fixtures/goal-live-shaped.json", import.meta.url), path.join(directory, ".nurel/goal.json"))
  const ledger = await loadGoal(directory)
  const files = [...new Set(ledger.criteria.flatMap((item) => item.evidence.flatMap((evidence) => evidence.files.map((file) => file.path))))]
  for (const file of files) {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true })
    await writeFile(path.join(directory, file), `${file} v1\n`)
  }
  const states = async () => Object.fromEntries((await assessed(directory)).criteria.map((item) => [item.id, item.state]))
  // Every criterion the user accepted is the contract. Its old revisions were the user's and recorded
  // no obligations: results under replaced wording no longer count, as before; C7's failing review stands.
  assert.ok(ledger.criteria.every((item) => !item.plan))
  assert.deepEqual(await states(), { C1: "met", C2: "open", C3: "open", C4: "met", C5: "met", C6: "open", C7: "failing", C8: "open", C9: "open", C10: "open" })
  assert.equal((await loadGoal(directory)).revision, 143, "reading it applies nothing")
  const summary = goalSummary(await assessed(directory))
  assert.deepEqual([summary.met, summary.total, summary.pending.map((item) => item.id)], [3, 10, ["P39", "P40", "P41"]])
  assert.ok(goalSnapshot(await assessed(directory)).length <= 1200)
  assert.deepEqual(waitingCriterionChanges(await loadGoal(directory)).map((item) => [item.id, item.rev]), [["P39", 1], ["P40", 1], ["P41", 1]])
  assert.equal(baselineChanges(await loadGoal(directory)), undefined, "a goal from before keeps no baseline, and says so")
  // A merge changes the scene: the criteria whose checks read it go stale, and main is told what to re-run.
  await writeFile(path.join(directory, "src/scene.ts"), "src/scene.ts v2\n")
  assert.deepEqual(await states(), { C1: "met", C2: "open", C3: "open", C4: "stale", C5: "stale", C6: "open", C7: "failing", C8: "open", C9: "open", C10: "open" })
  assert.match(staleNote(await assessed(directory)).text, /^Goal check after this merge \(goal G1 r143\): 2 criteria went stale\. C4 \(.*\): src\/scene\.ts changed; NurelCode re-runs `node tools\/capture\.mjs --url=http:\/\/127\.0\.0\.1:51888\/` · C5 /)
  // The reset-only revisions are retired as obsolete, and C5 stays stale until its check passes again.
  assert.deepEqual(await decideProposals(directory, waitingCriterionChanges(await loadGoal(directory)), { accept: true, by: "user" }), [{ id: "P39", status: "obsolete" }, { id: "P40", status: "obsolete" }, { id: "P41", status: "obsolete" }])
  assert.equal((await states()).C5, "stale")
  await record(directory, { criterion: "C5", kind: "test", outcome: "pass", command: "node tools/capture.mjs --url=http://127.0.0.1:51888/", files: ["src/controls.ts", "src/scene.ts"] })
  assert.equal((await states()).C5, "met")
  // The user's statement and contract stay protected from main's automatic changes.
  assert.equal((await change(directory, "drop", { criterion: "C7" }, "Hard to verify")).status, "pending")
  const after = JSON.parse(await readFile(path.join(directory, ".nurel/goal.json"), "utf8"))
  assert.equal(after.goal.statement, ledger.goal.statement)
  assert.equal(after.criteria.find((item) => item.id === "C7").dropped, false)
  assert.equal(after.proposals.filter((item) => item.action === "lesson" && item.status === "applied").length, 19, "lessons and settings are untouched")
})
