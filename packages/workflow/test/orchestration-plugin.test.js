import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import orchestrationPlugin from "../src/orchestration-plugin.js"
import { proposeGoalChange, decideProposal, recordEvidence } from "../src/goal.js"
import { teamStore } from "../src/team-store.js"
import { fileObjection, resolveObjection } from "../src/objections.js"
import { openConsultation, updateConsultation } from "../src/council-store.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-orchestration-")))
  removeLast(t, directory)
  return directory
}
const context = (agent = "nurel") => ({ sessionID: "ses_main", agent, messageID: "msg_1", abort: new AbortController().signal, metadata() {} })
const userTurn = async (plugin, agent = "nurel", sessionID = "ses_main") => {
  const output = { message: { id: "msg_user", role: "user" }, parts: [{ id: "prt_1", type: "text", text: "continue" }] }
  await plugin["chat.message"]({ sessionID, agent, messageID: "msg_user" }, output)
  return output.parts.filter((part) => part.synthetic).map((part) => part.text).join("\n")
}
// A consultation record in the given phase, as the council engine leaves it.
const consultation = async (team, { phase, owner = "ses_main", kind = "council", origin = "main", members = 3, agreement, read, question = "Is the game done?" }) => {
  // Consultations are listed newest first; distinct creation times keep the order fixed.
  await setTimeout(2)
  const opened = await openConsultation(team, { kind, owner, question, origin, members: Array.from({ length: members }, (_, index) => ({ name: `member-${index}` })), settings: {} })
  return updateConsultation(team, opened.id, (record) => ({ ...record, phase, ...agreement ? { result: { agreement, objections: [] } } : {}, ...read ? { read } : {} }))
}

test("main writes, signs off, revises and completes its plan through tools, and each of its turns carries the digest", async (t) => {
  const directory = await workspace(t)
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship the game", criteria: ["It loads in a browser", "Arrow keys move the player"] }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel", chatAgents: ["thinker"] })
  const tools = plugin.tool
  assert.equal(await userTurn(plugin), "", "no plan and no objections add nothing to main's turn")
  await assert.rejects(stat(path.join(directory, ".nurel/team")), { code: "ENOENT" }, "reading the digest creates no team state")
  const set = JSON.parse(await tools.workflow_plan_set.execute({ sign_off: true, milestones: [{ title: "Loads", criteria: ["C1"] }, { title: "Moves", criteria: ["C2"] }] }, context()))
  assert.equal(set.version, 1)
  assert.equal(set.state.status, "signed")
  const revised = JSON.parse(await tools.workflow_plan_revise.execute({ expected_version: 1, reason: "Loading works; movement is next", trigger: "main",
    milestones: [{ id: "M1", title: "Loads", status: "done" }, { id: "M2", title: "Moves", status: "active" }] }, context("thinker")))
  assert.equal(revised.version, 2)
  assert.equal(revised.change, "M1 done; M2 active")
  assert.deepEqual([set.milestones, set.changed.map((item) => item.id), revised.milestones, revised.changed.map((item) => [item.id, item.status])], [2, ["M1", "M2"], 2, [["M1", "done"], ["M2", "active"]]])
  const status = JSON.parse(await tools.workflow_plan_status.execute({}, context()))
  assert.equal(status.plan.number, 2)
  assert.deepEqual(status.revisions.map((item) => item.version), [1, 2])
  assert.match(await userTurn(plugin), /^\[Plan v2 signed: 1 active, 1 done; next M2 "Moves"/)
  await assert.rejects(tools.workflow_plan_complete.execute({ expected_version: 2, summary: "Both work" }, context()), /Milestones not done: M2 active/)
  await tools.workflow_plan_revise.execute({ expected_version: 2, reason: "Movement merged and tested", milestones: [{ id: "M1", title: "Loads" }, { id: "M2", title: "Moves", status: "done" }] }, context())
  const close = () => tools.workflow_plan_complete.execute({ expected_version: 3, summary: "Both work" }, context())
  await assert.rejects(close(), /C1 open, C2 open/)
  await writeFile(path.join(directory, "game.js"), "initial")
  const review = (criterion) => recordEvidence(directory, { criterion, kind: "review", outcome: "pass", summary: "Verified in browser", files: ["game.js"], source: "attested", by: "nurel" })
  await review("C1")
  await writeFile(path.join(directory, "game.js"), "changed")
  await review("C2")
  await assert.rejects(close(), /C1 stale/)
  await review("C1")
  const done = JSON.parse(await tools.workflow_plan_complete.execute({ expected_version: 3, summary: "The game loads and the player moves" }, context()))
  assert.equal(done.state.status, "complete")
  assert.deepEqual(JSON.parse(await tools.workflow_plan_status.execute({}, context())).state, { status: "complete", stale: [], otherGoal: false, current: true })
  const revise = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C1", text: "It loads in a browser and on a phone" }, reason: "User request", by: "nurel" })
  await decideProposal(directory, revise.id, { accept: true, by: "user" })
  assert.deepEqual(JSON.parse(await tools.workflow_plan_status.execute({}, context())).state, { status: "complete", stale: ["C1 was revised"], otherGoal: false, current: false },
    "the same goal's criterion revised after completion: the plan stays complete but no longer current")
  assert.match(await userTurn(plugin), /\nThe goal's criteria changed after completion \(C1 was revised\): revise the plan to cover them; that reopens it\.$/)
  await assert.rejects(tools.workflow_plan_set.execute({ sign_off: false, milestones: [{ title: "x" }] }, context("code-review")), /Only the nurel coordinator or a chat agent can change the plan/)
})

