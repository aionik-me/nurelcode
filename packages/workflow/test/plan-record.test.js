import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { readPlan, setPlan, revisePlan, completePlan, planState, planDigest, describePlanChange } from "../src/plan-record.js"
import { removeLast } from "./fixtures/remove-last.js"

async function store(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-plan-")))
  removeLast(t, directory)
  return teamStore(directory)
}

// The goal ledger as loadGoal returns it: only the fields the plan reads.
const ledger = (criteria = [["C1", 1], ["C2", 1]], goal = "G1", revision = 4) => ({ revision, goal: goal ? { id: goal, statement: "Ship the game" } : null,
  criteria: criteria.map(([id, rev, dropped = false]) => ({ id, rev, dropped })) })
const main = { sessionID: "ses_main", agent: "nurel" }

test("a single task can name a new milestone and only its current, unchanged draft can be signed by version", async (t) => {
  const team = await store(t)
  const args = { by: main, ledger: ledger() }
  const draft = await setPlan(team, { ...args, milestones: [{ id: "M1", tasks: [{ title: "Build props", agent: "coder" }], criteria: ["C1"] }] })
  assert.equal(draft.milestones[0].title, "Build props")
  const sign = { ...args, expected: draft.number, signOff: true }
  await assert.rejects(setPlan(team, { ...args, signOff: true }), /expected_version/)
  await assert.rejects(setPlan(team, { ...sign, expected: 0 }), /now v1/)
  await assert.rejects(setPlan(team, { ...sign, ledger: ledger([["C1", 2], ["C2", 1]]) }), /current goal/)
  await assert.rejects(setPlan(team, { ...sign, ledger: ledger(undefined, "G2") }), /current goal/)
  await assert.rejects(setPlan(team, { ...sign, ledger: ledger([], null) }), /current goal/)
  await assert.rejects(setPlan(team, { ...sign, milestones: [] }), /1-30 milestones/)
  await assert.rejects(setPlan(team, { ...args, milestones: [{ tasks: [{ title: "Build" }, { title: "Review" }] }] }), /title/)
  const signed = await setPlan(team, sign)
  assert.deepEqual(signed.milestones, draft.milestones)
  assert.equal(signed.number, 2)
  assert.equal(signed.nextMilestone, draft.nextMilestone)
  assert.equal(planState(signed, args.ledger).status, "signed")
})

test("main drafts, signs off and revises the plan; every version is kept and a stale reviser is refused", async (t) => {
  const team = await store(t)
  assert.equal(await readPlan(team), null)
  const draft = await setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "Core loop", criteria: ["C1"] }, { title: "Polish", criteria: ["C2"], tasks: [{ title: "Sound", agent: "coder-e" }] }] })
  assert.equal(draft.number, 1)
  assert.equal(draft.kind, "draft")
  assert.deepEqual(draft.milestones.map((item) => [item.id, item.status]), [["M1", "planned"], ["M2", "planned"]])
  assert.deepEqual(planState(draft, ledger()), { status: "draft", stale: [], otherGoal: false, current: false })
  const signed = await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ id: "M1" }, { id: "M2", tasks: [] }] })
  assert.deepEqual(signed.milestones.map((item) => [item.id, item.title, item.tasks.length]), [["M1", "Core loop", 0], ["M2", "Polish", 0]], "signing a draft keeps its milestone ids")
  assert.deepEqual(signed.signedOff.goal, { id: "G1", revision: 4, criteria: { C1: 1, C2: 1 } })
  assert.equal(planState(signed, ledger()).status, "signed")
  await assert.rejects(setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "Different" }] }), /signed off; change it with workflow_plan_revise/)
  const revised = await revisePlan(team, { by: main, ledger: ledger(), expected: 2, reason: "The core loop needs a level loader first", trigger: "investigation",
    milestones: [{ id: "M1", title: "Core loop", status: "active" }, { title: "Level loader", criteria: ["C1"] }, { id: "M2", title: "Polish", criteria: ["C2"] }] })
  assert.equal(revised.number, 3)
  assert.equal(revised.change, 'added M3 "Level loader"; M1 active', "fields a revision leaves out keep their values")
  assert.equal(revised.signedOff.number, 2, "a revision keeps the sign-off")
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 2, reason: "A stale view of the plan", milestones: [{ id: "M1", title: "Core loop" }] }), /now v3, not v2/)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 3, reason: "Nothing really changes here", milestones: revised.milestones }), /changes nothing/)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 3, reason: "short", milestones: [{ id: "M1", title: "x" }] }), /reason must be 10-1000/)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 3, reason: "Unknown trigger here", trigger: "whim", milestones: [{ id: "M1", title: "x" }] }), /Unknown trigger whim/)
  const plan = await readPlan(team)
  assert.equal(plan.head.number, 3)
  assert.deepEqual(plan.history.map((item) => item.kind), ["draft", "signoff", "revision"])
})

