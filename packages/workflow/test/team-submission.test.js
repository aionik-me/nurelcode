import { test } from "node:test"
import assert from "node:assert/strict"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { readInbox } from "../src/team-mail.js"
import { teamStore } from "../src/team-store.js"
import { reviewIdentity } from "../src/team-review-record.js"
import { reviewCheckIdentity } from "../src/team-review-checks.js"
import { briefItems, declaredScope, oversizeNudge, partitionFollowUpGaps, readFollowUp, reviewScope, scopeDigest, submitScript, taskItems } from "../src/team-submission.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { commandResult } from "./fixtures/command-result.js"

const settled = async () => {}

// A seven-criterion brief, as the live Godot session's C5 evidence set was written.
const BRIEF = `Build the flight model.
Acceptance:
- Lift follows the wing's angle of attack
- Drag grows with the square of speed
- Stall below 12 m/s
1. The HUD shows airspeed
2) The HUD shows altitude
C6: Landing gear retracts
AC7. A replay test records a full flight
Notes that are not items.`
const ITEMS = [{ id: "I1", text: "Accounts open" }, { id: "I2", text: "Accounts close" }, { id: "I3", text: "Audit log" }]
const gap = (id, reason = "needs the logging task", kind = "todo") => ({ id, reason, kind })

test("a brief's items are its bullets, numbered lines and named criteria, each once, frozen with task-owned IDs when there are two or more", () => {
  assert.deepEqual(briefItems(BRIEF), ["Lift follows the wing's angle of attack", "Drag grows with the square of speed", "Stall below 12 m/s", "The HUD shows airspeed",
    "The HUD shows altitude", "Landing gear retracts", "A replay test records a full flight"])
  assert.deepEqual(taskItems(BRIEF).map((item) => item.id), ["I1", "I2", "I3", "I4", "I5", "I6", "I7"])
  assert.deepEqual(taskItems("- [ ] one\n- [x] one\n* two"), [{ id: "I1", text: "one" }, { id: "I2", text: "two" }])
  assert.deepEqual(taskItems("Fix the typo in README.\n- only one item"), [], "a brief with one item ships whole")
})

// A brief in workflow_task_start's template lists files and constraints too: only its Acceptance
// section's lines are items, which the coder ships and the reviewer judges.
test("a brief with an Acceptance section takes its items from that section alone; one without keeps every list line", () => {
  const template = `Goal: let users export their orders as CSV.
Context and files:
- src/export.js (the JSON export to mirror)
- src/orders.js
Constraints:
- No new dependencies
## Acceptance
- GET /orders.csv answers with one row per order
- Commas and quotes in a field are escaped
Verify command: npm test -- test/export.test.js
Out of scope:
- The admin UI`
  assert.deepEqual(briefItems(template), ["GET /orders.csv answers with one row per order", "Commas and quotes in a field are escaped"])
  assert.deepEqual(taskItems(template).map((item) => item.id), ["I1", "I2"])
  assert.deepEqual(briefItems(template.replace("## Acceptance", "**Acceptance criteria:**")), briefItems(template), "a bold heading reads the same")
  // A brief written before the template, without the heading, is read as it always was.
  const plain = "Build the CSV export.\nFiles:\n- src/export.js\n- src/orders.js\n1. Rows per order\n2. Escaped fields"
  assert.deepEqual(briefItems(plain), ["src/export.js", "src/orders.js", "Rows per order", "Escaped fields"])
  assert.deepEqual(briefItems("Goal: one thing.\nAcceptance:\nVerify command: npm test"), [], "an empty Acceptance section has no items")
})

