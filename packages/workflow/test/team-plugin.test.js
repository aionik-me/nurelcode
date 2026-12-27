import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { budgetCeiling, freezeReviewer, freezeTask } from "../src/team-config.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { createTeamBroker } from "../src/team-broker.js"
import { laneSettled, teamCapacity } from "../src/team-reminders.js"
import { createServer } from "node:http"
import { peer, team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { councilSnapshot } from "./fixtures/council-snapshot.js"
import { readTeamLog } from "../src/team-log.js"
import { reviewTask } from "./fixtures/review-task.js"
import { writerScratch, writerSystem } from "../src/team-writer.js"
import { reviewerSystem } from "../src/team-review-config.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { bindReviewInput } from "../src/team-review-input.js"
import { reviewRequestBudget } from "../src/team-review-recovery.js"
import { REVIEW_TOOLS_REFUSED } from "../src/team-budget.js"
import { partsModel } from "./fixtures/glb.js"
import { stopLocalTeam } from "../src/team-exit.js"
import { attachSession, attachedSessions, detachSession, finishTakeover, liveAttachment, readTakeover, requestTakeover } from "../src/team-attach.js"
import { HOST } from "../src/lock.js"
import { REPETITION_ERROR } from "../src/repetition.js"
import { mailStatus, readInbox, sendMail } from "../src/team-mail.js"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { CAPABILITIES, providerTimeouts, useRuntime } from "../src/engine/index.js"
import { cancelledBy } from "../src/cancel-record.js"
import { readTeamView } from "../src/team-view.js"
import { pruneTeamTasks } from "../src/team-cleanup.js"
import { takeWatchNotes, watchNotesQueued } from "../src/team-watch.js"
import { laneFile } from "../src/team-transport.js"
import { OUTAGE, outageCleared, outageFailed, outageModel, outageWait } from "../src/model-outage.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { teamStore } from "../src/team-store.js"
import { createTaskWorktree, runGit, taskScratch } from "../src/team-worktree.js"
import { admissionHooks } from "../src/team-admission-hooks.js"
import { addImage } from "../src/image-library.js"
import { solidPNG } from "./fixtures/solid-png.js"

// The team plugin's options exactly as a launch with a coder emits them.
const launched = (workspace) => buildConfig(teamRegistry(), "/tmp/registry.json", workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
const generation = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "x", messages: [] }) }

for (const kind of ["coder", "reviewer"]) test(`the assembled ${kind} Instance disposes its nested generation captures`, async (t) => {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const setup = kind === "coder" ? await team(t) : await reviewTask(t)
  const directory = kind === "coder" ? setup.coder.directory : setup.review.directory
  const frozen = kind === "coder" ? setup.task.snapshot.model : setup.review.reviewer.snapshot.model
  const plugin = await teamEventPlugin({ directory, client: {} }, launched(setup.workspace))
  t.after(() => plugin.dispose())
  const [providerID, id] = frozen.reference.split("/")
  const model = { providerID, id, api: { id: frozen.upstreamID, npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  const messages = [{ info: { id: "msg_nested", role: "user", sessionID: "ses_nested", model: { providerID, modelID: id } },
    parts: [{ id: "prt_nested", type: "text", text: "Private lifecycle evidence", sessionID: "ses_nested", messageID: "msg_nested" }] }]
  await plugin["experimental.chat.messages.transform"]({}, { messages })
  const first = { headers: {} }
  await plugin["chat.headers"]({ sessionID: "ses_nested", agent: "nurel-writer", message: { id: "msg_nested" }, model }, first)
  assert.equal(typeof first.headers["x-nurel-frame"], "string")
  await plugin.dispose()
  await plugin["experimental.chat.messages.transform"]({}, { messages })
  const late = { headers: {} }
  await plugin["chat.headers"]({ sessionID: "ses_nested", agent: "nurel-writer", message: { id: "msg_nested" }, model }, late)
  assert.equal(late.headers["x-nurel-frame"], undefined, "the nested generation lifecycle survives hookSpec composition")
})

test("a coder's assignment carries the reference lines of the library images its task names, never their pixels", async (t) => {
  const setup = await team(t)
  const reference = await addImage(setup.workspace, solidPNG(8, 8, [10, 20, 30]), { source: "pasted" })
  const coordinator = { sessionID: "ses_coord", directory: setup.workspace }
  const commit = "a".repeat(40)
  const registry = teamRegistry()
  registry.specialists["coder-b"] = { ...registry.specialists["glm-coder"] }
  const created = await setup.store.createTask({ snapshot: freezeTask(registry, "coder-b"), coordinator, title: "Settings page", prompt: `Match the settings page to ${reference.id} and IMG-ffffff.`, baseCommit: commit, baseTree: commit })
  await mkdir(created.worktree, { recursive: true })
  const bound = await setup.store.bindSession(created.id, { revision: created.revision, sessionID: "ses_images" })
  await setup.store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
  const plugin = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, buildConfig(registry, "/tmp/registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1])
  t.after(() => plugin.dispose())
  const notes = async (actor, kind) => (await Promise.allSettled(admissionHooks(await realpath(setup.workspace)).map((callback) => callback(actor, { id: `admission-${"1".repeat(32)}`, kind }, { signal: AbortSignal.timeout(5000) }))))
    .flatMap((result) => result.status === "fulfilled" && typeof result.value === "string" && result.value.includes("image library") ? [result.value] : [])
  const actor = await setup.store.actor({ sessionID: "ses_images", directory: created.worktree })
  const [note, ...more] = await notes(actor, "task")
  assert.deepEqual(more, [])
  assert.equal(note, `Images this task names, from the project's image library:\n[${reference.id} · pasted · caption pending · 8×8]\nIMG-ffffff: no image in this project's library has that id.`)
  assert.deepEqual(await notes(setup.coder, "task"), [], "a task naming no image carries no note")
  assert.deepEqual(await notes(actor, "mail"), [], "only the assignment")
})

// The runtime's Bash description calls its own temporary folder pre-approved, which a coder's
// permission refused: a coder has a scratch folder instead, made for its task, named in its assignment,
// fixes and conflict repairs, and named in place of that folder.
test("a coder has its scratch folder: made as its Instance starts, named in its admissions and in its Bash description", async (t) => {
  const setup = await team(t)
  const root = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, launched(setup.workspace))
  t.after(() => root.dispose())
  const notes = async (kind) => (await Promise.allSettled(admissionHooks(await realpath(setup.workspace)).map((callback) => callback(setup.coder, { id: `admission-${"1".repeat(32)}`, kind }, { signal: AbortSignal.timeout(5000) }))))
    .flatMap((result) => result.status === "fulfilled" && typeof result.value === "string" && result.value.includes("scratch folder") ? [result.value] : [])
  for (const kind of ["task", "fix", "conflict"]) assert.deepEqual(await notes(kind), [writerScratch(setup.task)])
  assert.deepEqual(await notes("mail"), [])
  assert.equal(writerScratch(setup.task), `Your scratch folder for temporary work outside the worktree: ${taskScratch(setup.task)}. Nothing in it is part of your candidate, and NurelCode empties it when the task ends.`)
  const coder = await teamEventPlugin({ directory: setup.coder.directory, client: {} }, launched(setup.workspace))
  t.after(() => coder.dispose())
  await coder.config({ provider: {}, agent: {} })
  assert.ok((await stat(taskScratch(setup.task))).isDirectory())
  const bash = { description: "Run a command.\n\nUse `/var/folders/x/T/runtime` for temporary work outside the workspace. This directory has already been created, already exists, and is pre-approved for external directory access.\n\nUsage notes." }
  await coder["tool.definition"]({ toolID: "bash" }, bash)
  assert.equal(bash.description, "Run a command.\n\nFor temporary work outside your worktree use your scratch folder, named in your assignment: NurelCode made it for this task and empties it when the task ends. Nothing else outside your worktree may be written. Set workdir for each folder. To visit sibling folders in one command, use separate (cd folder && command) groups. Avoid chaining cd .. because permissions resolve it from the starting folder.\n\nUsage notes.")
  const read = { description: "Read a file." }
  await coder["tool.definition"]({ toolID: "read" }, read)
  assert.equal(read.description, "Read a file.")
})

test("a review of a task that froze 3D assets carries each model's measures against its frozen target; other reviews carry none", async (t) => {
  const target = { id: "crate", role: "prop", phase: "base", size_m: 1, tris: 150, prims: 1, decodedMB: 0.3, ceiling: { tris: 300, prims: 2, decodedMB: 0.7 }, movers: [], assumptions: [] }
  const tables = async (setup) => {
    const plugin = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, launched(setup.workspace))
    t.after(() => plugin.dispose())
    const actor = { role: "reviewer", reviewID: setup.review.id }
    return (await Promise.allSettled(admissionHooks(await realpath(setup.workspace)).map((callback) => callback(actor, { id: `admission-${"2".repeat(32)}`, kind: "review" }, { signal: AbortSignal.timeout(5000) }))))
      .flatMap((result) => result.status === "fulfilled" && typeof result.value === "string" && result.value.startsWith("[3D assets]") ? [result.value] : [])
  }
  const frozen = await reviewTask(t, { assets: { manifestSha: "f".repeat(64), targets: { crate: target }, files: { crate: "src/api/crate.glb" } },
    candidateFiles: { "crate.glb": partsModel([{ name: "Crate", triangles: 120, size: [1, 1, 1] }]) } })
  const [table, ...more] = await tables(frozen)
  assert.deepEqual(more, [])
  assert.match(table, /\n- crate \(src\/api\/crate\.glb, prop, base phase\): within its ceilings\n  triangles 120 of the 150 target \(80%\), ceiling 300;/)
  assert.deepEqual(await tables(await reviewTask(t)), [], "a task without frozen assets")
})

// The review watchdog judges a reviewer's turn by its activity, as a coder's is judged (src/team-watch.js):
// a tool the reviewer runs is work until it ends, or fails, which never reaches afterTool.
test("a detached reviewer's tool is its turn's activity until it ends or fails", async (t) => {
  const { forgetCoder, turnActivity } = await import("../src/team-watch.js")
  const setup = await reviewTask(t)
  t.after(() => forgetCoder(setup.review.id))
  const reviewer = await teamEventPlugin({ directory: setup.review.directory, client: { session: {} } }, launched(setup.workspace))
  const view = { sessionID: "ses_review", callID: "call_view", tool: "workflow_review_view" }
  const before = turnActivity(setup.review.id)
  await reviewer["tool.execute.before"](view, { args: {} })
  assert.equal(turnActivity(setup.review.id).busy, true, "a running tool is work")
  await reviewer["tool.execute.after"]({ ...view, args: {} }, { title: "", output: "Seen", metadata: {} })
  const after = turnActivity(setup.review.id)
  assert.deepEqual([after.busy, after.mark > before.mark], [false, true], "its end is activity too")
  const read = { sessionID: "ses_review", callID: "call_read", tool: "read" }
  await reviewer["tool.execute.before"](read, { args: { filePath: "src/api/app.js" } })
  assert.equal(turnActivity(setup.review.id).busy, true)
  await reviewer.event({ event: { type: "message.part.updated", properties: { part: { type: "tool", tool: "read", sessionID: "ses_review", callID: "call_read", state: { status: "error" } } } } })
  assert.equal(turnActivity(setup.review.id).busy, false, "a call that failed ends")
})

test("detached reviewer reads default to bounded context while explicit ranges and diff pages stay intact", async (t) => {
  const setup = await reviewTask(t)
  const reviewer = await teamEventPlugin({ directory: setup.review.directory, client: { session: {} } }, launched(setup.workspace))
  assert.deepEqual(Object.keys(reviewer.tool).sort(), ["workflow_image_check", "workflow_image_find", "workflow_image_view", "workflow_lessons", "workflow_review_diff", "workflow_review_verdict", "workflow_review_view"], "only coders run workflow_task_test")
  const page = { args: { filePath: "src/account.js", offset: 137 } }
  await reviewer["tool.execute.before"]({ tool: "read" }, page)
  assert.deepEqual(page.args, { filePath: "src/account.js", offset: 137, limit: 200 })
  const wider = { args: { filePath: "src/account.js", offset: 137, limit: 900 } }
  await reviewer["tool.execute.before"]({ tool: "read" }, wider)
  assert.deepEqual(wider.args, { filePath: "src/account.js", offset: 137, limit: 900 })
  const patch = { args: { path: "src/account.js", offset: 8192 } }
  await reviewer["tool.execute.before"]({ tool: "workflow_review_diff" }, patch)
  assert.deepEqual(patch.args, { path: "src/account.js", offset: 8192 })
  const root = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  t.after(() => root.dispose())
  const main = { args: { filePath: "src/account.js", offset: 137 } }
  await root["tool.execute.before"]?.({ tool: "read" }, main)
  assert.deepEqual(main.args, { filePath: "src/account.js", offset: 137 })
})

test("awaitable exit reaches the assembled plugin and settles its provider lease before acknowledgement", async (t) => {
  const setup = await team(t)
  const reviewer = freezeReviewer(teamRegistry(), "code-review")
  reviewer.team.reconcile = "trust-disconnect"
  await setup.store.registerReviewer({ sessionID: "ses_exiting", directory: setup.workspace, agent: "code-review", snapshot: reviewer })
  await setup.store.admitReviewerJob({ sessionID: "ses_exiting", messageID: "msg_exiting" })
  const [providerID, modelID] = reviewer.model.reference.split("/")
  const client = { session: { messages: async () => ({ data: [{ info: { id: "ast_exiting", role: "assistant", sessionID: "ses_exiting", parentID: "msg_exiting", time: {}, providerID, modelID }, parts: [] }] }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose())
  const raw = { cancelled: false }
  const config = { provider: { lan: { options: { fetch: async () => new Response(new ReadableStream({ cancel() { raw.cancelled = true } }), { headers: { "content-type": "text/event-stream" } }) } } } }
  await hooks.config(config)
  await config.provider.lan.options.fetch(`${reviewer.model.provider.baseURL}/chat/completions`, { method: "POST",
    headers: { "x-nurel-team-session": "ses_exiting", "x-nurel-team-model": reviewer.model.reference, "x-nurel-team-user": "msg_exiting" },
    body: JSON.stringify({ model: reviewer.model.upstreamID, id_slot: 1, stream: true, messages: [] }) })
  assert.equal(await stopLocalTeam(setup.workspace), true)
  assert.equal(raw.cancelled, true)
  const lanes = await setup.store.records("lanes").list()
  const lane = await setup.store.records("lanes").read(lanes[0])
  assert.equal(lane.leases.length, 0)
  assert.equal(lane.completed.length, 1)
  const late = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => late.dispose())
  const configAfterExit = { provider: { lan: { options: { fetch: async () => assert.fail("Late instance dispatched after exit") } } } }
  await late.config(configAfterExit)
  await assert.rejects(configAfterExit.provider.lan.options.fetch(`${reviewer.model.provider.baseURL}/chat/completions`, generation), /stopping/)
})

test("only the step's own main decides a production step with workflow_production_review, and the first decision counts", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  const { createAction, readAction } = await import("../src/production-records.js")
  const record = await createAction(setup.workspace, { kind: "command", requester: { role: "coder", agent: setup.task.agent, taskID: setup.task.id, title: setup.task.title, sessionID: "ses_coder", callID: "call_1" },
    coordinator: setup.coordinator.sessionID, action: { command: "kubectl apply -f k8s/", cwd: setup.task.worktree }, risk: { level: "production", category: "deploy", reason: "kubectl apply changes a Kubernetes cluster" }, binding: "b", policy: "p" })
  await assert.rejects(hooks.tool.workflow_production_review.execute({ id: record.id, decision: "approve", reason: "fine" }, { sessionID: "ses_coder" }), /Only main decides/)
  const decided = JSON.parse(await hooks.tool.workflow_production_review.execute({ id: record.id, decision: "deny", reason: "The cluster is mid-upgrade" }, { sessionID: setup.coordinator.sessionID }))
  assert.deepEqual([decided.state, (await readAction(setup.workspace, record.id)).decision.reason], ["denied", "The cluster is mid-upgrade"])
  await assert.rejects(hooks.tool.workflow_production_review.execute({ id: record.id, decision: "approve", reason: "on second thought" }, { sessionID: setup.coordinator.sessionID }), /already denied/)
})

test("only a coordinator user at the canonical root can acquire task management authority", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  assert.deepEqual(Object.keys(hooks.tool).sort(), ["workflow_commit_main", "workflow_git_init", "workflow_production_review", "workflow_reward", "workflow_task_budget", "workflow_task_cancel", "workflow_task_integrate", "workflow_task_paths", "workflow_task_preview", "workflow_task_resume", "workflow_task_review", "workflow_task_start", "workflow_task_status", "workflow_task_stop", "workflow_task_tier", "workflow_team_guide", "workflow_team_stats"])
  assert.match(await hooks.tool.workflow_team_stats.execute({ days: 1 }, { sessionID: "ses_new" }), /Team cost from .* \(1 day\)/)
  const context = { sessionID: "ses_new" }
  const user = { message: { id: "msg_new", role: "user" }, parts: [] }
  await hooks["chat.message"]({ agent: "code-review", ...context }, user)
  await assert.rejects(hooks.tool.workflow_task_status.execute({}, context), /actor|session/i)
  await assert.rejects(hooks.tool.workflow_task_preview.execute({ tasks: [setup.task.id], check: "combine" }, context), /actor|session|Main/i)
  await hooks["chat.message"](context, user)
  await assert.rejects(hooks.tool.workflow_task_status.execute({}, context), /actor|session/i, "missing identity does not become main")
  await hooks["chat.message"](context, { ...user, message: { ...user.message, agent: "unknown" } })
  await assert.rejects(hooks.tool.workflow_task_status.execute({}, context), /actor|session/i, "a resolved unknown agent does not become main")
  await hooks["chat.message"]({ agent: "code-review", ...context }, { ...user, message: { ...user.message, agent: "nurel" } })
  await assert.rejects(hooks.tool.workflow_task_status.execute({}, context), /actor|session/i, "an explicit reviewer never becomes main through fallback")
  await assert.rejects(hooks["chat.message"]({ sessionID: setup.coder.sessionID }, { ...user, message: { ...user.message, agent: "nurel" } }),
    /different actor identity|belongs to a task/, "a coder identity cannot be promoted at the root")
  await hooks["chat.message"]({ agent: "nurel", ...context }, { ...user, message: { ...user.message, role: "assistant" } })
  await assert.rejects(hooks.tool.workflow_task_status.execute({}, context), /actor|session/i)
  await hooks["chat.message"](context, { ...user, message: { ...user.message, agent: "nurel" } })
  assert.deepEqual(JSON.parse(await hooks.tool.workflow_task_status.execute({}, context)).map((task) => [task.id, task.heldBy]), [[setup.task.id, setup.coordinator.sessionID]],
    "another session's task shows as held, with whom")
  await assert.rejects(hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, context), /different coordinator/)
  await assert.rejects(hooks.tool.workflow_task_resume.execute({ task_id: setup.task.id }, context), /different coordinator/)
  await assert.rejects(hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id }, context), /different coordinator/)
  assert.equal((await setup.store.actor({ sessionID: context.sessionID, directory: setup.workspace })).role, "coordinator")
  assert.deepEqual(await setup.store.records("attached").list(), [], "registration creates no UI attachment")
})