test("two revisers of the same version: exactly one wins", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop" }] })
  const results = await Promise.allSettled(["Split the loop into input and render", "Add a save system before polish"].map((reason, index) =>
    revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason, milestones: [{ id: "M1", title: "Core loop" }, { title: `Next ${index}` }] })))
  assert.deepEqual(results.map((item) => item.status).sort(), ["fulfilled", "rejected"])
  assert.match(results.find((item) => item.status === "rejected").reason.message, /now v2, not v1/)
})

test("milestones may only serve active criteria of the confirmed goal", async (t) => {
  const team = await store(t)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger([["C1", 1], ["C2", 1, true]]), milestones: [{ title: "x", criteria: ["C2"] }] }), /names C2, which are not active acceptance criteria/)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger([], null), milestones: [{ title: "x", criteria: ["C1"] }] }), /need a confirmed goal/)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger(), milestones: [] }), /1-30 milestones/)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "x", status: "maybe" }] }), /Unknown status maybe/)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "x", tasks: [{ title: "y", task_id: "task-1" }] }] }), /Invalid task id/)
  const quick = await setPlan(team, { by: main, ledger: ledger([], null), signOff: true, milestones: [{ title: "One-off fix" }] })
  assert.equal(planState(quick, ledger([], null)).status, "signed", "a plan without a goal can be signed")
})

test("new milestones given ids the plan does not have yet are new, numbered on; an id the plan has, in any case or padding, names that one", async (t) => {
  const team = await store(t)
  // A first plan written with its own ids: refused before, at the cost of a whole model request.
  const first = await setPlan(team, { by: main, ledger: ledger(), milestones: [{ id: "M1", title: "Core loop", criteria: ["C1"] }, { id: "M2", title: "Polish" }] })
  assert.deepEqual(first.milestones.map((item) => [item.id, item.title]), [["M1", "Core loop"], ["M2", "Polish"]])
  const draft = await setPlan(team, { by: main, ledger: ledger(), expected: 1, milestones: [{ id: "m01", status: "done" }, { id: "M2" }, { id: "M7", title: "Sound" }] })
  assert.deepEqual(draft.milestones.map((item) => [item.id, item.title, item.status]), [["M1", "Core loop", "done"], ["M2", "Polish", "planned"], ["M3", "Sound", "planned"]])
})

test("a user change to the goal or its criteria makes the sign-off stale, and completion needs a current signed plan with every milestone settled", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop", criteria: ["C1"] }, { title: "Polish", criteria: ["C2"] }] })
  assert.deepEqual(planState((await readPlan(team)).head, ledger([["C1", 2], ["C2", 1]])).stale, ["C1 was revised"])
  assert.deepEqual(planState((await readPlan(team)).head, ledger([["C1", 1], ["C2", 1], ["C3", 1]])).stale, ["C3 was added"])
  assert.deepEqual(planState((await readPlan(team)).head, ledger([["C1", 1]])).stale, ["C2 was dropped"])
  assert.deepEqual(planState((await readPlan(team)).head, ledger([["C1", 1]], "G2")).stale, ["this plan is for goal G1, but the goal is now G2"])
  assert.deepEqual(planState((await readPlan(team)).head, ledger([], null)).stale, ["this plan is for goal G1, which was finished or abandoned"])
  await assert.rejects(completePlan(team, { by: main, ledger: ledger(), expected: 1, summary: "Done" }), /Milestones not done: M1 planned, M2 planned/)
  await revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason: "Both milestones merged and tested", milestones: [{ id: "M1", title: "Core loop", status: "done" }, { id: "M2", title: "Polish", status: "dropped" }] })
  await assert.rejects(completePlan(team, { by: main, ledger: ledger([["C1", 2], ["C2", 1]]), expected: 2, summary: "Done" }), /goal changed since sign-off \(C1 was revised\)/)
  const done = await completePlan(team, { by: main, ledger: ledger(), expected: 2, summary: "The game loads and plays" })
  assert.equal(done.kind, "complete")
  assert.equal(planState(done, ledger()).status, "complete")
  await assert.rejects(completePlan(team, { by: main, ledger: ledger(), expected: 3, summary: "Again" }), /already complete/)
})

