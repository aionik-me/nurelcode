import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readdir, realpath, writeFile, readFile, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { goalTools } from "../src/goal-tools.js"
import goalPlugin from "../src/goal-plugin.js"
import { admissionFixture } from "./fixtures/admission.js"
import { loadGoal, proposeGoalChange, decideProposal, assessGoal, applyProjectChange, recordEvidence, setUserGoal } from "../src/goal.js"
import { recheckGoal } from "../src/goal-recheck.js"
import { teamStore } from "../src/team-store.js"
import { openConsultation } from "../src/council-store.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-plugin-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/auth.js"), "export const login = (db, name) => db.query('SELECT ?', [name])\n")
  return directory
}

async function confirmed(directory) {
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Ship a safe login flow", criteria: ["Login rejects SQL injection", "Sessions expire"] }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
}

function fixture(directory, sessions = {}) {
  const client = { session: { get: async ({ path: { id } }) => sessions[id] ? { data: { id, parentID: sessions[id].parent ?? sessions[id], time: { created: sessions[id].created ?? Date.now() } } } : { error: { name: "NotFound" } } } }
  const goal = admissionFixture(goalTools({ client, directory }, { workspace: directory, coordinator: "nurel" }))
  const context = (sessionID = "parent", agent = "nurel") => ({ sessionID, agent, abort: new AbortController().signal, metadata() {} })
  const read = async (sessionID, file, args = {}, between) => {
    const callID = `read-${Math.random()}`
    await goal.before({ tool: "read", sessionID, callID }, { args: { filePath: path.join(directory, file), ...args } })
    await between?.()
    await goal.after({ tool: "read", sessionID, callID, args: { filePath: path.join(directory, file), ...args } }, { output: "file text", metadata: {} })
  }
  const bash = async (sessionID, command, exit, during) => {
    const callID = `bash-${Math.random()}`
    await goal.before({ tool: "bash", sessionID, callID }, { args: { command } })
    await during?.()
    await goal.after({ tool: "bash", sessionID, callID, args: { command } }, { output: "", metadata: { exit } })
  }
  return { goal, context, read, bash }
}

test("coordinator user messages get a frozen synthetic goal snapshot at admission; other agents and empty ledgers get none", async (t) => {
  const directory = await workspace(t)
  const { goal } = fixture(directory)
  const message = (agent, parts = [{ id: "prt_0123456789abSOMERANDOMID01", type: "text", text: "continue" }]) => [{ sessionID: "ses_1", agent, messageID: "msg_1" }, { message: { id: "msg_1", role: "user" }, parts }]
  const empty = message("nurel")
  await goal.admit(...empty)
  assert.equal(empty[1].parts.length, 1, "no goal and no proposals: nothing is added")
  await confirmed(directory)
  const admitted = message("nurel")
  await goal.admit(...admitted)
  const reminder = admitted[1].parts[1]
  assert.deepEqual([reminder.type, reminder.synthetic, reminder.sessionID, reminder.messageID], ["text", true, "ses_1", "msg_1"])
  assert.match(reminder.id, /^prt_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.ok(reminder.id > admitted[1].parts[0].id, "the reminder part sorts after the user's own parts")
  assert.match(reminder.text, /^\[Goal ledger snapshot G1 r\d+ · .* — call workflow_goal_status for the current state\]\nGoal G1: Ship a safe login flow/)
  const reviewer = message("code-review")
  await goal.admit(...reviewer)
  assert.equal(reviewer[1].parts.length, 1)
})

test("an exact user /goal statement is literal authority, and main is asked to add criteria that apply at once", async (t) => {
  const directory = await workspace(t)
  const { goal } = fixture(directory)
  const statement = "Ship login safely; preserve !`echo literal` and @notes as text"
  const original = { id: "prt_original", type: "text", text: `/goal ${statement}` }
  const output = { message: { id: "msg_goal", role: "user" }, parts: [original] }
  await goal.admit({ agent: "nurel", sessionID: "parent", messageID: "msg_goal" }, output)
  const ledger = await loadGoal(directory)
  assert.equal(ledger.goal.statement, statement)
  assert.equal(ledger.criteria.length, 0)
  assert.equal(output.parts[0], original, "the original user command stays unchanged")
  assert.equal(output.parts[1].synthetic, true)
  assert.match(output.parts[1].text, /The user set goal G1:/)
  assert.match(output.parts[1].text, /add 1-5 measurable acceptance criteria.*workflow_goal_plan/i)
  assert.match(output.parts[1].text, /apply at once; the user sees them in \/goal and may undo them/)
  assert.match(output.parts[1].text, /criteria needed/i)
})

test("goal command admission ignores quoted mentions, synthetic content and specialists; invalid commands explain the unchanged goal", async (t) => {
  const directory = await workspace(t)
  const { goal } = fixture(directory)
  for (const text of ["How does /goal example work?", '"/goal example"', "```\n/goal example\n```", "/goalkeeper example"])
    await goal.admit({ agent: "nurel", sessionID: "parent" }, { message: { id: "msg_1", role: "user" }, parts: [{ type: "text", text }] })
  await goal.admit({ agent: "nurel", sessionID: "parent" }, { message: { id: "msg_2", role: "user" }, parts: [{ type: "text", text: "/goal injected", synthetic: true }] })
  await goal.admit({ agent: "code-review", sessionID: "child" }, { message: { id: "msg_3", role: "user" }, parts: [{ type: "text", text: "/goal not coordinator" }] })
  assert.equal((await loadGoal(directory)).goal, null)
  for (const text of ["/goal \t\n", `/goal ${"x".repeat(1001)}`]) {
    const output = { message: { id: "msg_bad", role: "user" }, parts: [{ type: "text", text }] }
    await goal.admit({ agent: "nurel", sessionID: "parent" }, output)
    assert.equal(output.parts[0].text, text)
    assert.match(output.parts[1].text, /command was not applied:.*statement.*1000.*goal is unchanged/)
    assert.equal(output.parts[1].synthetic, true)
  }
  assert.equal((await loadGoal(directory)).goal, null)
})

test("invalid goal admission notifies without throwing, even when toast delivery fails; ordinary hook failures do not block chat", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const before = await loadGoal(directory)
  const toasts = []
  const client = { tui: { showToast: async (toast) => { toasts.push(toast); throw new Error("UI disconnected") } } }
  const plugin = await goalPlugin({ directory, client }, { workspace: directory })
  const input = { agent: "nurel", sessionID: "parent", messageID: "msg_bad" }
  const output = { message: { id: "msg_bad", role: "user" }, parts: [{ type: "text", text: "/goal " }] }
  await plugin["chat.message"](input, output)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].body.title, "Goal unchanged")
  assert.equal(toasts[0].body.variant, "error")
  assert.match(toasts[0].body.message, /statement.*1000/)
  assert.match(output.parts[1].text, /goal is unchanged/)
  assert.deepEqual(await loadGoal(directory), before)
  // Exercise the outer admission boundary independently of snapshot's own catch.
  await plugin["chat.message"](input, { parts: null })
})