test("a later main session releases an earlier one's interrupted task only once nothing shows that session active", async (t) => {
  const setup = await team(t)
  const holder = setup.coordinator.sessionID
  // The holder was last active ten minutes ago: quiet time alone never hands its tasks over.
  const sessions = { status: async () => ({ data: {} }) }
  const client = { session: { status: (...args) => sessions.status(...args), get: async () => ({ data: { id: holder, time: { updated: Date.now() - 600000 } } }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const context = { sessionID: "ses_new" }
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  const cancel = () => hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id }, context)
  sessions.status = async () => ({ data: { [holder]: { type: "busy" } } })
  await assert.rejects(cancel(), /still active \(a turn of it is running\)/, "a task stays with a session whose turn runs")
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted" })
  for (const failure of [async () => { throw new Error("transport closed") }, async () => ({ error: { name: "UnknownError" } })]) {
    sessions.status = failure
    await assert.rejects(cancel(), /still active \(its session status in this NurelCode process could not be read\)/, "a failed status read is no evidence")
  }
  sessions.status = async () => {
    // The holder resumes its task while it is being looked at.
    sessions.status = async () => ({ data: {} })
    const latest = await setup.store.task(setup.task.id)
    await setup.store.transition(latest.id, { revision: latest.revision, state: latest.state, phase: "executing" })
    return { data: {} }
  }
  await assert.rejects(cancel(), /changed while it was being released/, "a task the holder resumed meanwhile stays with it")
  assert.equal((await setup.store.task(setup.task.id)).state, "running")
  const resumed = await setup.store.task(setup.task.id)
  await setup.store.transition(resumed.id, { revision: resumed.revision, state: resumed.state, phase: "interrupted" })
  // A terminal UI shows the holder, however long it has been quiet.
  await attachSession(setup.store, holder)
  await assert.rejects(cancel(), /^Error: Task belongs to a different coordinator: main session ses_coord holds it and is still active \(a terminal UI in this NurelCode process shows it\)\. Manage it from that session \(the user can switch to it with \/earlier\); once no terminal UI shows it and no other NurelCode process runs its work, act on it here as your own with the same tool\./)
  await detachSession(setup.store)
  const result = JSON.parse(await cancel())
  assert.deepEqual([result.state, result.cancelled, result.releasedFrom], ["cancelled", true, setup.coordinator.sessionID])
  // Nothing runs its coder, so the release tries to save its uncommitted work; this fixture has no real
  // worktree to commit in, and the note says so and how a new task still gets the work.
  assert.equal(typeof result.saved.error, "string")
  assert.equal(result.note, `Its uncommitted work could not be saved (${result.saved.error}), so for now it is only in its worktree, which no coder can read; its committed work is on branch ${setup.task.branch}. `
    + `Start the new task with continue_from: "${setup.task.id}": if nothing runs the old coder by then, NurelCode saves that work first and brings it in with the rest.`)
  const released = await setup.store.task(setup.task.id)
  assert.equal(released.worktree, setup.task.worktree, "its private work stays")
  assert.deepEqual(cancelledBy({ state: released.state, error: released.lastError }), { label: "released · earlier session" }, "the task records that a later session released it")
})

test("starting work for a coder an earlier session left interrupted releases that task first", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted" })
  const userMessage = { info: { id: "msg_new", sessionID: "ses_new", role: "user" }, parts: [{ id: "prt_new", sessionID: "ses_new", messageID: "msg_new", type: "text", text: "Continue on the earlier branch" }] }
  const assistantMessage = { info: { id: "msg_new_a", sessionID: "ses_new", role: "assistant", parentID: "msg_new", agent: "nurel" }, parts: [] }
  const transcript = [userMessage, assistantMessage]
  const client = { session: { status: async () => ({ data: {} }), get: async () => ({ error: { name: "NotFoundError" } }),
    message: async (args) => ({ data: transcript.find((message) => message.info.id === args.path.messageID) }),
    messages: async () => ({ data: transcript }) } }
  // Placement reads the registry: the coder it chooses is the named one, so its task is released.
  const filename = path.join(setup.workspace, "workflow.json")
  await writeFile(filename, JSON.stringify(teamRegistry()))
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, { ...launched(setup.workspace), registry: filename })
  t.after(() => hooks.dispose?.())
  const context = { sessionID: "ses_new", messageID: "msg_new_a" }
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_new" }, { message: userMessage.info, parts: userMessage.parts })
  // This bare repository cannot set up the new worktree; the coder is free all the same.
  await hooks.tool.workflow_task_start.execute({ agent: current.agent, title: "Continue", prompt: "Build on the earlier branch" }, context)
    .catch((error) => assert.doesNotMatch(error.message, /active task already exists/))
  const released = await setup.store.task(setup.task.id)
  assert.deepEqual(cancelledBy({ state: released.state, error: released.lastError }), { label: "released · earlier session" })
})