test("the plan digest is short and names the next milestone and the last revision", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop" }, { title: "Polish" }] })
  const head = await revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason: "The council found the loader missing", trigger: "council",
    milestones: [{ id: "M1", title: "Core loop", status: "done" }, { id: "M2", title: "Polish", status: "active" }] })
  const digest = planDigest(head, planState(head, ledger()))
  assert.match(digest, /^\[Plan v2 signed: 1 active, 1 done; next M2 "Polish"/)
  assert.match(digest, /Last revision v2 \(council\): M1 done; M2 active because The council found the loader missing/)
  assert.ok(digest.length < 600)
  assert.equal(planDigest(null, planState(null)), "")
  assert.equal(describePlanChange([{ id: "M1", title: "a", status: "planned", criteria: [], tasks: [] }], [{ id: "M1", title: "b", status: "planned", criteria: [], tasks: [] }]), "M1 renamed")
})

test("a plan for another goal is replaced with workflow_plan_set, a criterion change is revised, and a completed plan stays complete", async (t) => {
  const team = await store(t)
  const signed = await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop", criteria: ["C1"] }, { title: "Polish", criteria: ["C2"] }] })
  const replaced = planState(signed, ledger([["C1", 1]], "G2"))
  assert.deepEqual(replaced, { status: "stale", stale: ["this plan is for goal G1, but the goal is now G2"], otherGoal: true, current: false })
  assert.match(planDigest(signed, replaced), /The goal changed since sign-off \(this plan is for goal G1, but the goal is now G2\): write a new plan with workflow_plan_set\./)
  assert.doesNotMatch(planDigest(signed, replaced), /revise the plan/)
  assert.match(planDigest(signed, planState(signed, ledger([["C1", 2], ["C2", 1]]))), /\(C1 was revised\): revise the plan and sign it off again\./)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger([["C1", 1]], "G2"), expected: 1, reason: "Follow the new goal instead", signOff: true, milestones: [{ id: "M1" }] }),
    /The goal changed since sign-off \(this plan is for goal G1, but the goal is now G2\); write a new plan with workflow_plan_set/)
  await assert.rejects(completePlan(team, { by: main, ledger: ledger([], null), expected: 1, summary: "Done" }), /which was finished or abandoned\); write a new plan with workflow_plan_set/)
  const fresh = await setPlan(team, { by: main, ledger: ledger([["C1", 1]], "G2"), signOff: true, milestones: [{ title: "New goal's loop", criteria: ["C1"] }] })
  assert.deepEqual(fresh.milestones.map((item) => item.id), ["M3"], "a new plan never reuses a milestone id")
  assert.equal(planState(fresh, ledger([["C1", 1]], "G2")).status, "signed")
  const settled = await revisePlan(team, { by: main, ledger: ledger([["C1", 1]], "G2"), expected: 2, reason: "The loop is merged and tested", milestones: [{ id: "M3", status: "done" }] })
  const done = await completePlan(team, { by: main, ledger: ledger([["C1", 1]], "G2"), expected: settled.number, summary: "The loop works" })
  assert.deepEqual(planState(done, ledger([], null)), { status: "complete", stale: ["this plan is for goal G2, which was finished or abandoned"], otherGoal: true, current: false },
    "a completed plan stays complete once its goal is finished, and no longer covers the current goal")
  assert.doesNotMatch(planDigest(done, planState(done, ledger([], null))), /goal changed|criteria changed|settled/, "finishing the goal after the plan asks for nothing")
})