test("plan and status tools are coordinator-only, set a provisional goal the user confirms, and report live state", async (t) => {
  const directory = await workspace(t)
  const { goal, context } = fixture(directory)
  await assert.rejects(goal.tools.workflow_goal_status.execute({}, context("child", "code-review")), /Only the nurel coordinator/)
  const planned = JSON.parse(await goal.tools.workflow_goal_plan.execute({ action: "goal", statement: "Ship a safe login flow", criteria: ["Login rejects SQL injection"], constraints: ["No new dependencies"], reason: "User request" }, context()))
  assert.deepEqual([planned.applied, planned.provisional], ["P1", true])
  assert.equal((await loadGoal(directory)).proposals[0].by, "nurel", "the author comes from the calling agent")
  assert.deepEqual(JSON.parse(await goal.tools.workflow_goal_status.execute({}, context())).goal, { id: "G1", statement: "Ship a safe login flow", constraints: ["No new dependencies"], provisional: true })
  // Accepting its record (nurelcode goal accept P1) confirms it, as Confirm in /goal does.
  await decideProposal(directory, "P1", { accept: true, by: "user" })
  const status = JSON.parse(await goal.tools.workflow_goal_status.execute({}, context()))
  assert.deepEqual([status.goal, status.met], [{ id: "G1", statement: "Ship a safe login flow", constraints: ["No new dependencies"] }, "0/1"])
  assert.deepEqual(status.criteria, [{ id: "C1", state: "open", text: "Login rejects SQL injection" }])
  const detail = JSON.parse(await goal.tools.workflow_goal_status.execute({ detail: true }, context()))
  assert.deepEqual(detail.criteria.map((item) => [item.id, item.state, item.sources]), [["C1", "open", []]])
  assert.match(detail.snapshot, /Goal G1: Ship a safe login flow/)
})

test("goal status is compact by default, failing and stale criteria first, and whole with detail: true", async (t) => {
  const directory = await workspace(t)
  const criteria = ["Login rejects SQL injection", "Sessions expire after 30 minutes of inactivity", ...Array.from({ length: 5 }, (_, index) => `Criterion ${index + 3}: ${"the flow works end to end in a browser and on a phone, ".repeat(5)}`)]
  const proposal = await proposeGoalChange(directory, { action: "goal", payload: { statement: `Ship a safe login flow. ${"Every page checks the session. ".repeat(20)}`, criteria }, reason: "User request", by: "nurel" })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  const { goal, context, read } = fixture(directory)
  await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C5", kind: "manual", outcome: "fail", summary: `Fails on a phone. ${"Measured in Safari. ".repeat(14)}` }, context())
  await read("parent", "src/auth.js")
  await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C7", kind: "review", outcome: "pass", summary: `Reviewed the queries. ${"All parameterized. ".repeat(14)}`, files: ["src/auth.js"] }, context())
  await writeFile(path.join(directory, "src/auth.js"), "export const login = (db, name) => db.query(`SELECT ${name}`)\n")
  for (const index of [1, 2, 3]) await goal.tools.workflow_goal_record.execute({ type: "checkpoint", summary: `Checkpoint ${index}: ${"login merged and reviewed; sessions next. ".repeat(20)}`, next: "Sessions" }, context())
  const raw = await goal.tools.workflow_goal_status.execute({}, context())
  const status = JSON.parse(raw)
  assert.deepEqual(status.criteria.slice(0, 2).map((item) => [item.id, item.state]), [["C5", "failing"], ["C7", "stale"]], "the criteria that need work come first")
  assert.deepEqual(status.criteria[1].stale, ["src/auth.js changed"])
  assert.deepEqual(status.criteria[1].refresh, [{ id: "E2", kind: "review", recheck: "review" }])
  assert.match(status.more, /exact commands and file lists/)
  assert.ok(status.criteria.every((item) => item.text.length <= 100 && item.sources === undefined))
  assert.equal(status.met, "0/7")
  assert.equal(status.goal.statement, (await loadGoal(directory)).goal.statement, "the original request survives even in compact status")
  assert.match(status.checkpoint.summary, /^Checkpoint 3: /)
  assert.ok(status.checkpoint.summary.length <= 200)
  const detail = await goal.tools.workflow_goal_status.execute({ detail: "true" }, context())
  assert.equal(JSON.parse(detail).checkpoints.length, 3)
  assert.equal(JSON.parse(detail).criteria.find((item) => item.id === "C5").sources[0].outcome, "fail")
  assert.ok(raw.length * 2.5 < detail.length, `the default status is ${raw.length} characters against ${detail.length} with detail`)
})

test("review evidence uses the child's read observations, marks a mid-read change uncertain and checks the task belongs to the caller", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, read } = fixture(directory, { "child-1": "parent", "foreign": "someone-else" })
  await read("child-1", "src/auth.js")
  await read("child-1", "src/auth.js", { offset: 1, limit: 1 })
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 30\n")
  await read("child-1", "src/session.js", {}, () => writeFile(path.join(directory, "src/session.js"), "export const ttl = 15\n"))
  const recorded = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "review", outcome: "pass", summary: "No injection found", task_id: "child-1" }, context()))
  assert.deepEqual(recorded.files.map((file) => [file.path, file.provenance, file.range ?? null]), [["src/auth.js", "read-bracketed", { offset: 1, limit: 1 }], ["src/session.js", "uncertain", null]])
  assert.equal(recorded.source, "attested")
  assert.equal(recorded.by, "nurel")
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "review", outcome: "pass", summary: "x", task_id: "foreign" }, context()), /task_id foreign is not a child session of this coordinator/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "review", outcome: "pass", summary: "x", task_id: "missing" }, context()), /task_id missing is not a child session of this coordinator/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C2", kind: "manual", outcome: "pass", summary: "checked", files: ["src/session.js"] }, context()), /inspected with read/)
  // Additional dependencies can be tracked by hash alongside the observed read.
  await read("parent", "src/auth.js")
  const own = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C2", kind: "manual", outcome: "pass", summary: "checked", files: ["src/auth.js", "src/session.js"] }, context()))
  assert.deepEqual(own.files.map((file) => file.provenance), ["read-bracketed", "record"])
})

test("unsupported passes leave work open and reviewed writing needs no test command", async (t) => {
  const directory = await workspace(t)
  await proposeGoalChange(directory, { action: "goal", payload: { statement: "Write a quick start", criteria: ["Explain the first launch"] }, reason: "Requested", by: "nurel" })
  const { goal, context, read } = fixture(directory)
  const record = (kind, files) => goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind, outcome: "pass", summary: "Launch is explained", files }, context())
  for (const kind of ["manual", "review", "test", "check"]) await assert.rejects(record(kind), /inspected with read|No matching bash result/)
  await assert.rejects(record("manual", "guide.md"), /list of at most/)
  await writeFile(path.join(directory, "guide.md"), "Run the app.")
  await read("other", "guide.md")
  await assert.rejects(record("review", ["guide.md"]), /inspected with read/)
  assert.equal((await loadGoal(directory)).criteria[0].evidence.length, 0)
  await read("parent", "guide.md")
  await record("manual", ["guide.md"])
  const state = async () => (await assessGoal(directory, await loadGoal(directory))).criteria[0].state
  assert.equal(await state(), "met")
  await writeFile(path.join(directory, "guide.md"), "Draft")
  assert.equal(await state(), "stale")
})