test("main is nudged at task start when a brief spans many items, or several over many paths or at T3, and never otherwise", () => {
  const eight = `${BRIEF}\n- Fuel burns per second`
  assert.equal(oversizeNudge({ prompt: eight, paths: ["src/flight/**"], tier: "T2" }),
    "This task spans 8 items; consider splitting, or the coder will bank and submit as items go green.")
  assert.equal(oversizeNudge({ prompt: BRIEF, paths: ["src/flight/**"], tier: "T2" }), undefined, "seven items on one path at T2 is not oversized")
  assert.equal(oversizeNudge({ prompt: BRIEF, paths: ["src/flight/**"], tier: "T3" }),
    "This task spans 7 items (tier T3); consider splitting, or the coder will bank and submit as items go green.")
  const five = briefItems(BRIEF).slice(0, 5).map((item) => `- ${item}`).join("\n")
  assert.equal(oversizeNudge({ prompt: five, paths: ["a/**", "b/**", "c/**", "d/**", "e/**", "f/**"] }),
    "This task spans 5 items (6 paths); consider splitting, or the coder will bank and submit as items go green.")
  assert.equal(oversizeNudge({ prompt: "Fix the typo", paths: [] }), undefined)
})

test("a manifest accounts for every frozen item exactly once, ships at least one, and is refused with why for unknown, duplicate, overlapping or omitted IDs", () => {
  assert.equal(declaredScope({}, ITEMS), undefined, "no declaration: a whole submission")
  assert.equal(declaredScope({ reviewer: "code-review" }, []), undefined)
  // Declared out of order, it is kept in item order.
  assert.deepEqual(declaredScope({ shipped: ["I2", "I1"], gaps: [gap("I3", " needs the logging task ")] }, ITEMS),
    { by: "coder", shipped: ["I1", "I2"], gaps: [gap("I3")] })
  const refused = [
    [{ shipped: ["I1"], gaps: [gap("I2")] }, /Item I3 is neither shipped nor a gap: account for every item once$/],
    [{ shipped: ["I1", "I9"], gaps: [gap("I2"), gap("I3")] }, /Unknown item I9: this task's items are I1, I2, I3/],
    [{ shipped: ["I1", "I1"], gaps: [gap("I2"), gap("I3")] }, /Item I1 is named more than once/],
    [{ shipped: ["I1", "I2"], gaps: [gap("I2"), gap("I3")] }, /Item I2 is named more than once: each item is shipped or a gap, once$/],
    [{ shipped: [], gaps: [gap("I1"), gap("I2"), gap("I3")] }, /Nothing is shipped: a submission ships at least one working item/],
    [{ shipped: ["I1"], gaps: [gap("I2"), { ...gap("I3"), done: true }] }, /gaps lists \{ id, reason, kind: "todo" \| "skip" \}/],
    [{ shipped: ["I1"], gaps: [gap("I2", ""), gap("I3")] }, /gaps lists/],
    [{ shipped: ["I1"], gaps: [gap("I2", "later", "maybe"), gap("I3")] }, /gaps lists/],
    [{ shipped: "I1" }, /shipped lists item IDs/],
  ]
  for (const [args, refusal] of refused) assert.throws(() => declaredScope(args, ITEMS), refusal, JSON.stringify(args))
  assert.throws(() => declaredScope({ shipped: ["I1"] }, []), /This task's brief lists no items, so its submission ships it whole/)
})

test("the submit script commits first, tests that commit, makes a fixed commit's earlier result stale, then submits by item ID", () => {
  const script = submitScript(`workflow_review_request with reviewer "code-review"`, ITEMS)
  assert.match(script, /^Automatic team submit script: two turns ended without a submission/)
  assert.match(script, /1\. Commit what is uncommitted with workflow_task_commit, alone in its step\. 2\. Run workflow_task_test once on that commit .*3\. If it fails and the fix is trivial, fix it once and commit again: the earlier result is then stale, and the merge gate tests the new commit\. 4\. Call workflow_review_request with reviewer "code-review" alone in its step, with shipped: the item IDs that work and gaps: \[\{ id, reason, kind: "todo" \}\] for every other item \(items: I1 Accounts open; I2 Accounts close; I3 Audit log\)\. A final message is not a submission\.$/)
  assert.doesNotMatch(submitScript("workflow_task_done", ITEMS), /shipped/, "only the review request declares a manifest")
  assert.doesNotMatch(submitScript(`workflow_review_request with reviewer "code-review"`, []), /shipped/, "a task without items ships whole")
})

// The release matrix's approval binding: the manifest is part of the candidate, so of everything that
// names the candidate.
test("a candidate's manifest is part of its review identity, its gate check identity and its verdict's candidate: another scope on the same tree is another claim", { timeout: 120000 }, async (t) => {
  const scope = { by: "coder", shipped: ["I1", "I2"], gaps: [gap("I3")] }
  const setup = await rebaseTask(t, { items: ITEMS, scope })
  const review = setup.review
  assert.deepEqual(review.candidate.scope, scope, "the review was admitted with the manifest")
  const other = { ...review, candidate: { ...review.candidate, scope: { ...scope, shipped: ["I1"], gaps: [gap("I2"), gap("I3")] } } }
  assert.notEqual(reviewIdentity(other), review.identityHash, "the same tree with another scope is another review")
  assert.notEqual(reviewIdentity({ ...review, candidate: { ...review.candidate, scope: undefined } }), review.identityHash)
  const task = await setup.store.task(setup.task.id)
  assert.deepEqual(reviewCheckIdentity(task, review, "test").candidate.scope, scope, "the gate's check identity names it")
  assert.notEqual(scopeDigest(scope), scopeDigest(other.candidate.scope))
  // Its reviewer reads the shipped subset and every gap, beside the original brief in its input.
  assert.equal(await reviewScope(setup.store, review.id), "Declared scope. The coder declared this candidate's scope. Shipped: I1 Accounts open; I2 Accounts close. Gaps, not part of this candidate: I3 Audit log (todo: needs the logging task). Review the whole patch against the original requirements: each shipped item must work, and the patch must hold together and break nothing. An honestly declared gap is not a finding; a regression, a shipped item that does not work or an incoherent integration is. A test may be skipped visibly only for a declared gap, never one that ran at the base or one a shipped item needs.")
})

test("a whole submission's review reads as before: no scope note, and its merge keeps no follow-up", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { items: ITEMS })
  assert.equal(setup.review.candidate.scope, undefined)
  assert.equal(await reviewScope(setup.store, setup.review.id), undefined)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await createIntegrationWorker(setup.store, { settled }).drain()
  assert.equal(await readFollowUp(setup.store, setup.task.id), undefined)
  const [notice] = (await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages
  assert.doesNotMatch(notice.body, /gap/)
})

test("a partial candidate rebased onto a moved main carries its manifest with its approval, and its merge keeps its gaps open as one follow-up, recorded once before cleanup and named in the one merge notice", { timeout: 120000 }, async (t) => {
  const scope = { by: "coder", shipped: ["I1", "I2"], gaps: [gap("I3")] }
  const setup = await rebaseTask(t, { items: ITEMS, scope, rebaseReview: "changed", runCheck: async () => commandResult() })
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const worker = createIntegrationWorker(setup.store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher })
  const [carried] = await worker.drain()
  assert.match(carried.detail, /approval retained and fresh checks passed/)
  const rebased = await setup.store.task(setup.task.id)
  assert.notEqual(rebased.candidate.commit, setup.task.candidate.commit, "a new candidate on the moved main")
  assert.deepEqual(rebased.candidate.scope, scope, "the rebased candidate carries the manifest it was approved with")
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  const followUp = await readFollowUp(setup.store, setup.task.id)
  assert.deepEqual([followUp.kind, followUp.parent, followUp.status, followUp.depth, followUp.child, followUp.scope], ["merged", setup.task.id, "pending", 1, null,
    { digest: scopeDigest(scope), by: "coder", shipped: ["I1", "I2"] }])
  assert.deepEqual(followUp.gaps, [{ ...gap("I3"), text: "Audit log" }])
  assert.deepEqual([followUp.merge.receipt, followUp.merge.commit], [merged.intentID, rebased.candidate.commit], "bound to its immutable merge receipt")
  // A reloaded root replays the frozen notice and keeps the one follow-up.
  const reloaded = await teamStore(setup.workspace)
  await createIntegrationWorker(reloaded, { settled }).drain()
  assert.deepEqual(await readFollowUp(reloaded, setup.task.id), followUp)
  const messages = (await readInbox(reloaded, await reloaded.actor(setup.coordinator))).messages.filter((message) => /merged into/.test(message.body))
  assert.equal(messages.length, 1, "main hears once")
  // The team view main's UI reads names it as an open obligation of this coordinator.
  const { readTeamView } = await import("../src/team-view.js")
  const view = await readTeamView(reloaded, { sessionID: setup.coordinator.sessionID })
  assert.deepEqual(view.followUps.map((item) => [item.parent, item.status, item.gaps.map((entry) => entry.id)]), [[setup.task.id, "pending", ["I3"]]])
  assert.match(messages[0].body, new RegExp(`It left 1 gap: I3 Audit log \\(todo: needs the logging task\\)\\. They stay open as one follow-up: NurelCode starts it from the current main when a coder is free, or start it yourself with workflow_task_start continue_from: "${setup.task.id}"\\.`))
})