test("a plan signed before there was a goal is revised to bind it to the goal, keeping its milestones and progress; another goal still needs a new plan", async (t) => {
  const team = await store(t)
  const none = ledger([], null)
  await setPlan(team, { by: main, ledger: none, signOff: true, milestones: [{ title: "Core loop" }, { title: "Polish" }] })
  const progressed = await revisePlan(team, { by: main, ledger: none, expected: 1, reason: "The core loop is merged and tested", milestones: [{ id: "M1", status: "done" }, { id: "M2", status: "active" }] })
  const stale = planState(progressed, ledger())
  assert.deepEqual(stale, { status: "stale", stale: ["this plan has no goal, but goal G1 was set since"], otherGoal: false, current: false })
  assert.match(planDigest(progressed, stale), /\(this plan has no goal, but goal G1 was set since\): revise the plan and sign it off again\./)
  const bound = await revisePlan(team, { by: main, ledger: ledger(), expected: 2, reason: "Bind the plan to goal G1 and its criteria", signOff: true,
    milestones: [{ id: "M1", criteria: ["C1"] }, { id: "M2", criteria: ["C2"] }] })
  assert.deepEqual(bound.milestones.map((item) => [item.id, item.title, item.status, item.criteria]), [["M1", "Core loop", "done", ["C1"]], ["M2", "Polish", "active", ["C2"]]])
  assert.deepEqual([bound.signedOff.goal.id, planState(bound, ledger()).status], ["G1", "signed"])
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger([["C1", 1]], "G2"), expected: 3, reason: "Follow the new goal instead", signOff: true, milestones: [{ id: "M1" }] }),
    /The goal changed since sign-off \(this plan is for goal G1, but the goal is now G2\); write a new plan with workflow_plan_set/)
  // A one-off plan already complete when a goal is set is history: the goal gets a new plan.
  const other = await store(t)
  await setPlan(other, { by: main, ledger: none, signOff: true, milestones: [{ title: "One-off fix", status: "done" }] })
  const finished = await completePlan(other, { by: main, ledger: none, expected: 1, summary: "Fixed" })
  assert.equal(planState(finished, ledger()).otherGoal, true)
})

test("a completed plan stays complete, and says when the same goal's criteria changed after completion", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop", criteria: ["C1"] }, { title: "Polish", criteria: ["C2"] }] })
  await revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason: "Both milestones merged and tested", milestones: [{ id: "M1", status: "done" }, { id: "M2", status: "done" }] })
  const done = await completePlan(team, { by: main, ledger: ledger(), expected: 2, summary: "The game loads and plays" })
  const history = "[Plan v3 complete: 2 done — workflow_plan_status for details]"
  assert.deepEqual(planState(done, ledger()), { status: "complete", stale: [], otherGoal: false, current: true })
  assert.equal(planDigest(done, planState(done, ledger())), history)
  const revised = planState(done, ledger([["C1", 2], ["C2", 1]]))
  assert.deepEqual(revised, { status: "complete", stale: ["C1 was revised"], otherGoal: false, current: false }, "the same active goal's criterion revised after completion")
  assert.equal(planDigest(done, revised), `${history}\nThe goal's criteria changed after completion (C1 was revised): revise the plan to cover them; that reopens it.`)
  assert.deepEqual(planState(done, ledger([["C1", 1], ["C2", 1], ["C3", 1]])).stale, ["C3 was added"])
  assert.deepEqual(planState(done, ledger([["C1", 1]])).stale, ["C2 was dropped"])
  const finished = planState(done, ledger([], null))
  assert.deepEqual(finished, { status: "complete", stale: ["this plan is for goal G1, which was finished or abandoned"], otherGoal: true, current: false })
  assert.equal(planDigest(done, finished), history, "another goal's completed plan shows only its history line")
  assert.equal(planDigest(done, planState(done, ledger([["C1", 1]], "G2"))), history)
  const reopened = await revisePlan(team, { by: main, ledger: ledger([["C1", 2], ["C2", 1]]), expected: 3, reason: "C1 now asks for touch controls too", trigger: "user", signOff: true,
    milestones: [{ id: "M1", status: "active" }, { id: "M2" }] })
  assert.equal(reopened.change, "reopened after completion; M1 active")
  assert.deepEqual(planState(reopened, ledger([["C1", 2], ["C2", 1]])), { status: "signed", stale: [], otherGoal: false, current: true })
})