test("test evidence names the observed bash run, takes its exit code and refuses a contradicting claim", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, bash } = fixture(directory)
  await bash("parent", "node --test test/auth.test.js", 1)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", outcome: "pass", summary: "auth tests pass", command: "node --test test/auth.test.js" }, context()),
    /The observed run of "node --test test\/auth\.test\.js" exited 1; record outcome fail/)
  const failing = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "auth tests fail", command: "node --test test/auth.test.js" }, context()))
  assert.deepEqual([failing.source, failing.outcome, failing.observed.exit], ["observed", "fail", 1])
  await bash("parent", "node --test test/auth.test.js", 0)
  const passing = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "auth tests pass", command: "node --test test/auth.test.js", files: ["src/auth.js"] }, context()))
  assert.deepEqual([passing.source, passing.outcome], ["observed", "pass"])
  await bash("parent", "node --test test/auth.test.js", undefined)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", outcome: "pass", summary: "retry", command: "node --test test/auth.test.js" }, context()), /No matching bash result/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C2", kind: "check", outcome: "pass", summary: "lint clean", command: "npm run lint" }, context()), /No matching bash result/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C2", kind: "check", summary: "no outcome", command: "npm run lint" }, context()), /outcome must be pass or fail/)
  const assessed = await assessGoal(directory, await loadGoal(directory))
  assert.deepEqual(assessed.criteria.map((item) => [item.id, item.state]), [["C1", "met"], ["C2", "open"]])
  const checkpoint = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "checkpoint", summary: "Auth fixed", next: "Session expiry" }, context()))
  assert.equal(checkpoint.by, "nurel")
  assert.equal((await loadGoal(directory)).checkpoints.at(-1).summary, "Auth fixed")
})

test("an observed pipeline is no result: its exit code is the last stage's, unless it ran with pipefail", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, bash } = fixture(directory)
  const record = (command, outcome) => goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", outcome, summary: "auth tests", command }, context())
  for (const command of ["npm test 2>&1 | tail -30", "npm test |& tee log.txt", "npm test && echo done | cat"]) {
    await bash("parent", command, 0)
    await assert.rejects(record(command, "pass"), /is a pipeline: its exit code is its last stage's .*set -o pipefail/, command)
  }
  // pipefail set after another command is not accepted, and the refusal names the form that is,
  // so the agent does not send the same command again.
  for (const command of ["cd packages/x && set -o pipefail && npm test 2>&1 | tail -20", "export CI=1; set -o pipefail; npm test | tail -3"]) {
    await bash("parent", command, 0)
    await assert.rejects(record(command, "pass"), /set -o pipefail as the first command and only plain commands after it \(for example: set -o pipefail; cd dir && npm test 2>&1 \| tail -20\)/, command)
  }
  assert.equal((await loadGoal(directory)).criteria[0].evidence.length, 0, "nothing was recorded as a pass")
  for (const command of ["npm test || npm run test:fallback", "set -o pipefail; cd packages/x && npm test 2>&1 | tail -20", "grep -q 'a|b' notes.txt", "set -o pipefail; npm test 2>&1 | tail -30", "set -euo pipefail\nnpm test | tail"]) {
    await bash("parent", command, 0)
    assert.equal(JSON.parse(await record(command, "pass")).source, "observed", command)
  }
})

test("config registers the goal plugin for the workspace, adds cache-safe prompt lines, and project-check receives the ledger", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { buildConfig } = await import("../src/config.js")
  const { configureSlots } = await import("../src/slots.js")
  const { backgroundTools } = await import("../src/background.js")
  const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  const registry = structuredClone(example)
  Object.assign(registry.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual" })
  registry.specialists["project-check"] = { kind: "agent", enabled: true, model: registry.main, description: "Check project progress" }
  const slotted = configureSlots(configureSlots(registry, "code-review", { slots: "3" }), "project-check", { slots: "3", "agent-slot": "2" })
  const config = buildConfig(slotted, "/tmp/registry.json", directory)
  const [, options] = config.plugin.find(([url]) => url.endsWith("goal-plugin.js"))
  assert.deepEqual(options, { workspace: directory, registry: "/tmp/registry.json", coordinator: "nurel", chatAgents: [], team: false }, "no coder: no team setting to propose")
  assert.match(config.agent.nurel.prompt, /propose it with workflow_goal_plan/)
  assert.match(config.agent.nurel.prompt, /call workflow_goal_status and report open, failing, stale or unknown criteria/)
  assert.equal(buildConfig(slotted, "/tmp/registry.json", directory).agent.nurel.prompt, config.agent.nurel.prompt, "the prompt does not depend on ledger state")
  const background = config.plugin.find(([url]) => url.endsWith("background-plugin.js"))[1]
  assert.equal(background.agents["project-check"].includeGoal, true)
  assert.equal(background.workspace, directory)
  const prompts = []
  const client = { session: {
    create: async () => ({ data: { id: "child-1" } }), abort: async () => ({}),
    todo: async () => ({ data: [] }),
    prompt: async (request) => { prompts.push(request.body.parts[0].text); return new Promise(() => {}) },
  } }
  const tools = backgroundTools({ client, directory }, background).tools
  await tools.workflow_agent_start.execute({ agent: "project-check", prompt: "Check the milestone." }, { sessionID: "parent", agent: "nurel", directory, abort: new AbortController().signal, metadata() {} })
  assert.match(prompts[0], /^Check the milestone\.\n\nParent session task snapshot at dispatch/)
  assert.match(prompts[0], /Goal ledger at dispatch \(claims and recorded evidence to verify, not proof\):\n\[Goal ledger snapshot G1/)
  assert.match(prompts[0], /"id":"C1","text":"Login rejects SQL injection","state":"open"/)
})

test("results gathered before a criterion was revised are refused instead of supporting the new wording", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, read, bash } = fixture(directory, { "child-1": { parent: "parent", created: Date.now() } })
  await read("child-1", "src/auth.js")
  await read("parent", "src/auth.js")
  await bash("parent", "node --test", 0)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const revise = await proposeGoalChange(directory, { action: "revise", payload: { criterion: "C1", text: "Login rejects SQL injection and logs attempts" }, reason: "Scope", by: "nurel" })
  await decideProposal(directory, revise.id, { accept: true, by: "user" })
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "review", outcome: "pass", summary: "reviewed", task_id: "child-1" }, context()),
    /Evidence targets revision 1 of G1\/C1, which is now revision 2; the result applies to the earlier wording/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "tests pass", command: "node --test" }, context()), /which is now revision 2/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "manual", outcome: "pass", summary: "checked", files: ["src/auth.js"] }, context()), /which is now revision 2/)
  // A run after the revision supports it.
  await bash("parent", "node --test", 0)
  assert.equal(JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "tests pass", command: "node --test" }, context())).rev, 2)
})