test("open gaps stay visible as obligations: in main's goal focus beside the criterion their parent served, and in the team panel until a follow-up ships them", async () => {
  const { focusLine } = await import("../src/goal-focus.js")
  const { teamPanel } = await import("../src/team-panel.js")
  const record = { version: 2, kind: "merged", parent: "task-parent", title: "Build accounts", status: "pending", depth: 1, child: null, note: null,
    gaps: [{ id: "I2", text: "Accounts close", kind: "todo", reason: "needs the ledger" }, { id: "I3", text: "Balances add up", kind: "todo", reason: "needs the ledger" }] }
  const focus = { goal: "G1", criteria: [{ id: "C1", text: "Accounts work", priority: "main", state: "open" }],
    tasks: [{ id: "task-parent", state: "merged" }], links: new Map([["task-parent", { serves: "C1" }]]), open: [record] }
  assert.equal(focusLine(focus), "Goal focus: C1 open, no task, 1 merged, 2 open gaps. Verify C1 on the current build before assigning more work. Record the result with workflow_goal_record. Inspect its open gaps and reuse the existing follow-up.", "the merged parent leaves its criterion open without starting duplicate work")
  const groups = teamPanel({ main: { id: "nurel", enabled: true, role: "primary" }, specialists: [] }, [], {}, [record])
  const open = groups.find((group) => group.title === "Open gaps")
  assert.deepEqual(open.items.map((item) => [item.label, item.details]), [["2 open gaps · follow-up waits for a free coder", ["I2 Accounts close", "I3 Balances add up"]]])
  assert.equal(teamPanel({ main: { id: "nurel", enabled: true, role: "primary" }, specialists: [] }, [], {}).find((group) => group.title === "Open gaps"), undefined, "nothing open, nothing shown")
})