test("milestone ids are never reused, a draft keeps its ids, and a stale writer of a draft is refused", async (t) => {
  const team = await store(t)
  const draft = await setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "Core loop" }, { title: "Polish" }] })
  assert.equal(draft.nextMilestone, 3)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger(), expected: 0, milestones: [{ title: "x" }] }), /now v1, not v0/)
  const signed = await setPlan(team, { by: main, ledger: ledger(), expected: 1, signOff: true, milestones: [{ id: "M1" }, { id: "M2", title: "Polish and sound" }, { title: "Levels" }] })
  assert.deepEqual(signed.milestones.map((item) => [item.id, item.title]), [["M1", "Core loop"], ["M2", "Polish and sound"], ["M3", "Levels"]], "setPlan over a draft keeps its ids and continues numbering")
  const removed = await revisePlan(team, { by: main, ledger: ledger(), expected: 2, reason: "Levels are out of scope for now", milestones: [{ id: "M1" }, { id: "M2" }], remove: ["M3"] })
  assert.equal(removed.change, "removed M3")
  const added = await revisePlan(team, { by: main, ledger: ledger(), expected: 3, reason: "The user asked for menus", milestones: [{ id: "M1" }, { id: "M2" }, { title: "Menus" }] })
  assert.equal(added.change, 'added M4 "Menus"', "a removed milestone's id is not handed out again")
  assert.equal(added.nextMilestone, 5)
})

test("revising a completed plan reopens it, unless the plan is for another goal", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop" }] })
  await revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason: "The loop is merged and tested", milestones: [{ id: "M1", status: "done" }] })
  await completePlan(team, { by: main, ledger: ledger(), expected: 2, summary: "The loop works" })
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger([], null), expected: 3, reason: "A bug report came in", milestones: [{ id: "M1" }, { title: "Fix the bug" }] }), /write a new plan with workflow_plan_set/)
  const reopened = await revisePlan(team, { by: main, ledger: ledger(), expected: 3, reason: "A bug report came in after completion", trigger: "user", milestones: [{ id: "M1" }, { title: "Fix the bug" }] })
  assert.equal(reopened.kind, "revision")
  assert.equal(reopened.change, 'reopened after completion; added M2 "Fix the bug"')
  assert.equal(planState(reopened, ledger()).status, "signed")
})

test("a damaged head plan record stops every write and read instead of being built on", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop" }] })
  const head = path.join(team.directory, "plan", "v000001.json")
  for (const damage of [JSON.stringify({ version: 1, number: 9, milestones: [] }), JSON.stringify({ version: 1, number: 1 }), "{not json",
    JSON.stringify({ version: 1, number: 1, kind: "signoff", milestones: [{ id: "M1", title: ["Core loop"], status: "planned" }] }),
    JSON.stringify({ version: 1, number: 1, kind: "signoff", milestones: [{ id: "M1", title: "Core loop", status: "maybe" }] }),
    JSON.stringify({ version: 1, number: 1, kind: "revision", milestones: [], change: "added M2", reason: { text: "why" }, trigger: "main" })]) {
    await writeFile(head, damage)
    await assert.rejects(setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "x" }] }), /Damaged plan record v000001/, damage)
    await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason: "Any change at all", milestones: [{ title: "x" }] }), /Damaged plan record v000001/, damage)
    await assert.rejects(readPlan(team), /Damaged plan record v000001/, damage)
  }
})

test("the digest reminds main to declare a settled plan complete", async (t) => {
  const team = await store(t)
  await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Core loop" }, { title: "Polish" }] })
  const head = await revisePlan(team, { by: main, ledger: ledger(), expected: 1, reason: "Both are merged and verified", milestones: [{ id: "M1", status: "done" }, { id: "M2", status: "dropped" }] })
  const reminder = "Every milestone is settled: verify the work and declare it with workflow_plan_complete."
  assert.ok(planDigest(head, planState(head, ledger())).includes(reminder))
  assert.ok(!planDigest(head, planState(head, ledger([], "G2"))).includes(reminder), "a plan for another goal is not completed")
  const done = await completePlan(team, { by: main, ledger: ledger(), expected: 2, summary: "Shipped" })
  assert.ok(!planDigest(done, planState(done, ledger())).includes(reminder))
})