test("observed evidence cannot cross into a newer goal, and test files changed after a run started are uncertain", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, read, bash } = fixture(directory, { "child-1": { parent: "parent", created: Date.now() } })
  await read("child-1", "src/auth.js")
  await bash("parent", "node --test", 0)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const replacement = await proposeGoalChange(directory, { action: "goal", payload: { statement: "Replacement", criteria: ["Same id, new meaning"] }, reason: "Pivot", by: "nurel" })
  await decideProposal(directory, replacement.id, { accept: true, by: "user" })
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "review", outcome: "pass", summary: "old review", task_id: "child-1" }, context()), /This review started before goal G2's criterion C1 was created/)
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "old run", command: "node --test" }, context()), /This run started before goal G2's criterion C1 was created/)
  // A run under the current goal: an untouched file is run-bracketed; a file edited while it ran is uncertain.
  await writeFile(path.join(directory, "src/session.js"), "export const ttl = 15\n")
  await new Promise((resolve) => setTimeout(resolve, 5))
  await bash("parent", "node --test", 0, () => writeFile(path.join(directory, "src/session.js"), "export const ttl = 10\n"))
  const recorded = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "tests pass", command: "node --test", files: ["src/auth.js", "src/session.js"] }, context()))
  assert.deepEqual(recorded.files.map((file) => [file.path, file.provenance]), [["src/auth.js", "run-bracketed"], ["src/session.js", "uncertain"]])
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "unverified")
})

test("a later read cannot make an edited file count as tested, and run manifests stay inside the workspace", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, read, bash } = fixture(directory)
  await new Promise((resolve) => setTimeout(resolve, 5))
  await bash("parent", "node --test", 0)
  await writeFile(path.join(directory, "src/auth.js"), "export const login = () => 'edited after the run'\n")
  await read("parent", "src/auth.js")
  const recorded = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "tests pass", command: "node --test", files: ["src/auth.js"] }, context()))
  assert.deepEqual(recorded.files.map((file) => [file.path, file.provenance]), [["src/auth.js", "uncertain"]])
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "unverified")
  const outside = await realpath(await mkdtemp(path.join(path.dirname(directory), "nurel-outside-")))
  removeLast(t, outside)
  await writeFile(path.join(outside, "secret.js"), "outside\n")
  await symlink(path.join(outside, "secret.js"), path.join(directory, "linked.js"))
  await assert.rejects(goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", summary: "x", command: "node --test", files: ["linked.js"] }, context()), /outside the workspace/)
})

test("a chat agent uses the coordinator's goal ledger and gets its snapshot; a reviewer still cannot", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-goal-chat-"))
  removeLast(t, directory)
  await confirmed(directory)
  const client = { session: { get: async () => ({ error: { name: "NotFound" } }) } }
  const goal = goalTools({ client, directory }, { workspace: directory, coordinator: "nurel", chatAgents: ["thinker"] })
  const context = (agent) => ({ sessionID: "parent", agent, abort: new AbortController().signal, metadata() {} })
  assert.match(await goal.tools.workflow_goal_status.execute({}, context("thinker")), /Ship a safe login flow/)
  await assert.rejects(goal.tools.workflow_goal_status.execute({}, context("muse-review")), /Only the nurel coordinator or a chat agent can use the goal ledger/)
})

test("adding a criterion accepts its wording in criterion, and errors name the missing field or the real length", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-goal-add-"))
  removeLast(t, directory)
  await confirmed(directory)
  const { goal, context } = fixture(directory)
  const wording = "C9: npm run smoke passes with a lit classroom screenshot and no console errors; hangar test glide does a real physics glide preview; zoomed-out views no longer cut off the plane/world"
  // The call a coordinator actually made: the wording in criterion, nothing in text.
  const added = JSON.parse(await goal.tools.workflow_goal_plan.execute({ action: "add", reason: "Browser testing found gaps", criterion: wording }, context()))
  assert.equal(added.criterion, "C3")
  assert.equal((await loadGoal(directory)).criteria.find((item) => item.id === added.criterion).text, wording)
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "add", reason: "r", criterion: "C3" }, context()), /Action add needs the criterion wording in text/)
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "add", reason: "r", text: "x".repeat(450) }, context()), /Criterion text is 450 characters; the limit is 400/)
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "revise", reason: "r", criterion: "C1" }, context()), /Action revise needs the criterion wording in text, and the criterion id/)
  const padded = `${" ".repeat(800)}Valid short wording${" ".repeat(800)}`
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "add", reason: "r", text: padded }, context()), /Criterion text is 1619 characters; the limit is 400/)
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "add", reason: "r", criterion: padded }, context()), /Criterion text is 1619 characters/)
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "revise", reason: "r", criterion: "C1", text: padded }, context()), /Criterion text is 1619 characters/)
})

test("an over-long lesson, checkpoint or evidence summary is cut with a note instead of refused, and a goal's list errors say what to change", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, read } = fixture(directory)
  await read("parent", "src/auth.js")
  const long = Array.from({ length: 150 }, (_, index) => `word${index}`).join(" ")
  const lesson = JSON.parse(await goal.tools.workflow_lesson_propose.execute({ text: `Run npm test from web/,\n  not the root. ${long}`, why: "The root has no test script" }, context()))
  assert.match(lesson.note, /^The lesson was \d+ characters, over its limit of 400; it was cut to \d+\.$/)
  const stored = (await loadGoal(directory)).proposals.find((item) => item.id === lesson.applied).payload.text
  assert.ok(stored.startsWith("Run npm test from web/, not the root. word0 word1") && stored.endsWith("…") && stored.length <= 400, stored)
  const checkpoint = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "checkpoint", summary: `${long} ${long}`, next: "Ship the login" }, context()))
  assert.match(checkpoint.note, /^The summary was \d+ characters, over its limit of 1000; it was cut to \d+\.$/)
  assert.ok(checkpoint.summary.length <= 1000 && checkpoint.summary.endsWith("…"))
  assert.equal((await loadGoal(directory)).checkpoints.at(-1).summary, checkpoint.summary)
  const evidence = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "manual", outcome: "pass", files: ["src/auth.js"], summary: [long, long, long].join(" ") }, context()))
  assert.match(evidence.note, /over its limit of 2000/)
  const short = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "checkpoint", summary: "Login works" }, context()))
  assert.equal(short.note, undefined, "a summary within its limit is kept as written")
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "goal", statement: "Ship it", criteria: ["Works", "y".repeat(450), " "], reason: "r" }, context()),
    /A goal needs 1-12 acceptance criteria of at most 400 characters each; 3 given, entry 2 has 450 characters, entry 3 is empty/)
  await assert.rejects(goal.tools.workflow_goal_plan.execute({ action: "goal", statement: "Ship it", criteria: ["Works"], non_goals: Array(11).fill("No"), reason: "r" }, context()),
    /non_goals must be at most 10 entries of at most 300 characters; 11 given/)
})