test("L65 Item 4: reply-only reporting obligations are filtered from automatic follow-ups while retained in the merge notice, and file-backed receipts/tests/evidence stay eligible", { timeout: 120000 }, async (t) => {
  const { isReportOnlyObligation, openFollowUps } = await import("../src/team-submission.js")

  // 1. Classifier: reply-only reporting vs file-backed receipts, tests, evidence, and code.
  for (const text of [
    "Final reply states the number of checks run",
    "Final reply lists the files changed",
    "Final response summarizes the test results and timing",
    "Report the check counts in your final reply",
    "Reply to the coordinator with the timing numbers",
    "Closing summary explains the root cause",
  ]) assert.equal(isReportOnlyObligation(text), true, `expected report-only: ${text}`)

  for (const text of [
    "Write verification receipt to docs/receipt.md",
    "Save evidence artifact in reports/checks.json",
    "Add unit tests verifying the check count",
    "Record test evidence file for the audit",
    "Update README.md and summarize in final reply",
    "Create a new file listing the results and mention it in the final reply",
    "Write a summary file with the files changed",
    "Accounts close",
  ]) assert.equal(isReportOnlyObligation(text), false, `expected implementation deliverable: ${text}`)

  // 2. All-reporting remainder: sole gap is reply-only -> closed with reportObligations, not in openFollowUps,
  //    retained in the merge notice, and never materialized as a coder child task.
  const allReportItems = [
    { id: "I1", text: "Implement health check endpoint" },
    { id: "I2", text: "Final reply states the number of checks run" },
  ]
  const allReportScope = { by: "coder", shipped: ["I1"], gaps: [gap("I2", "coordinator reports final count")] }
  const setup1 = await rebaseTask(t, { items: allReportItems, scope: allReportScope })
  await enqueueIntegration(setup1.store, setup1.coordinator, setup1.task.id)
  const [merged1] = await createIntegrationWorker(setup1.store, { settled }).drain()
  assert.equal(merged1.status, "merged", merged1.detail)

  const followUp1 = await readFollowUp(setup1.store, setup1.task.id)
  assert.equal(followUp1.status, "closed", "all-reporting remainder must not stay pending for automatic admission")
  assert.deepEqual(followUp1.gaps, [], "no implementation gaps remain")
  assert.deepEqual(followUp1.reportObligations, [{ ...gap("I2", "coordinator reports final count"), text: "Final reply states the number of checks run" }])
  assert.deepEqual(await openFollowUps(setup1.store), [], "all-reporting remainder must not appear in openFollowUps")
  const [notice1] = (await readInbox(setup1.store, await setup1.store.actor(setup1.coordinator))).messages.filter((m) => /merged into/.test(m.body))
  assert.match(notice1.body, /I2 Final reply states the number of checks run/, "merge notice must retain the reporting obligation")
  assert.match(notice1.body, /no coder follow-up task/i)
  assert.equal(await setup1.broker.materialise(setup1.task.id, { agent: "glm-coder" }), undefined, "broker must not materialize an all-reporting remainder")

  // 3. Mixed manifest: code + file-backed receipt + test/evidence remain eligible follow-up gaps,
  //    while the reply-only item is separated into reportObligations and retained in the merge notice.
  const mixedItems = [
    { id: "I1", text: "Accounts open" },
    { id: "I2", text: "Accounts close" },
    { id: "I3", text: "Write verification receipt to docs/receipt.md" },
    { id: "I4", text: "Add unit tests for ledger evidence" },
    { id: "I5", text: "Final reply states the number of checks run" },
  ]
  const mixedScope = { by: "coder", shipped: ["I1"], gaps: [
    gap("I2", "needs close handler"),
    gap("I3", "receipt not written yet"),
    gap("I4", "tests not added yet"),
    gap("I5", "coordinator reports count"),
  ] }
  const setup2 = await rebaseTask(t, { items: mixedItems, scope: mixedScope })
  await enqueueIntegration(setup2.store, setup2.coordinator, setup2.task.id)
  const [merged2] = await createIntegrationWorker(setup2.store, { settled }).drain()
  assert.equal(merged2.status, "merged", merged2.detail)

  const followUp2 = await readFollowUp(setup2.store, setup2.task.id)
  assert.equal(followUp2.status, "pending")
  assert.deepEqual(followUp2.gaps.map((entry) => entry.id), ["I2", "I3", "I4"], "code, receipt, and test/evidence gaps stay eligible")
  assert.deepEqual(followUp2.reportObligations.map((entry) => entry.id), ["I5"], "reply-only item is separated into reportObligations")
  const open2 = await openFollowUps(setup2.store)
  assert.equal(open2.length, 1)
  assert.deepEqual(open2[0].gaps.map((entry) => entry.id), ["I2", "I3", "I4"])
  const [notice2] = (await readInbox(setup2.store, await setup2.store.actor(setup2.coordinator))).messages.filter((m) => /merged into/.test(m.body))
  assert.match(notice2.body, /It left 3 gaps:.*I2 Accounts close.*I3 Write verification receipt to docs\/receipt\.md.*I4 Add unit tests for ledger evidence/)
  assert.match(notice2.body, /I5 Final reply states the number of checks run/, "mixed merge notice also retains the reporting obligation")

  // 4. S313 Gap 1: merged parent whose sole gap is "Final reply lists the files changed" closes without coder follow-up.
  const filesChangedItems = [
    { id: "I1", text: "Implement health check endpoint" },
    { id: "I2", text: "Final reply lists the files changed" },
  ]
  const setup3 = await rebaseTask(t, { items: filesChangedItems, scope: { by: "coder", shipped: ["I1"], gaps: [gap("I2", "coordinator lists changed files")] } })
  await enqueueIntegration(setup3.store, setup3.coordinator, setup3.task.id)
  const [merged3] = await createIntegrationWorker(setup3.store, { settled }).drain()
  assert.equal(merged3.status, "merged", merged3.detail)
  const followUp3 = await readFollowUp(setup3.store, setup3.task.id)
  assert.equal(followUp3.status, "closed")
  assert.deepEqual(followUp3.gaps, [])
  assert.deepEqual(followUp3.reportObligations.map((entry) => entry.id), ["I2"])
  assert.deepEqual(await openFollowUps(setup3.store), [])

  // 5. S313 Gap 2: pre-upgrade version-2 pending follow-up with only a reply-only gap is split before
  //    admission (including on merge replay and materialise), while an already-started child's scope stays untouched.
  const { recordFollowUp } = await import("../src/team-submission.js")
  const legacyPending = {
    version: 2, kind: "merged", key: followUp1.key, parent: setup1.task.id, agent: "glm-coder", title: setup1.task.title,
    merge: followUp1.merge, scope: followUp1.scope,
    gaps: [{ id: "I2", text: "Final reply states the number of checks run", kind: "todo", reason: "pre-upgrade pending" }],
    depth: 1, root: setup1.task.id, status: "pending", child: null, children: [], note: null, at: Date.now(),
  }
  await setup1.store.records("follow-ups").write(`${setup1.task.id}.json`, legacyPending)
  assert.deepEqual(await openFollowUps(setup1.store), [], "pre-upgrade all-reporting pending record must not appear in openFollowUps")
  assert.equal(await setup1.broker.materialise(setup1.task.id, { agent: "glm-coder" }), undefined, "materialise must close pre-upgrade all-reporting record without spawning a child")
  const persistedAfterMaterialise = await setup1.store.records("follow-ups").read(`${setup1.task.id}.json`)
  assert.equal(persistedAfterMaterialise.status, "closed")
  assert.deepEqual(persistedAfterMaterialise.gaps, [])
  assert.deepEqual(persistedAfterMaterialise.reportObligations.map((entry) => entry.id), ["I2"])
  // Replay recordFollowUp on a pre-upgrade pending record also persists the closed split.
  await setup1.store.records("follow-ups").write(`${setup1.task.id}.json`, legacyPending)
  const replayed = await recordFollowUp(setup1.store, { taskID: setup1.task.id, intentID: followUp1.merge.receipt, target: followUp1.merge.target })
  assert.equal(replayed.status, "closed")
  assert.deepEqual(replayed.gaps, [])
  // An already-started pre-upgrade child keeps its recorded scope completely untouched!
  const startedChildID = `task-${"e".repeat(32)}`
  const legacyStarted = { ...legacyPending, status: "started", child: startedChildID, children: [startedChildID] }
  await setup1.store.records("follow-ups").write(`${setup1.task.id}.json`, legacyStarted)
  const preserved = await readFollowUp(setup1.store, setup1.task.id)
  assert.equal(preserved.status, "started")
  assert.equal(preserved.child, startedChildID)
  assert.deepEqual(preserved.gaps.map((entry) => entry.id), ["I2"], "already-started child scope must not be mutated")

  // 6. S321: pre-upgrade pending all-reporting parent whose child was already durably admitted with
  //    the exact lineage key before a crash (unlinked: child === null) MUST stay visible in
  //    openFollowUps and be adopted + linked by materialise with its frozen items intact!
  await setup1.store.records("follow-ups").write(`${setup1.task.id}.json`, legacyPending)
  const parentTask = await setup1.store.task(setup1.task.id)
  const admittedChild = await setup1.store.createTask({
    coordinator: setup1.coordinator,
    snapshot: {
      ...parentTask.snapshot,
      items: [{ id: "I1", text: "Final reply states the number of checks run", from: "I2" }],
      lineage: { parent: setup1.task.id, root: setup1.task.id, depth: 1, key: legacyPending.key, consumed: { modelRequests: 0, toolCalls: 0, reviewRounds: 0 } },
    },
    title: "Follow-up: pre-upgrade admitted child",
    prompt: "Pre-upgrade child already admitted before crash",
    baseCommit: parentTask.baseCommit,
    baseTree: parentTask.baseTree,
  })
  const openWithUnlinkedChild = await openFollowUps(setup1.store)
  assert.equal(openWithUnlinkedChild.some((entry) => entry.parent === setup1.task.id && entry.status === "pending"), true,
    "openFollowUps must keep unlinked pre-upgrade parent visible when its child was already admitted")
  const adopted = await setup1.broker.materialise(setup1.task.id, { agent: "glm-coder" })
  assert.equal(adopted?.id, admittedChild.id, "materialise must adopt the already-admitted child instead of closing the parent")
  const linkedParent = await setup1.store.records("follow-ups").read(`${setup1.task.id}.json`)
  assert.equal(linkedParent.status, "started")
  assert.equal(linkedParent.child, admittedChild.id)
  assert.deepEqual((await setup1.store.task(admittedChild.id)).snapshot.items, [{ id: "I1", text: "Final reply states the number of checks run", from: "I2" }], "admitted child frozen items must stay untouched")
})