// Another real NurelCode-like process on this machine that holds a main session's work through the
// team's own APIs: "attach:SESSION" shows a session in its terminal UI, "claim:TASK" claims a task's
// coder runner, and "claim-release:TASK" claims it and lets it go idle, as a finished turn does. It
// runs until stop() and resolves once it holds everything.
async function otherProcess(t, workspace, actions) {
  const module = (name) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href)
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { teamStore } = await import(${module("team-store.js")})
    const { createTaskRunner } = await import(${module("team-runner.js")})
    const { attachSession } = await import(${module("team-attach.js")})
    const store = await teamStore(${JSON.stringify(workspace)})
    const runner = createTaskRunner(store)
    for (const [kind, id] of ${JSON.stringify(actions)}.map((action) => action.split(":"))) {
      if (kind === "attach") await attachSession(store, id)
      if (kind === "attach") continue
      const claimed = await runner.acquire(id)
      if (!claimed.acquired) throw new Error("not claimed: " + claimed.reason)
      if (kind === "claim-release") await runner.release(claimed.ticket)
    }
    process.stdout.write("ready\\n")
    process.stdin.on("end", () => process.exit(0))
    process.stdin.resume()`], { stdio: ["pipe", "pipe", "inherit"] })
  t.after(() => child.kill())
  const exited = once(child, "exit")
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => { if (String(chunk).includes("ready")) resolve() })
    exited.then(([code]) => reject(new Error(`the other process exited with ${code} before it held its work`)))
  })
  return { pid: child.pid, stop: async () => { child.stdin.end(); await exited } }
}

test("a held task stays with its holder while another live NurelCode process claims its coder or shows that session, for cancel and resume, and is acted on once that process exits", { timeout: 60000 }, async (t) => {
  const setup = await team(t)
  const other = await peer(setup.store, "coder-b")
  for (const id of [setup.task.id, other.task.id]) {
    const current = await setup.store.task(id)
    await setup.store.transition(id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The coder's turn stopped" })
  }
  // This process's runtime knows nothing of the holder: it is absent from the status map and the lookup fails.
  const client = { session: { status: async () => ({ data: {} }), get: async () => ({ error: { name: "NotFoundError" } }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const context = { sessionID: "ses_new" }
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  const cancel = () => hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id }, context)
  const resume = () => hooks.tool.workflow_task_resume.execute({ task_id: other.task.id }, context)
  const refused = (why) => new RegExp(`^Error: Task belongs to a different coordinator: main session ${setup.coordinator.sessionID} holds it and is still active \\(${why}\\)\\. `)
  const showing = await otherProcess(t, setup.workspace, [`attach:${setup.coordinator.sessionID}`])
  for (const call of [cancel, resume]) await assert.rejects(call(), refused(`a terminal UI in NurelCode process ${showing.pid} shows it`))
  await showing.stop()
  const running = await otherProcess(t, setup.workspace, [`claim:${setup.task.id}`])
  for (const call of [cancel, resume]) await assert.rejects(call(), refused(`NurelCode process ${running.pid}, which ran its coder for ${setup.task.id}, is still running`))
  assert.deepEqual([(await setup.store.task(setup.task.id)).state, (await setup.store.task(other.task.id)).phase], ["running", "interrupted"], "nothing changed")
  await running.stop()
  // The process that ran the coder has exited: nothing runs the holder's work any more.
  assert.equal(JSON.parse(await resume()).started, true)
  const released = JSON.parse(await cancel())
  assert.deepEqual([released.state, released.cancelled, released.releasedFrom], ["cancelled", true, setup.coordinator.sessionID])
})

// The root plugin of a team whose task main merges or cancels with its tools, and settle(), which
// lets the root finish what that leaves it and stops it before the test ends: the merge's own drain
// runs on in the background, and the merged task is retired (its worktree cleaned up) in the root's
// next pass, both writing in the team's folder, which the fixture removes once the test is over.
async function settlingRoot(t, setup, sessionID) {
  const passes = []
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client, onReconcile: (pass) => passes.push(pass) }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const settle = async () => {
    // Showing main's session starts a pass, whose drain runs after any drain main's tools started.
    const before = passes.length
    await attachSession(setup.store, sessionID)
    const until = Date.now() + 15000
    while (passes.length === before && Date.now() < until) await setTimeout(50)
    assert.ok(passes.length > before, "showing main's session started a root pass")
    await Promise.allSettled(passes)
    // Disposal stops new passes and joins a running one.
    await hooks.dispose()
    await Promise.allSettled(passes)
  }
  return { hooks, settle }
}

test("a held ready task is not merged while another live NurelCode process ran its coder, and merges once that process exits", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { merge: "manual" })
  setup.client.session.get = async () => ({ error: { name: "NotFoundError" } })
  const context = { sessionID: "ses_new" }
  const { hooks, settle } = await settlingRoot(t, setup, context.sessionID)
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  // Its coder's turn in that process has ended (idle), but the process lives on, and so may its main session.
  const running = await otherProcess(t, setup.workspace, [`claim-release:${setup.task.id}`])
  for (const call of [() => hooks.tool.workflow_task_integrate.execute({ task_id: setup.task.id }, context),
    () => hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id, reason: "Not wanted" }, context)])
    await assert.rejects(call(), new RegExp(`still active \\(NurelCode process ${running.pid}, which ran its coder for ${setup.task.id}, is still running\\)\\. Manage it from that session`))
  assert.equal(await setup.store.records("integration-queue").read(`${setup.task.id}.json`), undefined, "nothing was queued")
  await running.stop()
  assert.equal(JSON.parse(await hooks.tool.workflow_task_integrate.execute({ task_id: setup.task.id }, context)).queued, true)
  const until = Date.now() + 60000
  while ((await setup.store.task(setup.task.id)).state !== "merged" && Date.now() < until) await setTimeout(50)
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  await settle()
})

test("a later main session merges a ready task an earlier session still holds once no terminal UI shows that session, never while one does", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t, { merge: "manual" })
  const holder = setup.coordinator.sessionID
  setup.client.session.get = async () => ({ data: { id: holder, time: { updated: Date.now() } } })
  const context = { sessionID: "ses_new" }
  const { hooks, settle } = await settlingRoot(t, setup, context.sessionID)
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  // A terminal UI shows the holder, which was active a moment ago: it still manages its task.
  await attachSession(setup.store, holder)
  for (const call of [() => hooks.tool.workflow_task_integrate.execute({ task_id: setup.task.id }, context),
    () => hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id, reason: "Not wanted" }, context)]) {
    const refusal = await call().then(() => assert.fail("a live holder's task was managed from another session"), (error) => error.message)
    assert.match(refusal, new RegExp(`main session ${holder} holds it and is still active \\(a terminal UI in this NurelCode process shows it\\)`))
    assert.match(refusal, /Manage it from that session.*once no terminal UI shows it and no other NurelCode process runs its work, act on it here as your own.*never merge its branch by hand/)
  }
  assert.equal(await setup.store.records("integration-queue").read(`${setup.task.id}.json`), undefined, "nothing was queued")
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  // No terminal UI shows the holder any more and nothing else runs its work: the new main merges the
  // reviewed candidate with its own tool.
  await detachSession(setup.store)
  const queued = JSON.parse(await hooks.tool.workflow_task_integrate.execute({ task_id: setup.task.id }, context))
  assert.deepEqual([queued.taskID, queued.queued], [setup.task.id, true])
  const until = Date.now() + 60000
  while ((await setup.store.task(setup.task.id)).state !== "merged" && Date.now() < until) await setTimeout(50)
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.equal(await setup.git(["rev-parse", "HEAD^{tree}"]), setup.task.candidate.tree, "the exact reviewed candidate landed")
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.type === "note" && entry.task === setup.task.id
    && entry.detail === `Main session ses_new acts for main session ${holder}, which holds this ready task and is no longer active: workflow_task_integrate`))
  await settle()
  assert.ok((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).cleanup, "the root retired the merged task before it stopped")
})

test("a later main session cancels a submitted task an earlier session that is gone still holds, with its reason", async (t) => {
  const setup = await rebaseTask(t, { merge: "manual" })
  setup.client.session.get = async () => ({ error: { name: "NotFoundError" } })
  const context = { sessionID: "ses_new" }
  const { hooks, settle } = await settlingRoot(t, setup, context.sessionID)
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  assert.match(JSON.parse(await hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id }, context)).reason, /reason/, "submitted work needs a reason, as for its owner")
  const result = JSON.parse(await hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id, reason: "The exterior moves to a new task" }, context))
  assert.deepEqual([result.state, result.cancelled], ["cancelled", true])
  const cancelled = await setup.store.task(setup.task.id)
  assert.deepEqual(cancelledBy({ state: cancelled.state, error: cancelled.lastError }), { label: "cancelled by main", reason: "The exterior moves to a new task" })
  await settle()
})

test("a later main session resumes an earlier session's interrupted task once that session is gone, and follows it", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The nurelcode process that ran this coder exited" })
  const client = { session: { status: async () => ({ data: {} }), get: async () => ({ error: { name: "NotFoundError" } }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const context = { sessionID: "ses_new" }
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  const listed = JSON.parse(await hooks.tool.workflow_task_status.execute({}, context)).find((task) => task.id === setup.task.id)
  assert.match(listed.note, /workflow_task_resume continues it from here/, "the held list names the way on")
  const resumed = JSON.parse(await hooks.tool.workflow_task_resume.execute({ task_id: setup.task.id }, context))
  assert.deepEqual([resumed.taskID, resumed.started], [setup.task.id, true], "its coder resumes on its own native session")
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.type === "note" && entry.task === setup.task.id
    && entry.detail === `Main session ses_new acts for main session ${setup.coordinator.sessionID}, which holds this running task and is no longer active: workflow_task_resume`))
  assert.equal(JSON.parse(await hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, context)).id, setup.task.id, "its status reads from here too")
})

test("releasing an earlier session's interrupted task saves its uncommitted work on its branch, and the result's note names the commit and continue_from", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-release-")))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  for (const args of [["init", "-q"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@nurel.invalid"]]) await runGit(workspace, args)
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/account.js"), "base\n")
  await runGit(workspace, ["add", "."])
  await runGit(workspace, ["commit", "-qm", "base"])
  const oid = async (value) => (await runGit(workspace, ["rev-parse", value])).toString().trim()
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_coord", directory: workspace }
  await store.registerCoordinator(coordinator)
  const created = await store.createTask({ snapshot: freezeTask(teamRegistry(), "glm-coder"), coordinator, title: "API", prompt: "Build it", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, created)
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_coder" })
  await store.transition(bound.id, { revision: bound.revision, state: "running", phase: "interrupted" })
  await writeFile(path.join(created.worktree, "src/api/account.js"), "unsaved\n")
  // The earlier session is gone, and no NurelCode process runs the coder.
  const client = { session: { status: async () => ({ data: {} }), get: async () => ({ error: { name: "NotFoundError" } }) } }
  const hooks = await teamEventPlugin({ directory: workspace, client }, launched(workspace))
  t.after(() => hooks.dispose?.())
  const context = { sessionID: "ses_new" }
  await hooks["chat.message"]({ agent: "nurel", ...context }, { message: { id: "msg_new", role: "user" }, parts: [] })
  const result = JSON.parse(await hooks.tool.workflow_task_cancel.execute({ task_id: created.id }, context))
  const commit = await oid(created.branch)
  assert.deepEqual(result.saved, { commit, files: ["src/api/account.js"], outside: [] })
  assert.equal(await oid(`${commit}^`), created.baseCommit)
  assert.equal(result.note, `Its uncommitted work was saved as commit ${commit.slice(0, 12)} on branch ${created.branch}; start the new task with continue_from: "${created.id}", or tell the coder to build on ${created.branch}.`)
})

test("a council member's user turn as main's agent never registers its session as a coordinator", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  await setup.store.registerCouncil({ sessionID: "ses_fork", directory: setup.workspace, snapshot: councilSnapshot() })
  await hooks["chat.message"]({ sessionID: "ses_fork" }, { message: { id: "msg_1", role: "user", agent: "nurel" }, parts: [] })
  assert.equal((await setup.store.actor({ sessionID: "ses_fork", directory: setup.workspace })).role, "council")
})

test("the owning coordinator cancels its task through the root tool and keeps the private work", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const result = JSON.parse(await hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID }))
  assert.deepEqual([result.taskID, result.state, result.cancelled], [setup.task.id, "cancelled", true])
  const task = await setup.store.task(setup.task.id)
  assert.deepEqual([task.state, task.lastError], ["cancelled", "Cancelled by coordinator; private work retained"])
  assert.equal(task.worktree, setup.task.worktree)
})

test("a task that ends adds its outcome to the team's record, which the next launch reads", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  await hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id }, { sessionID: setup.coordinator.sessionID })
  // A terminal UI shows the coordinator; the second pass starts after the cancel, whatever pass the first joined.
  await attachSession(setup.store, setup.coordinator.sessionID)
  for (const pass of [1, 2]) await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID, pass } } })
  // The root records it in the background; time-based, so a loaded machine only slows the wait.
  const until = Date.now() + 30000
  while (!await setup.store.records("outcomes").read(`${setup.task.id}.json`) && Date.now() < until) await setTimeout(10)
  assert.equal((await setup.store.records("outcomes").read(`${setup.task.id}.json`))?.outcome, "cancelled")
  assert.deepEqual((await setup.store.records("learned").read("outcomes.json")).outcomes.map((outcome) => outcome.taskID), [setup.task.id])
})

test("a reward without a kind is refused, and main hears once with its next message that a damaged standing ledger was set aside, with a toast", async (t) => {
  const setup = await team(t)
  const filename = path.join(setup.workspace, "workflow.json")
  await writeFile(filename, JSON.stringify(teamRegistry()))
  const toasts = []
  const client = { session: { status: async () => ({ data: {} }) }, tui: { showToast: async (toast) => { toasts.push(toast.body) } } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, { ...launched(setup.workspace), registry: filename })
  t.after(() => hooks.dispose?.())
  const main = { sessionID: setup.coordinator.sessionID }
  await assert.rejects(hooks.tool.workflow_reward.execute({ agent: "glm-coder", task_id: setup.task.id, reason: "Left debug logging in the request handler" }, main),
    /Say which this is with kind: "reward" for a behaviour the user rewards, or "concern" for poor work/)
  assert.equal(await setup.store.records("standing").read("ledger.json"), undefined, "nothing was written")
  // A ledger an earlier version wrote with an entry that has no kind.
  await mkdir(path.join(setup.store.directory, "standing"), { recursive: true })
  await writeFile(path.join(setup.store.directory, "standing", "ledger.json"), JSON.stringify({ version: 1, entries: [{ at: 1, agent: "code-review", task: setup.task.id, title: "API", reason: "Chased two cross-task problems", by: "ses_coord" }] }))
  const send = async (id) => {
    const output = { message: { id, role: "user" }, parts: [{ id: "prt_0123456789abSOMERANDOMID01", type: "text", text: "continue" }] }
    await hooks["chat.message"]({ agent: "nurel", ...main, messageID: id }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  const first = await send("msg_first")
  assert.ok(first.some((text) => new RegExp(`^The standing ledger \\(your rewards and concerns\\) had 1 entry that was not whole, .*Not kept: code-review on ${setup.task.id} \\(no kind\\)\\.`).test(text)), JSON.stringify(first))
  for (let attempt = 0; attempt < 50 && !toasts.length; attempt++) await setTimeout(10)
  assert.deepEqual(toasts.map((toast) => [toast.title, toast.variant]), [["NurelCode", "warning"]])
  assert.match(toasts[0].message, /^The standing ledger had 1 entry that was not whole; it was set aside \(kept at \.nurel\/team\/damaged\/\d+-ledger\.json\)/)
  assert.ok(!(await send("msg_second")).some((text) => /standing ledger/.test(text)), "told once")
  assert.equal(toasts.length, 1)
})

test("main's cancel reason is recorded on the task, so its details say who ended it and why", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  await hooks.tool.workflow_task_cancel.execute({ task_id: setup.task.id, reason: "  The plan changed: build it in src/api instead  " }, { sessionID: setup.coordinator.sessionID })
  const task = await setup.store.task(setup.task.id)
  assert.equal(task.lastError, "Cancelled by coordinator; private work retained. Reason: The plan changed: build it in src/api instead")
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID, taskIDs: [setup.task.id] })
  assert.deepEqual(cancelledBy(view.tasks.find((row) => row.id === setup.task.id)), { label: "cancelled by main", reason: "The plan changed: build it in src/api instead" })
  assert.ok((await readTeamLog(setup.store.directory)).some((row) => row.type === "note" && /^Cancel reason \(\w+\): The plan changed/.test(row.detail)), "the team log keeps it too")
})

// Team settings that cannot be read: a corrupt registry file, as loadRegistry refuses it.
async function unreadableRegistry(setup) {
  const registry = path.join(setup.workspace, "registry.json")
  await writeFile(registry, "{ \"version\": 1, ")
  return { ...launched(setup.workspace), registry }
}
// The ceiling last confirmed for the task (team maxSteps 96, maxContinuations 0), as its budget record keeps it.
const confirmed = (setup) => setup.store.records("budgets").write(`${setup.task.id}.json`, { version: 1, taskID: setup.task.id, snapshotDigest: setup.task.snapshotDigest,
  ceiling: { ...budgetCeiling({ team: { maxSteps: 96, maxContinuations: 0 } }), at: Date.now() } })

test("with team settings that cannot be read, task status shows the limits the guard holds the task to, its confirmed ceiling named as last confirmed, and a budget change waits", async (t) => {
  const setup = await team(t)
  await confirmed(setup)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, await unreadableRegistry(setup))
  t.after(() => hooks.dispose())
  const context = { sessionID: setup.coordinator.sessionID }
  const status = JSON.parse(await hooks.tool.workflow_task_status.execute({ task_id: setup.task.id }, context))
  assert.equal(status.budget.continuations, 4, "its own budget still says 4")
  assert.equal(status.limits.continuations, "0 of 0 used (workflow_task_budget continuations, up to team maxContinuations 0 (last confirmed), which holds this task's 4 to 0)")
  assert.match(status.limits.steps, /up to team maxSteps 96 \(last confirmed\)\)/)
  assert.match(status.limits.ceiling, /^NurelCode could not read the team settings \(.*JSON.*\), so the task is held to the last ceiling NurelCode confirmed for it, at [\d-]+ [\d:]+ UTC: team maxSteps 96, maxContinuations 0\.$/)
  // A change it cannot check against the user's ceiling changes nothing, and says why.
  const refused = JSON.parse(await hooks.tool.workflow_task_budget.execute({ task_id: setup.task.id, continuations: 3 }, context))
  assert.equal(refused.changed, false)
  assert.match(refused.reason, /^NurelCode could not read the team settings .* maxContinuations 0\. A budget change cannot be checked against the user's ceiling now, so nothing changed\. Ask the user to check the team settings/)
  assert.equal((await setup.store.records("budgets").read(`${setup.task.id}.json`)).continuations, undefined, "nothing changed")
  // The team view holds its continuations to the confirmed ceiling as well.
  const view = await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID, taskIDs: [setup.task.id] })
  assert.equal(view.tasks.find((row) => row.id === setup.task.id).budget.continuations, 0)
})

test("with team settings that cannot be read, a coder's runtime step limit backs up its budget at its confirmed maxSteps, else at its own steps, never at the default", async (t) => {
  const setup = await team(t)
  const options = await unreadableRegistry(setup)
  const writerSteps = async () => {
    const hooks = await teamEventPlugin({ directory: setup.coder.directory, client: {} }, options)
    const config = {}
    await hooks.config(config).finally(() => hooks.dispose())
    return config.agent["nurel-writer"].steps
  }
  assert.equal(setup.task.snapshot.bounds.steps, 40)
  assert.equal(await writerSteps(), 40, "no ceiling confirmed for it: its own steps")
  await confirmed(setup)
  assert.equal(await writerSteps(), 96, "its confirmed team maxSteps")
})

test("the root routes every provider through the team scheduler and names each request's session, model and user", async (t) => {
  const setup = await team(t)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, launched(setup.workspace))
  const sent = []
  const config = { provider: { lan: { options: { fetch: async (url) => { sent.push(String(url)); return Response.json({ data: [] }) } } }, other: {} } }
  await hooks.config(config)
  for (const provider of Object.values(config.provider))
    await assert.rejects(provider.options.fetch("http://192.168.231.21:8080/v1/chat/completions", generation), /native session identity/)
  await config.provider.lan.options.fetch("http://192.168.231.21:8080/v1/models")
  assert.deepEqual(sent, ["http://192.168.231.21:8080/v1/models"], "only the non-generation read reached the provider")
  const output = { headers: {} }
  await hooks["chat.headers"]({ sessionID: "ses_coord", model: { providerID: "lan", id: "glm" }, message: { id: "msg_1" } }, output)
  assert.deepEqual(output.headers, { "x-nurel-team-session": "ses_coord", "x-nurel-team-model": "lan/glm", "x-nurel-team-user": "msg_1" })
})

// 1.19 also bounds the wait for headers from when it calls the fetch; that bound moves to the send
// too, and the bound between chunks, which starts with the response, stays with the runtime.
for (const version of ["1.19.3", "1.19.4"]) test(`a provider's request timeout starts when the request is sent, never while it waits for its lane (runtime ${version})`, async (t) => {
  useRuntime(version)
  t.after(() => useRuntime(undefined))
  const setup = await team(t)
  const reviewer = freezeReviewer(teamRegistry(), "code-review")
  const sessions = ["ses_r1", "ses_r2", "ses_r3"]
  for (const sessionID of sessions) {
    await setup.store.registerReviewer({ sessionID, directory: setup.workspace, agent: "code-review", snapshot: reviewer })
    await setup.store.admitReviewerJob({ sessionID, messageID: `msg_${sessionID}` })
  }
  const [providerID, modelID] = reviewer.model.reference.split("/")
  const client = { session: { async messages(request) {
    return { data: [{ info: { id: `ast_${request.path.id}`, role: "assistant", sessionID: request.path.id, parentID: `msg_${request.path.id}`, time: {}, providerID, modelID }, parts: [] }] }
  } } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  // Queue polling never holds a process open by itself; the runtime's server does.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const sent = []
  const raw = async (_url, init) => {
    const index = sent.push(Date.now()) - 1
    // The first request holds the reviewer's lane; the last never answers and must time out.
    if (index === 2) return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
    await setTimeout(index === 0 ? 400 : 100)
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
  }
  const config = { provider: { lan: { options: { fetch: raw, ...providerTimeouts(300) } } } }
  await hooks.config(config)
  assert.equal(config.provider.lan.options.timeout, false, "OpenCode starts no clock before the queue")
  assert.deepEqual([config.provider.lan.options.headerTimeout, config.provider.lan.options.chunkTimeout], [false, 300])
  const request = (sessionID) => config.provider.lan.options.fetch(`${reviewer.model.provider.baseURL}/chat/completions`, { method: "POST",
    headers: { "content-type": "application/json", "x-nurel-team-session": sessionID, "x-nurel-team-model": reviewer.model.reference, "x-nurel-team-user": `msg_${sessionID}` },
    body: JSON.stringify({ model: reviewer.model.upstreamID, id_slot: 1, stream: true, messages: [{ role: "user", content: "go" }] }) }).then((response) => response.text())
  const started = Date.now()
  const [first, queued] = await Promise.all([request("ses_r1"), request("ses_r2")])
  assert.match(first + queued, /ok[\s\S]*ok/)
  assert.ok(sent[1] - sent[0] >= 380 && Date.now() - started > 450, `the queued request waited past its own timeout and still completed (${sent.map((at) => at - started)})`)
  const timedOut = Date.now()
  await assert.rejects(request("ses_r3"), /timeout|aborted/i)
  assert.ok(Date.now() - timedOut >= 280, "an unanswered request is still bounded by the provider timeout")
})