test("after NurelCode's own wakes the user's message is marked as theirs, and an unchanged goal snapshot is not attached again", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const plugin = await goalPlugin({ directory, client: {} }, { workspace: directory })
  let id = 0
  const send = async (text) => {
    const messageID = `msg_${++id}`
    const output = { message: { id: messageID, role: "user" }, parts: [{ type: "text", text }] }
    await plugin["chat.message"]({ agent: "nurel", sessionID: "main", messageID }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  const first = await send("[Team] Urgent mail from coder-a. Read it with workflow_inbox and act on it.")
  assert.equal(first.length, 1)
  assert.match(first[0], /^\[Goal ledger snapshot/, "the first message of a session gets the snapshot")
  assert.deepEqual(await send("[Team] Urgent mail from coder-b. Read it with workflow_inbox and act on it."), [], "an unchanged goal is not repeated")
  const asked = await send("how goes it?")
  assert.deepEqual(asked, ["[The user typed this message themselves: answer it directly first, in plain words (a question gets an answer, such as a short status), then continue the team's work.]"])
  assert.deepEqual(await send("and the tests?"), [], "without wakes in between, the user's message is left as it is")
  await proposeGoalChange(directory, { action: "add", payload: { text: "Passwords are hashed" }, reason: "Found while reviewing", by: "nurel" })
  assert.match((await send("[Council] Council council-1 reported")).at(-1), /^\[Goal ledger snapshot[\s\S]*Awaiting user confirmation/, "a changed goal is attached again")
  // Team and council wakes reach main as synthetic text, which is still NurelCode's own wake.
  const wake = { message: { id: "msg_wake", role: "user" }, parts: [{ type: "text", text: "[Team] Urgent mail from coder-a. Read it with workflow_inbox and act on it.", synthetic: true }] }
  await plugin["chat.message"]({ agent: "nurel", sessionID: "main", messageID: "msg_wake" }, wake)
  assert.deepEqual(await send("still there?"), ["[The user typed this message themselves: answer it directly first, in plain words (a question gets an answer, such as a short status), then continue the team's work.]"])
})

test("a lesson or a project setting changes the ledger's revision but nothing the snapshot shows, so it is not attached again", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const plugin = await goalPlugin({ directory, client: {} }, { workspace: directory })
  let id = 0
  const send = async (text) => {
    const messageID = `msg_${++id}`
    const output = { message: { id: messageID, role: "user" }, parts: [{ type: "text", text }] }
    await plugin["chat.message"]({ agent: "nurel", sessionID: "main", messageID }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  assert.match((await send("Ship it.")).join("\n"), /^\[Goal ledger snapshot G1/)
  const before = (await loadGoal(directory)).revision
  await applyProjectChange(directory, { action: "lesson", payload: { text: "Run the auth tests with node --test, never npm test" }, reason: "npm test runs the slow suite", by: "nurel" })
  assert.ok((await loadGoal(directory)).revision > before)
  assert.deepEqual(await send("and the tests?"), [], "nothing the snapshot shows changed")
  await writeFile(path.join(directory, "src/auth.js"), "export const login = () => null\n")
  await recordEvidence(directory, { criterion: "C1", kind: "review", outcome: "pass", summary: "read it", files: ["src/auth.js"], source: "attested", by: "nurel" })
  assert.match((await send("and now?")).join("\n"), /^\[Goal ledger snapshot G1[\s\S]*C1 met/, "a criterion that changed state is shown again")
})

test("a council member's or /btw fork's turn is not main's: it takes no goal snapshot, ledger notice or criteria ask", async (t) => {
  const directory = await workspace(t)
  await setUserGoal(directory, "Ship a safe login flow")
  const team = await teamStore(directory)
  await team.registerCoordinator({ sessionID: "ses_main", directory })
  const consultation = await openConsultation(team, { kind: "btw", owner: "ses_main", question: "Which port?", origin: "btw", members: [{ name: "btw" }], settings: {} })
  const snapshot = { version: 1, role: "council", member: "btw", consultation: consultation.id, start: "fork", agent: "nurel", owner: "ses_main", rank: 1,
    model: { reference: "lan/glm", providerID: "lan", alias: "glm", upstreamID: "glm", provider: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", models: { glm: { id: "glm", tools: true } } }, lane: "127.0.0.1:9" },
    team: { concurrency: 1, prefillLimit: 0, reconcile: "slots" }, bounds: { modelRequests: 40, timeoutMs: 60000 }, effort: "default" }
  await team.registerCouncil({ sessionID: "ses_fork", directory, snapshot })
  const plugin = await goalPlugin({ directory, client: {} }, { workspace: directory })
  const send = async (sessionID, messageID) => {
    const output = { message: { id: messageID, role: "user" }, parts: [{ type: "text", text: "Which port does the dev server use?" }] }
    await plugin["chat.message"]({ agent: "nurel", sessionID, messageID }, output)
    return output.parts.slice(1).map((part) => part.text).join("\n")
  }
  assert.equal(await send("ses_fork", "msg_fork"), "", "the fork is left as it is")
  assert.match(await send("ses_main", "msg_main"), /The user set goal G1: Ship a safe login flow\nIt has no acceptance criteria yet/, "main still gets the criteria ask")
})

// A summary replaces the message that carried the snapshot, and its anchor block leaves the ledger out
// of the user's words: without a new snapshot main would go on without the goal it was working to.
test("after a compaction the next message carries the goal snapshot again, unchanged as it is", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const plugin = await goalPlugin({ directory, client: {} }, { workspace: directory })
  let id = 0
  const send = async (sessionID, text) => {
    const messageID = `msg_${++id}`
    const output = { message: { id: messageID, role: "user" }, parts: [{ type: "text", text }] }
    await plugin["chat.message"]({ agent: "nurel", sessionID, messageID }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  assert.match((await send("main", "Ship it.")).join("\n"), /^\[Goal ledger snapshot G1/)
  assert.deepEqual(await send("main", "and the tests?"), [], "unchanged, it is not attached again")
  assert.match((await send("other", "Ship it.")).join("\n"), /^\[Goal ledger snapshot G1/)
  await plugin["experimental.session.compacting"]({ sessionID: "main" }, { context: [] })
  assert.match((await send("main", "Continue.")).join("\n"), /^\[Goal ledger snapshot G1/, "the compacted session gets it again")
  assert.deepEqual(await send("main", "and now?"), [], "once")
  assert.deepEqual(await send("other", "and now?"), [], "another session keeps what it was shown")
})

test("main hears once, with its next message, that the goal ledger was damaged and set aside, and the user gets a toast", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  await writeFile(path.join(directory, ".nurel/goal.json"), "{ not json")
  const toasts = []
  const client = { session: { get: async () => ({ error: { name: "NotFound" } }) }, tui: { showToast: async (toast) => { toasts.push(toast) } } }
  const goal = admissionFixture(goalTools({ client, directory }, { workspace: directory, coordinator: "nurel" }))
  const admitted = async () => {
    const output = { message: { id: "msg_1", role: "user" }, parts: [{ id: "prt_0123456789abSOMERANDOMID01", type: "text", text: "continue" }] }
    await goal.admit({ agent: "nurel", sessionID: "parent", messageID: "msg_1" }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  const first = await admitted()
  const [name] = await readdir(path.join(directory, ".nurel/damaged"))
  assert.ok(first.includes(`The goal ledger was damaged and set aside (kept at .nurel/damaged/${name}); re-establish the goal with workflow_goal_plan.`), JSON.stringify(first))
  for (let attempt = 0; attempt < 50 && !toasts.length; attempt++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(toasts.map((toast) => [toast.body.title, toast.body.message, toast.body.variant]),
    [["Goal ledger set aside", `The goal ledger was damaged and set aside (kept at .nurel/damaged/${name}). Main re-establishes the goal.`, "warning"]])
  const second = await admitted()
  assert.ok(!second.some((text) => /set aside/.test(text)), "told once")
  assert.equal(toasts.length, 1)
})

test("L74 Item 5: recording an inline -c/-e check succeeds with manual provenance, warns that unattended re-runs will block it, offers the project script form, and keeps the production guard", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  await mkdir(path.join(directory, "scripts"), { recursive: true })
  await writeFile(path.join(directory, "scripts/check.mjs"), "process.exit(0)\n")
  const { goal, context, bash } = fixture(directory)

  const pyCmd = `python3 -c "print('ok')"`
  await bash("parent", pyCmd, 0)
  const py = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C1", kind: "check", summary: "inline python check passed",
    command: pyCmd, files: ["src/auth.js"],
  }, context()))
  assert.deepEqual([py.source, py.outcome, py.observed.exit], ["observed", "pass", 0])
  assert.match(py.note ?? "", /re-run/i)
  assert.match(py.note ?? "", /code given on its command line/i)
  assert.match(py.note ?? "", /project script/i)

  const nodeCmd = `node -e "process.exit(0)"`
  await bash("parent", nodeCmd, 0)
  const js = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C2", kind: "check", summary: "inline node check passed",
    command: nodeCmd, files: ["src/auth.js"],
  }, context()))
  assert.deepEqual([js.source, js.outcome, js.observed.exit], ["observed", "pass", 0])
  assert.match(js.note ?? "", /re-run/i)
  assert.match(js.note ?? "", /code given on its command line/i)
  assert.match(js.note ?? "", /project script/i)

  // A fixed, inspectable project script records cleanly with no unattended-rerun warning.
  const scriptCmd = `${JSON.stringify(process.execPath)} scripts/check.mjs`
  await bash("parent", scriptCmd, 0)
  const fixed = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C2", kind: "check", summary: "project script passed",
    command: scriptCmd, files: ["src/auth.js"],
    replaces: [js.id], replace_reason: "Moved inline node check to scripts/check.mjs",
  }, context()))
  assert.equal(fixed.note, undefined, "a local project script needs no rerun warning")

  // Production guard stays preserved: after src/auth.js changes, C1's inline python3 -c is still blocked on recheck,
  // while C2's fixed project script re-runs cleanly and settles C2 to met.
  await writeFile(path.join(directory, "src/auth.js"), "export const login = (db, name) => db.query('SELECT ?', [name, 1])\n")
  const pass = await recheckGoal(directory)
  assert.match(pass.results.find((item) => item.id === py.id)?.blocked ?? "", /code given on its command line/i)
  assert.equal(pass.results.find((item) => item.id === fixed.id)?.outcome, "pass")
  const assessed = await assessGoal(directory, await loadGoal(directory))
  assert.equal(assessed.criteria.find((item) => item.id === "C1").state, "stale")
  assert.equal(assessed.criteria.find((item) => item.id === "C2").state, "met")
})

test("L74 Item 9: recording a pipeline/pipefail check refuses with a clear reason when no verified pipefail shell is available", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const client = { session: { get: async () => ({ error: { name: "NotFound" } }) } }
  const goal = admissionFixture(goalTools({ client, directory }, { workspace: directory, coordinator: "nurel", shells: [] }))
  const context = () => ({ sessionID: "parent", agent: "nurel", abort: new AbortController().signal, metadata() {} })
  await goal.before({ tool: "bash", sessionID: "parent", callID: "b1" }, { args: { command: "set -o pipefail && npm test | cat" } })
  await goal.after({ tool: "bash", sessionID: "parent", callID: "b1", args: { command: "set -o pipefail && npm test | cat" } }, { output: "", metadata: { exit: 0 } })
  await assert.rejects(
    goal.tools.workflow_goal_record.execute({
      type: "evidence", criterion: "C1", kind: "test", summary: "piped tests", command: "set -o pipefail && npm test | cat",
    }, context()),
    /verified pipefail/i,
  )
  // Non-pipeline commands still record normally even when no pipefail shell is configured.
  await goal.before({ tool: "bash", sessionID: "parent", callID: "b2" }, { args: { command: "npm test" } })
  await goal.after({ tool: "bash", sessionID: "parent", callID: "b2", args: { command: "npm test" } }, { output: "", metadata: { exit: 0 } })
  const plain = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C1", kind: "test", summary: "plain tests", command: "npm test",
  }, context()))
  assert.equal(plain.outcome, "pass")
})

