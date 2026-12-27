import { test } from "node:test"
import assert from "node:assert/strict"
import { breakerHolds, directionLabel, focusLine, taskGoalRefusal } from "../src/goal-focus.js"
import { removeLast } from "./fixtures/remove-last.js"

const focus = (tasks = [], links = [], states = {}) => ({
  goal: "G1",
  criteria: [{ id: "C1", text: "Model names show in every view", priority: "main", state: states.C1 ?? "open" },
    { id: "C2", text: "Agent status is truthful", priority: "main", state: states.C2 ?? "open" },
    { id: "C3", text: "Docs explain the status line", priority: "secondary", state: states.C3 ?? "open" }],
  links: new Map(links.map(([taskID, serves, priority]) => [taskID, { taskID, serves, priority }])), tasks })

test("while a goal is active every task names the criterion it serves; side work says why", () => {
  assert.equal(taskGoalRefusal(undefined, {}), undefined, "no goal, no requirement")
  assert.match(taskGoalRefusal(focus(), {}), /^Name the acceptance criterion this task serves in serves \(main: C1 "Model names show in every view", C2 .*; secondary: C3 /)
  assert.match(taskGoalRefusal(focus(), { serves: "C9" }), /C9 is not a criterion of the active goal/)
  assert.match(taskGoalRefusal(focus(), { serves: "side" }), /Side work needs side_reason/)
  assert.equal(taskGoalRefusal(focus(), { serves: "c1" }), undefined)
  assert.equal(taskGoalRefusal(focus(), { serves: "side", sideReason: "The launcher crashes on start; nothing else can run" }), undefined)
})

test("while a main criterion is unmet only one secondary or side task runs at a time", () => {
  const busy = focus([{ id: "task-a", state: "running" }], [["task-a", "C3", "secondary"]])
  assert.match(taskGoalRefusal(busy, { serves: "side", sideReason: "A flaky test blocks every merge gate" }), /^Not started: main criteria C1, C2 are not met.*task-a \(C3\) is active/)
  assert.equal(taskGoalRefusal(busy, { serves: "C2" }), undefined, "main work is never held back")
  const done = focus([{ id: "task-a", state: "running" }], [["task-a", "C3", "secondary"]], { C1: "met", C2: "met" })
  assert.match(taskGoalRefusal(done, { serves: "C3" }), /^Not started: main C1, C2 pass, but goal G1 is still open\./, "finish active work before reporting completion")
  const ended = focus([{ id: "task-a", state: "merged" }], [["task-a", "C3", "secondary"]])
  assert.equal(taskGoalRefusal(ended, { serves: "C3" }), undefined)
})

test("main sees each criterion's work and the unmet main criteria nothing serves", () => {
  const line = focusLine(focus([{ id: "task-a", state: "testing" }, { id: "task-b", state: "merged" }, { id: "task-c", state: "running" }, { id: "task-d", state: "running" }],
    [["task-a", "C1", "main"], ["task-b", "C1", "main"], ["task-c", "side", "side"]]))
  assert.equal(line, "Goal focus: C1 open, 1 active, 1 merged · C2 open, no task · secondary C3 open, no task · side work: 1 active · 1 active task serving no criterion. No task serves main C2. Prioritize ready work within capacity. Check integration after dependencies merge.")
  assert.equal(focusLine(undefined), "")
})

test("a met criterion takes no new task, and the refusal names the open criteria and how to reopen it", () => {
  const partly = focus([], [], { C2: "met" })
  assert.equal(taskGoalRefusal(partly, { serves: "C2" }), "Not started: C2 is met (its evidence passes), so it takes no new task. Start work for an open criterion (C1 open, secondary C3 open). If C2 has regressed, record the failing test, check or review with workflow_goal_record: that reopens it, and this start is then allowed. If it should ask more, revise it or add a criterion with workflow_goal_plan.")
  assert.equal(taskGoalRefusal(partly, { serves: "C1" }), undefined, "open main work starts")
  assert.match(taskGoalRefusal(partly, {}), /\(main: C1 "Model names show in every view"; secondary: C3 "Docs explain the status line"; met, closed: C2\)/, "only open criteria are offered")
  assert.equal(focusLine(focus([{ id: "task-a", state: "running" }], [["task-a", "C2", "main"]], { C2: "met" })),
    "Goal focus: C1 open, no task · secondary C3 open, no task · met, closed to new tasks: C2 (1 active). No task serves main C1. Prioritize ready work within capacity. Check integration after dependencies merge.", "a running task on a met criterion is shown, not stopped")
})

test("passing criteria stop new tasks and hold completion while existing work is active", () => {
  const done = focus([{ id: "task-a", state: "running" }], [["task-a", "C2", "main"]], { C1: "met", C2: "met" })
  const refusal = "Not started: main C1, C2 pass, but goal G1 is still open. Check workflow_task_status and settle active work (task-a running). Verify the final result before reporting completion."
  assert.deepEqual([taskGoalRefusal(done, { serves: "C1" }), taskGoalRefusal(done, { serves: "C3" }), taskGoalRefusal(done, { serves: "side", sideReason: "The launcher crashes on start; nothing else can run" })], [refusal, refusal, refusal])
  assert.equal(focusLine(done), "Goal focus: goal G1 remains open. Check workflow_task_status and settle active work (task-a running). Verify the final result before reporting completion.")
})

// The real team store and goal ledger: stub stores that list records hid a names-for-records bug.
async function liveFocus(t) {
  const { mkdtemp, realpath, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { teamStore } = await import("../src/team-store.js")
  const { proposeGoalChange, decideProposal } = await import("../src/goal.js")
  const { snapshot } = await import("./fixtures/team-snapshot.js")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-focus-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const accept = async (action, payload) => decideProposal(workspace, (await proposeGoalChange(workspace, { action, payload, reason: "test", by: "nurel" })).id, { accept: true, by: "user" })
  await accept("goal", { statement: "Truthful status", criteria: ["Model names show in every view"] })
  await accept("add", { text: "Docs explain the status line", priority: "secondary" })
  const task = (title, agent = "coder", goal) => store.createTask({ snapshot: { ...snapshot(agent), ...(goal ? { goal } : {}) }, coordinator, title, prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  return { store, accept, task }
}

test("a persisted side task blocks a second while the main criterion is open, and a reprioritized criterion counts as it is now", async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const live = await liveFocus(t)
  // A task started before links were frozen with tasks has its link in a goal-links record.
  const first = await live.task("Unblock the launcher")
  await live.store.records("goal-links").write(`${first.id}.json`, { version: 1, taskID: first.id, goal: (await goalFocus(live.store)).goal, serves: "side", priority: "side", reason: "The launcher crashes before anything runs", at: Date.now() })
  assert.match(taskGoalRefusal(await goalFocus(live.store), { serves: "side", sideReason: "A second urgent side fix nobody asked for" }), /^Not started: main criteria C1 are not met.* is active/)
  assert.equal((await goalFocus(live.store)).links.size, 1, "the stored link is read back")
  // A task on secondary C2, then the user makes C2 main: it no longer holds the side slot.
  await live.store.records("goal-links").remove(`${first.id}.json`)
  await live.task("Write the docs", "coder-b", goalLink(await goalFocus(live.store), { serves: "C2" }))
  assert.match(taskGoalRefusal(await goalFocus(live.store), { serves: "side", sideReason: "The launcher crashes before anything runs" }), /C2\) is active/)
  await live.accept("revise", { criterion: "C2", priority: "main" })
  assert.equal(taskGoalRefusal(await goalFocus(live.store), { serves: "side", sideReason: "The launcher crashes before anything runs" }), undefined)
})

// A repository with two coders whose native turns never run, and a goal whose main criterion C1 is
// open: the real team store, goal ledger and Git. launch, when set, runs as a coder's session is
// created, the moment its coder launches. Cleanups run before the repository is removed (after
// hooks run in the order they were added), so no task still writes in it.
async function goalWorkspace(t) {
  const { writeFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const { repository } = await import("./fixtures/team-repo.js")
  const { teamRegistry } = await import("./fixtures/team-registry.js")
  const { proposeGoalChange, decideProposal } = await import("../src/goal.js")
  const cleanups = []
  t.after(async () => { for (const cleanup of cleanups) await cleanup() })
  const setup = await repository(t)
  const registry = teamRegistry()
  registry.providers.worker = { kind: "openai-compatible", baseURL: "http://coder.invalid/v1", models: { coder: { id: "fixture-coder", tools: true, context: 262144, contextMode: "manual" } } }
  registry.specialists["glm-coder"].model = "worker/coder"
  registry.specialists["glm-coder-b"] = { ...structuredClone(registry.specialists["glm-coder"]), description: "second coder" }
  const filename = path.join(setup.directory, ".nurel", "workflow.json")
  await writeFile(filename, JSON.stringify(registry))
  await decideProposal(setup.directory, (await proposeGoalChange(setup.directory, { action: "goal", payload: { statement: "Truthful status", criteria: ["Model names show in every view"] }, reason: "test", by: "nurel" })).id, { accept: true, by: "user" })
  const space = { setup, registry, filename, cleanups, sessions: [], launch: undefined }
  space.client = { session: {
    list: async (args) => ({ data: space.sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => {
      await space.launch?.()
      const session = { id: `ses_${space.sessions.length}`, directory: args.query.directory, ...args.body }
      space.sessions.push(session)
      return { data: session }
    },
    messages: async () => ({ data: [] }), status: async () => ({ data: {} }), abort: async () => ({ data: true }),
    promptAsync: async () => ({ data: {} }), prompt: () => new Promise(() => {}),
  } }
  return space
}

test("a start that dies once its coder launches has already published its goal link", { timeout: 60000 }, async (t) => {
  const { createTeamBroker } = await import("../src/team-broker.js")
  const { teamStore } = await import("../src/team-store.js")
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const space = await goalWorkspace(t)
  // What another process sees as the coder launches, as if this one died there.
  const launched = Promise.withResolvers()
  space.launch = async () => launched.resolve(taskGoalRefusal(await goalFocus(await teamStore(space.setup.directory)), { serves: "side", sideReason: "A second urgent side fix nobody asked for" }))
  const broker = await createTeamBroker({ workspace: space.setup.directory, client: space.client, readRegistry: async () => space.registry })
  const coordinator = { sessionID: "ses_main", directory: space.setup.directory }
  await broker.registerCoordinator(coordinator)
  const task = await broker.start(coordinator, { agent: "glm-coder", title: "Unblock the launcher", prompt: "Fix it",
    goal: goalLink(await goalFocus(space.setup.store), { serves: "side", sideReason: "The launcher crashes before anything runs" }) })
  space.cleanups.push(() => broker.cancel(coordinator, task.id).catch(() => undefined))
  assert.match(await launched.promise ?? "no refusal: a second side task may start", new RegExp(`^Not started: main criteria C1 are not met.*${task.id} \\(side\\) is active`))
})

test("a goal link that cannot be saved never leaves a started side task uncounted", { timeout: 60000 }, async (t) => {
  const { chmod, writeFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const { buildConfig } = await import("../src/config.js")
  const { default: teamPlugin } = await import("../src/team-plugin.js")
  const space = await goalWorkspace(t)
  const options = buildConfig(space.registry, space.filename, space.setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamPlugin({ directory: space.setup.directory, client: space.client }, options)
  const context = { sessionID: "ses_main", agent: "nurel" }
  const snapshots = path.join(space.setup.store.directory, "snapshots")
  space.cleanups.push(async () => {
    await chmod(snapshots, 0o700)
    for (const task of await space.setup.store.tasks({ activeOnly: true })) await hooks.tool.workflow_task_cancel.execute({ task_id: task.id }, context).catch(() => undefined)
    await hooks.dispose()
  })
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main" }, { message: { id: "msg_main", role: "user" }, parts: [] })
  const side = (agent, title) => hooks.tool.workflow_task_start.execute({ agent, title, prompt: "Fix it", serves: "side", side_reason: `${title}: it blocks every other task` }, context)
  // The link is saved with the task's snapshot: a snapshot that cannot be written admits and
  // launches nothing, so the start can simply be made again.
  await chmod(snapshots, 0o500)
  await assert.rejects(side("glm-coder", "Unblock the launcher"), /EACCES/)
  assert.deepEqual([await space.setup.store.tasks(), space.sessions], [[], []], "nothing was admitted or launched")
  await chmod(snapshots, 0o700)
  // A real write failure where links were written after the start: goal-links is a file.
  await writeFile(path.join(space.setup.store.directory, "goal-links"), "")
  const first = JSON.parse(await side("glm-coder", "Unblock the launcher"))
  await assert.rejects(side("glm-coder-b", "Fix the flaky gate"), /^Error: Not started: main criteria C1 are not met.*\(side\) is active/)
  assert.match(first.capacity, /side work: 1 active/, "the started side task is counted at once")
  assert.deepEqual((await space.setup.store.tasks({ activeOnly: true })).map((task) => task.id), [first.id], "the refused start admitted nothing")
})

test("admission follows a priority main changes at once, keeps a failing state through it, and holds a contract demotion until the user accepts", async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { applyCriterionChange, recordEvidence } = await import("../src/goal.js")
  const live = await liveFocus(t)
  const change = (payload) => applyCriterionChange(live.store.workspace, { action: "revise", payload, reason: "test", by: "nurel" })
  await live.task("Write the docs", "coder-b", goalLink(await goalFocus(live.store), { serves: "C2" }))
  const side = { serves: "side", sideReason: "The launcher crashes before anything runs" }
  assert.match(taskGoalRefusal(await goalFocus(live.store), side), /C2\) is active/)
  // Promoting the user's secondary criterion only adds weight: it applies at once, and C2 work no longer holds the side slot.
  assert.equal((await change({ criterion: "C2", priority: "main" })).status, "applied")
  assert.equal(taskGoalRefusal(await goalFocus(live.store), side), undefined)
  // Demoting it again narrows the user's contract: it waits for them, and admission still counts C2 as main.
  assert.equal((await change({ criterion: "C2", priority: "secondary" })).status, "pending")
  assert.equal((await goalFocus(live.store)).criteria.find((item) => item.id === "C2").priority, "main")
  // Main's own criterion: its priority changes at once, and its failing check still stands.
  const added = await applyCriterionChange(live.store.workspace, { action: "add", payload: { text: "Status updates within a second", priority: "secondary" }, reason: "test", by: "nurel" })
  await recordEvidence(live.store.workspace, { criterion: added.payload.criterion, kind: "check", outcome: "fail", command: "npm run latency", summary: "2.4 s", files: [], source: "attested", by: "nurel" })
  await change({ criterion: added.payload.criterion, priority: "main" })
  assert.deepEqual((await goalFocus(live.store)).criteria.find((item) => item.id === added.payload.criterion), { id: added.payload.criterion, text: "Status updates within a second", priority: "main", state: "failing", finish: "solid" })
})

// A goal with main criteria C1 and C3 and secondary C2 in the real store and ledger; pass and fail
// record an attested check of a criterion, by default each with its own command.
async function evidenceFocus(t) {
  const { recordEvidence } = await import("../src/goal.js")
  const live = await liveFocus(t)
  await live.accept("add", { text: "Agent status is truthful" })
  const record = (criterion, outcome, command) => recordEvidence(live.store.workspace, { criterion, kind: "check", outcome, command, summary: `${command} ${outcome}ed`, files: [], source: "attested", by: "nurel" })
  return { ...live, pass: (criterion, command = `npm run check:${criterion}`) => record(criterion, "pass", command), fail: (criterion, command = `npm run regress:${criterion}`) => record(criterion, "fail", command) }
}

test("a met criterion refuses a new task until a failing check reopens it", async (t) => {
  const { goalFocus } = await import("../src/goal-focus.js")
  const live = await evidenceFocus(t)
  await live.pass("C1")
  assert.match(taskGoalRefusal(await goalFocus(live.store), { serves: "C1" }), /^Not started: C1 is met \(its evidence passes\), so it takes no new task\. Start work for an open criterion \(secondary C2 open, C3 open\)\. If C1 has regressed, record the failing test, check or review with workflow_goal_record: that reopens it/)
  // A different check that fails reopens it: no regression argument, the evidence decides.
  const failed = await live.fail("C1")
  assert.equal((await goalFocus(live.store)).criteria.find((item) => item.id === "C1").state, "failing")
  assert.equal(taskGoalRefusal(await goalFocus(live.store), { serves: "C1" }), undefined, "the regressed criterion takes work again")
  // Only its own check passing again closes it.
  await live.pass("C1")
  assert.equal((await goalFocus(live.store)).criteria.find((item) => item.id === "C1").state, "failing", "a pass of another check does not hide the failure")
  await live.pass("C1", "npm run regress:C1")
  assert.match(taskGoalRefusal(await goalFocus(live.store), { serves: "C1" }), /^Not started: C1 is met/, `${failed.id} cleared by its own check`)
})

test("a met goal refuses every new task, tells main once with the evidence, and opens again for a new criterion or goal", async (t) => {
  const { goalFocus } = await import("../src/goal-focus.js")
  const { goalTools } = await import("../src/goal-tools.js")
  const { admissionFixture } = await import("./fixtures/admission.js")
  const { applyCriterionChange, setUserGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const side = { serves: "side", sideReason: "Polish the face rig the user never asked about" }
  const first = await live.pass("C1")
  const second = await live.pass("C3")
  const focus = await goalFocus(live.store)
  assert.deepEqual(focus.criteria.map((item) => [item.id, item.priority, item.state]), [["C1", "main", "met"], ["C2", "secondary", "open"], ["C3", "main", "met"]])
  for (const ask of [{ serves: "C1" }, { serves: "C2" }, side]) assert.match(taskGoalRefusal(focus, ask), new RegExp(`^Not started: goal ${focus.goal} is met \\(main C1, C3 pass\\), so no new task starts\\. Check workflow_goal_status against the original request`))
  // Main's next message (a wake or the user's) carries the done report with the evidence, once.
  const goal = admissionFixture(goalTools({ client: {} }, { workspace: live.store.workspace, coordinator: "nurel" }))
  const admit = async (text, synthetic = false) => {
    const output = { message: { id: `msg_${Math.random()}`, role: "user" }, parts: [{ id: "prt_0123456789abSOMERANDOMID01", type: "text", text, ...synthetic ? { synthetic } : {} }] }
    await goal.admit({ agent: "nurel", sessionID: "ses_main", messageID: output.message.id }, output)
    return output.parts.slice(1).map((part) => part.text).join("\n")
  }
  const report = `Goal met: every main criterion passes (C1 ${first.id} check; C3 ${second.id} check). Check workflow_goal_status for active work. Verify the integrated result against the original goal and constraints. If anything required is missing, add it with workflow_goal_plan or record a failing result with workflow_goal_record and continue. Otherwise report the evidence.`
  assert.ok((await admit("[Team] Urgent mail from coder. Read it with workflow_inbox and act on it.", true)).includes(report))
  assert.ok(!(await admit("[Team] Urgent mail from coder. Read it with workflow_inbox and act on it.", true)).includes("Goal met"), "told once")
  // The user asks for more: main adds it as a criterion, which reopens the goal for it, and side work
  // runs again beside it, one at a time.
  const added = await applyCriterionChange(live.store.workspace, { action: "add", payload: { text: "The README shows the new flag" }, reason: "The user asked for it", by: "nurel" })
  const reopened = await goalFocus(live.store)
  assert.equal(taskGoalRefusal(reopened, { serves: added.payload.criterion }), undefined)
  assert.equal(taskGoalRefusal(reopened, side), undefined)
  assert.match(taskGoalRefusal(reopened, { serves: "C1" }), /^Not started: C1 is met/, "met criteria stay closed")
  // A new user statement starts a new goal: nothing of the met one holds work back.
  await live.pass(added.payload.criterion)
  assert.match(taskGoalRefusal(await goalFocus(live.store), side), /is met/)
  await setUserGoal(live.store.workspace, "Ship the installer", "ses_main")
  assert.equal(taskGoalRefusal(await goalFocus(live.store), side), undefined)
})

test("a merged task's follow-up is admitted as main's start: it waits while its criterion is met, and the team panel says why", async (t) => {
  const { followUpRefusal, goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { readTeamView } = await import("../src/team-view.js")
  const { teamPanel } = await import("../src/team-panel.js")
  const live = await evidenceFocus(t)
  const parent = await live.task("Build the face rig", "coder", goalLink(await goalFocus(live.store), { serves: "C1" }))
  await live.store.records("follow-ups").write(`${parent.id}.json`, { version: 2, kind: "merged", key: "k", parent: parent.id, agent: "coder", title: "Face rig", status: "pending", depth: 1, root: parent.id,
    child: null, children: [], note: null, gaps: [{ id: "I2", text: "Gaze follows the cursor", kind: "todo", reason: "needs the rig" }] })
  // The label the user reads in the team panel, from the view main's UI reads.
  const label = async () => teamPanel({ main: { id: "nurel", enabled: true, role: "primary" }, specialists: [] }, [], {}, (await readTeamView(live.store, { sessionID: "ses_main" })).followUps)
    .find((group) => group.title === "Open gaps").items[0].label
  assert.equal(followUpRefusal(await goalFocus(live.store), parent), undefined, "an open criterion takes its follow-up")
  assert.equal(await label(), "1 open gap · follow-up waits for a free coder")
  await live.pass("C1")
  assert.match(followUpRefusal(await goalFocus(live.store), parent).text, /^Not started: C1 is met/)
  assert.equal(await label(), "1 open gap · follow-up held: C1 is met")
  await live.pass("C3")
  assert.equal(await label(), "1 open gap · follow-up held: verification pending")
  assert.equal(followUpRefusal(await goalFocus(live.store), { id: "legacy", snapshot: {} }).held, "verification pending")
  await live.fail("C1")
  assert.equal(followUpRefusal(await goalFocus(live.store), parent), undefined, "a regression reopens it")
  assert.equal(await label(), "1 open gap · follow-up waits for a free coder")
  assert.equal(followUpRefusal(await goalFocus(live.store), { id: "task-old", snapshot: { goal: { ...parent.snapshot.goal, goal: "G0" } } }).held, "from previous goal G0")
  assert.equal(followUpRefusal(undefined, parent).held, "from previous goal G1")
  assert.equal(followUpRefusal(undefined, parent, "G2").held, "from previous goal G1")
  assert.equal(followUpRefusal(undefined, { snapshot: {} }), undefined)
})

// The progress breaker (focus.progress: the goal's ended tasks admitted since it last moved, and how
// many in a row its level allows). An end other than merged counts whole, a merge a third.
const idle = (titles, state = "rejected", limit = 3) => ({ idle: titles.map((title, index) => ({ id: `task-${index}`, title, state })), limit })

test("main hears how close the breaker is, and once it holds, every start is refused with what to report", () => {
  const close = { ...focus([], [], { C1: "met" }), progress: idle(["Wire the status line", "Tidy the docs"]) }
  assert.equal(taskGoalRefusal(close, { serves: "C2" }), undefined, "two in a row at solid still admits")
  assert.equal(focusLine(close), "Goal focus: C2 open, no task · secondary C3 open, no task · met, closed to new tasks: C1. No task serves main C2. Prioritize ready work within capacity. Check integration after dependencies merge. Progress: the last 2 tasks moved no criterion (\"Wire the status line\" rejected, \"Tidy the docs\" rejected); new tasks pause for the user's direction at 3 that end without merging, a merge counting a third.")
  const held = { ...close, progress: idle(["Wire the status line", "Tidy the docs", "Wire it again"]) }
  const refusal = "Not started: the last 3 tasks moved no criterion (\"Wire the status line\" rejected, \"Tidy the docs\" rejected, \"Wire it again\" rejected), so new tasks are paused for the user's direction. Report to the user now: what those tasks did, each criterion's state (C1 met, C2 open, secondary C3 open; workflow_goal_status has the evidence), and the specific question or decision you need from them. Their reply resumes the team. A result that moves a criterion resumes it too: if one of these tasks met a criterion or passed its check for the first time, record that with workflow_goal_record. Running tasks finish as usual."
  assert.deepEqual([taskGoalRefusal(held, { serves: "C2" }), taskGoalRefusal(held, { serves: "C1" }), taskGoalRefusal(held, { serves: "side", sideReason: "The launcher crashes on start; nothing else can run" })], [refusal, refusal, refusal])
  assert.equal(taskGoalRefusal(held, {}).startsWith("Name the acceptance criterion"), true, "a start that names nothing is told what to name first")
  assert.equal(focusLine(held), "Goal focus: C2 open, no task · secondary C3 open, no task · met, closed to new tasks: C1. Paused for direction: the last 3 tasks moved no criterion (\"Wire the status line\" rejected, \"Tidy the docs\" rejected, \"Wire it again\" rejected), so no new task starts. Report to the user what they did, each criterion's state and the question you need answered; their reply resumes the team, and so does a result that moves a criterion.")
  // A met goal is done, and re-checks that may finish it are waited for, before any pause.
  assert.match(taskGoalRefusal({ ...held, criteria: held.criteria.map((item) => ({ ...item, state: "met" })) }, { serves: "C3" }), /^Not started: goal G1 is met/)
  assert.match(taskGoalRefusal({ ...held, criteria: held.criteria.map((item) => ({ ...item, state: item.priority === "main" ? "stale" : item.state })) }, { serves: "C3" }), /^Not started: every main criterion of goal G1 passes or is being re-checked/)
})

test("a merged task counts a third toward the breaker and every other end counts whole", () => {
  const ended = (states, limit = 3) => ({ ...focus(), progress: { idle: states.map((state, index) => ({ id: `task-${index}`, title: `Task ${index}`, state })), limit } })
  const merged = (count) => Array.from({ length: count }, () => "merged")
  assert.equal(breakerHolds(ended(merged(2))), false, "two merges are no whole end")
  assert.equal(breakerHolds(ended(merged(8))), false, "eight merges weigh two")
  assert.equal(breakerHolds(ended(merged(9))), true, "nine merges weigh three")
  assert.equal(directionLabel(ended(merged(9))), "Paused for direction: no progress in 9 tasks")
  assert.equal(breakerHolds(ended(["rejected", "failed", ...merged(3)])), true, "two whole ends and a third of three merges")
  assert.equal(directionLabel(ended(["rejected", "failed", ...merged(3)])), "Paused for direction: no progress in 5 tasks", "the label counts every task it weighed")
  assert.equal(breakerHolds(ended(["rejected", "failed", ...merged(2)])), false, "two whole ends and less than a third")
  assert.equal(directionLabel(ended(["rejected", "failed", ...merged(2)])), undefined)
  assert.equal(breakerHolds(ended(["rejected", "timed-out", "cancelled"])), true, "ends that delivered nothing count whole")
  assert.deepEqual([breakerHolds(ended(merged(5), 2)), breakerHolds(ended(merged(6), 2))], [false, true], "ship pauses at two whole ends, six merges")
  assert.equal(breakerHolds(focus()), false, "no progress record, no pause")
})

// A merged task of the goal in the real store, admitted now through every state a reviewed task passes.
async function mergedTask(store, coordinator, link, title, agent) {
  const { mkdir } = await import("node:fs/promises")
  const { snapshot } = await import("./fixtures/team-snapshot.js")
  const task = await store.createTask({ snapshot: { ...snapshot(agent), goal: link }, coordinator, title, prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  let current = await store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${task.id.slice(5, 17)}` })
  for (const change of [{ state: "running" }, { state: "waiting-review" }, { state: "reviewing", reviewID: `review-${"c".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }, { state: "integrating" }, { state: "merged" }])
    current = await store.transition(task.id, { revision: current.revision, ...change })
  return current
}

test("a criterion moves only when it reaches what it never reached under its wording: a fix of what a merge broke, or a re-check, is no progress", async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { goalMovedAt, loadGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const moved = async () => goalMovedAt(await loadGoal(live.store.workspace))
  const merge = async (title) => mergedTask(live.store, { sessionID: "ses_main", directory: live.store.workspace }, goalLink(await goalFocus(live.store), { serves: "C3" }), title, `coder-${title.length}`)
  const start = await moved()
  // A first failing result reaches nothing; a first pass of C1 is progress.
  await live.fail("C1")
  assert.equal(await moved(), start)
  await merge("First try")
  assert.equal((await goalFocus(live.store)).progress.idle.length, 1)
  const first = await live.pass("C1", "npm run regress:C1")
  assert.equal(await moved(), Date.parse(first.at), "failing became met")
  assert.equal((await goalFocus(live.store)).progress.idle.length, 0, "tasks admitted before the move no longer count")
  // C1 regresses and comes back: met before, so nothing new.
  await merge("Break it")
  await live.fail("C1", "npm run regress:C1")
  await live.pass("C1", "npm run regress:C1")
  assert.equal(await moved(), Date.parse(first.at))
  // C3: a pass of its own while another check fails is a first pass; then met is more.
  await live.fail("C3", "npm run c3:a")
  const pass = await live.pass("C3", "npm run c3:b")
  assert.equal(await moved(), Date.parse(pass.at))
  const met = await live.pass("C3", "npm run c3:a")
  assert.equal(await moved(), Date.parse(met.at))
  assert.equal((await goalFocus(live.store)).progress.idle.length, 0)
})

// main restarts a blocked task in a new one (workflow_task_start continue_from): the restart moved
// nothing, so it counts toward the breaker whole, as a rejected task does, and restarting blocked
// work over and over pauses the goal instead of running for good.
test("a task main restarted in a new one counts toward the progress breaker", async (t) => {
  const { goalFocus, goalLink, taskGoalRefusal } = await import("../src/goal-focus.js")
  const { cancelRecord } = await import("../src/cancel-record.js")
  const { snapshot } = await import("./fixtures/team-snapshot.js")
  const live = await evidenceFocus(t)
  const coordinator = { sessionID: "ses_main", directory: live.store.workspace }
  for (const title of ["One", "Two"]) await endedTask(live.store, goalLink(await goalFocus(live.store), { serves: "C3" }), title, "rejected")
  assert.equal(directionLabel(await goalFocus(live.store)), undefined, "two in a row at solid still admits")
  const blocked = await live.store.createTask({ snapshot: { ...snapshot("coder-blocked"), goal: goalLink(await goalFocus(live.store), { serves: "C3" }) }, coordinator, title: "Resolve the conflict",
    prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await (await import("node:fs/promises")).mkdir(blocked.worktree, { recursive: true })
  const running = await live.store.transition(blocked.id, { revision: (await live.store.bindSession(blocked.id, { revision: blocked.revision, sessionID: "ses_blocked" })).revision, state: "running" })
  await live.store.transition(blocked.id, { revision: running.revision, state: "cancelled", phase: "ended", lastError: cancelRecord({ restarted: true }) })
  const focus = await goalFocus(live.store)
  assert.deepEqual(focus.progress.idle.map((task) => [task.title, task.state]), [["One", "rejected"], ["Two", "rejected"], ["Resolve the conflict", "restarted"]])
  assert.equal(directionLabel(focus), "Paused for direction: no progress in 3 tasks")
  assert.match(taskGoalRefusal(focus, { serves: "C3" }), /^Not started: the last 3 tasks moved no criterion \("One" rejected, "Two" rejected, "Resolve the conflict" restarted\), so new tasks are paused/)
})

// A build that merges steadily toward a criterion that takes many merges is no team going in circles:
// at solid, eight merges that moved nothing still admit, and the ninth pauses for direction.
test("a steady build of merges pauses only at three times the limit", async (t) => {
  const { goalFocus, goalLink, taskGoalRefusal } = await import("../src/goal-focus.js")
  const live = await evidenceFocus(t)
  const coordinator = { sessionID: "ses_main", directory: live.store.workspace }
  const merge = async (index) => mergedTask(live.store, coordinator, goalLink(await goalFocus(live.store), { serves: "C3" }), `Step ${index}`, `coder-${index}`)
  for (const index of [1, 2, 3, 4, 5, 6, 7, 8]) await merge(index)
  const steady = await goalFocus(live.store)
  assert.deepEqual([steady.progress.limit, steady.progress.idle.length], [3, 8], "solid, and every merge is counted")
  assert.equal(directionLabel(steady), undefined, "eight merges weigh two")
  assert.equal(taskGoalRefusal(steady, { serves: "C3" }), undefined)
  assert.match(focusLine(steady), /Progress: the last 8 tasks moved no criterion \("Step 4" merged, .*"Step 8" merged, …\); new tasks pause for the user's direction at 3 that end without merging, a merge counting a third\.$/)
  await merge(9)
  const held = await goalFocus(live.store)
  assert.equal(directionLabel(held), "Paused for direction: no progress in 9 tasks")
  assert.match(taskGoalRefusal(held, { serves: "C3" }), /^Not started: the last 9 tasks moved no criterion \(.*"Step 9" merged, …\), so new tasks are paused for the user's direction/)
})

test("the user's goal changes move the goal; main's own plan change in a wake's turn does not", async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { applyCriterionChange, goalMovedAt, loadGoal, proposeGoalChange, undoCriterionChange } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  const moved = async () => goalMovedAt(await loadGoal(workspace))
  const change = (action, payload, extra = {}) => applyCriterionChange(workspace, { action, payload, reason: "test", by: "nurel", ...extra })
  const start = await moved()
  for (const title of ["One", "Two", "Three"]) await endedTask(live.store, goalLink(await goalFocus(live.store), { serves: "C3" }), title, "rejected")
  assert.equal(directionLabel(await goalFocus(live.store)), "Paused for direction: no progress in 3 tasks")
  // Main's own plan, in a turn NurelCode began, changes the goal but is not the user's direction.
  const own = await change("add", { text: "Status line has a legend" })
  await change("revise", { criterion: own.payload.criterion, text: "Status line has a short legend" })
  assert.equal(await moved(), start)
  assert.equal(directionLabel(await goalFocus(live.store)), "Paused for direction: no progress in 3 tasks")
  // Each of these is the user's: a change made in their turn, a level, their undo, their accept.
  const asked = await change("revise", { criterion: own.payload.criterion, text: "Status line has a legend of three words" }, { asked: true })
  assert.equal(await moved(), Date.parse(asked.at))
  assert.equal(directionLabel(await goalFocus(live.store)), undefined, "the user's direction resumes the team")
  const level = await change("level", { finish: "polish" })
  assert.equal(await moved(), Date.parse(level.at))
  const undone = await undoCriterionChange(workspace, level.id, { by: "user" })
  assert.equal(await moved(), Date.parse(undone.decidedAt))
  const { decideProposal } = await import("../src/goal.js")
  const accepted = await decideProposal(workspace, (await proposeGoalChange(workspace, { action: "add", payload: { text: "Docs list the flags" }, reason: "test", by: "nurel" })).id, { accept: true, by: "user" })
  assert.equal(await moved(), Date.parse(accepted.decidedAt))
})

test("archiving main's plan changes never forgets the user's direction or pauses already resumed tasks", { timeout: 60000 }, async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { applyCriterionChange, goalMovedAt, loadGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  const own = await applyCriterionChange(workspace, { action: "add", payload: { text: "Status has a legend" }, reason: "Main's plan", by: "nurel" })
  for (const title of ["One", "Two", "Three"]) await endedTask(live.store, goalLink(await goalFocus(live.store), { serves: "C3" }), title, "rejected")
  assert.equal(directionLabel(await goalFocus(live.store)), "Paused for direction: no progress in 3 tasks")
  const asked = await applyCriterionChange(workspace, { action: "revise", payload: { criterion: own.payload.criterion, text: "Status has a three-word legend" }, reason: "The user's direction", by: "nurel", asked: true })
  assert.equal(directionLabel(await goalFocus(live.store)), undefined)
  for (let index = 0; index < 100; index++)
    await applyCriterionChange(workspace, { action: "revise", payload: { criterion: own.payload.criterion, text: `Status legend plan ${index}` }, reason: "Main's later plan", by: "nurel" })
  const ledger = await loadGoal(workspace)
  assert.ok(ledger.goal.archivedChanges > 0)
  assert.ok(!ledger.proposals.some((item) => item.id === asked.id), "the user's direction is now archived")
  assert.deepEqual({ moved: goalMovedAt(ledger), held: directionLabel(await goalFocus(live.store)) },
    { moved: Date.parse(asked.at), held: undefined }, "old ended tasks must not count again once the user's direction moves to the archive")
})

async function archivedFocus(t, { met = false } = {}) {
  const { readFile, writeFile } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { applyCriterionChange, loadGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  const own = await applyCriterionChange(workspace, { action: "add", payload: { text: "Status has a legend", priority: "secondary" }, reason: "Main's plan", by: "nurel" })
  // Ends that count whole, so these tasks would hold the breaker were they counted against the goal.
  for (const title of ["One", "Two", "Three"]) await endedTask(live.store, goalLink(await goalFocus(live.store), { serves: "C3" }), title, "rejected")
  if (met) await Promise.all(["C1", "C3"].map((criterion) => live.pass(criterion)))
  const input = { action: "revise", payload: { criterion: own.payload.criterion, text: "Status has a three-word legend" }, reason: "The user's direction", by: "user", call: "ses_main/msg_redirect/call_redirect" }
  const redirected = await applyCriterionChange(workspace, input)
  for (let index = 0; index < 100; index++)
    await applyCriterionChange(workspace, { action: "revise", payload: { criterion: own.payload.criterion, text: `Status legend plan ${index}` }, reason: "Main's later plan", by: "nurel" })
  const ledger = await loadGoal(workspace)
  assert.ok(!ledger.proposals.some((item) => item.id === redirected.id), "the user's direction is archived")
  const archive = join(workspace, ".nurel", "goals", "changes", `${ledger.goal.id}.jsonl`)
  const bytes = await readFile(archive, "utf8")
  // An older persisted goal: its direction is archived, and it has no movement watermark.
  delete ledger.goal.movedAt
  await writeFile(join(workspace, ".nurel", "goal.json"), JSON.stringify(ledger), { mode: 0o600 })
  return { ...live, workspace, ledger, own, redirected, input, archive, bytes }
}

// TE7: release 168 recovered such a goal's movement from its archive once, under the ledger's lock; a
// lock it could not take within 15 s, or an archive it could not read, paused the team at once.
test("a goal whose movement went to its archive before NurelCode kept it never pauses old tasks, and counts from its first write", { timeout: 60000 }, async (t) => {
  const { readFile } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const { goalFocus } = await import("../src/goal-focus.js")
  const { loadGoal } = await import("../src/goal.js")
  const live = await archivedFocus(t)
  assert.deepEqual([directionLabel(await goalFocus(live.store)), (await goalFocus(live.store)).progress.idle], [undefined, []], "the tasks admitted before are never held against it")
  assert.equal((await loadGoal(live.workspace)).revision, live.ledger.revision, "a read writes nothing")
  const before = Date.now()
  await live.fail("C1")
  const saved = JSON.parse(await readFile(join(live.workspace, ".nurel", "goal.json"), "utf8"))
  assert.ok(Date.parse(saved.goal.movedAt) >= before, "its first write records it moved then")
  assert.deepEqual((await goalFocus(live.store)).progress.idle, [])
})

test("a ledger lock held elsewhere never pauses the team: a read takes no lock", { timeout: 60000 }, async (t) => {
  const { join } = await import("node:path")
  const { withLock } = await import("../src/lock.js")
  const { goalFocus } = await import("../src/goal-focus.js")
  const live = await archivedFocus(t)
  await withLock(join(live.workspace, ".nurel", "goal.json.lock"), async () => {
    const focus = await goalFocus(live.store)
    assert.equal(focus.goal, live.ledger.goal.id)
    assert.equal(directionLabel(focus), undefined)
    assert.equal(taskGoalRefusal(focus, { serves: "C1" }), undefined)
  })
})

test("a damaged change archive still refuses an archived call's retry, and pauses nothing", { timeout: 60000 }, async (t) => {
  const { writeFile } = await import("node:fs/promises")
  const { goalFocus } = await import("../src/goal-focus.js")
  const { applyCriterionChange, loadGoal } = await import("../src/goal.js")
  const live = await archivedFocus(t, { met: true })
  await writeFile(live.archive, "{broken\n")
  const focus = await goalFocus(live.store)
  assert.equal(directionLabel(focus), undefined)
  assert.match(taskGoalRefusal(focus, { serves: "C1" }), /^Not started: goal .* is met/)
  await assert.rejects(applyCriterionChange(live.workspace, live.input), (error) => error.historyReset === true)
  assert.equal((await loadGoal(live.workspace)).criteria.find((item) => item.id === live.own.payload.criterion).rev, live.ledger.criteria.find((item) => item.id === live.own.payload.criterion).rev, "the archived retry was refused, never applied again")
})

// A task of the goal in the real store that ends without merging: rejected by its review, or failed,
// timed out or cancelled (lastError: the record its cancel left, src/team-view.js cancelRecord).
async function endedTask(store, link, title, state, lastError) {
  const { mkdir } = await import("node:fs/promises")
  const { snapshot } = await import("./fixtures/team-snapshot.js")
  const task = await store.createTask({ snapshot: { ...snapshot(`coder-${title.length}`), goal: link }, coordinator: { sessionID: "ses_main", directory: store.workspace }, title, prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  let current = await store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${task.id.slice(5, 17)}` })
  for (const change of state === "rejected" ? [{ state: "running" }, { state: "waiting-review" }, { state: "reviewing", reviewID: `review-${"e".repeat(32)}` }, { state: "rejected" }]
    : [{ state: "running" }, { state, phase: "ended", ...lastError ? { lastError } : {} }])
    current = await store.transition(task.id, { revision: current.revision, ...change })
  return current
}

// TE7: the breaker counted merged tasks only, so rejected, failed, timed-out and cancelled ones never
// did, and a goal whose tasks kept failing never paused.
test("every task of the goal that ends counts toward the breaker, merged or not; the user's own cancel and a task that hands its work on do not", async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { cancelRecord } = await import("../src/cancel-record.js")
  const live = await evidenceFocus(t)
  const link = async () => goalLink(await goalFocus(live.store), { serves: "C3" })
  const idle = async () => (await goalFocus(live.store)).progress.idle.map((task) => [task.title, task.state])
  await endedTask(live.store, await link(), "Rejected", "rejected")
  await endedTask(live.store, await link(), "Failed", "failed", "Coding task failed")
  await endedTask(live.store, await link(), "Asked", "cancelled", cancelRecord({ asked: true, reason: "The user wants the other approach" }))
  await endedTask(live.store, await link(), "Released", "cancelled", cancelRecord({ released: true }))
  await endedTask(live.store, await link(), "Planned", "cancelled", cancelRecord({ plan: true }))
  await endedTask(live.store, await link(), "Fresh", "cancelled", cancelRecord({ history: true }))
  assert.deepEqual(await idle(), [["Rejected", "rejected"], ["Failed", "failed"]])
  await endedTask(live.store, await link(), "Timed out", "timed-out", "Task time limit reached")
  await endedTask(live.store, await link(), "Main cancelled", "cancelled", cancelRecord({ reason: "It went the wrong way" }))
  assert.deepEqual(await idle(), [["Rejected", "rejected"], ["Failed", "failed"], ["Timed out", "timed-out"], ["Main cancelled", "cancelled"]])
  const focus = await goalFocus(live.store)
  assert.equal(directionLabel(focus), "Paused for direction: no progress in 4 tasks")
  assert.match(taskGoalRefusal(focus, { serves: "C1" }), /^Not started: the last 4 tasks moved no criterion \("Rejected" rejected, "Failed" failed, "Timed out" timed out, "Main cancelled" cancelled\), so new tasks are paused/)
})

// TE7: progress was kept per wording, so main rewording a criterion and passing it again counted as
// progress, and the breaker started over without anything moving.
test("a criterion keeps the highest it reached across its rewordings: main's reword and a pass again move nothing", async (t) => {
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { applyCriterionChange, goalMovedAt, loadGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  const own = await applyCriterionChange(workspace, { action: "add", payload: { text: "Status has a legend" }, reason: "Main's plan", by: "nurel" })
  const met = await live.pass(own.payload.criterion)
  assert.equal(goalMovedAt(await loadGoal(workspace)), Date.parse(met.at))
  for (const title of ["One", "Two"]) await endedTask(live.store, goalLink(await goalFocus(live.store), { serves: "C3" }), title, "rejected")
  await applyCriterionChange(workspace, { action: "revise", payload: { criterion: own.payload.criterion, text: "Status has a short legend" }, reason: "Main's plan", by: "nurel" })
  await live.pass(own.payload.criterion, "npm run legend")
  assert.equal(goalMovedAt(await loadGoal(workspace)), Date.parse(met.at), "met under its new wording is no more than it reached")
  assert.equal((await goalFocus(live.store)).progress.idle.length, 2)
  await endedTask(live.store, goalLink(await goalFocus(live.store), { serves: "C3" }), "Three", "rejected")
  assert.equal(directionLabel(await goalFocus(live.store)), "Paused for direction: no progress in 3 tasks")
})

test("main's cancel counts toward the breaker unless the user directly asked to stop a task", { timeout: 60000 }, async (t) => {
  const { buildConfig } = await import("../src/config.js")
  const { default: teamPlugin } = await import("../src/team-plugin.js")
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { cancelledBy } = await import("../src/cancel-record.js")
  const space = await goalWorkspace(t)
  // The turns main's cancels run in: the user's own message, or a wake NurelCode wrote.
  const messages = [{ info: { id: "msg_ask", role: "user", sessionID: "ses_main" }, parts: [{ type: "text", text: "Stop that task, I want the other approach" }] },
    { info: { id: "msg_ask_reply", role: "assistant", parentID: "msg_ask", sessionID: "ses_main" }, parts: [] },
    { info: { id: "msg_wake", role: "user", sessionID: "ses_main" }, parts: [{ type: "text", text: "[Team] Urgent mail from glm-coder. Read it with workflow_inbox and act on it.", synthetic: true }] },
    { info: { id: "msg_wake_reply", role: "assistant", parentID: "msg_wake", sessionID: "ses_main" }, parts: [] }]
  space.client.session.message = async ({ path }) => ({ data: messages.find((message) => message.info.id === path.messageID) })
  const options = buildConfig(space.registry, space.filename, space.setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // Empty parts register the coordinator, but give the keeper no genuine main
  // input. Fake coder settlement notifies the root asynchronously; join that
  // actual observation rather than racing it at the final label assertion.
  const roots = []
  const hooks = await teamPlugin({ directory: space.setup.directory, client: space.client,
    onReconcile: (operation) => roots.push(operation),
  }, options)
  const context = { sessionID: "ses_main", agent: "nurel" }
  space.cleanups.push(async () => {
    for (const task of await space.setup.store.tasks({ activeOnly: true })) await hooks.tool.workflow_task_cancel.execute({ task_id: task.id }, context).catch(() => undefined)
    await hooks.dispose()
  })
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main" }, { message: { id: "msg_main", role: "user" }, parts: [] })
  for (const title of ["Show model names in the list", "Show them in the header"])
    await endedTask(space.setup.store, goalLink(await goalFocus(space.setup.store), { serves: "C1" }), title, "rejected")
  const start = (title) => hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title, prompt: "Fix it", serves: "C1" }, context).then(JSON.parse)
  const asked = await start("Show them in the footer")
  await hooks.tool.workflow_task_cancel.execute({ task_id: asked.id }, { ...context, messageID: "msg_ask_reply" })
  const record = await space.setup.store.task(asked.id)
  assert.equal(cancelledBy({ state: record.state, error: record.lastError }).label, "cancelled at the user's ask")
  assert.equal((await goalFocus(space.setup.store)).progress.idle.length, 2, "the user's cancel is no attempt that failed to move the goal")
  const own = await start("Show them in the sidebar")
  await hooks.tool.workflow_task_cancel.execute({ task_id: own.id }, { ...context, messageID: "msg_wake_reply" })
  assert.equal(cancelledBy({ state: "cancelled", error: (await space.setup.store.task(own.id)).lastError }).label, "cancelled by main")
  const { readKeeper, keeperProgress } = await import("../src/goal-keeper-state.js")
  const { loadGoal } = await import("../src/goal.js")
  const { isDeepStrictEqual } = await import("node:util")
  const { setTimeout } = await import("node:timers/promises")
  const progress = keeperProgress(await loadGoal(space.setup.directory), await space.setup.store.tasks())
  const observed = async () => {
    const keeper = await readKeeper(space.setup.store)
    return keeper?.attention && !keeper.owner && isDeepStrictEqual(keeper.progress, progress)
  }
  for (const end = Date.now() + 5000; !await observed() && Date.now() < end;) await setTimeout(25)
  await Promise.all(roots)
  assert.ok(await observed(), "the actual root has observed the fixture's missing genuine main input and all of its task identities")
  assert.equal(directionLabel(await goalFocus(space.setup.store)), "Paused for direction: no progress in 3 tasks")
})

test("the breaker allows as many tasks in a row as the most generous level among the unmet criteria", async (t) => {
  const { goalFocus } = await import("../src/goal-focus.js")
  const { applyCriterionChange } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const level = (criterion, finish) => applyCriterionChange(live.store.workspace, { action: "level", payload: { ...criterion ? { criterion } : {}, finish }, reason: "Set by the user", by: "user" })
  assert.equal((await goalFocus(live.store)).progress.limit, 3, "solid by default")
  await level(undefined, "ship")
  assert.equal((await goalFocus(live.store)).progress.limit, 2)
  await level("C3", "polish")
  assert.equal((await goalFocus(live.store)).progress.limit, 4, "a polish criterion still unmet")
  await live.pass("C3")
  assert.equal((await goalFocus(live.store)).progress.limit, 2, "once it is met, the rest are ship")
})

test("workflow_task_start refuses while the breaker holds, and admits again once the user redirects the goal", { timeout: 60000 }, async (t) => {
  const { buildConfig } = await import("../src/config.js")
  const { default: teamPlugin } = await import("../src/team-plugin.js")
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const { applyCriterionChange } = await import("../src/goal.js")
  const space = await goalWorkspace(t)
  const options = buildConfig(space.registry, space.filename, space.setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamPlugin({ directory: space.setup.directory, client: space.client }, options)
  const context = { sessionID: "ses_main", agent: "nurel" }
  space.cleanups.push(async () => {
    for (const task of await space.setup.store.tasks({ activeOnly: true })) await hooks.tool.workflow_task_cancel.execute({ task_id: task.id }, context).catch(() => undefined)
    await hooks.dispose()
  })
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main" }, { message: { id: "msg_main", role: "user" }, parts: [] })
  for (const title of ["Show model names in the list", "Show them in the header", "Show them again"])
    await endedTask(space.setup.store, goalLink(await goalFocus(space.setup.store), { serves: "C1" }), title, "rejected")
  const start = () => hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Show model names everywhere", prompt: "Fix it", serves: "C1" }, context)
  await assert.rejects(start(), /^Error: Not started: the last 3 tasks moved no criterion \("Show model names in the list" rejected, "Show them in the header" rejected, "Show them again" rejected\), so new tasks are paused for the user's direction\. Report to the user now/)
  assert.deepEqual(await space.setup.store.tasks({ activeOnly: true }), [], "nothing was admitted")
  // C1 is the user's contract: rewording it awaits their accept in /goal, but their answer is already
  // the direction, so the team resumes at once.
  const redirected = await applyCriterionChange(space.setup.directory, { action: "revise", payload: { criterion: "C1", text: "Model names show in the list and the header" }, reason: "The user's direction", by: "nurel", asked: true })
  assert.equal(redirected.status, "pending")
  const started = JSON.parse(await start())
  assert.equal(started.state, "queued")
})

test("main's criterion change is marked the user's direction only in a turn the user's own message began", async (t) => {
  const { goalTools } = await import("../src/goal-tools.js")
  const { loadGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  // The reply this call is in answers the message before it: the user's words, a wake, a synthetic note, or nothing readable.
  const plan = (asking, text) => {
    const messages = [{ info: { id: "msg_ask", role: "user", sessionID: "ses_main" }, parts: [asking] }, { info: { id: "msg_reply", role: "assistant", parentID: "msg_ask", sessionID: "ses_main" }, parts: [] }]
    return goalTools({ client: asking && { session: { messages: async () => ({ data: messages }), message: async ({ path }) => ({ data: messages.find((message) => message.info.id === path.messageID) }) } }, directory: workspace },
    { workspace, coordinator: "nurel" }).tools.workflow_goal_plan.execute({ action: "add", text, reason: "Plan" }, { sessionID: "ses_main", messageID: "msg_reply", agent: "nurel", callID: `call_${text.replaceAll(" ", "_")}` })
  }
  await plan({ type: "text", text: "Also list the flags in the README please" }, "README lists the flags")
  await plan({ type: "text", text: "[Team] Urgent mail from coder. Read it with workflow_inbox and act on it." }, "Changelog names the release")
  await plan({ type: "text", text: "Review findings for task-a", synthetic: true }, "Status line has a legend")
  await plan(undefined, "Help shows every command")
  assert.deepEqual((await loadGoal(workspace)).proposals.filter((item) => item.action === "add" && item.reason === "Plan").map((item) => [item.payload.text, item.asked ?? false]),
    [["README lists the flags", true], ["Changelog names the release", false], ["Status line has a legend", false], ["Help shows every command", false]])
})

test("the user's direction is recognized after its reply grows beyond one recent message page", async (t) => {
  const { goalTools } = await import("../src/goal-tools.js")
  const { loadGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  for (const [label, part, expected] of [["user", { type: "text", text: "Also list the flags in the README please" }, true],
    ["wake", { type: "text", text: "[Team] Urgent mail from coder." }, false],
    ["synthetic", { type: "text", text: "Review findings", synthetic: true }, false]]) {
    const messages = [{ info: { id: "msg_ask", role: "user", sessionID: "ses_main" }, parts: [part] },
      ...Array.from({ length: 51 }, (_, index) => ({ info: { id: `msg_reply_${index}`, role: "assistant", parentID: "msg_ask", sessionID: "ses_main" }, parts: [] }))]
    const client = { session: {
      messages: async ({ query }) => ({ data: messages.slice(-query.limit) }),
      message: async ({ path }) => ({ data: messages.find((message) => message.info.id === path.messageID) }),
    } }
    await goalTools({ client, directory: workspace }, { workspace, coordinator: "nurel" }).tools.workflow_goal_plan.execute(
      { action: "add", text: `Plan for ${label}`, reason: `Long turn ${label}` },
      { sessionID: "ses_main", messageID: "msg_reply_50", agent: "nurel", callID: `call_${label}` })
    const change = (await loadGoal(workspace)).proposals.find((item) => item.reason === `Long turn ${label}`)
    assert.equal(change.asked ?? false, expected, `${label}: paging must not lose the actual turn's parent or invent a user direction`)
  }
})

test("a goal recorded before progress was kept moved when its results' outcomes last rose, so an upgrade never pauses a converging goal", async (t) => {
  const { goalMovedAt, loadGoal, updateGoal } = await import("../src/goal.js")
  const live = await evidenceFocus(t)
  const workspace = live.store.workspace
  await live.fail("C1")
  const rose = await live.pass("C1", "npm run regress:C1")
  await live.fail("C1", "npm run regress:C1")
  await live.pass("C1", "npm run regress:C1")
  // As an older NurelCode wrote it: results only.
  await updateGoal(workspace, (ledger) => { for (const criterion of ledger.criteria) delete criterion.progress })
  assert.equal(goalMovedAt(await loadGoal(workspace)), Date.parse(rose.at), "met first there; met again after a regression is no rise")
  await live.pass("C1", "npm run regress:C1")
  assert.deepEqual((await loadGoal(workspace)).criteria[0].progress, { reach: 2, at: rose.at }, "the first result since keeps that rise, and is no rise itself")
  assert.equal(goalMovedAt(await loadGoal(workspace)), Date.parse(rose.at))
})


test("direction labels keep an explicit keeper pause ahead of the task breaker, and advisory attention behind it", () => {
  const idle = [{ id: "task-one" }, { id: "task-two" }, { id: "task-three" }]
  const attention = "Goal G1: no verified main owner. Open main to continue."
  const pause = "Paused for direction: choose the remaining platform."
  assert.equal(directionLabel({ ...focus(), progress: { idle, limit: 3 }, keeper: { paused: true, attention: true, note: pause } }), pause)
  assert.equal(directionLabel({ ...focus(), progress: { idle, limit: 3 }, keeper: { paused: false, attention: true, note: attention } }), "Paused for direction: no progress in 3 tasks")
  assert.equal(directionLabel({ ...focus(), progress: { idle: idle.slice(0, 2), limit: 3 }, keeper: { paused: false, attention: true, note: attention } }), attention)
})

test("at a met goal, untracked-file commit and task-start refusals both point to workflow_goal_plan, and adding the criterion starts a task while keeping met criteria closed", { timeout: 60000 }, async (t) => {
  const { buildConfig } = await import("../src/config.js")
  const { default: teamPlugin } = await import("../src/team-plugin.js")
  const { goalFocus } = await import("../src/goal-focus.js")
  const { applyCriterionChange, goalMet, recordEvidence } = await import("../src/goal.js")
  const { mkdir, writeFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const space = await goalWorkspace(t)
  await writeFile(path.join(space.setup.directory, "README.md"), "done\n")
  await recordEvidence(space.setup.directory, { criterion: "C1", kind: "test", outcome: "pass", summary: "all checks pass", command: "npm test", files: ["README.md"], source: "attested", by: "nurel" })
  const metFocus = await goalFocus(space.setup.store)
  assert.equal(goalMet(metFocus.criteria), true)

  const options = buildConfig(space.registry, space.filename, space.setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamPlugin({ directory: space.setup.directory, client: space.client }, options)
  const context = { sessionID: "ses_main", agent: "nurel" }
  space.cleanups.push(async () => {
    for (const task of await space.setup.store.tasks({ activeOnly: true })) await hooks.tool.workflow_task_cancel.execute({ task_id: task.id }, context).catch(() => undefined)
    await hooks.dispose()
  })
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main" }, { message: { id: "msg_main", role: "user" }, parts: [] })

  // Both tool refusals name the single workflow_goal_plan exit with a copyable example (defaulting to main).
  await mkdir(path.join(space.setup.directory, "reports"), { recursive: true })
  await writeFile(path.join(space.setup.directory, "reports/release-receipt.md"), "# Receipt\n")
  await assert.rejects(
    hooks.tool.workflow_commit_main.execute({ files: ["reports/release-receipt.md"], message: "docs: add receipt" }, context),
    /do not retry workflow_commit_main for it; if the goal is met and the user asked for this file, first add it as a criterion with workflow_goal_plan \(for example: \{"action":"add","text":"Commit the requested file reports\/release-receipt\.md","reason":"The user requested reports\/release-receipt\.md\."\}/,
  )
  await assert.rejects(
    hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Write release receipt", prompt: "Commit reports/release-receipt.md", serves: "side", side_reason: "Deliver the user-requested release receipt", paths: ["reports/release-receipt.md"] }, context),
    /workflow_goal_plan \(for example: \{"action":"add","text":"<what the user asked for>","reason":"<their request, in their words>"\}/,
  )

  // Adding the criterion applies at once, defaults to main, reopens the goal, keeps C1 met/closed, and workflow_task_start starts the task.
  const added = await applyCriterionChange(space.setup.directory, {
    action: "add",
    payload: { text: "Commit the requested receipt at reports/release-receipt.md" },
    reason: "The user requested this repository receipt.",
    by: "nurel",
  })
  const reopened = await goalFocus(space.setup.store)
  assert.equal(goalMet(reopened.criteria), false)
  const started = JSON.parse(await hooks.tool.workflow_task_start.execute({
    agent: "glm-coder", title: "Write release receipt", prompt: "Commit reports/release-receipt.md",
    serves: added.payload.criterion, paths: ["reports/release-receipt.md"],
  }, context))
  assert.equal((await space.setup.store.task(started.id)).snapshot.goal.serves, added.payload.criterion)
  await assert.rejects(
    hooks.tool.workflow_task_start.execute({ agent: "glm-coder-b", title: "Touch met criterion", prompt: "Rework C1", serves: "C1" }, context),
    /^Error: Not started: C1 is met/,
    "already-met criteria remain closed",
  )
})

test("coordinator prioritizes failures, checks merged work and leaves active work alone", () => {
  const live = focus([{ id: "task-a", state: "merged" }], [["task-a", "C1", "main"]], { C2: "failing" })
  assert.match(focusLine(live), /Reproduce the failure for C2/)
  live.tasks.push({ id: "task-b", state: "running" })
  live.links.set("task-b", { serves: "C2" })
  live.open = [{ parent: "task-a", gaps: [{ id: "I1" }] }]
  assert.match(focusLine(live), /Verify C1.*reuse the existing follow-up/)
  assert.doesNotMatch(focusLine(live), /Prioritize ready work|Reproduce the failure for C2/)
})