test("a coder Instance runs only its frozen model and agent, routed through the scheduler, with frozen effort and output", async (t) => {
  const setup = await team(t)
  const coder = await teamEventPlugin({ directory: setup.coder.directory, client: {} }, launched(setup.workspace))
  assert.deepEqual(Object.keys(coder.tool).sort(), ["workflow_conflict_remove", "workflow_image_check", "workflow_image_find", "workflow_image_view", "workflow_lessons", "workflow_review_request", "workflow_task_commit", "workflow_task_done", "workflow_task_test", "workflow_task_tier_request"])
  await assert.rejects(coder["chat.message"]({ agent: "nurel", sessionID: "ses_new" }, { message: { id: "msg_new", role: "user" }, parts: [] }), /actor|session/i)
  const config = { provider: { root: { options: {} } }, agent: { nurel: {} } }
  await coder.config(config)
  const frozen = setup.task.snapshot.model
  assert.equal(config.model, frozen.reference)
  assert.equal(config.default_agent, "nurel-writer")
  assert.equal(config.agent["nurel-writer"].prompt, writerSystem(setup.task), "the task's frozen system is the coder's whole prompt, never the runtime's own")
  for (const provider of Object.values(config.provider))
    await assert.rejects(provider.options.fetch("http://192.168.231.21:8080/v1/chat/completions", generation), /native session identity/)
  const params = { options: {} }
  await coder["chat.params"]({ model: { providerID: frozen.providerID, id: frozen.alias } }, params)
  assert.equal(params.maxOutputTokens, frozen.provider.models[frozen.alias].generation?.maxOutputTokens)
})

test("a reviewer Instance's prompt is its review's frozen system, never the runtime's own", async (t) => {
  const setup = await reviewTask(t)
  const reviewer = await teamEventPlugin({ directory: setup.review.directory, client: { session: {} } }, launched(setup.workspace))
  t.after(() => reviewer.dispose())
  const config = { provider: {}, agent: {} }
  await reviewer.config(config)
  assert.equal(config.agent[setup.review.reviewer.agent].prompt, reviewerSystem(setup.review))
})