test("a skipped browser inspection stays visible to Main without starting an empty code change", async (t) => {
  const items = [{ id: "I1", text: "Style rescuer cards" },
    { id: "I2", text: "`node --check js/game.js`; if browser capture is available, inspect the cards at desktop and phone widths" }]
  const scope = { by: "coder", shipped: ["I1"], gaps: [gap("I2", "Browser capture unavailable in the worktree", "skip")] }
  const setup = await rebaseTask(t, { items, scope })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [merged] = await createIntegrationWorker(setup.store, { settled }).drain()
  assert.equal(merged.status, "merged", merged.detail)
  const record = await readFollowUp(setup.store, setup.task.id)
  assert.equal(record.status, "held")
  assert.equal(record.holdReason, "browser-check")
  assert.equal(record.gaps[0].id, "I2")
  assert.equal(await setup.broker.materialise(setup.task.id, { agent: "glm-coder" }), undefined)
  const pending = { ...record, status: "pending", holdReason: undefined }
  assert.equal(partitionFollowUpGaps(pending).status, "held")
  for (const text of ["Verify and fix clipping", "Add UI tests", "Capture and save screenshots", "Implement mobile layout"]) {
    const mixed = { ...pending, gaps: [...record.gaps, { ...record.gaps[0], id: "I3", text }] }
    assert.equal(partitionFollowUpGaps(mixed).status, "pending")
  }
})