test("Item 12: task validation errors name both the milestone ID and one-based task position", async (t) => {
  const team = await store(t)
  const over = "x".repeat(201)
  // First task of M9 with an over-long title.
  const nineMilestones = Array.from({ length: 9 }, (_, i) => ({
    title: `Milestone ${i + 1}`,
    tasks: i === 8 ? [{ title: over }] : [{ title: "Ok" }],
  }))
  await assert.rejects(
    setPlan(team, { by: main, ledger: ledger(), milestones: nineMilestones }),
    /The M9 task 1 title must be 1-200 characters.*for example:/,
  )
  // Ninth task of M2 with an over-long title.
  const twoMilestones = [
    { title: "Milestone 1", tasks: [{ title: "Ok" }] },
    { title: "Milestone 2", tasks: [...Array.from({ length: 8 }, (_, i) => ({ title: `Task ${i + 1}` })), { title: over }] },
  ]
  await assert.rejects(
    setPlan(team, { by: main, ledger: ledger(), milestones: twoMilestones }),
    /The M2 task 9 title must be 1-200 characters/,
  )
  // Invalid agent and task id also name the one-based task position.
  await assert.rejects(
    setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "M1", tasks: [{ title: "First" }, { title: "Second", agent: "BAD" }] }] }),
    /Invalid agent BAD in M1 task 2; use a lowercase agent name starting with a letter.*for example:/,
  )
  await assert.rejects(
    setPlan(team, { by: main, ledger: ledger(), milestones: [{ title: "M1", tasks: [{ title: "First" }, { title: "Second", task_id: "task-1" }] }] }),
    /Invalid task id task-1 in M1 task 2.*for example:/,
  )
})