// At its budget (its reviewer's steps of model requests) a reviewer is asked for its verdict; a tool it
// calls past it other than the verdict and team mail is refused, so it publishes before the runtime's
// own step limit takes its tools away.
test("a reviewer Instance past its review's budget runs only the verdict and team mail", async (t) => {
  const setup = await reviewTask(t)
  const execution = createReviewExecution(setup.store)
  const acquired = await execution.acquire(setup.review.id)
  t.after(() => execution.release(acquired.ticket, { interrupted: true }).catch(() => {}))
  await setup.state("reviewing")
  const session = { ...(await execution.beginCreation(acquired.ticket)).intent, id: "ses_review" }
  await execution.confirmSession(acquired.ticket, session)
  await setup.store.registerReviewer({ sessionID: session.id, directory: session.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  await execution.admit(acquired.ticket, { text: "Review this exact candidate", system: reviewerSystem(setup.review) })
  const frozen = await execution.freeze(acquired.ticket, [])
  await execution.dispatch(acquired.ticket)
  await bindReviewInput({ store: setup.store, reviewRunner: execution, directory: session.directory }, { sessionID: session.id, agent: setup.review.reviewer.agent, model: frozen.payload.model },
    { message: { role: "user", id: "msg_review", sessionID: session.id }, parts: structuredClone(frozen.payload.parts) })
  const reviewer = await teamEventPlugin({ directory: setup.review.directory, client: { session: {} } }, launched(setup.workspace))
  t.after(() => reviewer.dispose())
  const state = await execution.inspect(setup.review.id)
  const job = await reviewRequestBudget(setup.store, state.review, state.input)
  const sha = (value) => createHash("sha256").update(value).digest("hex")
  const charge = (modelRequests) => setup.store.records(`reviewer-jobs/${sha(session.id)}`).write(`${sha("msg_review")}.json`, { ...job, counters: { modelRequests } })
  const call = (tool) => reviewer["tool.execute.before"]({ tool, sessionID: session.id, callID: `call_${tool}` }, { args: { filePath: "src/api/app.js" } })
  await charge(setup.review.reviewer.snapshot.steps - 1)
  await call("read")
  await charge(setup.review.reviewer.snapshot.steps)
  await assert.rejects(call("read"), { message: REVIEW_TOOLS_REFUSED })
  await assert.rejects(call("workflow_review_diff"), { message: REVIEW_TOOLS_REFUSED })
  for (const tool of ["workflow_review_verdict", "workflow_message"]) await call(tool)
})

// The asset tools plan, find and import 3D assets, which Blender builds and adapts: they come with it.
test("main and coders have the 3D asset tools while Blender is offered, and only then", async (t) => {
  const setup = await team(t)
  const offered = { ...launched(setup.workspace), plugins: ["blender"], registry: path.join(setup.workspace, ".nurel", "workflow.json") }
  await writeFile(offered.registry, JSON.stringify(teamRegistry()))
  const root = await teamEventPlugin({ directory: setup.workspace, client: { session: {} } }, offered)
  t.after(() => root.dispose())
  const coder = await teamEventPlugin({ directory: setup.coder.directory, client: {} }, offered)
  t.after(() => coder.dispose())
  assert.deepEqual([Object.hasOwn(root.tool, "workflow_asset_plan"), Object.hasOwn(root.tool, "workflow_asset_find")], [true, true])
  assert.match(root.tool.workflow_asset_plan.description, /workflow_git_init/)
  const plan = () => root.tool.workflow_asset_plan.execute({ assets: [{ id: "gate", file: "models/gate.glb", role: "prop", size_m: 3 }] },
    { sessionID: setup.coordinator.sessionID })
  await assert.rejects(plan(), /workflow_git_init.*permission prompt/)
  await assert.rejects(runGit(setup.workspace, ["rev-parse", "--verify", "HEAD"]))
  await assert.rejects(stat(path.join(setup.workspace, "assets/assets.json")), { code: "ENOENT" })
  await runGit(setup.workspace, ["symbolic-ref", "HEAD", "refs/heads/main"])
  await runGit(setup.workspace, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"])
  assert.match(await plan(), /planned gate.*Committed/)
  assert.deepEqual(["workflow_asset_find", "workflow_asset_use", "workflow_blender"].map((name) => Object.hasOwn(coder.tool, name)), [true, true, true])
})

test("workflow_task_start with assets lists frozen files per id and names omitted manifest ids without refusing", async (t) => {
  const { planAssets } = await import("../src/assets.js")
  const { repository } = await import("./fixtures/team-repo.js")
  const setup = await repository(t)
  await planAssets(setup.directory, {
    assets: [
      { id: "car", file: "src/api/car.glb", role: "hero", size_m: 4 },
      { id: "pedestrian", file: "src/api/pedestrian.glb", role: "character", size_m: 1.75, instances: 3, variants: 2 },
    ],
  }, { target: "main" })
  const regFile = path.join(setup.directory, ".nurel", "workflow.json")
  const registry = teamRegistry()
  registry.specialists["glm-coder"].specialties = ["3d"]
  await writeFile(regFile, JSON.stringify(registry))
  const uMsg = { info: { id: "msg_coord_assets", sessionID: "ses_coord_assets", role: "user" }, parts: [{ id: "prt_u1", sessionID: "ses_coord_assets", messageID: "msg_coord_assets", type: "text", text: "/team build Build city street" }] }
  const aMsg = { info: { id: "msg_a1", sessionID: "ses_coord_assets", role: "assistant", parentID: "msg_coord_assets", agent: "nurel" }, parts: [] }
  const transcript = [uMsg, aMsg]
  const client = {
    session: {
      create: async () => ({ data: { id: "ses_started_coder" } }),
      promptAsync: async () => ({}),
      status: async () => ({ data: {} }),
      message: async (args) => ({ data: transcript.find((item) => item.info.id === args.path.messageID) }),
      messages: async () => ({ data: transcript }),
    },
  }
  const root = await teamEventPlugin({ directory: setup.directory, client }, { ...launched(setup.directory), registry: regFile, plugins: ["blender"] })
  t.after(() => root.dispose?.())
  await root["chat.message"]({ agent: "nurel", sessionID: "ses_coord_assets" }, { message: uMsg.info, parts: uMsg.parts })

  const started = JSON.parse(await root.tool.workflow_task_start.execute({
    agent: "auto",
    title: "Build car",
    prompt: "Goal\nImport car\nAcceptance\n- Car ready",
    paths: ["src/api/car.glb"],
    assets: ["car"],
  }, { sessionID: "ses_coord_assets", messageID: "msg_a1" }))
  assert.match(started.placed, /glm-coder matched 3d/)
  const task = await (await teamStore(setup.directory)).task(started.id)
  assert.deepEqual(task.snapshot.routing.specialties, ["3d"])
  assert.equal(task.snapshot.routing.reason, started.placed)
  assert.deepEqual(started.assets.frozen, { car: ["src/api/car.glb"] })
  assert.deepEqual(started.assets.notFrozen, ["pedestrian"])
  assert.match(started.assets.note, /Not frozen for this task: pedestrian \(unavailable to this task's catalogue tools and outside its frozen scope\)\. If this task's work needs them, cancel it now and start it again with every id listed\./)
  assert.doesNotMatch(started.assets.note, /neither import nor write/)
})

test("root plugins configured for the coordinator stand aside in task and review worktrees of a team workspace", async (t) => {
  const setup = await team(t)
  const config = buildConfig(teamRegistry(), "/tmp/registry.json", setup.workspace)
  const options = (name) => config.plugin.find(([url]) => url.endsWith(`/${name}`))[1]
  const review = path.join(setup.workspace, ".nurel/reviews/review-" + "a".repeat(32))
  await mkdir(review, { recursive: true })
  for (const name of ["effort-plugin.js", "generation-plugin.js"]) {
    const plugin = (await import(`../src/${name}`)).default
    for (const directory of [setup.coder.directory, review]) assert.deepEqual(await plugin({ directory }, options(name)), {}, `${name} in ${directory}`)
    assert.notDeepEqual(await plugin({ directory: setup.workspace }, options(name)), {}, `${name} at the root`)
  }
})

test("a coder's or reviewer's Instance that cannot assemble refuses with a next step; a folder that is not the team's works alone", async (t) => {
  const setup = await team(t)
  const unpublished = path.join(setup.store.workspace, ".nurel/reviews/review-" + "a".repeat(32))
  await mkdir(unpublished, { recursive: true })
  const reviewer = await teamEventPlugin({ directory: unpublished, client: {} }, launched(setup.workspace))
  assert.equal(reviewer.tool, undefined)
  const config = { provider: { lan: { options: { fetch: async () => assert.fail("raw provider reached") } } } }
  await reviewer.config(config)
  const refusal = /This reviewer could not start its team runtime: No published review admission.*It does not run outside its frozen model and lane\. After fixing that and restarting NurelCode \(\/restart\), start the review again with workflow_task_review, or cancel the task with workflow_task_cancel\.$/
  await assert.rejects(config.provider.lan.options.fetch("http://192.168.231.21:8080/v1/chat/completions", generation), refusal)
  await assert.rejects(reviewer["chat.message"]({ agent: "nurel", sessionID: "ses_x" }, { message: { id: "msg_x", role: "user" }, parts: [] }), refusal)
  const nested = path.join(setup.store.workspace, "nested")
  await mkdir(nested)
  const alone = await teamEventPlugin({ directory: nested, client: {} }, { ...launched(setup.workspace), recheckMs: 60000 })
  t.after(() => alone.dispose())
  assert.equal(alone.config, undefined, "main's provider requests are left as they are")
  const output = { message: { id: "msg_x", role: "user" }, parts: [] }
  await alone["chat.message"]({ agent: "nurel", sessionID: "ses_x" }, output)
  assert.equal(output.parts[0].text, `[Team features are off: this folder is not the team's project folder ${setup.store.workspace}. Main works alone; starting NurelCode in ${setup.store.workspace} restores them. Until then no coder or reviewer starts and nothing merges: do the work yourself.]`)
})

test("a damaged lane record keeps the team off with a notice giving the command that sets it aside, which brings the team back", async (t) => {
  const setup = await team(t)
  // Main on its server unpinned: the root's scheduler reads that server's lane record as it starts.
  const options = launched(setup.workspace)
  delete options.lanes.find((lane) => lane.main).model.slot
  const record = path.join(setup.store.directory, laneFile("192.168.231.21:8080"))
  await mkdir(path.dirname(record), { recursive: true })
  await writeFile(record, "{truncated")
  const disposed = []
  const client = { session: { status: async () => ({ data: {} }) }, instance: { dispose: async (request) => disposed.push(request) } }
  const alone = await teamEventPlugin({ directory: setup.workspace, client }, { ...options, recheckMs: 20 })
  t.after(() => alone.dispose())
  const off = user("msg_off")
  await alone["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, off)
  assert.equal(off.parts[0].text, "[Team features are off: the scheduling record of 192.168.231.21:8080 is damaged. Main works alone; setting it aside once nothing runs on that server "
    + "(nurelcode team reconcile --lane 192.168.231.21:8080 --assume-stopped) restores them. Until then no coder or reviewer starts and nothing merges: do the work yourself.]")
  await setTimeout(150)
  assert.deepEqual(disposed, [], "nothing reloads while the record stays")
  const { setAsideLane } = await import("../src/team-lane-command.js")
  assert.equal((await setAsideLane(setup.store, { lane: "192.168.231.21:8080", assumeStopped: true })).status, "set aside")
  await settle(() => disposed.length)
  assert.deepEqual(disposed, [{ query: { directory: setup.workspace } }], "the Instance reloads to run the team, without a restart")
})

test("a coder that cannot start because a task record cannot be read names the record and the command that sets it aside", async (t) => {
  const setup = await team(t)
  const other = await peer(setup.store, "coder-b")
  const tasks = path.join(setup.store.directory, "tasks")
  const refusal = async (directory) => {
    const coder = await teamEventPlugin({ directory, client: {} }, launched(setup.workspace))
    const error = await coder["chat.message"]({ agent: "nurel-writer", sessionID: "ses_x" }, user("msg_x")).then(() => undefined, (failure) => failure)
    return error?.message
  }
  await writeFile(path.join(tasks, `${other.task.id}.json`), "{broken")
  assert.equal(await refusal(setup.coder.directory), `This coder could not start its team runtime: the task record ${other.task.id} in ${tasks} cannot be read (Corrupt JSON team record ${other.task.id}.json). `
    + `It does not run outside its frozen model and lane. After setting it aside (nurelcode team prune --task ${other.task.id}), resume the task with workflow_task_resume, or cancel the task with workflow_task_cancel.`)
  // Its own record: set aside, it leaves no task to resume, and its work is on its branch.
  await setup.store.setAsideTask(other.task.id)
  await writeFile(path.join(tasks, `${setup.task.id}.json`), "{broken")
  assert.equal(await refusal(setup.coder.directory), `This coder could not start its team runtime: the task record ${setup.task.id} in ${tasks} cannot be read (Corrupt JSON team record ${setup.task.id}.json). `
    + `It does not run outside its frozen model and lane. After setting it aside (nurelcode team prune --task ${setup.task.id}), start a new task for its work, which stays on branch nurel-${setup.task.id.slice(5)}.`)
})

// File modes do not bind root, so unreadable team records cannot be made there.
const unreadable = { skip: process.getuid?.() === 0 }
const user = (id) => ({ message: { id, role: "user" }, parts: [] })
const settle = async (done) => { for (let waited = 0; !done() && waited < 5000; waited += 20) await setTimeout(20) }

test("main works alone while the team records are unreadable, hears why once, and the team comes back once they are readable", unreadable, async (t) => {
  const setup = await team(t)
  await chmod(setup.store.directory, 0)
  t.after(() => chmod(setup.store.directory, 0o700).catch(() => {}))
  const toasts = []
  const disposed = []
  const client = { tui: { showToast: async ({ body }) => toasts.push([body.message, body.variant]) }, session: { status: async () => ({ data: {} }) },
    instance: { dispose: async (request) => disposed.push(request) } }
  const alone = await teamEventPlugin({ directory: setup.workspace, client }, { ...launched(setup.workspace), recheckMs: 20 })
  t.after(() => alone.dispose())
  assert.equal(alone.config, undefined, "main's provider requests reach its provider unscheduled")
  const notice = `Team features are off: NurelCode may not read or write its team records in ${setup.store.directory} (EACCES). Main works alone; giving yourself access again (chmod -R u+rwX ${path.dirname(setup.store.directory)}) restores them.`
  const first = user("msg_1")
  await alone["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, first)
  assert.deepEqual(first.parts.map((part) => [part.text, part.synthetic]), [[`[${notice} Until then no coder or reviewer starts and nothing merges: do the work yourself.]`, true]])
  const second = user("msg_2")
  await alone["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, second)
  assert.deepEqual(second.parts, [], "main is told once")
  await assert.rejects(alone.tool.workflow_task_start.execute({ agent: "auto", title: "API", prompt: "Build it" }, { sessionID: "ses_coord" }), (error) => error.message === notice)
  await setTimeout(150)
  assert.deepEqual(disposed, [], "nothing reloads while the records stay unreadable")
  await chmod(setup.store.directory, 0o700)
  await settle(() => disposed.length)
  assert.deepEqual(disposed, [{ query: { directory: setup.workspace } }], "the Instance reloads to run the team")
  assert.deepEqual(toasts, [[notice, "warning"], ["Team features are on again.", "success"]])
  // The runtime starts the Instance again on its next request.
  const back = await teamEventPlugin({ directory: setup.workspace, client: { tui: client.tui, session: {} } }, launched(setup.workspace))
  t.after(() => back.dispose())
  assert.deepEqual(Object.keys(back.tool).sort(), Object.keys(alone.tool).sort(), "the tools that refused work again")
  const third = user("msg_3")
  await back["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, third)
  assert.deepEqual(third.parts.map((part) => part.text), ["[Team features are on again: coders and reviewers can be started.]"])
  assert.equal(toasts.length, 2)
})

test("team records made for another project folder stay untouched; main is told to bring them here or move them aside, which brings the team back", async (t) => {
  const setup = await team(t)
  const manifest = path.join(setup.store.directory, "manifest.json")
  const foreign = JSON.stringify({ version: 1, workspace: "/elsewhere" })
  await writeFile(manifest, foreign)
  const disposed = []
  const client = { session: { status: async () => ({ data: {} }) }, instance: { dispose: async (request) => disposed.push(request) } }
  const alone = await teamEventPlugin({ directory: setup.workspace, client }, { ...launched(setup.workspace), recheckMs: 20 })
  t.after(() => alone.dispose())
  const records = setup.store.directory
  await assert.rejects(alone.tool.workflow_task_status.execute({}, { sessionID: "ses_coord" }), (error) => error.message
    === `Team features are off: the team records in ${records} were made in /elsewhere, which no longer exists, and nothing shows this folder is that project moved here: `
    + `they predate the folder identity that proves a move. Main works alone; running nurelcode team rehome in ${setup.store.workspace}, which brings them here with their history, `
    + `if you moved the project here, or moving them aside (mv ${records} ${records}.old) if they are another project's restores them.`)
  await setTimeout(150)
  assert.equal(await readFile(manifest, "utf8"), foreign, "the guard keeps them unwritten")
  assert.deepEqual(disposed, [])
  await rename(records, `${records}.old`)
  await settle(() => disposed.length)
  assert.deepEqual(disposed, [{ query: { directory: setup.workspace } }])
  assert.equal(JSON.parse(await readFile(manifest, "utf8")).workspace, setup.store.workspace, "fresh team records for this folder")
})

test("one damaged task record keeps the team off with a notice naming it and the command that sets it aside, which brings the team back", async (t) => {
  const setup = await team(t)
  await writeFile(path.join(setup.store.directory, "tasks", `${setup.task.id}.json`), "{broken")
  const disposed = []
  const client = { session: { status: async () => ({ data: {} }) }, instance: { dispose: async (request) => disposed.push(request) } }
  const alone = await teamEventPlugin({ directory: setup.workspace, client }, { ...launched(setup.workspace), recheckMs: 20 })
  t.after(() => alone.dispose())
  const off = user("msg_off")
  await alone["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, off)
  assert.equal(off.parts[0].text, `[Team features are off: the task record ${setup.task.id} in ${path.join(setup.store.directory, "tasks")} cannot be read (Corrupt JSON team record ${setup.task.id}.json). `
    + `Main works alone; setting it aside (nurelcode team prune --task ${setup.task.id}) restores them. Until then no coder or reviewer starts and nothing merges: do the work yourself.]`)
  await setTimeout(150)
  assert.deepEqual(disposed, [], "nothing reloads while the record stays")
  assert.equal((await pruneTeamTasks(setup.store, { taskID: setup.task.id }))[0].status, "set aside")
  await settle(() => disposed.length)
  assert.deepEqual(disposed, [{ query: { directory: setup.workspace } }], "the Instance reloads to run the team, without a restart")
})

test("a running root whose team records become unreadable keeps main's turns and requests going unscheduled, and says why once", unreadable, async (t) => {
  const setup = await team(t)
  const toasts = []
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: {}, tui: { showToast: async ({ body }) => toasts.push(body.message) } } }, launched(setup.workspace))
  t.after(() => hooks.dispose())
  const sent = []
  const config = { provider: { lan: { options: { fetch: async (_url, init) => { sent.push(new Headers(init.headers).get("x-nurel-team-session")); return new Response("{}") } } } } }
  await hooks.config(config)
  await chmod(setup.store.directory, 0)
  t.after(() => chmod(setup.store.directory, 0o700).catch(() => {}))
  const off = user("msg_off")
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, off)
  assert.match(off.parts[0].text, /^\[Team features are off: NurelCode may not read or write its team records .* \(EACCES\)\. Main works alone; giving yourself access again/)
  await config.provider.lan.options.fetch("http://127.0.0.1:9/v1/chat/completions", { method: "POST",
    headers: { "x-nurel-team-session": "ses_coord", "x-nurel-team-model": teamRegistry().main, "x-nurel-team-user": "msg_off" }, body: JSON.stringify({ model: "/weights/glm.gguf", messages: [] }) })
  assert.deepEqual(sent, [null], "sent unscheduled, without the team's headers")
  await assert.rejects(hooks.tool.workflow_task_status.execute({}, { sessionID: "ses_coord" }), /Team features are off: NurelCode may not read or write/)
  await chmod(setup.store.directory, 0o700)
  const on = user("msg_on")
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_coord" }, on)
  assert.deepEqual(on.parts.map((part) => part.text), ["[Team features are on again: coders and reviewers can be started.]"])
  assert.deepEqual(toasts.map((message) => message.split(/[:.]/)[0]), ["Team features are off", "Team features are on again"])
})

test("an unknown slot generation is settled only by a well-formed native final, or a matching reply its dead local owner left unfinished, and an idle server slot, looked up briefly", async (t) => {
  const answers = { slots: [{ id: 1, is_processing: false }], hang: false }
  const server = createServer((request, response) => {
    if (answers.hang) return
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answers.slots))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  const lane = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, slot: 1 }
  const lease = { sessionID: "ses_r", directory: "/work", nativeUserID: "msg_u", nativeAssistantID: "msg_a" }
  const final = { info: { id: "msg_a", role: "assistant", sessionID: "ses_r", parentID: "msg_u", time: { completed: 1 } } }
  // The runtime answers one stored message by its id, and one it does not have as not found. The
  // session's whole history is never read: the check repeats every few seconds while a lane waits.
  const reads = { histories: 0, replies: [] }
  const reply = (messages, id) => messages.error || !Array.isArray(messages.data) ? messages
    : messages.data.some((message) => message.info?.id === id) ? { data: messages.data.find((message) => message.info?.id === id) }
    : { error: { name: "NotFoundError" }, response: { status: 404 } }
  const client = (status, messages = { data: [final] }) => ({ session: { status: async () => status,
    messages: async () => { reads.histories += 1; return messages },
    message: async (request) => { reads.replies.push(request.path); return reply(messages, request.path.messageID) } } })
  const settle = (status, messages, options) => laneSettled(client(status, messages), options)({ lane, lease })
  assert.deepEqual(await settle({ data: {} }), { nativeSettled: true, serverIdle: true })
  assert.deepEqual(reads.replies, [{ id: "ses_r", messageID: "msg_a" }], "the lease's own reply is read by its id")
  assert.deepEqual(await settle({ data: { ses_r: { type: "idle" } } }), { nativeSettled: true, serverIdle: true })
  for (const status of [{}, { data: null }, { data: [] }, { data: { ses_r: { type: "busy" } } }, { error: "down", data: {} }])
    assert.equal((await settle(status)).nativeSettled, false, JSON.stringify(status))
  const malformed = [{ time: {} }, { time: { completed: null } }, { time: { completed: "1" } }, { time: { completed: 0 } }, { time: { completed: Infinity } },
    { parentID: "msg_other" }, { role: "user" }, { sessionID: "ses_other" }]
  for (const messages of [...malformed.map((change) => ({ data: [{ info: { ...final.info, ...change } }] })), {}, { data: "x" }])
    assert.equal((await settle({ data: {} }, messages)).nativeSettled, false, JSON.stringify(messages))
  const exited = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" })
  assert.throws(() => process.kill(exited.pid, 0), { code: "ESRCH" })
  // A runtime killed mid-reply never finishes writing it, whichever actor it ran.
  const coder = { ...lease, pid: exited.pid, host: HOST, main: false, taskID: `task-${"a".repeat(32)}` }
  const actors = { coder, reviewer: { ...coder, taskID: null, job: { kind: "reviewer", sessionID: lease.sessionID, messageID: lease.nativeUserID } },
    council: { ...coder, taskID: null, job: { kind: "council", sessionID: lease.sessionID, messageID: lease.nativeUserID } },
    "main's summary": { ...coder, taskID: null, job: { kind: "auxiliary", sessionID: lease.sessionID, assistantID: lease.nativeAssistantID } },
    main: { ...coder, taskID: null, main: true } }
  const interrupted = { data: [{ info: { ...final.info, time: { created: 1 } } }] }
  const stopped = (old, status = { data: {} }, messages = interrupted) => laneSettled(client(status, messages))({ lane, lease: old })
  for (const [actor, old] of Object.entries(actors))
    assert.deepEqual(await stopped(old), { nativeSettled: true, serverIdle: true, ownerExited: true }, `a matching ${actor} reply interrupted by its dead owner can recover`)
  assert.deepEqual(await stopped(coder, { data: {} }, { data: [final] }), { nativeSettled: true, serverIdle: true }, "a finished reply needs no dead owner")
  const refused = [[{ ...coder, pid: process.pid }, `its native reply is unfinished and its owner process ${process.pid} is still running`],
    [{ ...coder, host: "another-machine" }, "its native reply is unfinished and its owner runs on another-machine, so it cannot be proven stopped from here"],
    [{ ...coder, host: undefined }, "its native reply is unfinished and its owner names no host, so it cannot be proven stopped from here"],
    ...[0, -1, "ended", undefined].map((pid) => [{ ...coder, pid }, "its native reply is unfinished and its owner process is not recorded"]),
    ...[{ nativeUserID: "different" }, { nativeAssistantID: "different" }, { nativeAssistantID: undefined }, { sessionID: "ses_other" }]
      .map((change) => [{ ...coder, ...change }, "no stored native reply matches its assistant, session and parent"])]
  for (const [old, reason] of refused) assert.deepEqual(await stopped(old), { nativeSettled: false, serverIdle: true, reason }, JSON.stringify(old))
  for (const time of [{}, { created: null }, { created: 0 }, { created: "1" }, { created: Infinity }])
    assert.equal((await stopped(coder, { data: {} }, { data: [{ info: { ...final.info, time } }] })).reason, "its native reply is unfinished and has no valid creation time", JSON.stringify(time))
  assert.equal((await stopped(coder, { data: {} }, { data: [{ info: { ...final.info, role: "user", time: { created: 1 } } }] })).reason, "no stored native reply matches its assistant, session and parent")
  assert.equal((await stopped(coder, { data: { ses_r: { type: "busy" } } })).reason, "its native session is still busy")
  for (const status of [{ error: "unreadable" }, {}, { data: [] }]) assert.equal((await stopped(coder, status)).reason, "its native session status could not be read")
  for (const messages of [{ error: "unreadable" }, {}, { data: "x" }]) assert.equal((await stopped(coder, { data: {} }, messages)).reason, "its native messages could not be read")
  answers.slots = [{ id: 1, is_processing: true }]
  assert.equal((await settle({ data: {} })).serverIdle, false)
  for (const old of Object.values(actors))
    assert.deepEqual(await stopped(old), { nativeSettled: true, serverIdle: false, ownerExited: true, reason: "server slot 1 is busy or not reported" }, "dead ownership never substitutes for server completion")
  answers.slots = [{ id: 2, is_processing: false }]
  assert.equal((await stopped(coder)).reason, "server slot 1 is busy or not reported")
  answers.slots = { slots: "not a list" }
  assert.equal((await stopped(coder)).reason, "server slot 1 state could not be read", "a slot whose state cannot be determined proves nothing")
  answers.slots = [{ id: 1, is_processing: true }]
  answers.hang = true
  const started = Date.now()
  await assert.rejects(settle({ data: {} }, undefined, { timeoutMs: 200 }), /timeout|abort/i)
  assert.ok(Date.now() - started < 2000, "a hung slot lookup is abandoned quickly")
  const queue = new AbortController()
  queue.abort(new Error("queue cancelled"))
  await assert.rejects(laneSettled(client({ data: {} }))({ lane, lease, signal: queue.signal }), /queue cancelled/)
  assert.equal(reads.histories, 0, "no settlement read a session's whole history")
})

test("a keyed worker server's lane is checked with the key named in the generated launch options", async (t) => {
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer secret-key") return response.writeHead(401).end("{}")
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ id: 0, is_processing: false }]))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  const registry = teamRegistry()
  const review = registry.providers.lan.models[registry.specialists["code-review"].model.split("/")[1]]
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  registry.providers["keyed-worker"] = { ...registry.providers.lan, baseURL, apiKeyEnv: "WORKER_KEY", models: { review: { ...review, slot: 0 } } }
  registry.specialists["code-review"].model = "keyed-worker/review"
  const env = { WORKER_KEY: "secret-key" }
  const options = buildConfig(registry, "/private/tmp/registry.json", "/private/tmp/project", env).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  assert.ok(options.lanes.every((item) => item.reference !== "keyed-worker/review"), "the worker is not made a coordinator lane")
  assert.equal(options.slotKeys[baseURL.replace(/\/v1$/, "")], "WORKER_KEY")
  assert.doesNotMatch(JSON.stringify(options), /secret-key/, "only the variable's name travels in the options")
  const lane = { baseURL, slot: 0 }
  const lease = { sessionID: "ses_k", directory: "/work", nativeUserID: "msg_u", nativeAssistantID: "msg_a" }
  const client = { session: { status: async () => ({ data: {} }), message: async () => ({ error: { name: "NotFoundError" }, response: { status: 404 } }) } }
  assert.equal((await laneSettled(client, { keys: options.slotKeys, env })({ lane, lease })).serverIdle, true)
  const unkeyed = await laneSettled(client, { keys: options.slotKeys, env: {} })({ lane, lease })
  assert.equal(unkeyed.serverIdle, false, "a missing key proves nothing")
  assert.match(unkeyed.reason, /server slot 0 cannot be read without WORKER_KEY set$/)
  assert.equal((await laneSettled(client)({ lane, lease })).serverIdle, false)
})

test("a coordinator wake names the free coders beside what the others work on", () => {
  const coder = (enabled) => ({ kind: "agent", role: "coder", enabled, model: "pool/worker" })
  const registry = { main: "main/coordinator", providers: { main: { baseURL: "http://main.invalid:8001/v1", models: { coordinator: { id: "main" } } },
    pool: { baseURL: "http://pool.invalid:8082/v1", models: { worker: { id: "qwen" } } } },
    specialists: { "coder-a": coder(true), "coder-b": coder(true), "coder-c": coder(true), "coder-d": coder(false),
      "code-review": { kind: "agent", role: "reviewer", enabled: true, model: "pool/worker" } },
    team: { concurrency: { "http://pool.invalid:8082": 4 } } }
  const tasks = [{ agent: "coder-b", state: "running", title: "Core logic" }, { agent: "coder-c", state: "waiting-review", title: "Audio" },
    { agent: "coder-a", state: "merged", title: "Scaffold" }]
  assert.equal(teamCapacity(registry, tasks, new Map([["pool.invalid:8082", 1]])), 'Team now: 1 of 3 coders free, best first (coder-a); coder-b running on "Core logic"; coder-c waiting-review on "Audio". Free lanes: coders pool.invalid:8082 3/4; reviewers pool.invalid:8082 3/4.',
    "a merged task frees its coder; a disabled coder and reviewers are not counted")
  assert.equal(teamCapacity(registry, [...tasks, { agent: "coder-a", state: "running", title: "UI" }]), "", "nothing is said when every coder is busy")
  ;["running", "fixing"].forEach((state) => {
    const capacity = teamCapacity(registry, [{ ...tasks[0], state, phase: "interrupted" }, tasks[1], tasks[2]])
    assert.match(capacity, /Team now: 1 of 3 coders free, best first \(coder-a\)/, "an interrupted task still holds its coder")
    assert.match(capacity, /coder-b interrupted on "Core logic"/, "a stopped coder is not described as running or fixing")
  })
})

test("a status check repeated within seconds waits for a task to change instead of polling", { timeout: 60000 }, async (t) => {
  const setup = await team(t)
  const options = buildConfig(teamRegistry(), "/tmp/unused-status-poll-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } } }, options)
  t.after(() => hooks.dispose?.())
  const status = (signal = new AbortController().signal) => hooks.tool.workflow_task_status.execute({}, { sessionID: setup.coordinator.sessionID, agent: "nurel", abort: signal }).then(JSON.parse)
  const first = await status()
  assert.ok(Array.isArray(first), "a first check answers at once")
  const task = await setup.store.task(setup.task.id)
  const moved = setTimeout(1000).then(() => setup.store.transition(task.id, { revision: task.revision, state: "fixing", phase: "fixing" }))
  const second = await status()
  await moved
  assert.ok(Array.isArray(second), "a repeated list keeps the original array shape")
  assert.match(second[0].note, /^Waited \d+ s for this change\. Continue independent work or end your turn instead of polling/)
  assert.equal(second[0].state, "fixing")
  const quiet = new AbortController()
  void setTimeout(500).then(() => quiet.abort())
  await assert.rejects(status(quiet.signal), { name: "AbortError" })
})

test("a coder's second task is refused with the task holding it, and says when an earlier main session holds it", async (t) => {
  const setup = await team(t)
  const commit = "a".repeat(40)
  const later = { sessionID: "ses_later", directory: setup.workspace }
  await setup.store.registerCoordinator(later)
  const admit = (coordinator) => setup.store.createTask({ snapshot: freezeTask(teamRegistry(), "glm-coder"), coordinator, title: "Again", prompt: "Build it", baseCommit: commit, baseTree: commit })
  await assert.rejects(admit(setup.coordinator), (error) => error.message.includes(setup.task.id) && !/earlier main session/.test(error.message))
  await assert.rejects(admit(later), (error) => error.message.includes(setup.task.id) && /earlier main session holds it; if it is interrupted, workflow_task_cancel releases/.test(error.message))
})

test("a repetition stop goes straight to main with unread steering and no blind coder retry", async (t) => {
  const setup = await team(t)
  const task = await setup.store.task(setup.task.id)
  await sendMail(setup.store, setup.coordinator, { to: task.id, body: "Measure the window with a small fixture", urgent: true, intent: "request" })
  await setup.store.transition(task.id, { revision: task.revision, state: task.state, phase: "interrupted",
    lastError: `Coding task did not reach a confirmed native final response: ${REPETITION_ERROR}: reasoning repeated` })
  const passes = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }) } }
  await attachSession(setup.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client, onReconcile: (pass) => passes.push(pass) }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  for (let pass = 0; pass < 3; pass++) {
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    await Promise.all(passes)
  }
  const log = await readTeamLog(path.join(setup.workspace, ".nurel", "team"))
  assert.ok(!log.some((entry) => /root (resumed|could not resume) the interrupted task/i.test(entry.detail)))
  const notices = (await readInbox(setup.store, setup.coordinator)).messages.filter((item) => item.body.includes(REPETITION_ERROR))
  assert.equal(notices.length, 1)
  assert.ok(notices[0].urgent)
  assert.match(notices[0].body, /continue_from.*small executable check.*Measure the window/s)
  assert.equal((await readInbox(setup.store, setup.coder)).messages.length, 1)
  assert.equal((await setup.store.task(task.id)).phase, "interrupted")
})