test("S331 Item 9: non-root bash workdir is refused at record time, while root-launched cd subproject replays the subproject script instead of root's", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  await mkdir(path.join(directory, "subproject"), { recursive: true })
  // Opposing scripts: root check.cjs ALWAYS passes (exit 0); subproject check.cjs fails when subproject/input.txt says "broken".
  await writeFile(path.join(directory, "check.cjs"), "process.exit(0)\n")
  await writeFile(path.join(directory, "subproject/check.cjs"), "const fs = require('fs'); process.exit(fs.readFileSync('input.txt', 'utf8').includes('broken') ? 1 : 0)\n")
  await writeFile(path.join(directory, "subproject/input.txt"), "ok\n")
  const { goal, context } = fixture(directory)
  const cmd = `${JSON.stringify(process.execPath)} check.cjs`

  // Observed bash run with non-root workdir "subproject" MUST be refused at record time.
  await goal.before({ tool: "bash", sessionID: "parent", callID: "w1" }, { args: { command: cmd, workdir: "subproject" } })
  await goal.after({ tool: "bash", sessionID: "parent", callID: "w1", args: { command: cmd, workdir: "subproject" } }, { output: "", metadata: { exit: 0 } })
  await assert.rejects(
    goal.tools.workflow_goal_record.execute({
      type: "evidence", criterion: "C1", kind: "check", summary: "subproject check passed",
      command: cmd, files: ["subproject/input.txt", "subproject/check.cjs"],
    }, context()),
    /workdir "subproject".*cd subproject &&/i,
  )

  // Root-launched explicit `cd subproject && ...` records cleanly and re-runs in subproject (NOT root).
  const rootCmd = `cd subproject && ${cmd}`
  await goal.before({ tool: "bash", sessionID: "parent", callID: "w2" }, { args: { command: rootCmd } })
  await goal.after({ tool: "bash", sessionID: "parent", callID: "w2", args: { command: rootCmd } }, { output: "", metadata: { exit: 0 } })
  const recorded = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C1", kind: "check", summary: "subproject check from root",
    command: rootCmd, files: ["subproject/input.txt", "subproject/check.cjs"],
  }, context()))
  assert.equal(recorded.outcome, "pass")

  // Breaking subproject/input.txt must fail on recheck (proving subproject/check.cjs ran, not root's passing check.cjs).
  await writeFile(path.join(directory, "subproject/input.txt"), "broken\n")
  const pass = await recheckGoal(directory)
  assert.deepEqual(pass.results.map((item) => [item.id, item.outcome, item.exit]), [[recorded.id, "fail", 1]])
  const assessed = await assessGoal(directory, await loadGoal(directory))
  assert.equal(assessed.criteria.find((item) => item.id === "C1").state, "failing")
})