test("main resolves objections with a reason, and open ones lead its turn digest", async (t) => {
  const directory = await workspace(t)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const objection = await fileObjection(await teamStore(directory), { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  assert.match(await userTurn(plugin), new RegExp(`Open objections \\(1\\): ${objection.id} high from skeptic: The game never loads`))
  assert.equal(await userTurn(plugin, "code-review"), "", "only main's turns carry the digest")
  const resolved = JSON.parse(await plugin.tool.workflow_objection_resolve.execute({ id: objection.id, action: "fixed", reason: "The import path is fixed and app_view draws the board" }, context()))
  assert.equal(resolved.status, "fixed")
  assert.equal(await userTurn(plugin), "")
})

test("plan status shows main the objections still listed, with their evidence and replies", async (t) => {
  const directory = await workspace(t)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const team = await teamStore(directory)
  const loads = await fileObjection(team, { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high", evidence: ["app_view 47213: blank canvas"] })
  const walls = await fileObjection(team, { consultation: "council-1", member: "glimmer", text: "Collision tests only cover one wall" })
  const fixed = await fileObjection(team, { consultation: "council-1", member: "glimmer", text: "Score never resets" })
  const by = { sessionID: "ses_main", agent: "nurel" }
  await resolveObjection(team, walls.id, { action: "overruled", reason: "Walls share one collision function", by })
  await resolveObjection(team, fixed.id, { action: "fixed", reason: "Reset is called on restart now", by })
  const status = JSON.parse(await plugin.tool.workflow_plan_status.execute({}, context()))
  assert.equal(status.plan, null)
  assert.deepEqual(status.objections.map((item) => Object.keys(item).sort()), [0, 1].map(() => ["evidence", "id", "member", "response", "severity", "status", "text"]))
  assert.deepEqual(status.objections.map((item) => [item.id, item.status]), [[loads.id, "open"], [walls.id, "overruled"]], "fixed ones are no longer listed")
  assert.deepEqual(status.objections[0].evidence, ["app_view 47213: blank canvas"])
  assert.equal(status.objections[0].response, null)
  assert.equal(status.objections[1].response.reason, "Walls share one collision function")
})

test("reading the plan or the digest creates no team state", async (t) => {
  const empty = await workspace(t)
  const fresh = await orchestrationPlugin({ directory: empty, client: {} }, { workspace: empty, coordinator: "nurel" })
  assert.deepEqual(JSON.parse(await fresh.tool.workflow_plan_status.execute({}, context())), { plan: null, state: { status: "none", stale: [], otherGoal: false, current: false }, objections: [] })
  await assert.rejects(stat(path.join(empty, ".nurel/team")), { code: "ENOENT" }, "plan status on a fresh workspace creates no team state")
  const directory = await workspace(t)
  await teamStore(directory)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  assert.equal(await userTurn(plugin), "")
  assert.equal(JSON.parse(await plugin.tool.workflow_plan_status.execute({}, context())).plan, null)
  for (const folder of ["plan", "objections"]) await assert.rejects(stat(path.join(directory, ".nurel/team", folder)), { code: "ENOENT" }, `no ${folder} folder`)
})

test("an unreadable goal ledger or a damaged record drops only its own digest section, naming a fixed category and never the stored bytes", async (t) => {
  const directory = await workspace(t)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  await plugin.tool.workflow_plan_set.execute({ sign_off: true, milestones: [{ title: "Loads" }] }, context())
  const objection = await fileObjection(await teamStore(directory), { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  const objections = `Open objections (1): ${objection.id} high from skeptic: The game never loads in a browser. Fix or overrule each with workflow_objection_resolve.`
  await writeFile(path.join(directory, ".nurel/goal.json"), "{not json SECRET-MARKER-123")
  // While the damaged ledger cannot be set aside (its folder is taken), the plan is unavailable;
  // once it can, the ledger is set aside by itself and the plan shows again.
  await writeFile(path.join(directory, ".nurel/damaged"), "")
  assert.equal(await userTurn(plugin), `[Plan unavailable: goal ledger unreadable]\n${objections}`)
  await rm(path.join(directory, ".nurel/damaged"))
  const plan = '[Plan v1 signed: 1 planned; next M1 "Loads" — workflow_plan_status for details]'
  const recovered = await userTurn(plugin)
  assert.doesNotMatch(recovered, /SECRET-MARKER-123/)
  assert.equal(recovered, `${plan}\n${objections}`)
  const damaged = path.join(directory, ".nurel/team/objections/obj-deadbeef.json")
  for (const damage of ['{"text": "SECRET-MARKER-123"', JSON.stringify({ version: 1, id: "obj-deadbeef", seq: 2, status: "open", severity: "high", member: "skeptic", text: ["SECRET-MARKER-123"] })]) {
    await writeFile(damaged, damage)
    const digest = await userTurn(plugin)
    assert.doesNotMatch(digest, /SECRET-MARKER-123/, damage)
    assert.equal(digest, `${plan}\n[Objections unavailable: damaged objection record]`, damage)
  }
  await rm(damaged)
  for (const damage of ["{not json SECRET-MARKER-123", JSON.stringify({ version: 1, number: 1, kind: "signoff", milestones: [{ id: "M1", title: ["SECRET-MARKER-123"], status: "planned" }] })]) {
    await writeFile(path.join(directory, ".nurel/team/plan/v000001.json"), damage)
    assert.equal(await userTurn(plugin), `[Plan unavailable: damaged plan record]\n${objections}`, damage)
  }
})

test("a team store that cannot be read gives one unavailable line instead of an empty digest; a workspace without team state gives nothing", async (t) => {
  const empty = await workspace(t)
  assert.equal(await userTurn(await orchestrationPlugin({ directory: empty, client: {} }, { workspace: empty, coordinator: "nurel" })), "")
  const directory = await workspace(t)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  await plugin.tool.workflow_plan_set.execute({ sign_off: true, milestones: [{ title: "Loads" }] }, context())
  const manifest = path.join(directory, ".nurel/team/manifest.json")
  const intact = await readFile(manifest, "utf8")
  for (const damage of ["{not json SECRET-MARKER-123", JSON.stringify({ version: 2, workspace: "SECRET-MARKER-123" })]) {
    await writeFile(manifest, damage)
    assert.equal(await userTurn(plugin), "[Plan and objections unavailable: the team records could not be read]", damage)
    await assert.rejects(plugin.tool.workflow_plan_status.execute({}, context()), /team record manifest\.json|Invalid team manifest/, "plan status does not report a damaged store as empty")
  }
  await writeFile(manifest, intact)
  assert.match(await userTurn(plugin), /^\[Plan v1 signed/)
})

test("unreadable team folders show as unavailable, not as nothing there", { skip: process.getuid?.() === 0 }, async (t) => {
  const directory = await workspace(t)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  await plugin.tool.workflow_plan_set.execute({ sign_off: true, milestones: [{ title: "Loads" }] }, context())
  const objection = await fileObjection(await teamStore(directory), { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  const blocked = async (folder) => {
    await chmod(folder, 0o000)
    const digest = await userTurn(plugin)
    await chmod(folder, 0o700)
    return digest
  }
  assert.equal(await blocked(path.join(directory, ".nurel/team")), "[Plan and objections unavailable: the team records could not be read]")
  assert.equal(await blocked(path.join(directory, ".nurel/team/plan")),
    `[Plan unavailable: plan records unreadable]\nOpen objections (1): ${objection.id} high from skeptic: The game never loads in a browser. Fix or overrule each with workflow_objection_resolve.`)
  assert.equal(await blocked(path.join(directory, ".nurel/team/objections")),
    '[Plan v1 signed: 1 planned; next M1 "Loads" — workflow_plan_status for details]\n[Objections unavailable: objection records unreadable]')
})

test("the digest stays within 1200 characters with a long plan and many long objections", async (t) => {
  const directory = await workspace(t)
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship the game", criteria: ["It loads in a browser", "Arrow keys move the player"] }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const title = (index) => `Milestone ${index} with a deliberately long title that runs past the digest's clip`
  await plugin.tool.workflow_plan_set.execute({ sign_off: true, milestones: [{ title: title(1), criteria: ["C1"] }, { title: title(2), criteria: ["C2"] }] }, context())
  await plugin.tool.workflow_plan_revise.execute({ expected_version: 1, trigger: "council", reason: "R".repeat(1000),
    milestones: [{ id: "M1", status: "active" }, { id: "M2" }, ...[3, 4, 5, 6].map((index) => ({ title: title(index) }))] }, context())
  // The goal's two criteria and ten more: the most a goal holds.
  for (const index of Array.from({ length: 10 }, (_, index) => index)) {
    const added = await proposeGoalChange(directory, { action: "add", payload: { text: `Criterion number ${index}` }, reason: "User request", by: "nurel" })
    await decideProposal(directory, added.id, { accept: true, by: "user" })
  }
  const team = await teamStore(directory)
  for (const index of Array.from({ length: 12 }, (_, index) => index))
    await fileObjection(team, { consultation: "council-1", member: `member-${index}-${"x".repeat(20)}`, text: `Objection ${index} ${"y".repeat(1980)}`, severity: "high" })
  for (const _ of Array.from({ length: 5 })) await consultation(team, { phase: "discussion", question: "Q".repeat(4000) })
  const digest = await userTurn(plugin)
  assert.ok(digest.length <= 1200, `digest is ${digest.length} characters`)
  assert.match(digest, /^\[Plan v2 stale/)
  assert.match(digest, /\(truncated; workflow_plan_status lists the plan and every objection\)$/)
})

test("a plan write returns only the milestones it added or changed and the ids it removed, never the whole plan again", async (t) => {
  const directory = await workspace(t)
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship the game", criteria: ["It loads in a browser", "Arrow keys move the player"] }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const title = (index) => `Milestone ${index}: build, verify and screenshot one part of the game, then record its evidence`
  const plan = Array.from({ length: 20 }, (_, index) => ({ title: title(index + 1), criteria: [index % 2 ? "C2" : "C1"], tasks: [{ title: `Task ${index + 1}`, agent: "coder-a" }] }))
  const set = await plugin.tool.workflow_plan_set.execute({ sign_off: true, milestones: plan }, context())
  assert.equal(JSON.parse(set).changed.length, 20, "a first plan is all new")
  const raw = await plugin.tool.workflow_plan_revise.execute({ expected_version: 1, reason: "The loader merged; one milestone is no longer needed",
    milestones: [{ id: "M1", status: "done" }, { title: "Ship it" }], remove: ["M20"] }, context())
  const revised = JSON.parse(raw)
  assert.deepEqual([revised.milestones, revised.changed.map((item) => [item.id, item.status]), revised.removed], [20, [["M1", "done"], ["M21", "planned"]], ["M20"]])
  assert.ok(raw.length < set.length / 5, `the revision returns ${raw.length} characters against the plan's ${set.length}`)
  const done = JSON.parse(await plugin.tool.workflow_plan_revise.execute({ expected_version: 2, reason: "Everything else is merged and verified",
    milestones: [...Array.from({ length: 19 }, (_, index) => ({ id: `M${index + 1}`, status: "done" })), { id: "M21", status: "done" }] }, context()))
  for (const criterion of ["C1", "C2"]) await recordEvidence(directory, { criterion, kind: "test", outcome: "pass", command: "npm test", summary: "Passed", source: "observed", by: "nurel" })
  const complete = JSON.parse(await plugin.tool.workflow_plan_complete.execute({ expected_version: 3, summary: "The game loads and the player moves" }, context()))
  assert.deepEqual([done.changed.length, complete.state.status, complete.changed], [19, "complete", []])
})

test("a first draft rejects placeholder assignments and reports all unnamed task groups without damaging revisions", async (t) => {
  const directory = await workspace(t)
  const { tool } = await orchestrationPlugin({ directory, client: {} }, { workspace: directory })
  const set = tool.workflow_plan_set
  const revise = tool.workflow_plan_revise
  const tasks = [{ title: "Build the terrain" }, { title: "Drive the simulation" }]
  const milestones = [{ id: "M1", tasks }, { id: "M2", tasks: [{ title: "Draw the HUD" }] },
    { id: "M3", tasks: [{ title: "Run the route" }, { title: "Check scoring" }] }]
  for (const key of ["task_id", "taskID"]) {
    const assigned = [{ title: "Playable city", tasks: [tasks[0], { ...tasks[1], [key]: "tbd-engine" }] }]
    for (const action of [set, revise]) assert.throws(() => action.args.milestones.parse(assigned), /Omit IDs.*Keep every milestone and task title/)
    await assert.rejects(set.execute({ sign_off: true, milestones: assigned }, context()), /M1 task 2.*Keep all milestone and task titles.*Omit task_id and taskID/)
  }
  await assert.rejects(set.execute({ sign_off: true, milestones }, context()), /milestone title.*M1, M3.*Keep every task title/)
  assert.equal(JSON.parse(await tool.workflow_plan_status.execute({}, context())).plan, null)
  const names = [{ ...milestones[0], title: "Playable city" }, milestones[1], { ...milestones[2], title: "Qualify the build" }]
  const saved = JSON.parse(await set.execute({ sign_off: true, milestones: set.args.milestones.parse(names) }, context()))
  assert.equal(saved.version, 1)
  assert.deepEqual(saved.changed.map((item) => item.title), ["Playable city", "Draw the HUD", "Qualify the build"])
  const taskID = "task-" + "a".repeat(32)
  const change = (task) => revise.execute({ expected_version: 1, reason: "Engine work started",
    milestones: revise.args.milestones.parse([{ id: "M1", tasks: [tasks[0], task] }]) }, context())
  await assert.rejects(change({ ...tasks[1], taskID, task_id: "task-" + "b".repeat(32) }), /Conflicting taskID and task_id/)
  const updated = JSON.parse(await change({ ...tasks[1], taskID }))
  assert.equal(updated.changed[0].title, "Playable city")
  assert.equal(updated.changed[0].tasks[1].taskID, taskID)
})

test("milestone tasks keep a live task id given as task_id or taskID", async (t) => {
  const directory = await workspace(t)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const taskID = `task-${"a".repeat(32)}`
  const parsed = plugin.tool.workflow_plan_set.args.milestones.parse([{ title: "Loads", tasks: [{ title: "Fix import", taskID }, { title: "Draw board", task_id: taskID }] }])
  const set = JSON.parse(await plugin.tool.workflow_plan_set.execute({ sign_off: false, milestones: parsed }, context()))
  assert.deepEqual(set.changed[0].tasks.map((task) => task.taskID), [taskID, taskID])
  await assert.rejects(plugin.tool.workflow_plan_set.execute({ expected_version: 0, sign_off: false, milestones: [{ title: "Other" }] }, context()), /now v1, not v0/)
})

test("main's digest lists its active consultations and the reported ones it has not read, at most three lines; council sessions get no digest", async (t) => {
  const directory = await workspace(t)
  const team = await teamStore(directory)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const discussing = await consultation(team, { phase: "discussion" })
  const reported = await consultation(team, { phase: "reported", agreement: { support: 2, object: 1 } })
  await consultation(team, { phase: "reported", agreement: { support: 3 }, read: true })
  await consultation(team, { phase: "cancelled" })
  await consultation(team, { phase: "discussion", owner: "ses_other" })
  await consultation(team, { phase: "reported", kind: "btw", origin: "btw", members: 1, agreement: {} })
  assert.equal(await userTurn(plugin), [`Council ${reported.id} reported: 2 support, 1 object — workflow_council_result ${reported.id}`,
    `Council ${discussing.id} discussing, 3 members`].join("\n"), "read, cancelled, foreign and side-question consultations are left out")
  const check = await consultation(team, { phase: "failed", origin: "completion" })
  const opening = await consultation(team, { phase: "opening", members: 1 })
  assert.equal(await userTurn(plugin), [`Completion check ${check.id} could not run — workflow_council_result ${check.id}`,
    `Council ${reported.id} reported: 2 support, 1 object — workflow_council_result ${reported.id}`,
    `Council ${opening.id} starting, 1 member (+1 more)`].join("\n"))
  const member = { version: 1, role: "council", member: "skeptic", consultation: discussing.id, start: "fork", agent: "nurel", owner: "ses_main", rank: 1,
    model: { lane: "lan", reference: "lan/glm" }, bounds: { modelRequests: 4, timeoutMs: 60000 } }
  await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot: member })
  await fileObjection(team, { consultation: discussing.id, member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  assert.equal(await userTurn(plugin, "nurel", "ses_fork"), "", "a fork runs as main's agent and still gets no digest")
  assert.match(await userTurn(plugin), /^Open objections \(1\)/)
})

test("an unreadable or damaged consultation record leaves a fixed council line and never its stored bytes", async (t) => {
  const directory = await workspace(t)
  const team = await teamStore(directory)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const objection = await fileObjection(team, { consultation: "council-1", member: "skeptic", text: "The game never loads in a browser", severity: "high" })
  const objections = `Open objections (1): ${objection.id} high from skeptic: The game never loads in a browser. Fix or overrule each with workflow_objection_resolve.`
  const record = await consultation(team, { phase: "discussion" })
  const file = path.join(directory, ".nurel/team/council", record.id, "consultation.json")
  for (const damage of ["{not json SECRET-MARKER-123", JSON.stringify({ ...record, phase: "SECRET-MARKER-123" }), JSON.stringify({ ...record, members: "SECRET-MARKER-123" }),
    JSON.stringify({ ...record, phase: "reported", result: { agreement: { support: "SECRET-MARKER-123" } } })]) {
    await writeFile(file, damage)
    assert.equal(await userTurn(plugin), `${objections}\n[Council unavailable: damaged council record]`, damage)
  }
  await writeFile(file, JSON.stringify(record))
  assert.equal(await userTurn(plugin), `${objections}\nCouncil ${record.id} discussing, 3 members`)
})

test("unreadable council folders show as unavailable", { skip: process.getuid?.() === 0 }, async (t) => {
  const directory = await workspace(t)
  const team = await teamStore(directory)
  const plugin = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  await consultation(team, { phase: "discussion" })
  const folder = path.join(directory, ".nurel/team/council")
  await chmod(folder, 0o000)
  const digest = await userTurn(plugin)
  await chmod(folder, 0o700)
  assert.equal(digest, "[Council unavailable: council records unreadable]")
})