test("the team retries an idle coordinator's interrupted coder at growing intervals up to a minute, and tells main only what it cannot resume", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The nurelcode process that ran this coder exited" })
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }), prompt: async () => ({ data: {} }) } }
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const passes = []
  const hooks = await teamEventPlugin({ directory: setup.workspace, client, onReconcile: (pass) => passes.push(pass) }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const broker = await createTeamBroker({ workspace: setup.workspace })
  // A terminal UI shows the coordinator throughout; its heartbeat keeps up with the moved clock.
  const idle = async () => {
    await attachSession(setup.store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    // Event intake starts a root pass without awaiting it; the pass admits a retry, whose failure
    // starts another pass. Promise.all joins only the passes already listed, so join until no
    // joined pass or coder run has started another.
    for (let joined = 0; joined < passes.length;) {
      const listed = passes.length
      await Promise.all(passes.slice(joined))
      await broker.wait(setup.task.id)
      joined = listed
    }
  }
  const attempts = async () => (await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).filter((entry) => entry.type === "note" && /root (resumed|could not resume) the interrupted task/i.test(entry.detail ?? "")).length
  const notice = () => setup.store.records("failure-notices").read(`${setup.task.id}.json`)
  await idle()
  await idle()
  assert.equal(await attempts(), 1, "one attempt at once; the next waits")
  assert.equal(await notice(), undefined, "main is not told while the team still retries")
  for (const [wait, expected] of [[10000, 2], [30000, 3], [60000, 4]]) {
    t.mock.timers.tick(wait)
    await idle()
    assert.equal(await attempts(), expected)
  }
  t.mock.timers.tick(120000)
  await idle()
  assert.equal(await attempts(), 4, "four attempts, then the coordinator decides")
  // A root pass still finishing under load can deliver the notice on the next idle; never a fifth attempt.
  for (let tries = 0; tries < 50 && !(await notice())?.messageID; tries++) {
    await idle()
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(await attempts(), 4, "still four attempts")
  const sent = await notice()
  assert.ok(sent?.messageID, "a task the team could not resume reaches main")
  const message = await setup.store.records(`mail/coordinator-${setup.coordinator.sessionID}`).read(`${sent.messageID}.json`)
  assert.match(message.body, /Resolve it now, without waiting for the user: .*workflow_task_resume.*continues from its branch/)
})

test("a review or merge gate that a restart stopped is resumed by the team: main is not told to cancel and replace it", async (t) => {
  const setup = await reviewTask(t, { merge: "auto" })
  for (const state of ["reviewing", "approved", "testing"]) await setup.state(state)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "testing", phase: "interrupted", lastError: "NurelCode is stopping; review interrupted and its input retained" })
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }), prompt: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  try {
    await attachSession(setup.store, setup.coordinator.sessionID)
    for (let pass = 0; pass < 3; pass++) {
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
      await setTimeout(100)
    }
    assert.equal(await setup.store.records("failure-notices").read(`${setup.task.id}.json`), undefined)
  } finally {
    // The fixture registered workspace removal first; stop the root before its after hook runs.
    await hooks.dispose?.()
  }
})