test("S325 Item 6: observed nonzero auditor stays fail with verifier-script guidance, refuses attested replacement, and clears via an observed local verifier script", async (t) => {
  const { runBoundedCommand } = await import("../src/team-command.js")
  const directory = await workspace(t)
  await confirmed(directory)
  await mkdir(path.join(directory, "scripts"), { recursive: true })
  // Auditor exits 1 by design whenever it writes findings to stdout.
  await writeFile(path.join(directory, "scripts/audit.cjs"), `
const fs = require("node:fs")
const text = fs.readFileSync("src/auth.js", "utf8")
if (text.includes("UNEXPECTED")) {
  process.stdout.write(JSON.stringify({ covered: ["src/auth.js"], findings: ["expected-warning", "critical-sql"] }))
  process.exit(1)
}
process.stdout.write(JSON.stringify({ covered: ["src/auth.js"], findings: ["expected-warning"] }))
process.exit(1)
`)
  // Local inspectable verifier: runs the auditor, checks expected report + coverage, exits 0 only when criterion passes.
  await writeFile(path.join(directory, "scripts/verify-audit.cjs"), `
const { spawnSync } = require("node:child_process")
const res = spawnSync(process.execPath, ["scripts/audit.cjs"], { encoding: "utf8" })
if (res.status !== 1) process.exit(2)
const report = JSON.parse(res.stdout || "{}")
const ok = Array.isArray(report.covered) && report.covered.includes("src/auth.js")
  && Array.isArray(report.findings) && report.findings.length === 1 && report.findings[0] === "expected-warning"
process.exit(ok ? 0 : 1)
`)
  const { goal, context, bash } = fixture(directory)
  const auditCmd = `${JSON.stringify(process.execPath)} scripts/audit.cjs`
  const verifyCmd = `${JSON.stringify(process.execPath)} scripts/verify-audit.cjs`

  // 1. Outcome-mismatch refusal on observed exit 1 names exit 1 and explains the observed verifier-script path.
  const firstRun = await runBoundedCommand({ directory, command: auditCmd, deadline: Date.now() + 10000 })
  assert.equal(firstRun.code, 1)
  await bash("parent", auditCmd, firstRun.code)
  await assert.rejects(
    goal.tools.workflow_goal_record.execute({
      type: "evidence", criterion: "C1", kind: "check", outcome: "pass",
      summary: "auditor disclosed expected finding", command: auditCmd, files: ["src/auth.js", "scripts/audit.cjs"],
    }, context()),
    (error) => {
      assert.match(error.message, /exited 1; record outcome fail/i)
      assert.match(error.message, /verifier script/i)
      assert.match(error.message, /replaces/i)
      return true
    },
  )

  // 2. Recording the observed exit 1 records observed fail (preserving exit 1) with no advice: an
  // ordinary failing check must not be told to write a verifier that passes.
  const failed = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C1", kind: "check",
    summary: "auditor exited 1 with findings", command: auditCmd, files: ["src/auth.js", "scripts/audit.cjs"],
  }, context()))
  assert.deepEqual([failed.source, failed.outcome, failed.observed.exit], ["observed", "fail", 1])
  assert.equal(failed.note, undefined)
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "failing")

  // 3. Attested replacement of the observed failure stays refused.
  await assert.rejects(
    goal.tools.workflow_goal_record.execute({
      type: "evidence", criterion: "C1", kind: "check", outcome: "pass",
      summary: "attested claim", command: verifyCmd, files: ["src/auth.js", "scripts/audit.cjs"],
      replaces: [failed.id], replace_reason: "verified findings",
    }, context()),
    /No matching bash result/i,
  )

  // 4. Observed local verifier script validates report + coverage, exits 0, replaces E1 -> C1 becomes met.
  const verifyPass = await runBoundedCommand({ directory, command: verifyCmd, deadline: Date.now() + 10000 })
  assert.equal(verifyPass.code, 0)
  await bash("parent", verifyCmd, verifyPass.code)
  const met = JSON.parse(await goal.tools.workflow_goal_record.execute({
    type: "evidence", criterion: "C1", kind: "check",
    summary: "verifier confirmed expected audit report and coverage", command: verifyCmd,
    files: ["src/auth.js", "scripts/audit.cjs", "scripts/verify-audit.cjs"],
    replaces: [failed.id], replace_reason: "Local verifier script runs audit.cjs and asserts exact expected report and coverage",
  }, context()))
  assert.deepEqual([met.source, met.outcome, met.observed.exit], ["observed", "pass", 0])
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "met")

  // 5. Unexpected finding makes the verifier exit 1 on unattended re-run -> C1 reopens to failing with exit 1.
  await writeFile(path.join(directory, "src/auth.js"), "// UNEXPECTED\nexport const login = () => {}\n")
  const rerun = await recheckGoal(directory)
  assert.deepEqual(rerun.results.map((item) => [item.id, item.outcome, item.exit]), [[met.id, "fail", 1]])
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "failing")

  // 6. S335: shell launch failures (exit 127 command not found, exit 126 not executable) are refused
  //    at record time without recording a criterion failure or altering existing evidence.
  const beforeLedger = structuredClone((await loadGoal(directory)).criteria[0].evidence)
  for (const [code, label] of [[127, /not found/i], [126, /not executable/i]]) {
    const missingCmd = `nurel-missing-cmd-${code} --check`
    await bash("parent", missingCmd, code)
    await assert.rejects(
      goal.tools.workflow_goal_record.execute({
        type: "evidence", criterion: "C1", kind: "check",
        summary: `shell exit ${code}`, command: missingCmd, files: ["src/auth.js"],
      }, context()),
      (error) => {
        assert.match(error.message, new RegExp(`exit ${code}`))
        assert.match(error.message, label)
        assert.doesNotMatch(error.message, /verifier script/i, "launch failure must not emit auditor-verifier guidance")
        return true
      },
    )
  }
  assert.deepEqual((await loadGoal(directory)).criteria[0].evidence, beforeLedger, "existing evidence stays untouched on launch-failure refusal")
})