test("Item 10: partial revision preserves omitted milestones with original IDs and requires explicit remove", async (t) => {
  const team = await store(t)
  const ten = Array.from({ length: 10 }, (_, i) => ({
    title: `Milestone ${i + 1}`,
    criteria: [i % 2 ? "C2" : "C1"],
    tasks: [{ title: `Task ${i + 1}`, agent: "coder-a" }],
  }))
  const signed = await setPlan(team, { by: main, ledger: ledger(), signOff: true, milestones: ten })
  assert.equal(signed.milestones.length, 10)
  assert.equal(signed.nextMilestone, 11)

  // 1. Passing only the first 6 milestones (updating M1 and M6) MUST preserve M7-M10 untouched.
  const partial = await revisePlan(team, {
    by: main, ledger: ledger(), expected: 1, reason: "Finished M1 and started M6",
    milestones: [
      { id: "M1", status: "done" }, { id: "M2" }, { id: "M3" },
      { id: "M4" }, { id: "M5" }, { id: "M6", status: "active" },
    ],
  })
  assert.equal(partial.milestones.length, 10, "omitted M7-M10 must be preserved")
  assert.deepEqual(partial.milestones.map((m) => m.id), ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10"])
  assert.deepEqual(partial.milestones.slice(6), signed.milestones.slice(6), "preserved rows keep exact IDs, order and fields")
  assert.equal(partial.nextMilestone, 11)
  assert.equal(partial.change, "M1 done; M6 active")

  // 2. Partial edit mentioning only M2 plus one new milestone appends M11 without touching M1, M3-M10.
  const added = await revisePlan(team, {
    by: main, ledger: ledger(), expected: 2, reason: "Add follow-up polish milestone",
    milestones: [{ id: "m02", status: "active" }, { title: "Release checks", criteria: ["C1"] }],
  })
  assert.deepEqual(added.milestones.map((m) => m.id), ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11"])
  assert.equal(added.milestones[1].status, "active")
  assert.equal(added.milestones[10].title, "Release checks")
  assert.equal(added.nextMilestone, 12)

  // 3. Explicit remove normalizes IDs, removes only named milestones, and never reuses their IDs.
  const removed = await revisePlan(team, {
    by: main, ledger: ledger(), expected: 3, reason: "Drop M7 and M8 from scope",
    milestones: [], remove: ["m07", "M8"],
  })
  assert.deepEqual(removed.milestones.map((m) => m.id), ["M1", "M2", "M3", "M4", "M5", "M6", "M9", "M10", "M11"])
  assert.equal(removed.change, "removed M7; removed M8")
  assert.equal(removed.nextMilestone, 12)

  // 4. Removal validation refusals and post-assembly 1-30 bound under store lock.
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "Bad unknown id removal", milestones: [], remove: ["M99"] }), /Unknown milestone M99 in remove.*for example: remove: \["M1"\]/)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "Duplicate remove id", milestones: [], remove: ["M9", "m09"] }), /Milestone M9 is listed twice in remove.*for example: remove: \["M9"\]/)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "Conflict edit and remove", milestones: [{ id: "M9", status: "done" }], remove: ["m09"] }), /listed in both milestones and remove.*for example: remove: \["M9"\]/)
  await assert.rejects(revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "Remove every single milestone", milestones: [], remove: removed.milestones.map((m) => m.id) }), /1-30 milestones \(this revision would leave 0\).*milestones:/)
  await assert.rejects(
    revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "Push assembled plan past 30 milestones", milestones: Array.from({ length: 22 }, (_, i) => ({ title: `Extra ${i + 1}` })) }),
    /1-30 milestones \(this revision would have 31\); omit 1 new milestone from milestones \(for example: omit "Extra 22"\), or remove 1 existing one \(for example: remove: \["M1"\]\)/,
  )
  // Upper-bound when all existing milestones are removed: never suggests a new ID in remove; names excess new entries to omit.
  await assert.rejects(
    revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "Replace all with 31 new milestones", remove: removed.milestones.map((m) => m.id), milestones: Array.from({ length: 31 }, (_, i) => ({ title: `Brand new ${i + 1}` })) }),
    /1-30 milestones \(this revision would have 31\); omit at least 1 new milestone from milestones \(for example: omit "Brand new 31"\) so the total is at most 30/,
  )
  // No-op revision example uses current expected_version, >=10 char reason, and a status that differs from head.milestones[0] (M1 is already done, so it suggests active).
  await assert.rejects(
    revisePlan(team, { by: main, ledger: ledger(), expected: 4, reason: "No changes at all here", milestones: [] }),
    /"expected_version":4,"reason":"Update milestone progress after review","milestones":\[\{"id":"M1","status":"active"\}\]/,
  )
  // Single-survivor plan: unknown remove suggests editing the sole milestone instead of removing it.
  const solo = await store(t)
  await setPlan(solo, { by: main, ledger: ledger(), signOff: true, milestones: [{ title: "Only milestone", criteria: ["C1"] }] })
  await assert.rejects(
    revisePlan(solo, { by: main, ledger: ledger(), expected: 1, reason: "Remove nonexistent id", milestones: [], remove: ["M9"] }),
    /has only M1.*milestones: \[\{"id":"M1","status":"dropped"\}\]/,
  )
})

test("planned scopes and milestone prerequisites survive signing and reject invalid declarations", async (t) => {
  const team = await store(t)
  const args = { by: main, ledger: ledger() }
  const plan = (task) => setPlan(team, { ...args, milestones: [{ title: "Base" }, { tasks: [{ title: "Docs", ...task }] }] })
  await assert.rejects(plan({ paths: ["../other"] }), /project-relative/)
  await assert.rejects(plan({ after: ["M2"] }), /other milestone/)
  const draft = await plan({ paths: ["docs/**"], after: ["M1"] })
  const signed = await setPlan(team, { ...args, expected: draft.number, signOff: true })
  assert.deepEqual(signed.milestones[1].tasks[0], { title: "Docs", paths: ["docs/**"], after: ["M1"] })
})

test("todo vocabulary for open milestones is stored canonically and cannot imply completion", async (t) => {
  const team = await store(t)
  const draft = await setPlan(team, { by: main, ledger: ledger(), milestones: [
    { title: "Physics", status: "in_progress" }, { title: "Integration", status: "pending" },
  ] })
  assert.deepEqual(draft.milestones.map((item) => item.status), ["active", "planned"])
  assert.deepEqual((await readPlan(team)).head.milestones, draft.milestones)
  await assert.rejects(setPlan(team, { by: main, ledger: ledger(), expected: draft.number,
    milestones: [{ id: "M1", status: "completed" }] }), /Unknown status/)
})