test("a coordinator wake lists free coders best first: free capacity, then the server's preference", () => {
  const provider = (baseURL) => ({ baseURL, models: { worker: { id: "qwen", context: 262144 } } })
  const registry = { main: "main/worker", providers: { main: provider("http://192.168.231.21:8001/v1"), fast: provider("http://192.168.231.21:8002/v1"), pool: provider("http://192.168.231.26:8082/v1") },
    specialists: Object.fromEntries([["coder-a", "pool"], ["coder-e", "fast"], ["coder-f", "fast"]].map(([id, at]) => [id, { kind: "agent", role: "coder", enabled: true, model: `${at}/worker` }])),
    team: { concurrency: { "http://192.168.231.21:8002": 1 }, prefer: { "http://192.168.231.21:8002": 10 } } }
  assert.match(teamCapacity(registry, []), /3 of 3 coders free, best first \(coder-e, coder-f, coder-a\)/)
  assert.match(teamCapacity(registry, [], new Map([["192.168.231.21:8002", 1]])), /1 of 3 coders free, best first \(coder-a\)/, "only the pool has room now")
})

test("an attach record is live only while it is fresh and its process lives; another host's only while fresh", async (t) => {
  const now = Date.now()
  const record = { version: 1, sessionID: "ses_main", pid: process.pid, host: HOST, at: now }
  const dead = spawnSync(process.execPath, ["-e", ""]).pid
  assert.equal(liveAttachment(record, now), true, "fresh, from this live process")
  assert.equal(liveAttachment(record, now + 44000), true, "two missed heartbeats are still fresh")
  assert.equal(liveAttachment(record, now + 45000), false, "stale")
  assert.equal(liveAttachment({ ...record, pid: dead }, now), false, "a dead process")
  assert.equal(liveAttachment({ ...record, host: "elsewhere.invalid", pid: dead }, now), true, "another host's pid cannot be checked, so freshness decides")
  assert.equal(liveAttachment({ ...record, host: "elsewhere.invalid" }, now + 45000), false, "and a stale one is not live")
  const setup = await team(t)
  await attachSession(setup.store, "ses_main")
  await setup.store.records("attached").write("crashed.json", { ...record, sessionID: "ses_crashed", pid: dead })
  assert.deepEqual([...await attachedSessions(setup.store)], ["ses_main"])
  assert.equal(await setup.store.records("attached").read("crashed.json"), undefined, "a crashed local UI's record is removed")
  await attachSession(setup.store, "ses_other")
  assert.deepEqual([...await attachedSessions(setup.store)], ["ses_other"], "one UI shows one session: showing another replaces it")
  await detachSession(setup.store)
  assert.deepEqual([...await attachedSessions(setup.store)], [])
})

test("the root starts nothing for an unattached coordinator: its coder stays paused and its mail waits; once opened, the coder resumes and one wake delivers the mail", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The nurelcode process that ran this coder exited" })
  await sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body: "A notice written while nobody showed this session" }, { noticeTask: setup.task.id })
  const prompts = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (input) => { prompts.push(input); return { data: {} } }, prompt: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const attempts = async () => (await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).filter((entry) => entry.type === "note" && /root (resumed|could not resume) the interrupted task/i.test(entry.detail ?? "")).length
  await idle()
  await idle()
  assert.equal(await attempts(), 0, "no resume for a session no terminal UI shows")
  assert.equal(prompts.length, 0, "no wake either")
  assert.equal(await setup.store.records("failure-notices").read(`${setup.task.id}.json`), undefined, "the coder is paused, not failed")
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1, "the mail waits in the inbox")
  await attachSession(setup.store, setup.coordinator.sessionID)
  await idle()
  await idle()
  assert.equal(await attempts(), 1, "opening the session resumes its interrupted coder")
  assert.deepEqual(prompts.map((prompt) => prompt.path.id), [setup.coordinator.sessionID], "and wakes it once")
  // A notice is NurelCode's, never mail from main to itself.
  assert.match(prompts[0].body.parts[0].text, /^\[Team\] An urgent NurelCode notice\. Read it with workflow_inbox and act on it\./)
  assert.ok((await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).some((entry) => entry.type === "note" && entry.detail === "Woke the idle coordinator for an urgent NurelCode notice"))
})

test("NurelCode's own notices wake the idle coordinator as its notices, all in one wake", async (t) => {
  const setup = await team(t)
  for (const body of ["The gate failed", "The review ended without a verdict"])
    await sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body }, { noticeTask: setup.task.id })
  const prompts = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (input) => { prompts.push(input); return { data: {} } }, prompt: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  t.after(() => detachSession(setup.store))
  await attachSession(setup.store, setup.coordinator.sessionID)
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await idle()
  await idle()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].body.parts[0].text, /^\[Team\] Urgent NurelCode notices\. Read them with workflow_inbox and act on them\./)
  assert.ok((await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).some((entry) => entry.type === "note" && entry.detail === "Woke the idle coordinator for urgent NurelCode notices"))
})

test("the main session that took a task over drives it while nothing shows its holder: the coder resumes and the holder's urgent mail wakes it; shown again, the holder is woken", async (t) => {
  const setup = await team(t)
  await setup.store.registerCoordinator({ sessionID: "ses_b", directory: setup.workspace })
  await finishTakeover(setup.store, { version: 1, id: "takeover-test", from: setup.coordinator.sessionID, to: "ses_b", at: Date.now() }, { results: [{ id: setup.task.id, managed: true }] })
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The nurelcode process that ran this coder exited" })
  // A review verdict's notice and the coder's question, both in the holder's mailbox.
  await sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body: "The review rejected the candidate" }, { noticeTask: setup.task.id })
  await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", urgent: true, body: "Which API version?" })
  const prompts = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (input) => { prompts.push(input); return { data: {} } }, prompt: async () => ({ data: {} }), get: async (args) => ({ data: { id: args.path.id } }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  t.after(() => detachSession(setup.store))
  // An idle event of a session the team watches starts a pass (a newly shown session joins the watch
  // only once the attached folder's poll sees it).
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const attempts = async () => (await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).filter((entry) => entry.type === "note" && /root (resumed|could not resume) the interrupted task/i.test(entry.detail ?? "")).length
  await attachSession(setup.store, "ses_b")
  await idle()
  await idle()
  assert.equal(await attempts(), 1, "the root resumes the taken task's interrupted coder for the session that manages it")
  assert.deepEqual(prompts.map((prompt) => prompt.path.id), ["ses_b"], "and wakes that session once for the holder's urgent mail")
  assert.match(prompts[0].body.parts[0].text, /^\[Team\] Urgent mail from glm-coder and NurelCode\. Read it with workflow_inbox/)
  // Shown again, the holder manages its task, and new urgent mail wakes it rather than the later session.
  await attachSession(setup.store, setup.coordinator.sessionID)
  await sendMail(setup.store, setup.coder, { to: "coordinator", intent: "question", urgent: true, body: "And the timeout?" })
  await idle()
  await idle()
  assert.deepEqual(prompts.map((prompt) => prompt.path.id), ["ses_b", setup.coordinator.sessionID])
})