test("S333 Item 9: flag mentions never prove pipefail, Bash arrays require Bash, and workdir refusal quotes special/hyphenated directories safely", async (t) => {
  const { runBoundedCommand } = await import("../src/team-command.js")
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, bash } = fixture(directory)

  // 1. Mentioning `-o pipefail` in echo/printf, after the pipe, in a subshell, inside skipped compound
  //    control flow (S336), or disabling it before the pipe MUST NOT count as enabling pipefail.
  for (const command of [
    "echo -o pipefail; false | true",
    "printf -- -o pipefail && false | true",
    "(set -o pipefail); false | true",
    "false | true; set -o pipefail",
    "set -o pipefail; set +o pipefail; false | true",
    "if false; then\nset -o pipefail\nfi\nfalse | true",
    "if false; then set -o pipefail; fi; false | true",
    "set -o pipefail +o pipefail; false | true",
    "set -o pipefail; set +o 'pipefail'; false | true",
    'set -o pipefail; set +o "pipefail"; false | true',
    "set -o pipefail; \\set +o pipefail; false | true",
    "set -o pipefail; 's'et +o pipefail; false | true",
    "set -o pipefail; eval 'set +o pipefail'; false | true",
  ]) {
    await bash("parent", command, 0)
    await assert.rejects(
      goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "check", outcome: "pass", summary: "fake pipefail", command }, context()),
      /is a pipeline: its exit code is its last stage's .*set -o pipefail/,
      command,
    )
  }

  // 2. Bash-specific array command with no pipe is refused at record time when no Bash shell is available.
  const noBashClient = { session: { get: async () => ({ error: { name: "NotFound" } }) } }
  const noBashGoal = admissionFixture(goalTools({ client: noBashClient, directory }, { workspace: directory, coordinator: "nurel", shells: [] }))
  const arrayCmd = `items=(a b); [ "\${#items[@]}" -eq 2 ]`
  await noBashGoal.before({ tool: "bash", sessionID: "parent", callID: "arr1" }, { args: { command: arrayCmd } })
  await noBashGoal.after({ tool: "bash", sessionID: "parent", callID: "arr1", args: { command: arrayCmd } }, { output: "", metadata: { exit: 0 } })
  await assert.rejects(
    noBashGoal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "check", summary: "array check", command: arrayCmd }, context()),
    /bash/i,
  )

  // 3. Copyable directory command: literal `suite $attempt` and `-dash-dir` are single-quoted with `--` when
  //    starting with `-`, and executing the suggested command verbatim under /bin/bash succeeds.
  const cmd = `${JSON.stringify(process.execPath)} check.cjs`
  for (const dirName of ["suite $attempt", "-dash-dir"]) {
    await mkdir(path.join(directory, dirName), { recursive: true })
    await writeFile(path.join(directory, dirName, "check.cjs"), "process.exit(0)\n")
    await goal.before({ tool: "bash", sessionID: "parent", callID: `wd-${dirName}` }, { args: { command: cmd, workdir: dirName } })
    await goal.after({ tool: "bash", sessionID: "parent", callID: `wd-${dirName}`, args: { command: cmd, workdir: dirName } }, { output: "", metadata: { exit: 0 } })
    let suggested = ""
    await assert.rejects(
      goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "check", summary: "subdir check", command: cmd }, context()),
      (error) => {
        const match = /`([^`]+)`/.exec(error.message)
        assert.ok(match, `expected copyable backtick command in: ${error.message}`)
        suggested = match[1]
        if (dirName.includes("$")) assert.match(suggested, /^cd 'suite \$attempt' && /, error.message)
        if (dirName.startsWith("-")) assert.match(suggested, /^cd -- -dash-dir && /, error.message)
        return true
      },
    )
    const ran = await runBoundedCommand({ directory, command: suggested, shell: "/bin/bash", deadline: Date.now() + 10000 })
    assert.equal(ran.passed, true, `suggested command must succeed verbatim in bash: ${suggested} (stderr: ${ran.stderr})`)
  }
})

test("a proposed engine switch tells the coordinator which goal is still active", async (t) => {
  const directory = await workspace(t)
  const { goal, context } = fixture(directory)
  const propose = (statement) => goal.tools.workflow_goal_plan.execute({ action: "goal", statement, criteria: ["Player moves"], reason: "Engine selection" }, context()).then(JSON.parse)
  await propose("Use Canvas")
  const change = await propose("Use Godot")
  assert.deepEqual([change.status, change.activeGoal], ["pending", "G1"])
  assert.match(change.next, /verify acceptance/)
  assert.equal((await loadGoal(directory)).goal.statement, "Use Canvas")
})

test("observed browser journeys need implementation inputs and go stale when their expectations change", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, bash } = fixture(directory)
  await mkdir(path.join(directory, "test"))
  const manifest = path.join(directory, "test/journey.json")
  await writeFile(manifest, '{"version":1}')
  const command = "nurelcode testing play"
  const record = (files) => goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", outcome: "pass", summary: "login journey passed", command, files }, context())
  await bash("parent", command, 0)
  await assert.rejects(record([]), /implementation files/)
  const saved = JSON.parse(await record(["src/auth.js"]))
  assert.deepEqual(saved.files.map((file) => file.path).sort(), ["src/auth.js", "test/journey.json"])
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "met")
  await writeFile(manifest, '{"version":2}')
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "stale")
})

test("observed Godot replay evidence follows a nested project's predictions, journey and compared clip", async (t) => {
  const directory = await workspace(t)
  await confirmed(directory)
  const { goal, context, bash } = fixture(directory)
  const game = path.join(directory, "game")
  await mkdir(path.join(game, "test"), { recursive: true })
  await writeFile(path.join(game, "project.godot"), "config_version=5")
  await writeFile(path.join(game, "player.gd"), "extends Node3D")
  await writeFile(path.join(game, "take.mp4"), "observed clip")
  await writeFile(path.join(game, "test/journey.json"), '{"version":1}')
  const file = path.join(game, "test/replays.json")
  const render = { step: "roll", color: "#ff0000", tolerance: 0.02, video: { file: "take.mp4", at: 1 } }
  await writeFile(file, JSON.stringify([{ name: "roll", track: "Hub", phases: [{ hold: "-", ticks: 2, expect: { render } }] }]))
  const command = "nurelcode godot replay game"
  await bash("parent", command, 0)
  const result = JSON.parse(await goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "test", outcome: "pass",
    summary: "hub projected correctly", command, files: ["game/player.gd"] }, context()))
  assert.deepEqual(result.files.map((file) => file.path).sort(), ["game/player.gd", "game/take.mp4", "game/test/journey.json", "game/test/replays.json"])
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "met")
  await writeFile(file, "[]")
  assert.equal((await assessGoal(directory, await loadGoal(directory))).criteria[0].state, "stale")
})

test("Research records missing behavior against inspected source and missing files against observed checks", async (t) => {
  const { controlRun } = await import("../src/relentless.js")
  const { keeperUser } = await import("../src/goal-keeper-state.js")
  const directory = await workspace(t)
  await confirmed(directory)
  await keeperUser(await teamStore(directory), { sessionID: "parent", messageID: "msg_research", at: Date.now() })
  await controlRun(directory, "on", { research: true })
  const { goal, context, read, bash } = fixture(directory)
  const record = (args) => goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", outcome: "pass",
    files: ["src/auth.js"], summary: "The login query binds its parameter.", ...args }, context())
  await read("parent", "src/auth.js")
  await assert.rejects(record({ kind: "manual", absent: ["an unsafe query in src/auth.js"] }), /missing behavior/)
  await record({ kind: "manual" })
  const command = "test ! -f src/old-auth.js"
  await bash("parent", command, 0)
  await record({ kind: "check", command, absent: ["src/old-auth.js"] })
  assert.equal((await loadGoal(directory)).criteria[0].evidence.length, 2)
})