test("a coordinator below the main session a terminal UI shows is attached: its paused coder resumes and one wake delivers its mail", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The nurelcode process that ran this coder exited" })
  await sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body: "A notice for a coordinator its main session created" }, { noticeTask: setup.task.id })
  const prompts = []
  // The coordinator is a child of ses_main; a terminal UI publishes the top of the chain it shows.
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (input) => { prompts.push(input); return { data: {} } }, prompt: async () => ({ data: {} }),
    get: async (args) => ({ data: { id: args.path.id, parentID: args.path.id === setup.coordinator.sessionID ? "ses_main" : undefined } }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const attempts = async () => (await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).filter((entry) => entry.type === "note" && /root (resumed|could not resume) the interrupted task/i.test(entry.detail ?? "")).length
  await idle()
  assert.equal(await attempts(), 0, "nothing shows the coordinator or its main session")
  assert.equal(prompts.length, 0)
  await attachSession(setup.store, "ses_main")
  await idle()
  await idle()
  assert.equal(await attempts(), 1, "showing its main session resumes the coordinator's interrupted coder")
  assert.deepEqual(prompts.map((prompt) => prompt.path.id), [setup.coordinator.sessionID], "and wakes the coordinator once")
})

test("taking an unattached session's tasks over moves an interrupted task at once, never one with a turn still running", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted" })
  // The holder was active a moment ago: the two-minute rule alone would refuse.
  const client = { session: { status: async () => ({ data: {} }), get: async (args) => ({ data: { id: args.path.id, time: { updated: Date.now() } } }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const answer = async (id) => {
    for (let waited = 0; waited < 15000; waited += 100) {
      const record = await readTakeover(setup.store, id)
      if (record?.status === "done") return record
      await setTimeout(100)
    }
  }
  const takeOver = async () => answer(await requestTakeover(setup.store, { from: setup.coordinator.sessionID, to: "ses_new" }))
  await setup.store.records("runners").write(`${setup.task.id}.json`, { version: 1, taskID: setup.task.id, status: "active", pid: process.pid, host: HOST })
  const refused = await takeOver()
  assert.deepEqual(refused.results.map((result) => [result.id, result.taken]), [[setup.task.id, false]])
  assert.match(refused.results[0].reason, /turn of this task is still running/)
  assert.equal((await setup.store.task(setup.task.id)).state, "running", "a task with a running turn stays with its holder")
  await setup.store.records("runners").remove(`${setup.task.id}.json`)
  const taken = await takeOver()
  assert.deepEqual(taken.results.map((result) => [result.taken, result.branch]), [[true, setup.task.branch]])
  assert.equal((await setup.store.task(setup.task.id)).state, "cancelled", "released to the new session; its work stays on its branch")
  assert.equal((await setup.store.actor({ sessionID: "ses_new", directory: setup.workspace })).role, "coordinator")
})

test("taking a gone session's tasks over frees its interrupted coder and leaves its other tasks for this session to manage", async (t) => {
  const setup = await team(t)
  const other = await peer(setup.store, "coder-b")
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted" })
  const client = { session: { status: async () => ({ data: {} }), get: async (args) => args.path.id === setup.coordinator.sessionID ? { error: { name: "NotFoundError" } } : { data: { id: args.path.id } } } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const id = await requestTakeover(setup.store, { from: setup.coordinator.sessionID, to: "ses_new" })
  const until = Date.now() + 15000
  while ((await readTakeover(setup.store, id))?.status !== "done" && Date.now() < until) await setTimeout(100)
  const answer = await readTakeover(setup.store, id)
  assert.deepEqual(answer.results.map((result) => [result.id, result.taken, result.managed]).sort(),
    [[setup.task.id, true, undefined], [other.task.id, undefined, true]].sort())
  assert.equal((await setup.store.task(setup.task.id)).state, "cancelled", "the interrupted task is released")
  assert.equal((await setup.store.task(other.task.id)).state, "running", "the other task carries on, now managed from here")
  const view = await readTeamView(setup.store, { sessionID: "ses_new" })
  assert.deepEqual([view.tasks.map((row) => row.id), view.held], [[other.task.id], []], "the terminal UI shows the managed task as this session's, with no earlier session left to choose")
  const { takeoverToast } = await import("../src/ui/earlier-model.js")
  const toast = takeoverToast(answer)
  assert.equal(toast.variant, "success")
  // This fixture's worktree has no real commits, so the released task's work cannot be saved: the toast says so too.
  assert.match(toast.message, /^Took over 1 task: .+\. Their coders are free; ask main to continue the work on those branches\. The uncommitted work of .+ could not be saved yet \(.+\); ask main to continue it with continue_from, which saves it once nothing runs that coder\. Main here now manages 1 task: .+ \(running\); ask it to merge, review, resume or cancel them\.$/)
  // The new main acts on the task it now manages, as its own.
  const stopped = JSON.parse(await hooks.tool.workflow_task_stop.execute({ task_id: other.task.id, reason: "Hold while I re-plan" }, { sessionID: "ses_new" }))
  assert.equal(stopped.stopped, true)
})

test("a taken-over task is the later session's in main's status and actions, and a second takeover moves it on: the session before is refused while the latest is active", async (t) => {
  const setup = await team(t)
  const client = { session: { status: async () => ({ data: {} }), get: async (args) => args.path.id === setup.coordinator.sessionID ? { error: { name: "NotFoundError" } } : { data: { id: args.path.id } } } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  t.after(() => detachSession(setup.store))
  const takeOver = async (from, to) => {
    const id = await requestTakeover(setup.store, { from, to })
    for (let waited = 0; (await readTakeover(setup.store, id))?.status !== "done" && waited < 15000; waited += 100) await setTimeout(100)
    return readTakeover(setup.store, id)
  }
  const status = async (sessionID) => JSON.parse(await hooks.tool.workflow_task_status.execute({}, { sessionID }))
  const stop = (sessionID) => hooks.tool.workflow_task_stop.execute({ task_id: setup.task.id, reason: "Hold while I re-plan" }, { sessionID })
  assert.deepEqual((await takeOver(setup.coordinator.sessionID, "ses_b")).results.map((result) => [result.id, result.managed]), [[setup.task.id, true]])
  const mine = await status("ses_b")
  assert.deepEqual(mine.filter((item) => item.id === setup.task.id).map((item) => [item.state, item.heldBy]), [["running", undefined]], "main's status lists the task as its own, not held by the earlier session")
  await setup.store.registerCoordinator({ sessionID: "ses_other", directory: setup.workspace })
  assert.deepEqual((await status("ses_other")).filter((item) => item.id === setup.task.id).map((item) => item.heldBy), ["ses_b"], "another session sees who manages it now")
  // A third session takes it over from the second, while a terminal UI shows the third.
  assert.deepEqual((await takeOver("ses_b", "ses_c")).results.map((result) => [result.id, result.managed]), [[setup.task.id, true]])
  await attachSession(setup.store, "ses_c")
  assert.deepEqual((await status("ses_b")).filter((item) => item.id === setup.task.id).map((item) => item.heldBy), ["ses_c"])
  await assert.rejects(stop("ses_b"), /main session ses_c holds it and is still active \(a terminal UI in this NurelCode process shows it\)/, "the session before is refused")
  assert.equal(JSON.parse(await stop("ses_c")).stopped, true, "the latest manager acts on it")
  assert.equal((await setup.store.task(setup.task.id)).coordinator.sessionID, setup.coordinator.sessionID, "the task stays its holder's in its records")
})

test("a running root's sweeps carry on for the tasks that read when a record becomes damaged, and tell main once with the command", { timeout: 30000 }, async (t) => {
  const setup = await team(t)
  const other = await peer(setup.store, "coder-b")
  t.mock.timers.enable({ apis: ["setInterval"] })
  const passes = []
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } }, onReconcile: (pass) => passes.push(pass) }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  // One ten-second tick of the fallback, and how the passes it started ended.
  const sweep = async () => {
    const before = passes.length
    t.mock.timers.tick(10000)
    await setTimeout(300)
    return (await Promise.allSettled(passes.slice(before))).map((pass) => pass.status === "rejected" ? pass.reason.message : "passed")
  }
  await sweep()
  // After the root started: one task fails, which a pass tells main of, and another task's record is damaged.
  const running = await setup.store.task(other.task.id)
  await setup.store.transition(running.id, { revision: running.revision, state: "failed", phase: "ended", lastError: "The coder's server refused every request" })
  await writeFile(path.join(setup.store.directory, "tasks", `${setup.task.id}.json`), "{broken")
  assert.deepEqual(await sweep(), ["passed"], "the pass carries on")
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1, "the task that reads is still told of")
  const note = await takeWatchNotes(setup.store, "ses_coord")
  assert.equal(note, `[Team watch] The task record ${setup.task.id} cannot be read (Corrupt JSON team record ${setup.task.id}.json), so the team carries on with its other tasks and leaves that one. `
    + `Set the record aside: nurelcode team prune --task ${setup.task.id}`)
  assert.deepEqual(await sweep(), ["passed"])
  assert.equal(await watchNotesQueued(setup.store, "ses_coord"), false, "main is told once")
})

test("an idle team's fallback sweep passes again only once the team's records change", { timeout: 30000 }, async (t) => {
  const setup = await team(t)
  const running = await setup.store.task(setup.task.id)
  await setup.store.transition(running.id, { revision: running.revision, state: "cancelled", phase: "ended", lastError: "No longer needed" })
  t.mock.timers.enable({ apis: ["setInterval"] })
  const passes = []
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: { session: { status: async () => ({ data: {} }) } }, onReconcile: (pass) => passes.push(pass) }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  // One ten-second tick of the fallback, and the pass it starts, if any.
  const sweep = async () => {
    const before = passes.length
    t.mock.timers.tick(10000)
    await setTimeout(300)
    await Promise.allSettled(passes)
    return passes.length - before
  }
  await sweep()
  assert.deepEqual([await sweep(), await sweep()], [0, 0], "nothing active and nothing changed: no pass")
  await setup.store.records("probe").write("change.json", { version: 1 })
  assert.equal(await sweep(), 1, "a changed record starts one pass")
  assert.equal(await sweep(), 0)
  // A pause moves with time (its wind-down, a resume being carried out): while one exists every tick
  // passes, and once it is over the sweep goes quiet again.
  const { pauseTeam, resumeTeam } = await import("../src/team-pause.js")
  await pauseTeam(setup.store, { reason: "planned outage" })
  // The pause folder's own watcher may add a pass at once beside the tick's.
  for (let tick = 0; tick < 3; tick++) assert.ok(await sweep() >= 1, "a pause keeps the sweep passing")
  await resumeTeam(setup.store, { by: "user" })
  for (let tick = 0; tick < 5 && (await setup.store.records("pause").read("state.json")); tick++) await sweep()
  assert.equal(await setup.store.records("pause").read("state.json"), undefined, "the resume was carried out")
  await sweep()
  assert.equal(await sweep(), 0, "with the pause over and nothing active, no pass")
})

test("main's turn a model outage ended waits in the team transport before its lane: until its try is due, or until the user starts writing over NurelCode's continue", async (t) => {
  const setup = await team(t)
  const registry = teamRegistry()
  const reference = registry.main
  const [providerID, modelID] = reference.split("/")
  await setup.store.registerCoordinator({ sessionID: "ses_main", directory: setup.workspace })
  const client = { session: { async messages(request) {
    return { data: [{ info: { id: "ast_waiting", role: "assistant", sessionID: request.path.id, parentID: "msg_continue", agent: "nurel", time: {}, providerID, modelID }, parts: [] }] }
  } } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  t.after(() => outageCleared("ses_main"))
  const sent = []
  const raw = async () => {
    sent.push(Date.now())
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
  }
  const config = { provider: { [providerID]: { options: { fetch: raw } } } }
  await hooks.config(config)
  const request = () => config.provider[providerID].options.fetch(`${registry.providers[providerID].baseURL}/chat/completions`, { method: "POST",
    headers: { "content-type": "application/json", "x-nurel-team-session": "ses_main", "x-nurel-team-model": reference, "x-nurel-team-user": "msg_continue" },
    body: JSON.stringify({ model: registry.providers[providerID].models[modelID].id, id_slot: registry.providers[providerID].models[modelID].slot, stream: true, messages: [{ role: "user", content: "go on" }] }) }).then((response) => response.text())
  const model = outageModel(reference, registry.providers[providerID])
  // NurelCode's continue waits until its try is due, then goes.
  outageFailed("ses_main", model, { kind: "engine", code: "upstream_error" }, { agent: "nurel", continued: true }, {}, Date.now() - 4400)
  const started = Date.now()
  assert.match(await request(), /ok/)
  assert.ok(sent[0] - started >= 500, `the request waited ${sent[0] - started} ms for the model before it went`)
  // The user starting to write in that chat replaces NurelCode's continue: its request stops at once, as Esc would stop it.
  outageFailed("ses_main", model, { kind: "engine", code: "upstream_error" }, { agent: "nurel", continued: true })
  await attachSession(setup.store, "ses_main", true)
  const stopping = Date.now()
  await assert.rejects(request(), (error) => error.name === "AbortError" && /the user is writing/.test(error.message))
  assert.ok(Date.now() - stopping < OUTAGE.firstMs / 2, `stopped ${Date.now() - stopping} ms in, well before its try was due (${OUTAGE.firstMs} ms)`)
  assert.equal(outageWait("ses_main").continued, false, "the user's message takes the next try over")
  assert.equal(sent.length, 1)
  // The user's own message is never stopped by their typing: it waits for its try, then goes.
  outageFailed("ses_main", model, { kind: "engine", code: "upstream_error" }, { agent: "nurel" }, {}, Date.now() - 9400)
  assert.match(await request(), /ok/)
  assert.equal(sent.length, 2)
})
