import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { sendMail, readInbox, mailAdmission } from "../src/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { gitBinary } from "../src/git-binary.js"
import { readTeamLog } from "../src/team-log.js"
import { remindUnsubmitted, notifyReminderExhausted, drainQueuedWakes, teamCapacity } from "../src/team-reminders.js"
import { mailFromUser } from "../src/team-user-mail.js"
import { teamStore } from "../src/team-store.js"
import { cancelledBy } from "../src/cancel-record.js"
import { formatTeamTask, readTeamView, taskStateLabel } from "../src/team-view.js"
import { attachSession } from "../src/team-attach.js"
import { initBridge, setBridgeEnabled, settingsFile } from "../src/bridge.js"
import { buildConfig } from "../src/config.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { readMilestones, takeWatchNotes, inactiveFor } from "../src/team-watch.js"
import { OUTAGE, outageCleared, outageFailed, outageModel } from "../src/model-outage.js"
import { connectFetch, releaseLeases } from "../src/nurel-leases.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { switchableGateway } from "./fixtures/switchable-gateway.js"
import { teamPanel } from "../src/team-panel.js"
import { createPauseController, pauseTeam, readTeamPause } from "../src/team-pause.js"
import { assignmentSetupNote, createTaskSetup } from "../src/team-setup.js"
import { budgetChange, checkpointDecision, effectiveBudget, readBudget, taskLimits, worktreeState } from "../src/team-budget.js"
import { budgetCeiling, rosterDigest, teamRoster } from "../src/team-config.js"
import { closeFollowUp, followUpAssignment, HANDOFFS, openFollowUps, readFollowUp, recordFollowUp } from "../src/team-submission.js"
import { withNewAgent } from "../src/agent-admin.js"
import { HOST, processMark } from "../src/lock.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const moduleURL = new URL("../src/team-broker.js", import.meta.url).href

async function fixture(t, overrides = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-broker-")))
  // Runner releases and late prompt records can write after the first teardown hook.
  removeLast(t, workspace)
  const git = (args) => execute("git", args, { cwd: workspace }).then((result) => result.stdout.trim())
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/account.js"), "export const account = 1\n")
  await git(["add", "."])
  await git(["commit", "-qm", "fixture base"])
  const registry = teamRegistry()
  const api = await import(moduleURL)
  const calls = []
  const sessions = []
  const bootstrapped = new Set()
  const controls = { failPrompt: false, failCreate: false, failBootstrap: false, nativeBusy: false, abortError: false, listPause: null, createPause: null, createFailure: null, pause: null, transcript: [], discovery: [] }
  let broker
  const client = { session: {
    async list(args) {
      calls.push({ method: "list", args })
      if (controls.listPause) await controls.listPause
      assert.ok(bootstrapped.has(args.query.directory), "bootstrap precedes worktree Instance initialization")
      return { data: sessions.filter((item) => item.directory === args.query.directory && item.title.includes(args.query.search)) }
    },
    async create(args) {
      calls.push({ method: "create", args })
      if (controls.createPause) await controls.createPause
      if (controls.createFailure) { const failure = controls.createFailure; controls.createFailure = null; if (failure instanceof Error) throw failure; return { error: failure } }
      const created = { id: `ses_child_${sessions.length}`, directory: args.query.directory, title: args.body.title, parentID: args.body.parentID }
      sessions.push(created)
      if (controls.failCreate) { controls.failCreate = false; throw new Error("simulated crash after native session creation") }
      return { data: created }
    },
    async messages(args) {
      calls.push({ method: "messages", args })
      if (controls.failTranscript && args.query.limit === undefined) throw new Error("simulated transcript outage")
      return { data: controls.transcript.slice(-args.query.limit) }
    },
    async status(args) {
      calls.push({ method: "status", args })
      if (controls.statusReply) return controls.statusReply
      return { data: controls.nativeBusy ? Object.fromEntries(sessions.map((item) => [item.id, { type: "busy" }])) : {} }
    },
    async abort(args) { calls.push({ method: "abort", args }); if (controls.abortError) throw new Error("abort transport disconnected"); return { data: true } },
    async prompt(args) {
      calls.push({ method: "prompt", args })
      assert.equal(Object.hasOwn(args.body, "tools"), false, "coder prompt never overwrites native session permissions")
      const actor = await broker.store.actor({ sessionID: args.path.id, directory: args.query.directory })
      const promptNumber = calls.filter((call) => call.method === "prompt").length
      const bound = await broker.runner.bind(actor, { partID: args.body.parts[0].id, messageID: args.body.messageID ?? `msg_native_user${promptNumber === 1 ? "" : `_${promptNumber}`}` })
      controls.boundPrompts = promptNumber
      if (controls.promptHook) await controls.promptHook(promptNumber)
      if (controls.failPrompt) { controls.failPrompt = false; throw new Error("simulated native prompt interruption") }
      if (controls.pause) await controls.pause
      const info = { id: "msg_native_answer", sessionID: args.path.id, parentID: bound.messageID, role: "assistant", agent: controls.finalAgent ?? "nurel-writer", ...(controls.finalAgent === "compaction" ? { summary: true, mode: "compaction" } : {}), modelID: args.body.model.modelID, providerID: args.body.model.providerID, finish: controls.finish ?? "stop", time: { completed: Date.now() },
        ...controls.reply?.(promptNumber) }
      controls.transcript = [{ info, parts: controls.finalParts ?? [{ type: "text", text: "Coding task finished" }] }]
      controls.finalHook?.()
      return { data: controls.transcript[0] }
    },
  } }
  // registryError: the team settings cannot be read, as loadRegistry fails on a missing or corrupt file.
  broker = await api.createTeamBroker({ workspace, client, readRegistry: async () => { if (controls.registryError) throw controls.registryError; return registry },
    bootstrap: async (task) => { if (controls.failBootstrap) { controls.failBootstrap = false; throw new Error("simulated interrupted preparation") }; await controls.bootstrapPause?.(task); bootstrapped.add(task.worktree) },
    discoveryFetch: async (url) => { controls.discovery.push(String(url)); return new Response(JSON.stringify([{ id: 2, n_ctx: 262144 }])) },
    ...overrides,
  })
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await broker.registerCoordinator(coordinator)
  const bindRequest = async (sessionID = coordinator.sessionID, settings = { investigationTaskLimit: 4, buildTaskLimit: 20, refill: { investigation: "explicit", build: "explicit" } }) => {
    const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
    return (await recordCoordinatorMessage(broker.store, { sessionID, message: { id: `msg_req_${randomUUID().slice(0, 8)}`, role: "user" },
      parts: [{ type: "text", text: "/team build Fixture scope" }], settings, command: { action: "build", request: "Fixture scope" } })).batch
  }
  const start = (extra = {}) => broker.start(coordinator, { agent: "glm-coder", title: "Implement accounts", prompt: "Build the account API", paths: ["src/api/**"], ...extra })
  return { workspace, broker, calls, controls, registry, coordinator, sessions, api, start, bindRequest, client }
}

// A derivation challenge (src/challenge.js) is resolved and frozen at start, outside team.testing.
test("a task's challenge is checked before anything starts and frozen with it: main's anchors quoted from its brief, the project default otherwise, or main's reasoned opt-out", async (t) => {
  const input = { agent: "glm-coder", title: "Count ways", prompt: "Count ordered 1/2-step sequences: three steps are 1+1+1, 1+2 or 2+1.", paths: ["src/api/**"] }
  const challenge = { subjects: ["src/api/ways.js#ways"], require: ["small"], anchors: [{ input: "[3]", output: "3", quote: "1+1+1, 1+2 or 2+1" }], reason: "a count" }
  const main = await fixture(t)
  await assert.rejects(main.broker.start(main.coordinator, { ...input, challenge: { ...challenge, anchors: [{ ...challenge.anchors[0], quote: "four ways" }] } }), /does not occur verbatim in the brief/)
  assert.deepEqual(await main.broker.store.tasks(), [], "a refused challenge starts nothing")
  const started = await main.broker.start(main.coordinator, { ...input, challenge })
  assert.deepEqual([started.snapshot.team.challenge.by, started.snapshot.team.challenge.anchors[0].quote, Object.hasOwn(started.snapshot.team.testing ?? {}, "challenge")], ["main", "1+1+1, 1+2 or 2+1", false])
  const project = await fixture(t)
  await mkdir(path.join(project.workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(project.workspace, ".nurel/testing.json"), JSON.stringify({ challenges: { subjects: ["src/api/ways.js#ways"], require: ["boundary"], reason: "every count here", limits: { sideMs: 5000 } } }))
  const defaulted = await project.broker.start(project.coordinator, input)
  assert.deepEqual([defaulted.snapshot.team.challenge.by, defaulted.snapshot.team.challenge.require, defaulted.snapshot.team.challenge.limits.sideMs], ["project", ["boundary"], 5000])
  const off = await fixture(t)
  await mkdir(path.join(off.workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(off.workspace, ".nurel/testing.json"), JSON.stringify({ challenges: { subjects: ["src/api/ways.js#ways"], require: ["small"], reason: "every count here" } }))
  const unbound = await off.broker.start(off.coordinator, { ...input, challenge: { subjects: [], require: [], anchors: [], reason: "renames only" } })
  assert.equal(Object.hasOwn(unbound.snapshot.team, "challenge"), false)
  assert.ok((await readTeamLog(off.broker.store.directory)).some((entry) => entry.task === unbound.id && /challenge does not bind this task: renames only/.test(entry.detail)))
})

// Time-based, so a loaded machine slows the poll down without failing it.
async function waitFor(check) {
  const until = Date.now() + 60000
  while (Date.now() < until) {
    if (await check()) return
    await delay(10)
  }
  throw new Error("Timed out waiting for the isolated broker")
}

test("a task given planned asset ids freezes their targets and the manifest's path at its base; unknown ids start nothing", async (t) => {
  const setup = await fixture(t)
  const { assetTargets, planAssets } = await import("../src/assets.js")
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(Object.hasOwn(task.snapshot, "assets"), false, "a project without a manifest freezes nothing of it")
  assert.equal(Object.hasOwn(task.snapshot.permission, "manifest"), false)
  await setup.broker.cancel(setup.coordinator, task.id, { reason: "make room" })
  const plane = { id: "plane", file: "src/api/plane.glb", role: "hero", size_m: 8 }
  await planAssets(setup.workspace, { assets: [plane] })
  const before = (await setup.broker.store.tasks()).length
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Build the boat", prompt: "Build it", paths: ["src/api/**"], assets: ["boat"] }), /No asset boat in assets\/assets\.json on the main branch, which plans plane/)
  assert.equal((await setup.broker.store.tasks()).length, before, "the refusal created no task")
  const built = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Build the plane", prompt: "Build it", paths: ["src/api/**"], assets: ["plane"] })
  await setup.broker.wait(built.id)
  assert.deepEqual(built.snapshot.assets.targets, { plane: assetTargets([plane]).targets.plane })
  assert.deepEqual([built.snapshot.assets.files, built.snapshot.permission.manifest], [{ plane: plane.file }, "assets/assets.json"])
  assert.deepEqual(built.snapshot.assets.scene, { allowance: { tris: 150000, decodedMB: 128 }, viewport: { width: 1280, height: 800, fov: 50 },
    planned: { tris: assetTargets([plane]).scene.tris, decodedMB: assetTargets([plane]).scene.decodedMB }, others: {} }, "the admitted scene, frozen with the task")
})

test("a sidecar-only edit cannot raise the next task's frozen asset ceiling", async (t) => {
  const setup = await fixture(t)
  const { planAssets } = await import("../src/assets.js")
  await planAssets(setup.workspace, { assets: [{ id: "plane", file: "src/api/plane.glb", role: "hero", size_m: 8 }] })
  const start = () => setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Build the plane", prompt: "Build it", paths: ["src/api/**"], assets: ["plane"] })
  const first = await start()
  await setup.broker.wait(first.id)
  const frozen = JSON.stringify(first.snapshot.assets)
  await setup.broker.cancel(setup.coordinator, first.id, { reason: "check the next admission" })
  await writeFile(path.join(setup.workspace, "src/api/plane.glb.asset.json"), JSON.stringify({ version: 1, id: "plane", route: "find",
    target: { ...first.snapshot.assets.targets.plane, tris: 200000, ceiling: { tris: 200000, prims: 1000, decodedMB: 256 } },
    limits: { tris: 200000, reason: "a sidecar cannot authorize this" }, stats: { triangles: 1 } }))
  await runGit(setup.workspace, ["add", "src/api/plane.glb.asset.json"])
  await runGit(setup.workspace, ["commit", "-qm", "fixture: change only the asset sidecar"])
  const next = await start()
  await setup.broker.wait(next.id)
  assert.notEqual(next.baseCommit, first.baseCommit, "the next task uses the new sidecar-only commit")
  assert.equal(JSON.stringify(next.snapshot.assets), frozen, "only the authoritative manifest defines the next task's targets and ceilings")
  assert.equal(next.snapshot.permission.manifest, first.snapshot.permission.manifest)
  await setup.broker.cancel(setup.coordinator, next.id, { reason: "fixture complete" })
})

test("bridge policy freezes manual admission without changing the registry or existing tasks", async (t) => {
  const setup = await fixture(t)
  const registry = structuredClone(setup.registry)
  await initBridge(setup.workspace, { exchange: path.join(setup.workspace, ".nurel/exchange"), peers: ["claude"], merge: "manual" })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(task.snapshot.team.merge, "manual", "an enabled manual bridge must disable automatic task merging")
  assert.deepEqual(setup.registry, registry, "admission must not rewrite the registry")
  await setBridgeEnabled(setup.workspace, false)
  assert.equal((await setup.broker.store.task(task.id)).snapshot.team.merge, "manual", "disabling the bridge cannot change an admitted policy")
})

const bridgePolicies = [
  { name: "manual bridge preserves registry manual", bridge: "manual", registry: "manual", expected: "manual" },
  { name: "auto bridge preserves registry manual", bridge: "auto", registry: "manual", expected: "manual" },
  { name: "auto bridge preserves registry auto", bridge: "auto", registry: "auto", expected: "auto" },
  { name: "disabled manual bridge preserves registry auto", bridge: "manual", disabled: true, registry: "auto", expected: "auto" },
  { name: "absent bridge preserves registry auto", registry: "auto", expected: "auto" },
]
bridgePolicies.forEach((policy) => test(`bridge policy ${policy.name}`, async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, merge: policy.registry }
  const registry = structuredClone(setup.registry)
  if (policy.bridge) await initBridge(setup.workspace, { exchange: path.join(setup.workspace, ".nurel/exchange"), peers: ["claude"], merge: policy.bridge })
  if (policy.disabled) await setBridgeEnabled(setup.workspace, false)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(task.snapshot.team.merge, policy.expected)
  assert.deepEqual(setup.registry, registry)
}))

test("bridge policy keeps a ready task out of automatic integration and permits an explicit merge", { timeout: 120000 }, async (t) => {
  const setup = await fixture(t)
  await initBridge(setup.workspace, { exchange: path.join(setup.workspace, ".nurel/exchange"), peers: ["claude"], merge: "manual" })
  setup.controls.promptHook = async () => {
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
    await runGit(task.worktree, ["add", "src/api/account.js"])
    await runGit(task.worktree, ["commit", "-qm", "implemented"])
    const candidate = await prepareTaskCandidate(setup.workspace, task)
    const current = await setup.broker.store.task(task.id)
    await setup.broker.store.transition(task.id, { revision: current.revision, state: "waiting-review", phase: "waiting-review", candidate })
  }
  const admitted = await setup.start()
  await setup.broker.wait(admitted.id)
  const store = setup.broker.store
  const ready = await [{ state: "reviewing", reviewID: `review-${"b".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }]
    .reduce(async (previous, change) => {
      const task = await previous
      return store.transition(task.id, { revision: task.revision, ...change })
    }, store.task(admitted.id))
  const filename = path.join(setup.workspace, ".nurel/registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } })
  setup.client.session.promptAsync = async () => ({ data: true })
  await attachSession(store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client },
    buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1])
  const idle = async () => {
    await attachSession(store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  }
  try {
    await idle()
    await idle()
    assert.equal((await store.task(ready.id)).state, "ready")
    assert.deepEqual(await store.records("integration-queue").list(), [])
    assert.equal(await readFile(path.join(setup.workspace, "src/api/account.js"), "utf8"), "export const account = 1\n")
    const request = JSON.parse(await hooks.tool.workflow_task_integrate.execute({ task_id: ready.id }, setup.coordinator))
    assert.equal(request.queued, true)
    await idle()
    assert.equal((await store.task(ready.id)).state, "merged")
    assert.equal((await runGit(setup.workspace, ["rev-parse", "HEAD"])).toString().trim(), ready.candidate.commit)
    assert.equal(await readFile(path.join(setup.workspace, "src/api/account.js"), "utf8"), "export const account = 2\n")
  } finally {
    await hooks.dispose()
  }
})

test("bridge policy accepts legacy settings with enabled omitted", async (t) => {
  const setup = await fixture(t)
  const settings = await initBridge(setup.workspace, { exchange: path.join(setup.workspace, ".nurel/exchange"), peers: ["claude"], merge: "manual" })
  delete settings.enabled
  await writeFile(settingsFile(setup.workspace), JSON.stringify(settings))
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(task.snapshot.team.merge, "manual")
})

const brokenBridgePolicies = [
  { name: "malformed JSON", content: "{", error: /JSON|property|position|end/i },
  { name: "invalid merge value", content: JSON.stringify({ version: 1, enabled: true, exchange: "/unused", as: "nurel", peers: ["claude"], merge: "always" }), error: /bridge\.merge/ },
  { name: "unreadable settings directory", error: /EISDIR|directory/i },
  ...["false", null, 0].map((enabled) => ({ name: `invalid enabled ${JSON.stringify(enabled)}`, content: JSON.stringify({ version: 1, enabled, exchange: "/unused", as: "nurel", peers: ["claude"], merge: "auto" }), error: /bridge\.enabled/ })),
]
brokenBridgePolicies.forEach((policy) => test(`bridge policy refuses ${policy.name} before admission or discovery`, async (t) => {
  const setup = await fixture(t)
  if (policy.content) await writeFile(settingsFile(setup.workspace), policy.content)
  if (!policy.content) await mkdir(settingsFile(setup.workspace))
  const calls = structuredClone(setup.calls)
  const branches = (await execute("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: setup.workspace })).stdout
  // Even the negative implementation must settle its own unexpectedly admitted coder.
  const outcome = await setup.start().then(async (task) => { await setup.broker.wait(task.id); return { task } }, (error) => ({ error }))
  assert.ok(outcome.error, "broken bridge settings must refuse task admission")
  assert.match(outcome.error.message, policy.error)
  assert.deepEqual(await setup.broker.store.tasks(), [])
  assert.deepEqual(setup.calls, calls)
  assert.deepEqual(setup.controls.discovery, [])
  assert.equal((await execute("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], { cwd: setup.workspace })).stdout, branches)
}))

test("graceful exit interrupts only local executions and retains their admitted work", async (t) => {
  const setup = await fixture(t)
  const blocked = Promise.withResolvers()
  t.after(() => blocked.resolve())
  setup.controls.pause = blocked.promise
  const started = await setup.start()
  await waitFor(() => setup.controls.boundPrompts === 1)
  const before = await setup.broker.runner.inspect(started.id)
  await Promise.all([setup.broker.interrupt(), setup.broker.interrupt()])
  const after = await setup.broker.runner.inspect(started.id)
  assert.equal(after.task.state, "running")
  assert.equal(after.task.phase, "interrupted")
  assert.equal(after.record.status, "interrupted")
  assert.equal(after.record.nativeStop.status, "confirmed")
  assert.deepEqual(after.admission, before.admission)
  assert.deepEqual(after.task.counters, before.task.counters)
  assert.equal(after.task.branch, before.task.branch)
  assert.equal(setup.calls.filter((call) => call.method === "abort").length, 1)
  assert.equal((await setup.broker.resume(setup.coordinator, started.id)).started, false)
  blocked.resolve()
})

test("graceful exit leaves a completed coder input unchanged and never aborts it", async (t) => {
  const setup = await fixture(t)
  const started = await setup.start()
  await setup.broker.wait(started.id)
  const before = await setup.broker.runner.inspect(started.id)
  await setup.broker.interrupt()
  assert.deepEqual(await setup.broker.runner.inspect(started.id), before)
  assert.equal(setup.calls.filter((call) => call.method === "abort").length, 0)
})

test("graceful exit retains coder ownership when the original native stop is unconfirmed", async (t) => {
  const setup = await fixture(t)
  const blocked = Promise.withResolvers()
  t.after(() => blocked.resolve())
  setup.controls.pause = blocked.promise
  setup.controls.nativeBusy = true
  setup.controls.abortError = true
  const started = await setup.start()
  await waitFor(() => setup.controls.boundPrompts === 1)
  await setup.broker.interrupt()
  const after = await setup.broker.runner.inspect(started.id)
  assert.equal(after.task.phase, "interrupted")
  assert.equal(after.record.status, "active")
  assert.equal(after.record.nativeStop.status, "unconfirmed")
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 1)
})

test("an unsubmitted coder waits for a qualified coordinator reply before another reminder", async (t) => {
  const setup = await fixture(t)
  const messages = {}
  const execution = {}
  setup.controls.promptHook = async (number) => {
    if (number !== 1) return
    const task = (await setup.broker.store.tasks({ activeOnly: true }))[0]
    const coder = await setup.broker.store.actor({ sessionID: task.sessionID, directory: task.worktree })
    messages.question = await sendMail(setup.broker.store, coder, { to: "coordinator", intent: "question", body: "Which API version should I support?" })
  }
  try {
    const task = execution.task = await setup.start()
    await setup.broker.wait(task.id)
    const remind = () => setup.broker.store.task(task.id).then((current) => remindUnsubmitted({ store: setup.broker.store, broker: setup.broker, directory: setup.workspace }, current, "code-review", new Set()))
    assert.equal(await remind(), undefined)
    assert.equal(setup.controls.boundPrompts, 1)
    const status = await setup.broker.status(setup.coordinator, task.id)
    assert.equal(status.execution.coordination.pending, true)
    assert.deepEqual(status.execution.coordination.questions, [messages.question.to + "/" + messages.question.id])
    assert.equal(taskStateLabel((await readTeamView(setup.broker.store, { sessionID: setup.coordinator.sessionID })).tasks.find((row) => row.id === task.id)), "awaiting coordinator")
    await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), { to: task.id, intent: "update", re: messages.question.id, body: "I am still checking the API." })
    assert.equal(await remind(), undefined)
    assert.equal(setup.controls.boundPrompts, 1)
    await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), { to: task.id, intent: "reply", re: messages.question.id, body: "Support version two." })
    assert.ok((await remind()).id)
    await setup.broker.wait(task.id)
    assert.equal(setup.controls.boundPrompts, 2)
    assert.equal((await setup.broker.status(setup.coordinator, task.id)).execution.coordination.pending, false)
  } finally {
    if (execution.task) await setup.broker.wait(execution.task.id)
  }
})

test("a failed setup immediately reports its task and recovery to the coordinator without a native coder", async (t) => {
  const setup = await fixture(t, { prepare: async () => { throw new Error("Task setup command failed (exit 1): npm ci requires a package-lock.json") } })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const before = await setup.broker.store.task(task.id)
  assert.equal(before.state, "queued")
  assert.equal(before.phase, "interrupted")
  assert.equal(before.sessionID, null)
  assert.equal(setup.calls.filter((call) => ["create", "prompt"].includes(call.method)).length, 0)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].urgent, true)
  assert.equal(inbox.messages[0].intent, "finding")
  assert.match(inbox.messages[0].body, /glm-coder/)
  assert.ok(inbox.messages[0].body.includes(task.id))
  assert.match(inbox.messages[0].body, /npm ci requires a package-lock\.json/)
  assert.match(inbox.messages[0].body, /workflow_task_cancel.*workflow_task_start/s)
  assert.match(inbox.messages[0].body, /current setup command/i)
  await setup.broker.status(setup.coordinator, task.id)
  assert.deepEqual(await setup.broker.store.task(task.id), before, "notice changes no task, frozen setup or budget")
})

test("a setup that runs and fails still starts the coder, whose assignment carries its output, instead of failing the task before any request", async (t) => {
  const held = {}
  const setup = await fixture(t, { prepare: (task, options) => createTaskSetup({ store: held.store })(task, options) })
  held.store = setup.broker.store
  // The task's only input is its assignment.
  t.after(setup.api.registerAdmissionHook((actor) => assignmentSetupNote(setup.broker.store, actor.taskID), { workspace: setup.workspace, key: "setup" }))
  setup.registry.team = { ...setup.registry.team, worktreeSetup: "printf 'npm error code EUSAGE\\nnpm error npm ci can only install with an existing package-lock.json\\n' >&2; exit 1" }
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const prompt = setup.calls.find((call) => call.method === "prompt")
  assert.ok(prompt, "the coder is prompted")
  assert.match(prompt.args.body.parts[0].text, /Checkout setup failed before you started: `printf .*` exited 1\. The end of its output:\n```\nnpm error code EUSAGE\nnpm error npm ci can only install with an existing package-lock\.json\n```/)
  assert.equal((await setup.broker.store.records("setup").read(`${task.id}.json`)).status, "failed")
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.ok(!inbox.messages.some((message) => message.body.includes("stopped: Task setup command failed")), "main is not told the task stopped")
})

test("a failed setup notice survives a missed publication and root reload without repeating or resuming", async (t) => {
  const setup = await fixture(t, { prepare: async () => { throw new Error("Task setup command failed (exit 7)") } })
  const box = setup.broker.store.records("mail/coordinator-ses_main")
  await box.write("state.json", { version: 1, next: 0 })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const before = await setup.broker.store.task(task.id)
  const stopped = (await setup.broker.runner.inspect(task.id)).record
  assert.equal(stopped.status, "interrupted")
  assert.ok(stopped.releasedAt, "notice failure does not retain the runner owner")
  await box.write("state.json", { version: 1, next: 1 })
  const api = await import(`${moduleURL}?failure-recovery=${task.id}`)
  const recovered = await api.createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry })
  const { notifyTaskFailure } = await import("../src/team-reminders.js")
  await notifyTaskFailure(recovered.store, await recovered.store.task(task.id))
  await notifyTaskFailure(recovered.store, await recovered.store.task(task.id))
  const inbox = await readInbox(recovered.store, await recovered.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.deepEqual(await recovered.store.task(task.id), before)
  assert.equal(setup.calls.filter((call) => ["create", "prompt"].includes(call.method)).length, 0)
})

test("task-failure notices reject other coordinators and become stale after cancellation", async (t) => {
  const setup = await fixture(t, { prepare: async () => { throw new Error("Task setup command failed (exit 7)") } })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const before = await setup.broker.store.task(task.id)
  const actor = await setup.broker.store.actor(setup.coordinator)
  await assert.rejects(sendMail(setup.broker.store, actor, { to: "coordinator", body: "ordinary self mail" }), /cannot message itself/)
  const other = await setup.broker.registerCoordinator({ sessionID: "ses_other", directory: setup.workspace })
  await assert.rejects(sendMail(setup.broker.store, other, { to: "coordinator", body: "foreign task notice", urgent: true, intent: "finding" },
    { noticeTask: task.id }), /registered coordinator/)
  await setup.broker.cancel(setup.coordinator, task.id)
  const { notifyTaskFailure } = await import("../src/team-reminders.js")
  assert.equal(await notifyTaskFailure(setup.broker.store, before), undefined, "the exact delivered failure needs no publication retry")
  assert.equal((await notifyTaskFailure(setup.broker.store, { ...before, lastError: "a different stale failure" })).delivered, false)
  assert.equal(await notifyTaskFailure(setup.broker.store, await setup.broker.store.task(task.id)), undefined)
  assert.equal((await readInbox(setup.broker.store, actor)).messages.length, 1)
})

test("a delivered failure skips runner/setup reads and a normal repair loop does not raise an urgent failure", async (t) => {
  const setup = await fixture(t, { prepare: async () => { throw new Error("Task setup command failed (exit 7)") } })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const failed = await setup.broker.store.task(task.id)
  const { notifyTaskFailure, taskFailure } = await import("../src/team-reminders.js")
  const cached = { ...setup.broker.store, records(folder) {
    assert.equal(folder, "failure-notices", "an already delivered failure must use only its marker")
    return setup.broker.store.records(folder)
  } }
  assert.equal(await notifyTaskFailure(cached, failed), undefined)
  // The runner publishes a repair as fixing before it ends. Gross native review
  // attempts do not turn active repair into a terminal test failure.
  const repairing = { ...failed, phase: "executing", state: "fixing", counters: { ...failed.counters, reviewRounds: 1 } }
  assert.equal(taskFailure(repairing), false)
  assert.equal(taskFailure({ ...repairing, counters: { ...repairing.counters, reviewRounds: repairing.snapshot.team.reviewRounds } }), false)
  assert.equal(taskFailure({ ...repairing, phase: "interrupted" }), true, "an interrupted repair still requires recovery")
  assert.equal(taskFailure({ ...repairing, phase: "ended", state: "tests-failed" }), true, "an ended failed check is held, not active repair")
})

test("cancel and replacement use the current setup without changing the failed task's snapshot or budgets", async (t) => {
  const prepared = []
  const setup = await fixture(t, { prepare: async (task) => {
    prepared.push(task.snapshot.team.setup)
    if (task.snapshot.team.setup === "old failing setup") throw new Error("Task setup command failed (exit 7)")
  } })
  setup.registry.team = { ...setup.registry.team, worktreeSetup: "old failing setup" }
  const old = await setup.start()
  await setup.broker.wait(old.id)
  const failed = await setup.broker.store.task(old.id)
  setup.registry.team.worktreeSetup = "new current setup"
  await setup.broker.cancel(setup.coordinator, old.id)
  const replacement = await setup.start()
  await setup.broker.wait(replacement.id)
  const retained = await setup.broker.store.task(old.id)
  const current = await setup.broker.store.task(replacement.id)
  assert.notEqual(current.id, old.id)
  assert.deepEqual(prepared, ["old failing setup", "new current setup"])
  assert.equal(retained.state, "cancelled")
  assert.deepEqual(retained.snapshot, failed.snapshot)
  assert.deepEqual(retained.counters, failed.counters)
  assert.equal(current.snapshot.team.setup, "new current setup")
  assert.equal(current.state, "running")
  assert.equal(current.counters.modelRequests, 0, "the fixture client does not run a provider")
})

test("a confirmed final without submission produces one durable coordinator finding and leaves resumption available", async (t) => {
  const { broker, coordinator, start, calls } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  const before = await broker.store.task(task.id)
  await broker.status(coordinator, task.id)
  await broker.status(coordinator, task.id)
  const inbox = await readInbox(broker.store, await broker.store.actor(coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].intent, "finding")
  assert.match(inbox.messages[0].body, /glm-coder.*ended.*without submitting/i)
  assert.match(inbox.messages[0].body, /resume|review/i)
  assert.deepEqual(await broker.store.task(task.id), before)
  assert.equal(before.state, "running")
  assert.equal(calls.filter(call => call.method === "prompt").length, 1)
  assert.equal((await broker.runner.inspect(task.id)).record.status, "idle")
  assert.equal((await readTeamLog(broker.store.directory)).filter(entry => entry.type === "message" && /without submitting/.test(entry.body)).length, 1)
})

test("a coder reply cut off while thinking completes unsubmitted, is reminded once to think briefly and act, and is reported when cut off again", async (t) => {
  const setup = await fixture(t)
  Object.assign(setup.controls, { finish: "length", finalParts: [{ type: "reasoning", text: "Planning the whole account API before writing any file." }] })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const first = await setup.broker.runner.latestCompletion(task.id)
  assert.deepEqual([first.completionOutcome, first.cutOff], ["unsubmitted", true])
  assert.equal((await setup.broker.store.task(task.id)).phase, "executing", "not interrupted")
  const coordinator = await setup.broker.store.actor(setup.coordinator)
  assert.match((await readInbox(setup.broker.store, coordinator)).messages[0].body, /glm-coder ended its turn without submitting a candidate .*: its reply hit the output limit while still thinking and did nothing/)
  const remind = () => setup.broker.store.task(task.id).then((current) => remindUnsubmitted({ store: setup.broker.store, broker: setup.broker, directory: setup.workspace }, current, "code-review", new Set()))
  assert.ok((await remind()).id)
  const reminders = await setup.broker.store.records("root-reminders").read(`${task.id}.json`)
  assert.match(reminders.turns[0].body, /^Automatic team reminder: Your last reply hit the output limit while still thinking and did nothing\. Think briefly, then act/)
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 2, "the reminder woke the coder once")
  assert.equal((await setup.broker.runner.latestCompletion(task.id)).cutOff, true)
  await remind()
  assert.match((await readInbox(setup.broker.store, coordinator)).messages.at(-1).body, /glm-coder task .* ran out of output twice while thinking and did nothing, the second time straight after its reminder/)
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 2, "nothing more was sent to the coder")
})

test("a fresh broker recovers a missed completion notice without replay or budget renewal", async (t) => {
  const setup = await fixture(t)
  const box = setup.broker.store.records("mail/coordinator-ses_main")
  setup.controls.promptHook = async () => { await box.write("state.json", { version: 1, next: 0 }) }
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const before = await setup.broker.store.task(task.id)
  assert.equal((await setup.broker.runner.inspect(task.id)).record.status, "idle", "notice failure never interrupts a completed native turn")
  assert.equal((await setup.broker.runner.latestCompletion(task.id)).completionOutcome, "unsubmitted")
  assert.ok((await setup.broker.store.records("completion-notice-errors").read(`${task.id}.json`)).detail)
  await box.write("state.json", { version: 1, next: 1 })
  const api = await import(`${moduleURL}?completion-recovery=${task.id}`)
  const recovered = await api.createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry })
  await recovered.status(setup.coordinator, task.id)
  assert.equal((await readInbox(recovered.store, await recovered.store.actor(setup.coordinator))).messages.length, 1)
  assert.deepEqual(await recovered.store.task(task.id), before)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 1)
})

test("a genuinely submitted final produces no unfinished-turn notice", async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = async () => {
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
    await runGit(task.worktree, ["add", "src/api/account.js"])
    await runGit(task.worktree, ["commit", "-qm", "implemented"])
    const candidate = await prepareTaskCandidate(setup.workspace, task)
    const current = await setup.broker.store.task(task.id)
    await setup.broker.store.transition(task.id, { revision: current.revision, state: "waiting-review", phase: "waiting-review", candidate })
  }
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal((await setup.broker.runner.latestCompletion(task.id)).completionOutcome, undefined)
  assert.equal((await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))).messages.length, 0)
})

test("an interrupted native turn emits no premature completed-turn notice", async (t) => {
  const setup = await fixture(t)
  setup.controls.failPrompt = true
  const task = await setup.start()
  await setup.broker.wait(task.id)
  await setup.broker.status(setup.coordinator, task.id)
  assert.equal(await setup.broker.runner.latestCompletion(task.id), undefined)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].urgent, true)
  assert.match(inbox.messages[0].body, /stopped: simulated native prompt interruption/)
  assert.doesNotMatch(inbox.messages[0].body, /ended its turn without submitting/)
})

test("cancellation confirms an already-completed local coder without aborting or replaying it", async (t) => {
  const { broker, coordinator, start, calls } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  await broker.execute(task.id, { kind: "mail", text: "Verify the account once more" })
  await broker.wait(task.id)
  const before = await broker.runner.inspect(task.id)
  assert.equal(before.record.status, "idle")
  assert.equal(before.record.nextSequence, 3)
  const result = await broker.cancel(coordinator, task.id)
  assert.equal(result.coderStop.status, "confirmed")
  assert.equal(calls.filter((call) => call.method === "abort").length, 0)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 2)
  assert.equal((await broker.runner.inspect(task.id)).record.token, before.record.token)
  assert.equal((await broker.cancel(coordinator, task.id)).coderStop.status, "confirmed")
  assert.equal(calls.filter((call) => call.method === "abort").length, 0)
})

test("cancellation does not infer idle completion from another process's coder record", async (t) => {
  const { broker, coordinator, start, calls } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  const before = await broker.runner.inspect(task.id)
  await broker.store.records("runners").write(`${task.id}.json`, { ...before.record, pid: process.pid + 100000 })
  const count = calls.length
  const result = await broker.cancel(coordinator, task.id)
  assert.equal(result.coderStop.status, "unconfirmed")
  assert.equal(calls.length, count, "a different engine's session absence proves nothing")
})

test("coordinator cancellation ends an ignored-signal prompt and preserves its private work", async (t) => {
  const { broker, controls, coordinator, start, calls, workspace } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  const task = await start()
  try {
    await waitFor(() => calls.some((call) => call.method === "prompt"))
    const before = await broker.store.task(task.id)
    await writeFile(path.join(before.worktree, "src/api/account.js"), "export const account = 42\n")
    const waiting = broker.wait(task.id)
    const cancelled = await broker.cancel(coordinator, task.id)
    assert.equal(cancelled.state, "cancelled")
    assert.equal(cancelled.coderStop.status, "confirmed")
    const result = await Promise.race([waiting, delay(1000).then(() => { throw new Error("cancel did not settle ignored-signal SDK prompt") })])
    assert.match(result.error, /cancel/i)
    assert.equal((await broker.store.task(task.id)).worktree, before.worktree)
    const git = (args, cwd) => execute("git", args, { cwd }).then((result) => result.stdout.trim())
    // Its uncommitted work is committed on its branch once its coder stopped, for continue_from.
    assert.deepEqual(cancelled.saved.files, ["src/api/account.js"])
    assert.equal(await git(["show", `${before.branch}:src/api/account.js`], workspace), "export const account = 42")
    assert.match(await git(["log", "-1", "--format=%s", before.branch], workspace), /^WIP: glm-coder's uncommitted work, saved by NurelCode when task task-\w+ stopped at its cancellation$/)
    assert.equal(await git(["diff"], before.worktree), "")
    assert.equal(calls.filter((call) => call.method === "abort").length, 1)
    assert.equal(calls.find((call) => call.method === "abort").args.path.id, before.sessionID)
    assert.equal((await broker.status(coordinator, task.id)).execution.cancellation.coderStop.status, "confirmed")
    await assert.rejects(broker.resume(coordinator, task.id), /ended|terminal/)
    assert.equal((await broker.wake(task.id, { text: "resume" })).delivered, false)
    assert.equal((await broker.cancel(coordinator, task.id)).state, "cancelled")
    assert.equal(calls.filter((call) => call.method === "abort").length, 1)
  } finally { pending.resolve() }
})

// A task an earlier NurelCode process ran and left interrupted, with its coder's uncommitted work in its
// worktree: its runner record is that process's (runner: pid, status, stop), as a restart leaves it.
// The record names that process without its start ticks, which this test cannot know: on Linux the
// ticks this test process started at would name another process than the parent the pid may be.
// The record names a process (runner.pid) whose own start it does not carry: this process's, left
// in, would say that pid is another process's by now (src/lock.js), and the holder gone.
async function leftInterrupted(t, runner) {
  const setup = await fixture(t)
  const started = await setup.start()
  await setup.broker.wait(started.id)
  const inspected = await setup.broker.runner.inspect(started.id)
  await setup.broker.store.records("runners").write(`${started.id}.json`, { ...inspected.record, start: undefined, started: undefined, ...runner })
  const task = await setup.broker.store.transition(started.id, { revision: inspected.task.revision, state: inspected.task.state, phase: "interrupted" })
  await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 42\n")
  const git = (args, cwd = setup.workspace) => execute("git", args, { cwd }).then((result) => result.stdout.trim())
  return { ...setup, task, git, tip: await git(["rev-parse", task.branch]) }
}
// What the team plugin's release does for a later main session (src/team-plugin.js release).
const released = { onlyIf: (current) => current.phase === "interrupted", released: true }
const confirmedStop = { status: "confirmed", detail: "Native loop is idle; inference completion remains governed by its generation lease", at: Date.now() }

for (const [name, runner] of [["released its claim once its coder stopped", { status: "interrupted", nativeStop: confirmedStop }], ["crashed holding its claim", { status: "active" }]])
  test(`releasing an interrupted task whose NurelCode process ${name} saves its uncommitted work as a WIP commit on its branch, named in its cancellation record`, async (t) => {
    const setup = await leftInterrupted(t, { ...runner, pid: spawnSync(process.execPath, ["-e", ""]).pid })
    const result = await setup.broker.cancel(setup.coordinator, setup.task.id, released)
    assert.equal(result.state, "cancelled")
    assert.equal(result.coderStop.status, "unconfirmed", "this process confirmed no stop; the process that ran the coder has ended")
    assert.match(result.saved.commit, /^[a-f0-9]{40}$/)
    assert.deepEqual(result.saved.files, ["src/api/account.js"])
    assert.equal(await setup.git(["rev-parse", setup.task.branch]), result.saved.commit)
    assert.equal(await setup.git(["rev-parse", `${result.saved.commit}^`]), setup.tip)
    assert.equal(await setup.git(["show", `${setup.task.branch}:src/api/account.js`]), "export const account = 42")
    assert.match(await setup.git(["log", "-1", "--format=%s", setup.task.branch]), /^WIP: glm-coder's uncommitted work, saved by NurelCode when task task-\w+ stopped at its cancellation$/)
    assert.equal(await setup.git(["diff", "HEAD"], setup.task.worktree), "", "nothing stays stranded in its worktree")
    assert.deepEqual((await setup.broker.store.records("cancellations").read(`${setup.task.id}.json`)).saved, result.saved, "its cancellation record says where the work is")
    assert.deepEqual((await setup.broker.cancel(setup.coordinator, setup.task.id)).saved, result.saved, "a repeated cancel keeps what was saved")
  })

test("a narrower continuation tells Main about omitted files without widening write access", async t => {
  const setup = await leftInterrupted(t, { status: "interrupted", nativeStop: confirmedStop, pid: spawnSync(process.execPath, ["-e", ""]).pid })
  await writeFile(path.join(setup.task.worktree, "src/api/required.js"), "export const required = true\n")
  await setup.broker.cancel(setup.coordinator, setup.task.id, released)
  const next = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", paths: ["src/api/account.js"], continueFrom: setup.task.id })
  await setup.broker.wait(next.id)
  const store = setup.broker.store
  const record = await store.records("salvage").read(`${next.id}.json`)
  assert.deepEqual([record.status, record.files, record.outside], ["partial", ["src/api/account.js"], ["src/api/required.js"]])
  await assert.rejects(readFile(path.join(next.worktree, "src/api/required.js")), { code: "ENOENT" })
  const inbox = await readInbox(store, await store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(item => item.urgent && item.body.includes(setup.task.id) && item.body.includes("excluded 1 file.")).length, 1)
})

test("a new main session's task that continues a task it released brings in the work the release saved", async (t) => {
  const setup = await leftInterrupted(t, { status: "interrupted", nativeStop: confirmedStop, pid: spawnSync(process.execPath, ["-e", ""]).pid })
  const result = await setup.broker.cancel(setup.coordinator, setup.task.id, released)
  const later = { sessionID: "ses_later", directory: setup.workspace }
  await setup.broker.registerCoordinator(later)
  const next = await setup.broker.start(later, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", paths: ["src/api/**"], continueFrom: setup.task.id })
  await setup.broker.wait(next.id)
  const salvage = await setup.broker.store.records("salvage").read(`${next.id}.json`)
  assert.deepEqual([salvage.status, salvage.from, salvage.commit, salvage.files, salvage.error], ["applied", setup.task.id, result.saved.commit, ["src/api/account.js"], null])
  assert.equal(await readFile(path.join(next.worktree, "src/api/account.js"), "utf8"), "export const account = 42\n")
  // It came in uncommitted, for its coder to finish; the coder's turn then ended without a
  // submission, so NurelCode banked it on the new task's branch as a WIP checkpoint.
  assert.equal(await setup.git(["status", "--porcelain", "--", "src"], next.worktree), "")
  assert.match(await setup.git(["log", "-1", "--format=%s"], next.worktree), /^WIP checkpoint: glm-coder's uncommitted work at the end of a turn without a submission \(task task-\w+, admission-\w+\)$/)
  assert.equal(await setup.git(["show", `${next.branch}:src/api/account.js`]), "export const account = 42")
})

// The carry's status says what came in: applied when every file did, partial when some did not
// apply, failed when none came in; the team log and the coder's note say the same.
for (const [name, extra, status, logged] of [
  ["some of its files", { "src/api/ledger.js": "export const ledger = 1\n" }, "partial", /^Brought in part of the committed work of task task-\w+ \(1 file; 1 did not apply and is the coder's to redo: src\/api\/account\.js\)$/],
  ["none of its files", {}, "failed", /^Could not bring in the work of task task-\w+: none of its 1 file applies here, and it is the coder's to redo: src\/api\/account\.js$/]])
  test(`a task that continues one whose work applies to ${name} records the carry as ${status}`, async (t) => {
    const setup = await leftInterrupted(t, { status: "interrupted", nativeStop: confirmedStop, pid: spawnSync(process.execPath, ["-e", ""]).pid })
    for (const [file, content] of Object.entries(extra)) await writeFile(path.join(setup.task.worktree, file), content)
    await setup.broker.cancel(setup.coordinator, setup.task.id, released)
    // Main changed the account meanwhile, so that file of the work no longer applies.
    await writeFile(path.join(setup.workspace, "src/api/account.js"), "export const account = 7\n")
    await setup.git(["commit", "-qam", "main changes the account"])
    const next = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", paths: ["src/api/**"], continueFrom: setup.task.id })
    await setup.broker.wait(next.id)
    const salvage = await setup.broker.store.records("salvage").read(`${next.id}.json`)
    assert.deepEqual([salvage.status, salvage.files, salvage.rejected.map((item) => item.file), salvage.error], [status, Object.keys(extra), ["src/api/account.js"], null])
    assert.ok((await readTeamLog(setup.broker.store.directory)).some((entry) => entry.type === "note" && entry.task === next.id && logged.test(entry.detail)))
    assert.match(await readFile(path.join(next.worktree, "src/api/account.js"), "utf8"), /^export const account = 7/, "main's version stays")
  })

for (const [name, runner, options] of [["holds its claim", { status: "active" }, {}], ["released its claim without confirming its coder stopped", { status: "interrupted" }, released]])
  test(`a cancellation never saves the work of a coder another live NurelCode process ${name}; continue_from saves it once that process has ended`, async (t) => {
    const setup = await leftInterrupted(t, { ...runner, pid: process.ppid })
    const records = setup.broker.store.records("cancellations")
    const result = await setup.broker.cancel(setup.coordinator, setup.task.id, options)
    assert.equal(result.state, "cancelled")
    assert.deepEqual(result.saved, { error: `NurelCode process ${process.ppid}, which ran its coder, is still running` })
    assert.equal(await setup.git(["rev-parse", setup.task.branch]), setup.tip, "nothing was committed on its branch")
    assert.equal(await setup.git(["diff", "--name-only"], setup.task.worktree), "src/api/account.js", "its work stays uncommitted in its worktree")
    assert.deepEqual((await records.read(`${setup.task.id}.json`)).saved, result.saved)
    // That process ends: a task that continues this one saves the work first and brings it in.
    const inspected = await setup.broker.runner.inspect(setup.task.id)
    await setup.broker.store.records("runners").write(`${setup.task.id}.json`, { ...inspected.record, pid: spawnSync(process.execPath, ["-e", ""]).pid })
    const next = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", paths: ["src/api/**"], continueFrom: setup.task.id })
    await setup.broker.wait(next.id)
    const saved = (await records.read(`${setup.task.id}.json`)).saved
    assert.match(saved.commit, /^[a-f0-9]{40}$/)
    assert.deepEqual(saved.files, ["src/api/account.js"])
    assert.equal((await setup.broker.store.records("salvage").read(`${next.id}.json`)).commit, saved.commit)
    assert.equal(await readFile(path.join(next.worktree, "src/api/account.js"), "utf8"), "export const account = 42\n")
  })

test("cancellation by a different coordinator has no side effects", async (t) => {
  const { broker, start, workspace, calls } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  const stranger = { sessionID: "ses_other_root", directory: workspace }
  await broker.registerCoordinator(stranger)
  await assert.rejects(broker.cancel(stranger, task.id), /different coordinator/)
  assert.equal((await broker.store.task(task.id)).state, "running")
  assert.equal(calls.filter((call) => call.method === "abort").length, 0)
})

test("a later main session's new task continues from an earlier session's ended task, never from one still active", async (t) => {
  const { broker, start, workspace, coordinator } = await fixture(t)
  const earlier = await start()
  await broker.wait(earlier.id)
  const later = { sessionID: "ses_later_root", directory: workspace }
  await broker.registerCoordinator(later)
  const input = { agent: "glm-coder", title: "Continue accounts", prompt: "Finish the account API", paths: ["src/api/**"], continueFrom: earlier.id }
  // Its coder's turn ended: continue_from names mail, which goes on, never a resume that cannot start.
  await assert.rejects(broker.start(later, input), /is still running, so no new task continues from it\. Send glm-coder its next step with workflow_message .* If it should not go on, cancel it with workflow_task_cancel/)
  await broker.cancel(coordinator, earlier.id)
  const continued = await broker.start(later, input)
  assert.equal((await broker.store.task(continued.id)).coordinator.sessionID, later.sessionID)
  await broker.wait(continued.id)
})

for (const duringPublication of [false, true]) test(`refused cancellation preserves normal coder release when its final arrives ${duringPublication ? "during" : "after"} publication`, async (t) => {
  const { broker, controls, coordinator, start, calls } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  const task = await start()
  // This race is about the final of an already-bound turn. Waiting only for
  // entry to prompt can let cancellation hold the lock that bind still needs,
  // while the injected publication hook itself waits for that turn's final.
  await waitFor(() => controls.boundPrompts === 1)
  const withStoreLock = broker.store.withStoreLock
  const completed = Promise.withResolvers()
  controls.finalHook = () => completed.resolve()
  broker.store.withStoreLock = (callback) => withStoreLock((transaction) => callback({ ...transaction,
    async transition(id, change) {
      if (id !== task.id || change.state !== "cancelled") return transaction.transition(id, change)
      if (duringPublication) {
        pending.resolve()
        await completed.promise
      }
      throw new Error("EIO simulated cancellation publication refusal")
    },
  }))
  try {
    await assert.rejects(broker.cancel(coordinator, task.id), /publication refusal/)
    broker.store.withStoreLock = withStoreLock
    pending.resolve()
    const result = await broker.wait(task.id)
    assert.equal(result.error, undefined)
    const settled = await broker.runner.inspect(task.id)
    assert.equal(settled.task.state, "running")
    assert.equal(settled.record.status, "idle", "a refused cancellation must not strand the original active claim")
    assert.equal(settled.admission, undefined)
    assert.equal(calls.filter((call) => call.method === "abort").length, 0)
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
    assert.equal((await broker.store.records("cancellations").list()).length, 0)
  } finally {
    broker.store.withStoreLock = withStoreLock
    pending.resolve()
    await broker.wait(task.id)
  }
})

test("a cancellation error after terminal publication retains its exact claim for reconciliation", async (t) => {
  const { broker, controls, coordinator, start, calls } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  const task = await start()
  await waitFor(() => calls.some((call) => call.method === "prompt"))
  const withStoreLock = broker.store.withStoreLock
  broker.store.withStoreLock = (callback) => withStoreLock((transaction) => callback({ ...transaction,
    async transition(id, change) {
      const result = await transaction.transition(id, change)
      if (id === task.id && change.state === "cancelled") throw new Error("EIO after terminal publication")
      return result
    },
  }))
  try {
    await assert.rejects(broker.cancel(coordinator, task.id), /after terminal publication/)
    broker.store.withStoreLock = withStoreLock
    pending.resolve()
    await broker.wait(task.id)
    const retained = await broker.runner.inspect(task.id)
    assert.equal(retained.task.state, "cancelled")
    assert.equal(retained.record.status, "active", "terminal publication keeps cleanup ownership even when the call fails")
    assert.equal((await broker.store.records("cancellations").list()).length, 0)
    const result = await broker.cancel(coordinator, task.id)
    assert.equal(result.coderStop.status, "unconfirmed", "the finished local job no longer grants stop authority")
    const cleaned = await broker.runner.inspect(task.id)
    assert.equal(cleaned.record.token, retained.record.token)
    assert.equal(cleaned.record.status, "active")
    assert.equal(calls.filter((call) => call.method === "abort").length, 0)
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
  } finally { broker.store.withStoreLock = withStoreLock; pending.resolve(); await broker.wait(task.id) }
})

test("cancelling during session discovery prevents a late native create or prompt", async (t) => {
  const { broker, controls, coordinator, start, calls } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.listPause = pending.promise
  const task = await start()
  try {
    await waitFor(() => calls.some((call) => call.method === "list"))
    const result = await broker.cancel(coordinator, task.id)
    assert.equal(result.state, "cancelled")
    assert.equal(result.coderStop.status, "not-started")
    await broker.wait(task.id)
    pending.resolve()
    await delay(30)
    assert.equal(calls.filter((call) => ["create", "prompt", "abort"].includes(call.method)).length, 0)
  } finally { pending.resolve() }
})

test("unconfirmed cancellation retains its claim until the original native engine reports idle", async (t) => {
  const { broker, controls, coordinator, start, calls } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  controls.nativeBusy = true
  controls.abortError = true
  const task = await start()
  try {
    await waitFor(() => calls.some((call) => call.method === "prompt"))
    const result = await broker.cancel(coordinator, task.id)
    assert.equal(result.coderStop.status, "unconfirmed")
    await broker.wait(task.id)
    let status = await broker.status(coordinator, task.id)
    assert.equal(status.execution.runner, "active")
    assert.equal(status.execution.nativeStop.status, "unconfirmed")
    controls.nativeBusy = false
    status = await broker.status(coordinator, task.id)
    assert.equal(status.execution.runner, "interrupted")
    assert.equal(status.execution.nativeStop.status, "confirmed")
    assert.equal(status.state, "cancelled")
    const aborts = calls.filter((call) => call.method === "abort").length
    assert.equal((await broker.cancel(coordinator, task.id)).coderStop.status, "confirmed")
    assert.equal(calls.filter((call) => call.method === "abort").length, aborts)
  } finally { pending.resolve() }
})

test("later mail and fix admissions keep the original system as the coder's prompt even when harness instructions change", async (t) => {
  const current = { system: "Original exact system\n\nKeep trailing spaces  \n", calls: 0 }
  const { broker, calls, start } = await fixture(t, { systemFor: () => { current.calls++; return current.system } })
  const created = await start()
  await broker.wait(created.id)
  const original = current.system
  current.system = "New harness instructions after upgrade"
  await broker.execute(created.id, { kind: "mail", text: "A new requirement" })
  await broker.wait(created.id)
  let task = await broker.store.task(created.id)
  for (const state of ["waiting-review", "reviewing", "fixing"]) task = await broker.store.transition(task.id, { revision: task.revision, state })
  await broker.execute(created.id, { kind: "fix", text: "Resolve the confirmed review finding" })
  await broker.wait(created.id)
  assert.deepEqual(calls.filter((call) => call.method === "prompt").map((call) => call.args.body.system), [undefined, undefined, undefined], "a coder's turns carry no system of their own")
  assert.equal(current.calls, 1, "the system planner runs only before the original task admission")
  assert.equal((await broker.runner.originalAdmission(created.id)).payload.system, original)
  assert.equal(await broker.system(await broker.store.task(created.id)), original, "the coder's prompt stays the original system")
})

test("recovery never completes a coder admission with its completed compaction summary", async (t) => {
  const { broker, controls, calls, coordinator, start } = await fixture(t)
  controls.failPrompt = true
  const created = await start()
  await broker.wait(created.id)
  const { task, admission } = await broker.runner.inspect(created.id)
  controls.transcript = [
    { info: { id: admission.messageID, sessionID: task.sessionID, role: "user", agent: "nurel-writer", model: admission.payload.model, system: admission.payload.system }, parts: admission.payload.parts },
    { info: { id: "msg_compaction", sessionID: task.sessionID, role: "user", agent: "nurel-writer", model: admission.payload.model }, parts: [{ type: "compaction", auto: true }] },
    { info: { id: "msg_summary", sessionID: task.sessionID, role: "assistant", parentID: "msg_compaction", agent: "compaction", mode: "compaction", summary: true,
      providerID: admission.payload.model.providerID, modelID: admission.payload.model.modelID, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Continue implementation" }] },
  ]
  await broker.resume(coordinator, created.id)
  const result = await broker.wait(created.id)
  assert.equal(result.recovered, undefined)
  assert.equal(result.assistantID, "msg_native_answer")
  assert.equal(calls.filter((call) => call.method === "prompt").length, 2, "the unfinished admitted input still needs a writer final")
})

test("a summary returned as the native final response cannot complete the coder admission", async (t) => {
  const { broker, controls, start } = await fixture(t)
  controls.finalAgent = "compaction"
  const created = await start()
  const result = await broker.wait(created.id)
  assert.match(result.error, /completed writer/)
  assert.equal((await broker.runner.inspect(created.id)).admission.status, "bound")
})

test("a submitted coder receives no native wake while its candidate is reviewed or tested", async (t) => {
  const { broker, controls, calls, coordinator, start } = await fixture(t)
  const created = await start()
  await broker.wait(created.id)
  let task = await broker.store.task(created.id)
  for (const state of ["waiting-review", "reviewing", "approved", "testing"]) {
    task = await broker.store.transition(task.id, { revision: task.revision, state })
    await sendMail(broker.store, await broker.store.actor(coordinator), { to: task.id, body: state, urgent: true })
    const wake = await broker.wake(task.id, { source: "mail" })
    assert.equal(wake.queued, true)
    assert.equal(wake.delivered, false)
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
    assert.equal((await broker.wake(task.id, { text: "legacy wake" })).delivered, false)
  }
  assert.equal(controls.transcript.length, 1)
})

test("urgent mail coalesces while busy and drains once only after the original native turn settles", async (t) => {
  const { broker, controls, calls, coordinator, start, api, workspace } = await fixture(t)
  t.after(api.registerAdmissionHook((actor, admission) => mailAdmission(broker.store, actor, admission.id), { workspace, key: "wake-test-mail" }))
  const pause = Promise.withResolvers()
  controls.pause = pause.promise
  const task = await start()
  await waitFor(() => calls.some((call) => call.method === "prompt"))
  for (const body of ["one", "two", "three"]) {
    const sent = await sendMail(broker.store, await broker.store.actor(coordinator), { to: task.id, body, urgent: true }, { wake: broker.wake })
    assert.equal(sent.wake.queued, true)
    assert.equal(sent.wake.delivered, false)
  }
  assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
  controls.pause = null
  pause.resolve()
  await waitFor(() => calls.filter((call) => call.method === "prompt").length === 2)
  await broker.wait(task.id)
  await delay(30)
  const prompts = calls.filter((call) => call.method === "prompt")
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].args.body.parts[0].text, /wake through 000000000003/)
  assert.match(prompts[1].args.body.parts[0].text, /Mailbox: 3 unread messages/)
  const coder = await broker.store.actor({ sessionID: (await broker.store.task(task.id)).sessionID, directory: task.worktree })
  assert.equal((await readInbox(broker.store, coder)).messages.length, 3, "a wake does not consume mail")
})

test("the user's urgent mail from the terminal UI queues a wake the root delivers once to the idle coder", async (t) => {
  const { broker, calls, coordinator, start, api, workspace } = await fixture(t)
  t.after(api.registerAdmissionHook((actor, admission) => mailAdmission(broker.store, actor, admission.id), { workspace, key: "user-mail-idle" }))
  const prompts = () => calls.filter((call) => call.method === "prompt")
  const task = await start()
  await broker.wait(task.id)
  // The terminal UI has its own store handle and no broker: it can only queue the wake.
  const ui = await teamStore(workspace, { initialize: false })
  const sent = await mailFromUser(ui, coordinator, { to: task.id, text: "Keep the old endpoint working" })
  assert.deepEqual(sent.wake, { queued: true, through: "000000000001" })
  await delay(30)
  assert.equal(prompts().length, 1, "queuing the wake starts no native work")
  const drained = await drainQueuedWakes({ store: broker.store, broker }, await broker.store.tasks())
  assert.deepEqual(drained.map((result) => [result.taskID, result.delivered]), [[task.id, true]])
  await waitFor(() => prompts().length === 2)
  await broker.wait(task.id)
  assert.match(prompts()[1].args.body.parts[0].text, /Team mail wake through 000000000001/)
  assert.match(prompts()[1].args.body.parts[0].text, /Mailbox: 1 unread message from the user/)
  assert.deepEqual(await drainQueuedWakes({ store: broker.store, broker }, await broker.store.tasks()), [], "a delivered wake is never repeated")
  await delay(30)
  assert.equal(prompts().length, 2)
  const coder = await broker.store.actor({ sessionID: (await broker.store.task(task.id)).sessionID, directory: task.worktree })
  assert.deepEqual((await readInbox(broker.store, coder)).messages.map((message) => [message.body, message.urgent]), [["From the user: Keep the old endpoint working", true]])
})

test("the root never interrupts a working coder for the user's mail; the turn's settlement delivers the wake", async (t) => {
  const { broker, controls, calls, coordinator, start, workspace } = await fixture(t)
  const prompts = () => calls.filter((call) => call.method === "prompt")
  const pause = Promise.withResolvers()
  controls.pause = pause.promise
  const task = await start()
  await waitFor(() => prompts().length === 1)
  await mailFromUser(await teamStore(workspace, { initialize: false }), coordinator, { to: task.id, text: "Also log the request id" })
  assert.deepEqual((await drainQueuedWakes({ store: broker.store, broker }, await broker.store.tasks())).map((result) => [result.delivered, result.reason]), [[false, "busy"]])
  assert.equal(prompts().length, 1)
  controls.pause = null
  pause.resolve()
  await waitFor(() => prompts().length === 2)
  await broker.wait(task.id)
  assert.match(prompts()[1].args.body.parts[0].text, /Team mail wake through 000000000001/)
  assert.deepEqual(await drainQueuedWakes({ store: broker.store, broker }, await broker.store.tasks()), [])
})

test("urgent mail never automatically retries an interrupted native input", async (t) => {
  const { broker, controls, calls, coordinator, start } = await fixture(t)
  controls.failPrompt = true
  const task = await start()
  await broker.wait(task.id)
  await sendMail(broker.store, await broker.store.actor(coordinator), { to: task.id, body: "important", urgent: true }, { wake: broker.wake })
  await delay(30)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
  await broker.resume(coordinator, task.id)
  await waitFor(() => calls.filter((call) => call.method === "prompt").length === 3)
  await broker.wait(task.id)
  const prompts = calls.filter((call) => call.method === "prompt")
  assert.deepEqual(prompts[1].args.body.parts, prompts[0].args.body.parts)
  assert.match(prompts[2].args.body.parts[0].text, /Team mail wake/)
})

test("mail consumed by a busy coder produces no redundant idle prompt", async (t) => {
  const { broker, controls, calls, coordinator, start } = await fixture(t)
  const pause = Promise.withResolvers()
  controls.pause = pause.promise
  const task = await start()
  await waitFor(() => calls.some((call) => call.method === "prompt"))
  await sendMail(broker.store, await broker.store.actor(coordinator), { to: task.id, body: "handled during work", urgent: true }, { wake: broker.wake })
  const current = await broker.store.task(task.id)
  await readInbox(broker.store, await broker.store.actor({ sessionID: current.sessionID, directory: current.worktree }))
  controls.pause = null
  pause.resolve()
  await broker.wait(task.id)
  await delay(50)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
})

test("mail arriving during a wake becomes one later wake instead of being consumed by its older admission", async (t) => {
  const { broker, controls, calls, coordinator, start } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  const pause = Promise.withResolvers()
  const entered = Promise.withResolvers()
  controls.promptHook = async (number) => { if (number === 2) { entered.resolve(); await pause.promise } }
  const sender = await broker.store.actor(coordinator)
  await sendMail(broker.store, sender, { to: task.id, body: "first", urgent: true }, { wake: broker.wake })
  await entered.promise
  for (const body of ["second", "third"]) await sendMail(broker.store, sender, { to: task.id, body, urgent: true }, { wake: broker.wake })
  assert.equal(calls.filter((call) => call.method === "prompt").length, 2)
  pause.resolve()
  await broker.wait(task.id)
  const prompts = calls.filter((call) => call.method === "prompt")
  assert.equal(prompts.length, 3)
  assert.match(prompts[1].args.body.parts[0].text, /wake through 000000000001/)
  assert.match(prompts[2].args.body.parts[0].text, /wake through 000000000003/)
})

test("broker starts a worktree coder without waiting for its loop and passes frozen identity on every SDK call", async (t) => {
  const { broker, start, controls, calls, workspace } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  const task = await start()
  assert.equal(task.coordinator.directory, workspace)
  assert.equal((await broker.status(task.coordinator, task.id)).id, task.id)
  const busy = await broker.execute(task.id)
  assert.deepEqual(busy, { started: false, running: true, reason: "its coder's turn is already running; NurelCode supervises it, so nothing was resumed" })
  pending.resolve()
  await broker.wait(task.id)
  const prompts = calls.filter((call) => call.method === "prompt")
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].args.query.directory, task.worktree)
  assert.equal(prompts[0].args.body.agent, "nurel-writer")
  assert.deepEqual(prompts[0].args.body.model, { providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias })
  assert.equal(prompts[0].args.body.system, undefined, "the frozen system is the coder agent's prompt, not the turn's")
  assert.match(await broker.system(task), /TypeScript backend specialist/)
  assert.ok(calls.every((call) => call.args.query.directory === task.worktree))
})

test("resume adopts the session created before a crash instead of creating another child", async (t) => {
  const { broker, controls, start, coordinator, sessions, calls } = await fixture(t)
  controls.failCreate = true
  const task = await start()
  await broker.wait(task.id)
  assert.equal((await broker.store.task(task.id)).sessionID, null)
  assert.equal(sessions.length, 1)
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.equal(sessions.length, 1)
  assert.equal(calls.filter((call) => call.method === "create").length, 1)
  assert.equal((await broker.store.task(task.id)).sessionID, sessions[0].id)
  const settled = await broker.resume(coordinator, task.id)
  assert.equal(settled.started, false, "a completed input is never replayed by resume")
  assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
})

// The live wedge: a coder whose turn had ended (two commits on its branch, nothing submitted) was
// stopped by main; resume answered "already settled; assign an explicit fix or new task", and
// continue_from answered "still running: resume it", so main cancelled it. Both now name the step
// that goes on, and that step starts the coder's next turn on the same branch.
test("a resume refused because the coder's last turn ended names the step that goes on, and that step works without a cancel", async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = async (prompt) => {
    if (prompt !== 1) return
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    for (const [file, text] of [["src/api/account.js", "export const account = 2\n"], ["src/api/ledger.js", "export const ledger = []\n"]]) {
      await writeFile(path.join(task.worktree, file), text)
      await runGit(task.worktree, ["add", file])
      await runGit(task.worktree, ["commit", "-qm", `add ${file}`])
    }
  }
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const tip = (await runGit(setup.workspace, ["rev-parse", task.branch])).toString().trim()
  assert.equal((await setup.broker.stop(setup.coordinator, task.id, "redirect it")).stopped, true)
  const resumed = await setup.broker.resume(setup.coordinator, task.id)
  assert.equal(resumed.started, false)
  assert.equal(resumed.settled, true)
  assert.match(resumed.reason, new RegExp(`^already settled: glm-coder's last turn ended .* Send glm-coder its next step with workflow_message \\(to: "${task.id}", urgent: true, intent: "request"\\): that starts its next turn in the same session on branch ${task.branch}, keeping its commits\\.$`))
  // continue_from gives the same step, and never sends main back to resume.
  const refused = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Again", prompt: "Finish the account API", continueFrom: task.id }).catch((error) => error)
  assert.match(refused.message, /Send glm-coder its next step with workflow_message/)
  assert.doesNotMatch(refused.message, /workflow_task_resume/)
  const sent = await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), { to: task.id, body: "Wire the ledger into the account API, then submit", intent: "request", urgent: true }, { wake: setup.broker.wake })
  assert.ok(sent.id)
  await setup.broker.wait(task.id)
  const prompts = setup.calls.filter((call) => call.method === "prompt")
  assert.equal(prompts.length, 2, "the mail started the coder's next turn")
  assert.equal(prompts[1].args.path.id, prompts[0].args.path.id, "in the same session")
  const after = await setup.broker.store.task(task.id)
  assert.equal(after.state, "running")
  assert.equal(after.phase, "executing")
  assert.equal(after.lastError, null)
  assert.equal(await runGit(setup.workspace, ["merge-base", "--is-ancestor", tip, after.branch]).then(() => true, () => false), true, "both commits stay on its branch")
})

// An interrupted mark on a task whose last turn ended is stale: nothing interrupted is left, so the
// failure notice and the root's resumes would send main back to a resume that cannot start.
test("a resume that finds the coder's last turn ended clears a stale interrupted mark", async (t) => {
  const setup = await fixture(t)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const idle = await setup.broker.store.task(task.id)
  await setup.broker.store.transition(task.id, { revision: idle.revision, state: idle.state, phase: "interrupted", lastError: "Stalled turn not resumed: no output, and NurelCode could not resume it (already settled)." })
  const resumed = await setup.broker.resume(setup.coordinator, task.id)
  assert.equal(resumed.settled, true)
  const after = await setup.broker.store.task(task.id)
  assert.deepEqual([after.state, after.phase, after.lastError], ["running", "executing", null])
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 1, "nothing was replayed")
})

test("an interrupted prompt resumes its original bound user, model and parts, and its coder keeps its original system, despite registry edits", async (t) => {
  const { broker, controls, start, coordinator, registry, calls, api, workspace } = await fixture(t)
  const unregister = api.registerAdmissionHook(async () => "Frozen inbox snapshot", { workspace, key: "probe" })
  t.after(unregister)
  controls.failPrompt = true
  const task = await start()
  await broker.wait(task.id)
  const original = calls.find((call) => call.method === "prompt").args.body
  assert.match(original.parts[0].text, /Frozen inbox snapshot/)
  registry.specialists["glm-coder"].profile = "Changed profile"
  registry.specialists["glm-coder"].model = registry.main
  unregister()
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  const resumed = calls.filter((call) => call.method === "prompt").at(-1).args.body
  assert.equal(resumed.messageID, "msg_native_user")
  assert.deepEqual(resumed.model, original.model)
  assert.deepEqual(resumed.parts, original.parts)
  assert.equal(resumed.system, undefined)
  assert.doesNotMatch(await broker.system(await broker.store.task(task.id)), /Changed profile/)
})

// A real follow-up of a 20482-character plan stopped at "Invalid bounded team admission note" before
// its coder ran, and each resume stopped there again: the plan note was longer than one note may be.
test("a coder's assignment carries a long plan note whole and its coder runs", async (t) => {
  const { api, broker, workspace, start, calls } = await fixture(t)
  const { workNote } = await import("../src/task-profiles.js")
  const plan = { version: 1, taskID: "task-plan", agent: "coder-4", title: "Sweep all 27 routes", admissionID: "admission-plan", at: 1,
    plan: `## Findings\n${"- a finding with its file:line.\n".repeat(560)}\n## Implementation steps\n1. Fix the first finding; verify with npm test.` }
  const work = { kind: "task", profile: "focused", by: "nurelcode", reason: "it builds one part of plan task task-plan", domain: "code", effort: { level: "low", by: "profile", asked: "low" }, budget: 0.5, output: 1, plan: "task-plan" }
  t.after(api.registerAdmissionHook(async () => workNote(work, plan), { workspace, key: "work-profile" }))
  assert.ok(workNote(work, plan).length > 16384, "longer than the bound that stopped the real task")
  const task = await start()
  await broker.wait(task.id)
  const sent = calls.find((call) => call.method === "prompt")?.args.body.parts[0].text
  assert.ok(sent?.endsWith(`the plan:\n\n${plan.plan}`), "the coder got its whole plan, steps included")
  assert.equal((await broker.store.task(task.id)).lastError ?? null, null)
})

test("only the task's own coordinator can resume or inspect it", async (t) => {
  const { broker, start, workspace, coordinator } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  const other = { sessionID: "ses_other", directory: workspace }
  await broker.registerCoordinator(other)
  await assert.rejects(broker.resume(other, task.id), /different coordinator/i)
  await assert.rejects(broker.status(other, task.id), /different coordinator/i)
  const actor = await broker.store.actor({ sessionID: (await broker.store.task(task.id)).sessionID, directory: task.worktree })
  await assert.rejects(broker.resume(actor, task.id), /coordinator/i)
  assert.equal((await broker.status(coordinator, task.id)).id, task.id)
})

test("new auto-context tasks freeze a fresh allocation without rewriting the registry", async (t) => {
  const { broker, start, controls, registry } = await fixture(t)
  const alias = registry.specialists["glm-coder"].model.split("/")[1]
  registry.providers.lan.models[alias].contextMode = "auto"
  const task = await start()
  await broker.wait(task.id)
  assert.equal(task.snapshot.model.provider.models[alias].context, 262144)
  assert.equal(task.snapshot.model.contextEvidence.source, "llama.cpp /slots (per slot)")
  assert.equal(registry.providers.lan.models[alias].context, 524288, "discovery updates only the frozen admission copy")
  assert.equal(controls.discovery.length, 2)
  assert.ok(controls.discovery[0].includes("/slots?model="))
  assert.ok(controls.discovery[1].includes("/props?model="))
})

test("manual context does not probe; invalid roles/lanes are refused before any discovery or native work", async (t) => {
  const { broker, start, controls, registry, calls, coordinator } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  assert.equal(task.snapshot.model.contextEvidence, null)
  assert.deepEqual(controls.discovery, [])
  registry.specialists["glm-coder"].model = registry.main
  const prior = calls.length
  await assert.rejects(start(), /coordinator|lane/i)
  assert.equal(calls.length, prior)
  await assert.rejects(broker.start(coordinator, { agent: "missing", title: "x", prompt: "x" }), /enabled coder/i)
})

test("replacing a keyed hook and unregistering the old Instance retains exactly the current callback", async (t) => {
  const { api, broker, workspace, start, calls } = await fixture(t)
  const old = api.registerAdmissionHook(async () => "Old hook", { workspace, key: "mail" })
  const current = api.registerAdmissionHook(async () => "Current hook", { workspace, key: "mail" })
  t.after(current)
  old()
  const task = await start()
  await broker.wait(task.id)
  const body = calls.find((call) => call.method === "prompt").args.body
  assert.match(body.parts[0].text, /Current hook/)
  assert.doesNotMatch(body.parts[0].text, /Old hook/)
})

test("urgent mail never replaces the first assignment of a task whose preparation was interrupted", async (t) => {
  const { broker, controls, start, calls, coordinator } = await fixture(t)
  controls.failBootstrap = true
  const task = await start()
  await broker.wait(task.id)
  assert.equal((await broker.store.task(task.id)).sessionID, null)
  const wake = await broker.wake(task.id, { text: "FYI urgent peer mail" })
  assert.equal(wake.delivered, false)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 0)
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.match(calls.find((call) => call.method === "prompt").args.body.parts[0].text, /Build the account API/)
})

// TE6: a task's setup had a wall-clock window from its first claim, kept across restarts, so a claim
// after it (a restart, a long wait for a machine slot) ended the queued task before its coder ever ran,
// and so did a plain status read.
test("a queued task claimed again long after its first claim still starts its coder, and no status read ends it", async (t) => {
  const { broker, controls, start, coordinator } = await fixture(t)
  controls.failBootstrap = true
  const task = await start()
  await broker.wait(task.id)
  assert.deepEqual([(await broker.store.task(task.id)).state, (await broker.store.task(task.id)).sessionID], ["queued", null])
  // Its first claim was eleven minutes ago, as before a restart: its runner record as release 168 kept
  // it, with the ten-minute setup window that claim began already past.
  const runners = broker.store.records("runners")
  await broker.store.withStoreLock(async () => runners.write(`${task.id}.json`, { ...await runners.read(`${task.id}.json`), claimedAt: Date.now() - 11 * 60000, setupDeadlineAt: Date.now() - 60000 }))
  const [status, concurrent] = await Promise.all([broker.status(coordinator, task.id), broker.status(coordinator, task.id)])
  assert.deepEqual([status.state, concurrent.state], ["queued", "queued"], "a status read never ends a task")
  assert.equal((await broker.resume(coordinator, task.id)).started, true)
  await broker.wait(task.id)
  assert.equal(controls.boundPrompts, 1, "its coder ran")
  assert.notEqual((await broker.store.task(task.id)).state, "timed-out")
})

test("an interrupted bound admission is not re-prompted while its native loop is still busy", async (t) => {
  const { broker, controls, start, calls, coordinator } = await fixture(t)
  controls.failPrompt = true
  const task = await start()
  await broker.wait(task.id)
  controls.nativeBusy = true
  const resumed = await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.equal(resumed.started, false)
  assert.match(resumed.reason, /busy/i)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
  assert.ok(calls.some((call) => call.method === "status" && call.args.query.directory === task.worktree))
  controls.nativeBusy = false
  assert.equal((await broker.resume(coordinator, task.id)).started, true)
  await broker.wait(task.id)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 2)
})

test("terminal wakes report an undelivered reason and never throw or launch native work", async (t) => {
  const { broker, start, calls } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  const current = await broker.store.task(task.id)
  await broker.store.transition(task.id, { revision: current.revision, state: "cancelled", phase: "ended" })
  const before = calls.length
  const result = await broker.wake(task.id, { text: "Late mail" })
  assert.equal(result.delivered, false)
  assert.match(result.reason, /ended|terminal/i)
  assert.equal(calls.length, before)
})

test("a hook failure retries the durable planning admission id before any native prompt", async (t) => {
  const { api, broker, workspace, start, calls, coordinator } = await fixture(t)
  const ids = []
  const unregister = api.registerAdmissionHook(async (_, admission) => {
    ids.push(admission.id)
    if (ids.length === 1) throw new Error("interrupted hook planning")
    return "Frozen planning retry"
  }, { workspace, key: "planning" })
  t.after(unregister)
  const task = await start()
  await broker.wait(task.id)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 0)
  const before = await broker.runner.inspect(task.id)
  assert.equal(before.admission.stage, "planning")
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1])
  assert.equal(ids[0], before.admission.id)
  assert.match(calls.find((call) => call.method === "prompt").args.body.parts[0].text, /Frozen planning retry/)
})

test("admission hooks registered through a workspace symlink reach the canonical broker", async (t) => {
  const { api, broker, workspace, start, calls } = await fixture(t)
  const link = `${workspace}-alias`
  await symlink(workspace, link)
  t.after(() => rm(link, { force: true }))
  const unregister = api.registerAdmissionHook(async () => "Canonical hook", { workspace: link, key: "alias" })
  t.after(unregister)
  const task = await start()
  await broker.wait(task.id)
  assert.match(calls.find((call) => call.method === "prompt").args.body.parts[0].text, /Canonical hook/)
})

test("a hung coder whose time window ends without progress is stopped, resumable, its own session aborted and main told once", async (t) => {
  const { broker, controls, registry, start, calls } = await fixture(t)
  // A 2 s time window (the agent's --timeout-ms, set by the user); the task has no time limit. The
  // window's end is judged with a second's slack, so a shorter window would end as it starts.
  registry.specialists["glm-coder"].timeoutMs = 2000
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(async () => controls.boundPrompts === 1)
    const result = await broker.wait(task.id)
    assert.match(result.error, /^Task deadline reached: glm-coder task task-\w+ \(.*\) reached the end of its time window \(2 s, from the agent's --timeout-ms or workflow_task_budget minutes; .*\) without progress in that window: no new commit, file change or new tool call\. It had no uncommitted work to save\. It is stopped, not ended; .* Next: workflow_task_resume continues it in a fresh window/)
    const stopped = await broker.store.task(task.id)
    assert.deepEqual([stopped.state, stopped.phase], ["running", "stopped"], "stopped, not timed out")
    assert.ok(stopped.deadlineAt - Date.now() > 3600000, "far from its time limit")
    assert.ok(calls.some((call) => call.method === "abort" && call.args.path.id === stopped.sessionID && call.args.query.directory === stopped.worktree))
    assert.equal((await broker.store.records("runners").read(`${task.id}.json`)).status, "interrupted", "its unfinished input waits for workflow_task_resume")
    const mailbox = broker.store.records(`mail/coordinator-${stopped.coordinator.sessionID}`)
    const notices = (await Promise.all((await mailbox.list({ namesOnly: true })).filter((name) => /^\d{12}\.json$/.test(name)).map((name) => mailbox.read(name))))
      .filter((message) => message.body.includes("Task deadline reached"))
    assert.equal(notices.length, 1, "main hears once")
    assert.equal((await broker.store.records("budgets").read(`${task.id}.json`)).stopped.reason, "no-progress")
  } finally { paused.resolve() }
})

test("a pausing team neither stops nor extends a coder at its window's end; once it resumes, the window is judged", { timeout: 60000 }, async (t) => {
  const { broker, controls, registry, start, calls } = await fixture(t)
  registry.specialists["glm-coder"].timeoutMs = 2000
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(async () => controls.boundPrompts === 1)
    await broker.store.records("pause").write("state.json", { version: 1, id: `pause-${"a".repeat(32)}`, state: "pausing", reason: "GPU maintenance", by: "user",
      at: Date.now(), pausedAt: null, wrapUpMs: 180000, tasks: {} })
    // Well past the window's end and its second of slack.
    await delay(3500)
    assert.equal((await broker.store.task(task.id)).phase, "executing", "the pause winds the coder down, not its window")
    assert.ok(!calls.some((call) => call.method === "abort"))
    await broker.store.records("pause").remove("state.json")
    const result = await broker.wait(task.id)
    assert.match(result.error, /^Task deadline reached: /)
    assert.equal((await broker.store.task(task.id)).phase, "stopped")
  } finally { paused.resolve() }
})

test("a stalled coder turn is resumed without a word to main; main hears when it stalls again, and after repeated stalls the task waits for main", { timeout: 60000 }, async (t) => {
  const { broker, controls, registry, start, calls, coordinator } = await fixture(t)
  // A turn showing no model output or tool activity for 0.6 s (team stallMinutes) is stalled.
  registry.team = { ...registry.team, stallMinutes: 0.01 }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  const notices = async () => {
    const mailbox = broker.store.records(`mail/coordinator-${coordinator.sessionID}`)
    return (await Promise.all((await mailbox.list({ namesOnly: true })).filter((name) => /^\d{12}\.json$/.test(name)).map((name) => mailbox.read(name)))).filter((message) => message.body.includes("Stalled"))
  }
  try {
    await waitFor(async () => controls.boundPrompts === 2)
    const resumed = await broker.store.task(task.id)
    assert.ok(calls.some((call) => call.method === "abort" && call.args.path.id === resumed.sessionID), "the stalled turn was stopped")
    assert.equal(resumed.state, "running", "a stall never ends the task")
    assert.deepEqual(await notices(), [], "a first stall is NurelCode's to resume")
    assert.equal(await takeWatchNotes(broker.store, coordinator.sessionID), undefined)
    // It keeps stalling: main hears once, and after STALL_RESUMES resumes the task waits for main.
    await waitFor(async () => (await broker.store.task(task.id)).lastError?.startsWith("Stalled repeatedly"))
    assert.match(await takeWatchNotes(broker.store, coordinator.sessionID), /^\[Team watch\] glm-coder task task-\w+ \(Implement accounts\): stalled turns\. 2 turns in a row showed no model output or tool activity for 0\.01 min \(team stallMinutes\); NurelCode resumed each; .* Suggested: check its server with workflow_agents_status/)
    const waiting = await broker.store.task(task.id)
    assert.deepEqual([waiting.state, waiting.phase], ["running", "interrupted"])
    await waitFor(async () => (await notices()).length === 1)
    assert.match((await notices())[0].body, /stopped: Stalled repeatedly: 4 turns in a row/)
  } finally { paused.resolve() }
})

// The coordinator's stall notices for a task's coder.
const stallNotices = async (store, coordinator) => {
  const mailbox = store.records(`mail/coordinator-${coordinator.sessionID}`)
  return (await Promise.all((await mailbox.list({ namesOnly: true })).filter((name) => /^\d{12}\.json$/.test(name)).map((name) => mailbox.read(name)))).filter((message) => message.body.includes("Stalled"))
}

test("a stalled turn another resume started first is that turn's: NurelCode's own resume records nothing over it, and a resume hears it runs", { timeout: 60000 }, async (t) => {
  const { broker, controls, registry, start, coordinator } = await fixture(t)
  registry.team = { ...registry.team, stallMinutes: 0.01 }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    // The stall's stop is confirmed and its claim given back; NurelCode's own resume waits a second.
    await waitFor(async () => (await broker.store.task(task.id)).lastError?.startsWith("Stalled turn: ") && (await broker.runner.inspect(task.id)).record.status === "interrupted")
    // The root resumes the interrupted task first, into a turn that works on.
    registry.team = { ...registry.team, stallMinutes: 10 }
    assert.equal((await broker.resume(coordinator, task.id)).started, true)
    await waitFor(async () => controls.boundPrompts === 2)
    // By now NurelCode's own resume has found the runner held.
    await delay(2000)
    const running = await broker.store.task(task.id)
    assert.deepEqual([running.state, running.phase, running.lastError], ["running", "executing", null], "nothing is recorded over the running turn")
    assert.deepEqual(await stallNotices(broker.store, coordinator), [], "main is not told a running turn could not be resumed")
    const again = await broker.resume(coordinator, task.id)
    assert.deepEqual([again.started, again.running], [false, true])
    assert.match(again.reason, /^its coder's turn is already running; NurelCode supervises it/)
  } finally { paused.resolve() }
})

test("a stall stop the runtime does not confirm is no stop: the turn stays NurelCode's and watched, and its own answer completes it", { timeout: 60000 }, async (t) => {
  const { broker, controls, registry, start, calls, coordinator } = await fixture(t)
  registry.team = { ...registry.team, stallMinutes: 0.01 }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(async () => controls.boundPrompts === 1)
    const claim = (await broker.runner.inspect(task.id)).record.token
    // The abort never reaches the runtime, whose loop stays busy.
    controls.nativeBusy = true
    controls.abortError = true
    const withdrawn = async () => (await readTeamLog(broker.store.directory)).some((entry) => entry.task === task.id && /did not confirm NurelCode's stop \(abort transport disconnected\)/.test(entry.detail ?? ""))
    await waitFor(async () => await withdrawn() || (await broker.store.task(task.id)).lastError !== null)
    const watched = await broker.runner.inspect(task.id)
    assert.deepEqual([watched.task.phase, watched.task.lastError], ["executing", null], "an unconfirmed stop is not recorded as one")
    assert.deepEqual([watched.record.status, watched.record.token, Object.hasOwn(watched.record, "nativeStop")], ["active", claim, false], "the turn keeps its own claim, holding no stop")
    assert.ok(calls.some((call) => call.method === "abort" && call.args.path.id === watched.task.sessionID))
    // The runtime's turn answers: it completes as any turn does, with no second prompt and nothing told to main.
    controls.nativeBusy = false
    paused.resolve()
    assert.equal((await broker.wait(task.id)).assistantID, "msg_native_answer")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
    assert.equal((await broker.runner.inspect(task.id)).record.status, "idle")
    assert.deepEqual(await stallNotices(broker.store, coordinator), [])
  } finally { paused.resolve() }
})

test("a turn whose stall stops the runtime never confirms is let go after its tries: interrupted, its claim kept, and resumed once the runtime is idle", { timeout: 90000 }, async (t) => {
  const { broker, controls, registry, start, calls, coordinator } = await fixture(t, { stopTries: 2 })
  registry.team = { ...registry.team, stallMinutes: 0.01 }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(async () => controls.boundPrompts === 1)
    // The runtime hangs: no abort reaches it and its loop stays busy.
    controls.nativeBusy = true
    controls.abortError = true
    await waitFor(async () => /^Stalled turn not resumed: /.test((await broker.store.task(task.id)).lastError ?? ""))
    const hung = await broker.runner.inspect(task.id)
    assert.deepEqual([hung.task.state, hung.task.phase], ["running", "interrupted"], "a resumable state, never a turn that goes on forever")
    assert.match(hung.task.lastError, /the runtime confirmed none of NurelCode's 2 stops of that turn.*its coder's last stop is not confirmed/)
    assert.deepEqual([hung.record.status, hung.record.nativeStop.status], ["active", "unconfirmed"], "no second prompt may join the hung turn")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
    assert.ok((await readTeamLog(broker.store.directory)).some((entry) => entry.task === task.id && /confirmed none of 2 stops, so NurelCode let the turn go/.test(entry.detail ?? "")))
    // The runtime recovers: the next resume confirms the stop, gives the claim back and goes on.
    controls.nativeBusy = false
    controls.pause = null
    assert.equal((await broker.resume(coordinator, task.id)).started, true)
    assert.equal((await broker.wait(task.id)).assistantID, "msg_native_answer")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 2)
  } finally { paused.resolve() }
})

// The runtime's status list omits idle sessions, so only a validated read may establish idle from an
// omission (src/engine/README.md sessionStates): a failed HTTP answer or a malformed entry is none.
test("a status read the engine facade does not validate never confirms a coder's stop", { timeout: 60000 }, async (t) => {
  for (const reply of [{ data: {}, response: { status: 503 } }, { data: { ses_other: { type: "sleeping" } } }, { data: [] }]) {
    const { broker, controls, start, coordinator } = await fixture(t)
    const paused = Promise.withResolvers()
    t.after(() => paused.resolve())
    controls.pause = paused.promise
    const task = await start()
    await waitFor(async () => controls.boundPrompts === 1)
    controls.statusReply = reply
    assert.equal((await broker.stop(coordinator, task.id, "it loops")).stopped, true)
    assert.equal((await broker.runner.inspect(task.id)).record.nativeStop.status, "unconfirmed", JSON.stringify(reply))
    // A validated read that omits the session confirms it.
    controls.statusReply = { data: {} }
    controls.pause = null
    assert.equal((await broker.resume(coordinator, task.id)).started, true)
    paused.resolve()
    await broker.wait(task.id)
  }
})

test("a claim kept for a stop the runtime had not confirmed is given back once its loop is idle, and the resume goes on", { timeout: 60000 }, async (t) => {
  const { broker, controls, start, calls, coordinator } = await fixture(t)
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(async () => controls.boundPrompts === 1)
    controls.nativeBusy = true
    controls.abortError = true
    assert.equal((await broker.stop(coordinator, task.id, "it loops on one failing test")).stopped, true)
    const kept = (await broker.runner.inspect(task.id)).record
    assert.deepEqual([kept.status, kept.nativeStop.status], ["active", "unconfirmed"], "the claim stays while the runtime may still run the turn")
    // While the runtime still runs that turn, a resume says so and sends nothing.
    const refused = await broker.resume(coordinator, task.id)
    assert.equal(refused.started, false)
    assert.match(refused.reason, /^its coder's last stop is not confirmed: the runtime still runs that turn, so no second prompt was sent/)
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
    // Its loop ends: the next resume confirms the stop, gives the claim back and goes on.
    controls.nativeBusy = false
    controls.pause = null
    assert.equal((await broker.resume(coordinator, task.id)).started, true)
    assert.equal((await broker.wait(task.id)).assistantID, "msg_native_answer")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 2)
  } finally { paused.resolve() }
})

// 2026-11-04: the runtime's thread froze for ten minutes while a coder's reply streamed, and the stall
// watch stopped that working coder at its first look after the freeze. A look far past its period comes
// after the process itself stopped, so the quiet counts from that look, not across the stop.
test("a stall look that comes far past its period, after the process itself stopped, counts the quiet from then; a coder still quiet stalls a whole bound later", { timeout: 60000 }, async (t) => {
  const { controls, registry, start, calls } = await fixture(t)
  // Looks every 250 ms; a turn quiet for 0.6 s is stalled.
  registry.team = { ...registry.team, stallMinutes: 0.01 }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  await start()
  try {
    await waitFor(() => controls.boundPrompts === 1)
    assert.ok(!calls.some((call) => call.method === "abort"), "the turn had not stalled before the stop")
    // The process stops for 1.5 s, as a thread held in a blocking call is.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
    const resumed = performance.now()
    await waitFor(() => calls.some((call) => call.method === "abort"))
    const after = performance.now() - resumed
    assert.ok(after >= 400, `stalled ${Math.round(after)} ms after the stop, by the quiet since the late look`)
  } finally { paused.resolve() }
})

// RC-F7: a coder whose local server reads a long prompt was stopped at the stall minutes, inside the
// bound its own request allows, and resumed into the same prefill again: a loop that never converged.
test("a coder whose request is in a first prefill its own bound allows is not stalled past its stall minutes; past that bound its turn is stopped and resumed", { timeout: 60000 }, async (t) => {
  const { broker, controls, registry, start, calls } = await fixture(t)
  // Looks every 300 ms; between its requests a turn quiet for 1.2 s is stalled.
  registry.team = { ...registry.team, stallMinutes: 0.02 }
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-team-prefill-"))
  removeLast(t, directory)
  const file = path.join(directory, "workflow.json")
  // The coder's local server: a request may take 4 s before its answer.
  await writeFile(file, JSON.stringify({ providers: { local: { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://127.0.0.1:9/v1", timeoutMs: 4000,
    models: { glm: { id: "glm", context: 262144, tools: true } } } } }))
  // It reads the prompt until the request is given up.
  const send = connectFetch((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })),
    { registry: file, provider: "local" })
  const prefill = new AbortController()
  t.after(() => prefill.abort())
  controls.promptHook = (number) => {
    if (number !== 1) return
    void send("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "glm", stream: true, messages: [] }), signal: prefill.signal,
      headers: { "content-type": "application/json", "x-session-affinity": calls.findLast((call) => call.method === "prompt").args.path.id } }).catch(() => undefined)
  }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(() => controls.boundPrompts === 1)
    await delay(2500)
    assert.ok(!calls.some((call) => call.method === "abort"), "2.5 s into its first prefill, twice its stall minutes, the coder is at work")
    await waitFor(async () => (await broker.store.task(task.id)).lastError?.startsWith("Stalled turn: "))
    assert.equal((await broker.store.task(task.id)).lastError, "Stalled turn: no answer from its model server within the 4 s its request allows; NurelCode resumes it.")
    assert.ok(calls.some((call) => call.method === "abort"), "past its request's own bound the turn was stopped")
  } finally { paused.resolve() }
})

test("main's stop saves a coder's work and leaves its task stopped until workflow_task_resume continues it", { timeout: 60000 }, async (t) => {
  const { broker, controls, coordinator, start, workspace } = await fixture(t)
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  const task = await start()
  try {
    await waitFor(async () => controls.boundPrompts === 1)
    const running = await broker.store.task(task.id)
    await writeFile(path.join(running.worktree, "src/api/account.js"), "export const account = 7\n")
    const result = await broker.stop(coordinator, task.id, "it loops on one failing test")
    assert.equal(result.stopped, true)
    assert.match(result.detail, /^Stopped by main \(it loops on one failing test\)\. NurelCode committed its uncommitted work as WIP [a-f0-9]{12} \(1 file: src\/api\/account\.js\)\. It is stopped, not ended; .* Next: workflow_task_resume continues it/)
    const stopped = await broker.store.task(task.id)
    assert.deepEqual([stopped.state, stopped.phase], ["running", "stopped"])
    assert.equal((await runGit(workspace, ["show", `${stopped.branch}:src/api/account.js`])).toString(), "export const account = 7\n")
    const milestones = await readMilestones(broker.store, task.id)
    assert.deepEqual(milestones.map((entry) => [entry.by, entry.files]), [["nurelcode", 1]], "the saved work is a milestone too")
    assert.deepEqual((await broker.store.records("budgets").read(`${task.id}.json`)).stopped, { kind: "main", reason: "it loops on one failing test", at: (await broker.store.records("budgets").read(`${task.id}.json`)).stopped.at })
    // The stopped turn's own request stays hung; the resumed turn answers.
    controls.pause = null
    assert.equal((await broker.resume(coordinator, task.id)).started, true)
    await broker.wait(task.id)
    assert.equal(controls.boundPrompts, 2)
    assert.notEqual((await broker.store.task(task.id)).phase, "stopped")
    assert.equal((await broker.store.records("budgets").read(`${task.id}.json`))?.stopped, undefined, "a resumed turn clears the stop")
  } finally { paused.resolve() }
})

// The coder's turn wraps up at its step budget with its last continuation used, so NurelCode stops
// continuing it once the turn ends (src/team-budget.js); work() then runs as the coder's own tools would.
const budgetStop = (setup, work) => async () => {
  const [task] = await setup.broker.store.tasks({ activeOnly: true })
  const inspected = await setup.broker.runner.inspect(task.id)
  await setup.broker.store.records("budgets").write(`${task.id}.json`, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, continuations: 1, used: 1,
    limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: "msg_native_answer", kind: "steps", count: 1 } })
  await work?.(task, inspected)
}
// Every budget-stop notice main's mailbox holds, read or not.
const budgetNotices = async (setup) => {
  const mailbox = setup.broker.store.records(`mail/coordinator-${setup.coordinator.sessionID}`)
  return (await Promise.all((await mailbox.list({ namesOnly: true })).filter((name) => /^\d{12}\.json$/.test(name)).map((name) => mailbox.read(name))))
    .filter((message) => message.body.includes("NurelCode did not continue it"))
}
// A running edit's claim, as team-tools.js holds one while the tool runs, with its process's mark.
const editClaim = (task, inspected) => ({ version: 1, token: "a".repeat(32), taskID: task.id, pid: process.pid, host: HOST, ...processMark(), at: Date.now(), sessionID: task.sessionID, callID: "call_edit",
  tool: "edit", userID: inspected.admission.messageID, assistantID: "msg_native_step", admissionID: inspected.admission.id, mutating: true, writeEpoch: task.writeEpoch })
// A boot of this machine other than this one, as a record's process mark names it (src/lock.js processMark).
const EARLIER_BOOT = "00000000-0000-4000-8000-000000000000"
// A pid no process has: a child's, once it ran and was reaped.
const endedPID = () => spawnSync(process.execPath, ["-e", ""]).pid

// The live loss: a coder hit its continuation ceiling mid-flight with six uncommitted files, and
// the notice said its work stayed on its branch while those files were only in its worktree.
test("a coder NurelCode stops continuing at its budget has its uncommitted work committed as WIP on its branch, the notice names that commit, and a later stop or cancellation commits nothing again", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = budgetStop(setup, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
    await writeFile(path.join(task.worktree, "src/api/ledger.js"), "export const ledger = []\n")
  })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const idle = await setup.broker.store.task(task.id)
  const git = async (args, cwd = setup.workspace) => (await runGit(cwd, args)).toString().trim()
  const tip = await git(["rev-parse", idle.branch])
  assert.match(await git(["log", "-1", "--format=%s", idle.branch]), /^WIP: glm-coder's uncommitted work, saved by NurelCode when task task-\w+ stopped at its continuation budget$/)
  assert.equal(await git(["rev-parse", `${tip}^`]), task.baseCommit, "one WIP commit on the task's base")
  assert.equal(await git(["show", `${idle.branch}:src/api/account.js`]), "export const account = 2")
  assert.equal(await git(["show", `${idle.branch}:src/api/ledger.js`]), "export const ledger = []")
  assert.equal(await git(["status", "--porcelain", "--untracked-files=all"], idle.worktree), "", "nothing is left only in its worktree")
  const [notice, ...more] = await budgetNotices(setup)
  assert.deepEqual(more, [])
  assert.ok(notice.urgent)
  assert.match(notice.body, new RegExp(`^Automatic team notice: glm-coder task ${task.id} \\(Implement accounts\\) reached its step budget for a turn and NurelCode did not continue it: all 1 automatic continuations are used\\. Its last state: last tool calls: none; files changed and not committed: src/api/account\\.js, src/api/ledger\\.js; last commit: none yet on this task\\. NurelCode committed its uncommitted work as WIP ${tip.slice(0, 12)} \\(2 files: src/api/account\\.js, src/api/ledger\\.js\\)\\. It has used .* continuations; it is idle and its work is on branch ${idle.branch}\\. To let it go on, raise its budget with workflow_task_budget`))
  assert.deepEqual((await readMilestones(setup.broker.store, task.id)).map((entry) => [entry.commit, entry.files, entry.by]), [[tip, 2, "nurelcode"]], "the saved work is a milestone")
  const budget = await setup.broker.store.records("budgets").read(`${task.id}.json`)
  assert.deepEqual([budget.decisions.at(-1).saved, budget.decisions.at(-1).body], [{ commit: tip, files: 2, error: null }, notice.body])
  assert.equal(budget.baseline.head, tip, "NurelCode's own commit is not progress at the coder's next checkpoint")
  // Asked again (task status, a reloaded root), the stop neither saves nor tells main again.
  await setup.broker.status(setup.coordinator, task.id)
  await setup.broker.status(setup.coordinator, task.id)
  assert.equal((await budgetNotices(setup)).length, 1)
  assert.equal(await git(["rev-parse", idle.branch]), tip)
  // Main's stop and then its cancellation find nothing left to commit, and make no commit.
  const stopped = await setup.broker.stop(setup.coordinator, task.id, "reassigning its work")
  assert.match(stopped.detail, /^Stopped by main \(reassigning its work\)\. It had no uncommitted work to save\./)
  const cancelled = await setup.broker.cancel(setup.coordinator, task.id)
  assert.deepEqual(cancelled.saved, { files: [], outside: [] })
  assert.equal(await git(["rev-parse", idle.branch]), tip, "no second commit")
})

test("a coder NurelCode stops continuing with nothing uncommitted gets no empty commit, and the notice says it had nothing to save", async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = budgetStop(setup)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const idle = await setup.broker.store.task(task.id)
  assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), task.baseCommit)
  const [notice] = await budgetNotices(setup)
  assert.match(notice.body, new RegExp(`files changed and not committed: none; last commit: none yet on this task\\. It had no uncommitted work to save\\. It has used .* continuations; it is idle and its work is on branch ${idle.branch}\\. `))
  assert.deepEqual(await readMilestones(setup.broker.store, task.id), [])
  assert.deepEqual((await setup.broker.store.records("budgets").read(`${task.id}.json`)).decisions.at(-1).saved, { commit: null, files: 0, error: null })
})

test("an edit still running when the coder's turn ends delays the save until it finishes, and the WIP holds what it wrote", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  const finished = Promise.withResolvers()
  setup.controls.promptHook = budgetStop(setup, async (task, inspected) => {
    const file = path.join(task.worktree, "src/api/account.js")
    await writeFile(file, "export const account = 'half written'\n")
    const claims = setup.broker.store.records(`tool-claims/${task.id}`)
    await claims.write(`${"a".repeat(32)}.json`, editClaim(task, inspected))
    // The edit writes its last bytes and releases its claim a moment after the turn's final.
    void delay(1500).then(async () => {
      await writeFile(file, "export const account = 'written'\n")
      await claims.remove(`${"a".repeat(32)}.json`)
    }).then(finished.resolve, finished.reject)
  })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  await finished.promise
  const idle = await setup.broker.store.task(task.id)
  const tip = (await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim()
  assert.equal((await runGit(setup.workspace, ["show", `${idle.branch}:src/api/account.js`])).toString(), "export const account = 'written'\n", "saved after the edit finished, not halfway")
  assert.match((await budgetNotices(setup))[0].body, new RegExp(`NurelCode committed its uncommitted work as WIP ${tip.slice(0, 12)} \\(1 file: src/api/account\\.js\\)\\.`))
})

test("an edit still running 20 s after the coder's turn ends leaves its work uncommitted, and the notice gives the error, says the files are only in its worktree and how to save them", { timeout: 90000 }, async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = budgetStop(setup, async (task, inspected) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 3\n")
    await setup.broker.store.records(`tool-claims/${task.id}`).write(`${"a".repeat(32)}.json`, editClaim(task, inspected))
  })
  const started = Date.now()
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.ok(Date.now() - started >= 20000, "the save waited its 20 s for the edit")
  const idle = await setup.broker.store.task(task.id)
  assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), task.baseCommit, "nothing was committed")
  assert.equal((await runGit(idle.worktree, ["status", "--porcelain"])).toString(), " M src/api/account.js\n")
  const [notice] = await budgetNotices(setup)
  const error = `its edit call (tool claim ${"a".repeat(32)}, NurelCode process ${process.pid}) was still running after 20 s; it stops blocking once that call returns, or commit the work yourself once nothing runs in its worktree`
  assert.ok(notice.body.includes(`NurelCode could not commit its uncommitted work (${error}), so its uncommitted files are only in its worktree ${idle.worktree}, not on branch ${idle.branch}.`), notice.body)
  assert.match(notice.body, /It has used .* continuations; it is idle\. Until those files are committed, a restart, cleanup or reassignment can lose them: workflow_task_stop commits them now that it is idle\. /)
  assert.doesNotMatch(notice.body, /its work is on branch/)
  assert.deepEqual((await setup.broker.store.records("budgets").read(`${task.id}.json`)).decisions.at(-1).saved, { commit: null, files: 0, error })
  // The way out the notice names: once the edit is gone, main's stop commits the files.
  await setup.broker.store.records(`tool-claims/${task.id}`).remove(`${"a".repeat(32)}.json`)
  assert.match((await setup.broker.stop(setup.coordinator, task.id, "save its work")).detail, /^Stopped by main \(save its work\)\. NurelCode committed its uncommitted work as WIP [a-f0-9]{12} \(1 file: src\/api\/account\.js\)\./)
  assert.equal((await runGit(setup.workspace, ["show", `${idle.branch}:src/api/account.js`])).toString(), "export const account = 3\n")
})

// A restart ends every process, so a tool call from an earlier boot of this machine has ended with
// whatever it started: its claim, left behind, keeps nothing waiting.
test("a tool claim left from an earlier boot of this machine no longer keeps a stopped coder's work from being saved", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = budgetStop(setup, async (task, inspected) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 4\n")
    await setup.broker.store.records(`tool-claims/${task.id}`).write(`${"a".repeat(32)}.json`, { ...editClaim(task, inspected), pid: endedPID(), boot: EARLIER_BOOT })
  })
  const started = Date.now()
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.ok(Date.now() - started < 20000, "nothing waits for a call of an earlier boot")
  const idle = await setup.broker.store.task(task.id)
  assert.equal((await runGit(setup.workspace, ["show", `${idle.branch}:src/api/account.js`])).toString(), "export const account = 4\n")
  assert.match((await budgetNotices(setup))[0].body, /NurelCode committed its uncommitted work as WIP [a-f0-9]{12} \(1 file: src\/api\/account\.js\)\./)
})

// A Bash call's command runs detached and can outlive the process that claimed it: that process having
// ended proves nothing, so nothing waits for it either. The refusal names the call, its claim and what
// ends it, and a restart (here its boot witness placing the claim in an earlier boot) lets the save go on.
test("a tool claim whose process ended in this boot refuses the save at once, naming the call, the claim and what ends it, until a restart shows the call ended", { timeout: 60000 }, async (t) => {
  for (const legacy of [false, true]) {
    const setup = await fixture(t)
    const dead = endedPID()
    setup.controls.promptHook = budgetStop(setup, async (task, inspected) => {
      await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 5\n")
      const claim = { ...editClaim(task, inspected), tool: "bash", pid: dead }
      // A claim written before claims carried their writer's host and boot.
      await setup.broker.store.records(`tool-claims/${task.id}`).write(`${"a".repeat(32)}.json`, legacy ? { ...claim, host: undefined, boot: undefined, start: undefined, started: undefined, machine: undefined } : claim)
    })
    const started = Date.now()
    const task = await setup.start()
    await setup.broker.wait(task.id)
    assert.ok(Date.now() - started < 20000, "a call whose process ended is not waited for")
    const idle = await setup.broker.store.task(task.id)
    assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), task.baseCommit, "nothing was committed")
    const why = legacy ? "its record predates boot identity, so only a restart of this machine shows that call ended"
      : "that process has ended, but a command it started can outlive it, so only a restart of this machine shows it ended"
    const error = `its bash call (tool claim ${"a".repeat(32)}, NurelCode process ${dead}) may still be writing: ${why}; commit the work yourself once nothing runs in its worktree`
    assert.deepEqual((await setup.broker.store.records("budgets").read(`${task.id}.json`)).decisions.at(-1).saved, { commit: null, files: 0, error })
    assert.ok((await budgetNotices(setup))[0].body.includes(`NurelCode could not commit its uncommitted work (${error})`))
    // After a restart: the claim's own boot, or for one without, the boot the witness noted it in, is an earlier one.
    const claims = setup.broker.store.records(`tool-claims/${task.id}`)
    const witness = setup.broker.store.records("boot-witness")
    const noted = await witness.read("witness.json")
    assert.equal(Object.keys(noted?.records ?? {}).length, legacy ? 1 : 0, "only a claim without a boot of its own is noted")
    if (legacy) await witness.write("witness.json", { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) })
    else await claims.write(`${"a".repeat(32)}.json`, { ...await claims.read(`${"a".repeat(32)}.json`), boot: EARLIER_BOOT })
    assert.match((await setup.broker.stop(setup.coordinator, task.id, "save its work")).detail, /^Stopped by main \(save its work\)\. NurelCode committed its uncommitted work as WIP [a-f0-9]{12} \(1 file: src\/api\/account\.js\)\./)
    assert.equal((await runGit(setup.workspace, ["show", `${idle.branch}:src/api/account.js`])).toString(), "export const account = 5\n")
  }
})

// Every coder turn changes a file and wraps up at its step budget, so each is a checkpoint with
// progress that NurelCode would continue; turn(n) runs inside turn n first, as the user would.
const checkpointTurns = (setup, turn) => {
  setup.controls.reply = (n) => ({ id: `msg_native_answer_${n}` })
  return async (n) => {
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    const inspected = await setup.broker.runner.inspect(task.id)
    const budgets = setup.broker.store.records("budgets")
    await budgets.write(`${task.id}.json`, { ...await budgets.read(`${task.id}.json`) ?? { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest },
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_native_answer_${n}`, kind: "steps", count: 1 } })
    await writeFile(path.join(task.worktree, "src/api/account.js"), `export const account = ${"2".repeat(n)}\n`)
    await turn?.(n)
  }
}
const decisions = async (setup, task) => (await readBudget(setup.broker.store, await setup.broker.store.task(task.id))).decisions

test("the user's team maxContinuations 0 means no automatic continuation: the coder's work is saved and main hears that raising the ceiling is the user's decision", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  setup.controls.promptHook = checkpointTurns(setup)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 1, "no continuation turn was prompted")
  assert.deepEqual((await decisions(setup, task)).map((item) => [item.action, item.reason]), [["stop", "max-continuations"]])
  const idle = await setup.broker.store.task(task.id)
  const record = await readBudget(setup.broker.store, idle)
  assert.equal(effectiveBudget(idle, record).continuations, 4, "its own budget, the default, allows 4")
  const tip = (await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim()
  assert.match((await runGit(setup.workspace, ["log", "-1", "--format=%s", idle.branch])).toString(), /^WIP: glm-coder's uncommitted work, saved by NurelCode when task task-\w+ stopped at its continuation ceiling\n$/)
  const [notice, ...more] = await budgetNotices(setup)
  assert.deepEqual(more, [])
  assert.match(notice.body, new RegExp(`NurelCode did not continue it: the user's ceiling allows 0 automatic continuations per task \\(team maxContinuations 0\\) and it has used 0\\. Its last state: .* NurelCode committed its uncommitted work as WIP ${tip.slice(0, 12)} \\(1 file: src/api/account\\.js\\)\\. It has used .* and 0 of 0 continuations; it is idle and its work is on branch ${idle.branch}\\. Raising that ceiling is the user's decision: workflow_task_budget cannot raise continuations past it, so ask the user, who can with nurelcode team set --max-continuations N\\. You may still continue it yourself`))
  assert.doesNotMatch(notice.body, /raise its budget with workflow_task_budget \(continuations/)
  // Main cannot raise the task past the user's ceiling: workflow_task_budget refuses.
  assert.match(budgetChange(idle, record, { continuations: 1 }, budgetCeiling(setup.registry)).refused, /^continuations 1 is above the user's ceiling of 0 \(team maxContinuations\)\. Ask the user/)
})

test("a ceiling of 2 continuations holds a task whose own budget allows 4: NurelCode continues it twice, then stops it with its work saved", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, maxContinuations: 2 }
  setup.controls.promptHook = checkpointTurns(setup)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 3, "the first turn and two continuations")
  const made = await decisions(setup, task)
  assert.deepEqual(made.map((item) => [item.action, item.reason]), [["continue", null], ["continue", null], ["stop", "max-continuations"]])
  assert.match(made[0].body, /^Automatic team continuation 1 of 2: /)
  assert.match(made[1].body, /^Automatic team continuation 2 of 2: /)
  const idle = await setup.broker.store.task(task.id)
  assert.equal(effectiveBudget(idle, await readBudget(setup.broker.store, idle)).continuations, 4, "its own budget still allows 4")
  assert.equal((await runGit(setup.workspace, ["show", `${idle.branch}:src/api/account.js`])).toString(), "export const account = 222\n", "the last turn's work is saved")
  const [notice] = await budgetNotices(setup)
  assert.match(notice.body, /the user's ceiling allows 2 automatic continuations per task \(team maxContinuations 2\) and it has used 2\..* and 2 of 2 continuations; it is idle and its work is on branch /)
})

test("a ceiling the user lowers mid-task stops the coder at its next checkpoint", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  // The user lowers team maxContinuations to 1 while the coder's second turn runs.
  setup.controls.promptHook = checkpointTurns(setup, (n) => { if (n === 2) setup.registry.team = { ...setup.registry.team, maxContinuations: 1 } })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 2)
  const made = await decisions(setup, task)
  assert.deepEqual(made.map((item) => [item.action, item.reason]), [["continue", null], ["stop", "max-continuations"]])
  assert.match(made[0].body, /^Automatic team continuation 1 of 4: /, "continued under the default ceiling")
  const [notice] = await budgetNotices(setup)
  assert.match(notice.body, /the user's ceiling allows 1 automatic continuation per task \(team maxContinuations 1\) and it has used 1\..* and 1 of 1 continuations; /)
})

// The budget record's confirmed ceiling: the last one the team settings gave this task.
const confirmed = async (setup, task) => (await readBudget(setup.broker.store, await setup.broker.store.task(task.id))).ceiling

test("a ceiling the user lowered to 0 holds when the team settings cannot be read at a later checkpoint, named as the last ceiling read; a valid reread with a raise applies again", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = checkpointTurns(setup, (n) => {
    if (n === 1) setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
    if (n === 2) setup.controls.registryError = new SyntaxError("Unexpected end of JSON input")
  })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.deepEqual((await decisions(setup, task)).map((item) => [item.action, item.reason]), [["stop", "max-continuations"]], "the lowered ceiling, read at the checkpoint")
  // Main continues it itself; at its next checkpoint the team settings cannot be read.
  assert.equal((await setup.broker.wake(task.id, { text: "Go on with the ledger." })).delivered, true)
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 2, "no automatic continuation on a default ceiling")
  const made = await decisions(setup, task)
  assert.deepEqual(made.map((item) => [item.action, item.reason]), [["stop", "max-continuations"], ["stop", "max-continuations"]])
  assert.deepEqual([made[1].ceiling.continuations, made[1].unread], [0, "Unexpected end of JSON input"])
  assert.equal((await confirmed(setup, task)).continuations, 0, "the read ceiling stays confirmed; an unreadable reread changes nothing")
  const notices = await budgetNotices(setup)
  assert.equal(notices.length, 2)
  assert.match(notices[1].body, /NurelCode did not continue it: the last ceiling NurelCode read for this task \(at [\d-]+ [\d:]+ UTC\) allows 0 automatic continuations per task \(team maxContinuations 0\) and it has used 0\. NurelCode could not read the team settings \(Unexpected end of JSON input\), so it used the last ceiling it read for this task, at [\d-]+ [\d:]+ UTC: team maxSteps \d+, maxContinuations 0\./)
  assert.doesNotMatch(notices[1].body, /the user's ceiling allows/, "a ceiling NurelCode kept is never called the user's")
  // The settings read again, with the user's raise to 1: it applies at the next checkpoint.
  setup.controls.registryError = null
  setup.registry.team = { ...setup.registry.team, maxContinuations: 1 }
  assert.equal((await setup.broker.wake(task.id, { text: "Finish the ledger." })).delivered, true)
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 4, "continued once under the raised ceiling, then stopped")
  assert.deepEqual((await decisions(setup, task)).slice(2).map((item) => [item.action, item.reason, item.unread]), [["continue", null, undefined], ["stop", "max-continuations", undefined]])
  assert.equal((await confirmed(setup, task)).continuations, 1)
  assert.match((await budgetNotices(setup)).at(-1).body, /NurelCode did not continue it: the user's ceiling allows 1 automatic continuation per task \(team maxContinuations 1\) and it has used 1\. Its last state/)
})

test("a ceiling the user lowered to 2 holds when the team settings cannot be read at the next checkpoints: continued up to 2, then stopped, never on the default", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = checkpointTurns(setup, (n) => {
    if (n === 1) setup.registry.team = { ...setup.registry.team, maxContinuations: 2 }
    if (n === 2) setup.controls.registryError = new Error("EACCES: permission denied, open '/registry.json'")
  })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 3)
  const made = await decisions(setup, task)
  assert.deepEqual(made.map((item) => [item.action, item.reason]), [["continue", null], ["continue", null], ["stop", "max-continuations"]])
  assert.match(made[1].body, /^Automatic team continuation 2 of 2: /)
  assert.equal((await confirmed(setup, task)).continuations, 2, "an unreadable reread keeps the confirmed ceiling")
  assert.match((await budgetNotices(setup))[0].body, /the last ceiling NurelCode read for this task \(at [^)]+\) allows 2 automatic continuations per task \(team maxContinuations 2\) and it has used 2\. NurelCode could not read the team settings \(EACCES: permission denied, open '\/registry\.json'\)/)
})

test("after a restart with team settings that cannot be read, a checkpoint holds the task to the ceiling its budget record confirmed", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  // The first process's checkpoint cannot read the coder's transcript, so it decides nothing.
  setup.controls.failTranscript = true
  setup.controls.promptHook = checkpointTurns(setup)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal((await readBudget(setup.broker.store, await setup.broker.store.task(task.id))).decisions, undefined)
  // A new NurelCode process whose team settings file is corrupt.
  setup.controls.failTranscript = false
  const corrupt = path.join(setup.broker.store.directory, "corrupt-registry.json")
  await writeFile(corrupt, "{ \"version\": 1, ")
  const api = await import(`${moduleURL}?unread-ceiling=${task.id}`)
  const restarted = await api.createTeamBroker({ workspace: setup.workspace, client: setup.client, registry: corrupt })
  await restarted.wait(task.id)
  const made = (await readBudget(restarted.store, await restarted.store.task(task.id))).decisions
  assert.deepEqual(made.map((item) => [item.action, item.reason]), [["stop", "max-continuations"]], "held to the confirmed 0, not continued on a default")
  assert.equal(made[0].ceiling.continuations, 0)
  assert.match(made[0].unread, /JSON/)
  assert.match((await budgetNotices(setup))[0].body, /the last ceiling NurelCode read for this task \(at [^)]+\) allows 0 automatic continuations per task \(team maxContinuations 0\) and it has used 0\. NurelCode could not read the team settings \([^)]*JSON[^)]*\)/)
  assert.equal(setup.controls.boundPrompts, 1, "no continuation")
  assert.equal((await confirmed(setup, task)).continuations, 0, "the ceiling the task's admission confirmed")
})

test("with no confirmed ceiling and team settings that cannot be read, a checkpoint stops the coder, saves its work and names the read error; a valid reread recovers", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = checkpointTurns(setup, async (n) => {
    if (n !== 1) return
    // A task admitted before NurelCode kept a confirmed ceiling, and settings that cannot be read now.
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    const budgets = setup.broker.store.records("budgets")
    const { ceiling, ...record } = await budgets.read(`${task.id}.json`)
    await budgets.write(`${task.id}.json`, record)
    setup.controls.registryError = new Error("ENOENT: no such file or directory, open '/home/user/.config/nurelcode/registry.json'")
  })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 1, "not continued")
  assert.deepEqual((await decisions(setup, task)).map((item) => [item.action, item.reason]), [["stop", "unread-settings"]])
  const idle = await setup.broker.store.task(task.id)
  const tip = (await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim()
  assert.match((await runGit(setup.workspace, ["log", "-1", "--format=%s", idle.branch])).toString(), /stopped at its checkpoint while the team settings could not be read\n$/)
  const [notice] = await budgetNotices(setup)
  assert.match(notice.body, new RegExp(`NurelCode did not continue it: NurelCode could not read the team settings \\(ENOENT: no such file or directory, open '/home/user/\\.config/nurelcode/registry\\.json'\\) and never read a ceiling for this task, so it did not continue it automatically\\. Its last state: .* NurelCode committed its uncommitted work as WIP ${tip.slice(0, 12)} \\(1 file: src/api/account\\.js\\)\\. .* You may still continue it yourself: send it workflow_message \\(urgent: true, intent "request"\\) with its next step\\. Once the team settings read again`))
  assert.doesNotMatch(notice.body, /the user's ceiling/)
  assert.equal(await confirmed(setup, task), undefined)
  // The settings read again (the user's ceiling is 1): main's message continues it, and checkpoints work as usual.
  setup.controls.registryError = null
  setup.registry.team = { ...setup.registry.team, maxContinuations: 1 }
  assert.equal((await setup.broker.wake(task.id, { text: "Go on with the ledger." })).delivered, true)
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 3)
  assert.deepEqual((await decisions(setup, task)).slice(1).map((item) => [item.action, item.reason]), [["continue", null], ["stop", "max-continuations"]])
  assert.equal((await confirmed(setup, task)).continuations, 1)
})

test("a short native list timeout is retryable and does not spend the frozen setup budget", async (t) => {
  const { broker, controls, start, coordinator } = await fixture(t, { nativeTimeoutMs: 50 })
  const paused = Promise.withResolvers()
  controls.listPause = paused.promise
  const task = await start()
  await broker.wait(task.id)
  assert.equal((await broker.store.task(task.id)).state, "queued")
  paused.resolve()
  controls.listPause = null
  assert.equal((await broker.resume(coordinator, task.id)).started, true)
  await broker.wait(task.id)
  assert.equal((await broker.store.task(task.id)).state, "running")
})

for (const outcome of ["expiry", "success", "cancellation"]) test(`an early native deadline callback preserves its absolute bound through ${outcome}`, async (t) => {
  const setup = await fixture(t)
  setup.registry.specialists["glm-coder"].timeoutMs = 2000
  setup.registry.team = { ...setup.registry.team, maxTaskMinutes: 2000 / 60000 }
  const entered = Promise.withResolvers()
  const paused = Promise.withResolvers()
  setup.controls.pause = paused.promise
  setup.controls.promptHook = async () => {
    const task = (await setup.broker.store.tasks())[0]
    // Only Date is held: the broker's original timer and its rearmed timers are
    // real. This makes an early absolute-clock observation reproducible without
    // changing the system clock or mocking the broker's implementation.
    // The broker's timer fires at deadlineAt by the real clock, which is read before Date is held.
    entered.resolve({ deadline: task.deadlineAt, remaining: task.deadlineAt - Date.now() })
    t.mock.timers.enable({ apis: ["Date"], now: task.deadlineAt - 1 })
  }
  const task = await setup.start()
  const completion = { result: undefined }
  const operation = setup.broker.wait(task.id).then((result) => { completion.result = result; return result })
  try {
    const { deadline, remaining } = await Promise.race([entered.promise, operation.then(() => { throw new Error("The native prompt ended before its clock observation") })])
    assert.ok(remaining > 0, `the task's prompt began ${-remaining} ms after its 2 s deadline: its setup outlasted the limit`)
    await delay(remaining + 500)
    assert.equal(completion.result, undefined, "the early callback must leave the original native call pending")
    assert.equal((await setup.broker.store.task(task.id)).state, "running")
    assert.ok(!setup.calls.some((call) => call.method === "abort"), "the early callback must not abort the native session")
    if (outcome === "expiry") {
      t.mock.timers.setTime(deadline)
      assert.match((await operation).error, /^Task time limit reached: .* It had no uncommitted work to save\. Next: start a new task with workflow_task_start continue_from/)
      const ended = await setup.broker.store.task(task.id)
      assert.equal(ended.state, "timed-out")
      assert.ok(setup.calls.some((call) => call.method === "abort" && call.args.path.id === ended.sessionID && call.args.query.directory === ended.worktree))
      assert.equal((await setup.broker.store.records("runners").read(`${task.id}.json`)).status, "interrupted")
      return
    }
    if (outcome === "success") {
      paused.resolve()
      assert.equal((await operation).error, undefined)
      t.mock.timers.setTime(deadline + 1)
      await delay(20)
      assert.equal((await setup.broker.store.task(task.id)).state, "running")
      assert.ok(!setup.calls.some((call) => call.method === "abort"), "a successful call clears its rearmed timer")
      return
    }
    await setup.broker.cancel(setup.coordinator, task.id)
    await operation
    const aborts = setup.calls.filter((call) => call.method === "abort").length
    assert.ok(aborts > 0)
    t.mock.timers.setTime(deadline + 1)
    await delay(20)
    assert.equal((await setup.broker.store.task(task.id)).state, "cancelled")
    assert.equal(setup.calls.filter((call) => call.method === "abort").length, aborts, "a cancelled call clears its rearmed timer")
  } finally {
    t.mock.timers.reset()
    paused.resolve()
    await operation
  }
})

test("an unconfirmed create is not resent; its late exact child can subsequently be adopted", async (t) => {
  const { broker, controls, start, coordinator, calls } = await fixture(t, { nativeTimeoutMs: 50 })
  const paused = Promise.withResolvers()
  controls.createPause = paused.promise
  const task = await start()
  await broker.wait(task.id)
  assert.equal((await broker.store.task(task.id)).state, "queued")
  await broker.resume(coordinator, task.id)
  const refused = await broker.wait(task.id)
  assert.match(refused.error, /creation remains unconfirmed/)
  assert.equal(calls.filter((call) => call.method === "create").length, 1)
  paused.resolve()
  controls.createPause = null
  await new Promise((resolve) => setTimeout(resolve, 5))
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.ok((await broker.store.task(task.id)).sessionID)
  assert.equal(calls.filter((call) => call.method === "create").length, 1)
})

// Four automatic resumes hit the same refusal: an unconfirmed create whose session never appeared was a
// dead end. Once nothing can still answer it (its process ended, or it is older than the settle time)
// and the runtime lists no such session, it is created again.
test("an unconfirmed create that nothing can still answer, with no such session, is created again on resume", async (t) => {
  for (const settle of ["owner gone", "aged"]) {
    const { broker, controls, start, coordinator, calls } = await fixture(t, { nativeTimeoutMs: 50, ...settle === "aged" ? { createSettleMs: 200 } : {} })
    const paused = Promise.withResolvers()
    t.after(() => paused.resolve())
    controls.createPause = paused.promise
    const task = await start()
    await broker.wait(task.id)
    controls.createPause = null
    const creations = broker.store.records("native-creation")
    const attempt = await creations.read(`${task.id}.json`)
    assert.deepEqual([attempt.status, attempt.pid, attempt.host], ["unconfirmed", process.pid, HOST], "the attempt names the process that sent it")
    if (settle === "owner gone") await creations.write(`${task.id}.json`, { ...attempt, pid: process.pid + 100000 })
    if (settle === "aged") await new Promise((resolve) => setTimeout(resolve, 250))
    await broker.resume(coordinator, task.id)
    await broker.wait(task.id)
    assert.ok((await broker.store.task(task.id)).sessionID, settle)
    assert.equal(calls.filter((call) => call.method === "create").length, 2, settle)
    assert.ok((await readTeamLog(broker.store.directory)).some((entry) => entry.task === task.id && /session create was never confirmed and no such session exists/.test(entry.detail ?? "")))
  }
})

// The broker runs on a clock of the test's own, which stands still until the native prompt is under
// way and then moves to the task's deadline: on the real clock a loaded machine spent the 100 ms limit
// before the prompt was sent, and the task timed out with no native call to stop.
test("an unconfirmed native abort is durable and retains runner ownership", async (t) => {
  const clock = { at: Date.now(), now: () => clock.at }
  const { broker, controls, registry, start, coordinator } = await fixture(t, { now: clock.now })
  registry.specialists["glm-coder"].timeoutMs = 100
  // A team time limit as long as the agent's own: the task's limit, with no shorter window.
  registry.team = { ...registry.team, maxTaskMinutes: 100 / 60000 }
  const paused = Promise.withResolvers()
  controls.pause = paused.promise
  controls.promptHook = async () => { clock.at = (await broker.store.tasks())[0].deadlineAt }
  controls.abortError = true
  controls.nativeBusy = true
  const task = await start()
  try {
    await broker.wait(task.id)
    // The deadline's transition and the native stop record are published beside the run's end;
    // on a loaded machine either can land a moment after wait returns.
    const deadline = Date.now() + 30000
    let status = await broker.status(coordinator, task.id)
    while ((status.state !== "timed-out" || !status.execution?.nativeStop) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      status = await broker.status(coordinator, task.id)
    }
    assert.equal(status.state, "timed-out")
    assert.equal(status.execution.nativeStop.status, "unconfirmed")
    assert.equal(status.execution.runner, "active")
    const record = await broker.store.records("runners").read(`${task.id}.json`)
    await assert.rejects(broker.runner.release({ taskID: task.id, token: record.token }), /unconfirmed/)
    assert.equal((await broker.runner.inspect(task.id)).record.status, "active")
  } finally { paused.resolve() }
})

test("a hanging admission hook expires at the frozen task deadline without sending a prompt", async (t) => {
  const { api, broker, registry, workspace, start, calls } = await fixture(t)
  registry.specialists["glm-coder"].timeoutMs = 400
  // A team time limit as long as the agent's own: the task's limit, with no shorter window.
  registry.team = { ...registry.team, maxTaskMinutes: 400 / 60000 }
  const entered = Promise.withResolvers()
  const paused = Promise.withResolvers()
  const unregister = api.registerAdmissionHook(async (actor) => {
    const current = await broker.store.task(actor.taskID)
    // The real stage timer fires while the absolute clock is still one millisecond early.
    t.mock.timers.enable({ apis: ["Date"], now: current.deadlineAt - 1 })
    entered.resolve(current.deadlineAt)
    return paused.promise
  }, { workspace, key: "hung" })
  t.after(unregister)
  const task = await start()
  const completion = { result: undefined }
  const operation = broker.wait(task.id).then((result) => { completion.result = result; return result })
  try {
    const deadline = await Promise.race([entered.promise, operation.then(() => { throw new Error("The admission hook ended before its clock observation") })])
    await delay(500)
    assert.equal(completion.result, undefined, "an early timer must leave the admission hook pending")
    assert.equal((await broker.store.task(task.id)).state, "running")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 0)
    t.mock.timers.setTime(deadline)
    const outcome = await operation
    assert.match(outcome.error, /^Task time limit reached: .* It stopped in its admission hook step\.$/)
    assert.equal((await broker.store.task(task.id)).state, "timed-out")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 0)
  } finally {
    t.mock.timers.reset()
    paused.resolve("Late hook result")
    await operation
  }
  await delay(20)
  assert.equal((await broker.store.task(task.id)).state, "timed-out")
  assert.equal(calls.filter((call) => call.method === "prompt").length, 0, "a late hook result cannot dispatch after expiry")
})

test("an unbound planning admission also checks native status before a resend", async (t) => {
  const { api, broker, controls, start, coordinator, calls, workspace } = await fixture(t)
  const unregister = api.registerAdmissionHook(async () => { throw new Error("planning interrupted") }, { workspace, key: "retry" })
  const task = await start()
  await broker.wait(task.id)
  unregister()
  controls.nativeBusy = true
  const prior = calls.filter((call) => call.method === "status").length
  const resumed = await broker.resume(coordinator, task.id)
  assert.equal(resumed.started, false)
  assert.equal(calls.filter((call) => call.method === "status").length, prior + 1)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 0)
})


test("definite pre-write creation failures can retry without creating a duplicate child", async (t) => {
  for (const failure of [{ status: 400 }, Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" })]) {
    const { broker, controls, start, coordinator, sessions, calls } = await fixture(t)
    controls.createFailure = failure
    const task = await start()
    await broker.wait(task.id)
    assert.equal(sessions.length, 0)
    assert.equal((await broker.store.records("native-creation").read(`${task.id}.json`)).status, "failed")
    assert.equal((await broker.resume(coordinator, task.id)).started, true)
    await broker.wait(task.id)
    assert.equal(sessions.length, 1)
    assert.equal(calls.filter((call) => call.method === "create").length, 2)
  }
})

test("an unknown creation outcome never sends another create, and no setup window ends its task: main hears how to go on", async (t) => {
  const { broker, controls, start, coordinator, sessions, calls } = await fixture(t)
  controls.createFailure = { status: 500 }
  const task = await start()
  await broker.wait(task.id)
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.equal(sessions.length, 0)
  assert.equal(calls.filter((call) => call.method === "create").length, 1)
  // Release 168 kept a setup window from the first claim in the runner record; long past, it ends nothing.
  const runners = broker.store.records("runners")
  await broker.store.withStoreLock(async () => runners.write(`${task.id}.json`, { ...await runners.read(`${task.id}.json`), setupDeadlineAt: Date.now() - 1 }))
  const [status, concurrent] = await Promise.all([broker.status(coordinator, task.id), broker.status(coordinator, task.id)])
  assert.deepEqual([status.state, concurrent.state], ["queued", "queued"])
  assert.equal(status.lastError, `Native session creation remains unconfirmed; no matching child exists yet, so another create was not sent. Next: workflow_task_resume adopts the session if the runtime created it after all; otherwise workflow_task_cancel ends this task, and a new one with continue_from: "${task.id}" starts in a fresh session.`)
  await broker.resume(coordinator, task.id)
  await broker.wait(task.id)
  assert.equal(calls.filter((call) => call.method === "create").length, 1, "still no second create")
})

test("status reconciles a retained own-engine native stop once idle is confirmed", { timeout: 120000 }, async (t) => {
  const { broker, controls, start, registry, coordinator, calls } = await fixture(t)
  // Establish an in-flight prompt before its deadline, including on a loaded machine.
  registry.specialists["glm-coder"].timeoutMs = 20000
  // A team time limit as long as the agent's own: the task's limit, with no shorter window.
  registry.team = { ...registry.team, maxTaskMinutes: 20000 / 60000 }
  controls.nativeBusy = true
  controls.pause = new Promise(() => {})
  const task = await start()
  await waitFor(() => calls.some((call) => call.method === "prompt"))
  assert.ok(Date.now() < (await broker.store.task(task.id)).deadlineAt, "the coder prompt was dispatched before the task deadline")
  await broker.wait(task.id)
  assert.equal((await broker.status(coordinator, task.id)).execution.nativeStop.status, "unconfirmed")
  controls.nativeBusy = false
  const [status, concurrent] = await Promise.all([broker.status(coordinator, task.id), broker.status(coordinator, task.id)])
  assert.equal(concurrent.execution.runner, "interrupted")
  assert.equal(status.state, "timed-out")
  assert.equal(status.execution.nativeStop.status, "confirmed")
  assert.equal(status.execution.runner, "interrupted")
  await assert.rejects(broker.resume(coordinator, task.id), /terminal|ended/i)
})

test("status reports cleanup failure and retries an already confirmed native stop", { timeout: 120000 }, async (t) => {
  const { broker, controls, start, registry, coordinator, calls } = await fixture(t)
  // The deadline starts at task creation, so it must outlast setup on a loaded machine;
  // the case under test is a deadline that expires during an in-flight native prompt.
  registry.specialists["glm-coder"].timeoutMs = 20000
  // A team time limit as long as the agent's own: the task's limit, with no shorter window.
  registry.team = { ...registry.team, maxTaskMinutes: 20000 / 60000 }
  controls.nativeBusy = true
  controls.pause = new Promise(() => {})
  const task = await start()
  await waitFor(() => calls.some((call) => call.method === "prompt"))
  assert.ok(Date.now() < (await broker.store.task(task.id)).deadlineAt, "the coder prompt was dispatched before the task deadline")
  await broker.wait(task.id)
  controls.nativeBusy = false
  const release = broker.runner.releaseConfirmedStop
  broker.runner.releaseConfirmedStop = async () => { throw new Error("EIO simulated cleanup write") }
  const pending = await broker.status(coordinator, task.id)
  assert.equal(pending.execution.runner, "active")
  assert.equal(pending.execution.nativeStop.status, "confirmed")
  assert.match(pending.execution.cleanupError, /EIO/)
  const checks = calls.filter((call) => call.method === "status").length
  broker.runner.releaseConfirmedStop = release
  const settled = await broker.status(coordinator, task.id)
  assert.equal(settled.execution.runner, "interrupted")
  assert.equal(calls.filter((call) => call.method === "status").length, checks, "confirmed stop repair does not need another native probe")
})

test("cancel retains its exact coder claim when the native result settles after terminal publication", { timeout: 120000 }, async (t) => {
  const { broker, controls, coordinator, start, calls } = await fixture(t)
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  const task = await start()
  await waitFor(() => calls.some((call) => call.method === "prompt"))
  const inspect = broker.runner.inspect
  let boundary = false
  broker.runner.inspect = async (taskID) => {
    if (!boundary && (await broker.store.task(taskID)).state === "cancelled") {
      boundary = true
      pending.resolve()
      await broker.wait(taskID)
    }
    return inspect(taskID)
  }
  try {
    const result = await broker.cancel(coordinator, task.id)
    assert.equal(boundary, true)
    assert.equal(result.coderStop.status, "confirmed")
    const stopped = await inspect(task.id)
    assert.equal(stopped.record.status, "interrupted")
    assert.equal(stopped.record.nativeStop.status, "confirmed")
    assert.equal(calls.filter((call) => call.method === "prompt").length, 1)
  } finally { broker.runner.inspect = inspect; pending.resolve() }
})

test("the root asks a coder that ended without submitting once per turn, by urgent mail that wakes it", async (t) => {
  const { broker, start, calls, workspace } = await fixture(t)
  const { remindUnsubmitted } = await import("../src/team-reminders.js")
  const task = await start()
  await broker.wait(task.id)
  assert.equal((await broker.runner.latestCompletion(task.id)).completionOutcome, "unsubmitted")
  const reminded = new Set()
  const sent = await remindUnsubmitted({ store: broker.store, broker, directory: workspace }, task, "code-review", reminded)
  assert.ok(sent?.id, "the reminder was published")
  assert.equal(await remindUnsubmitted({ store: broker.store, broker, directory: workspace }, task, "code-review", reminded), undefined, "the same turn is never reminded twice")
  await broker.wait(task.id)
  const coder = await broker.store.actor({ sessionID: (await broker.store.task(task.id)).sessionID, directory: task.worktree })
  const inbox = await readInbox(broker.store, coder)
  assert.equal(inbox.messages.length, 1)
  assert.deepEqual([inbox.messages[0].from.role, inbox.messages[0].intent, inbox.messages[0].urgent], ["coordinator", "request", true])
  assert.match(inbox.messages[0].body, /workflow_task_commit alone.*workflow_review_request with reviewer "code-review"/)
  assert.equal(calls.filter((call) => call.method === "prompt").length, 2, "the urgent request woke the idle coder for one more turn")
  // That turn also ended unsubmitted: it is a new turn, so it may be reminded once more.
  assert.ok((await remindUnsubmitted({ store: broker.store, broker, directory: workspace }, task, "code-review", reminded))?.id)
  assert.equal(reminded.size, 2)
  await broker.wait(task.id)
  assert.equal((await broker.store.task(task.id)).state, "running", "reminding never changes the task's state")
})

test("after the last reminder the coordinator is told once that the coder stopped without submitting", async (t) => {
  const { broker, start, workspace, coordinator } = await fixture(t)
  const { remindUnsubmitted } = await import("../src/team-reminders.js")
  const task = await start()
  await broker.wait(task.id)
  const reminded = new Set()
  const options = { store: broker.store, broker, directory: workspace }
  for (let turn = 1; turn <= 3; turn++) {
    assert.ok((await remindUnsubmitted(options, task, "code-review", reminded))?.id, `reminder ${turn}`)
    await broker.wait(task.id)
  }
  const notice = await remindUnsubmitted(options, task, "code-review", reminded)
  assert.ok(notice?.id, "the coordinator is told after the third reminder went unanswered")
  assert.equal(await remindUnsubmitted(options, task, "code-review", reminded), undefined, "once per turn")
  const inbox = await readInbox(broker.store, await broker.store.actor(coordinator))
  const last = inbox.messages.at(-1)
  assert.deepEqual([last.urgent, last.intent], [true, "finding"])
  assert.match(last.body, /ended another turn without submitting after 3 reminders.*No more automatic coder reminders/)
  assert.equal((await broker.store.task(task.id)).state, "running", "the notice changes nothing about the task")
})

test("a reminder whose publication failed is retried for the same still-current turn", async (t) => {
  const setup = await fixture(t)
  const { remindUnsubmitted } = await import("../src/team-reminders.js")
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const reminded = new Set()
  let fail = true
  const store = { ...setup.broker.store, records(folder) {
    const box = setup.broker.store.records(folder)
    if (folder !== `mail/${task.id}`) return box
    return { ...box, async write(name, value) {
      if (fail && name === "pending-delivery.json") { fail = false; throw Object.assign(new Error("Temporary inbox write failure"), { code: "EIO" }) }
      return box.write(name, value)
    } }
  } }
  const options = { store, broker: setup.broker, directory: setup.workspace }
  await assert.rejects(remindUnsubmitted(options, task, "code-review", reminded), /Temporary inbox/)
  assert.ok((await remindUnsubmitted(options, task, "code-review", reminded))?.id, "the next sweep publishes the same reminder")
  await setup.broker.wait(task.id)
})

test("the three-reminder cap per task holds across a reassembled root", async (t) => {
  const setup = await fixture(t)
  const { teamEventPlugin } = await import("./fixtures/session-events.js")
  const { buildConfig } = await import("../src/config.js")
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-reminder-registry-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // A terminal UI shows the coordinator: the root starts turns only for attached sessions.
  const root = async () => {
    await attachSession(setup.broker.store, setup.coordinator.sessionID)
    return teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  }
  const idle = (hooks) => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const prompts = () => setup.calls.filter((call) => call.method === "prompt").length
  const first = await root()
  t.after(() => first.dispose?.())
  for (let index = 0; index < 4; index++) { await idle(first); await setup.broker.wait(task.id) }
  assert.equal(prompts(), 4, "one assignment turn plus three reminded turns")
  await first.dispose()
  const replacement = await root()
  t.after(() => replacement.dispose?.())
  await idle(replacement)
  await setup.broker.wait(task.id)
  assert.equal(prompts(), 4, "a reassembled root gives no fourth reminder")
  assert.equal((await setup.broker.store.records("root-reminders").read(`${task.id}.json`)).turns.length, 3)
})

test("a retried reminder keeps its first body after the enabled reviewers change", async (t) => {
  const setup = await fixture(t)
  const { remindUnsubmitted } = await import("../src/team-reminders.js")
  const task = await setup.start()
  await setup.broker.wait(task.id)
  // The first attempt publishes, but this root stops before settling the turn.
  const options = { store: setup.broker.store, broker: { ...setup.broker, wake: async () => ({ delivered: false, reason: "temporary" }) }, directory: setup.workspace }
  const first = await remindUnsubmitted(options, task, "code-review", new Set())
  const retry = await remindUnsubmitted(options, task, "project-check", new Set())
  assert.equal(retry.id, first.id, "the same keyed reminder, not a payload conflict")
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor({ sessionID: (await setup.broker.store.task(task.id)).sessionID, directory: task.worktree }))
  assert.equal(inbox.messages.length, 1)
  assert.match(inbox.messages[0].body, /reviewer "code-review"/)
})

test("concurrent roots with different reviewers send one reminder with the first planned body", async (t) => {
  const setup = await fixture(t)
  const { remindUnsubmitted } = await import("../src/team-reminders.js")
  const task = await setup.start()
  await setup.broker.wait(task.id)
  // The first planner is slow to record its turn; the other root must wait for it.
  const store = { ...setup.broker.store, records(folder) {
    const box = setup.broker.store.records(folder)
    if (folder !== "root-reminders") return box
    return { ...box, async write(name, value) { await delay(200); return box.write(name, value) } }
  } }
  const options = { store, broker: { ...setup.broker, wake: async () => ({ delivered: false, reason: "temporary" }) }, directory: setup.workspace }
  const [first, second] = await Promise.all([remindUnsubmitted(options, task, "code-review", new Set()), remindUnsubmitted(options, task, "project-check", new Set())])
  assert.equal(first.id, second.id)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor({ sessionID: (await setup.broker.store.task(task.id)).sessionID, directory: task.worktree }))
  assert.equal(inbox.messages.length, 1)
  const [planned] = (await setup.broker.store.records("root-reminders").read(`${task.id}.json`)).turns
  assert.equal(inbox.messages[0].body, planned.body)
})

test("starting a task in a repository without a commit says to commit the starting files first", async (t) => {
  const { workspace, start } = await fixture(t)
  await execute("git", ["update-ref", "-d", "HEAD"], { cwd: workspace })
  await assert.rejects(start(), /no commit yet[\s\S]*git commit --allow-empty[\s\S]*workflow_git_init with commit: true/)
})

test("starting a task in a folder that is not a Git repository tells main to call workflow_git_init, whose prompt asks the user, not to ask in text", async (t) => {
  const { workspace, start } = await fixture(t)
  await rm(path.join(workspace, ".git"), { recursive: true, force: true })
  const refused = await start().then(() => assert.fail("the task started"), (error) => error.message)
  assert.match(refused, /is not a Git repository, so a coder has no private branch or worktree to work in\. Call workflow_git_init[\s\S]*permission prompt[\s\S]*do not ask for approval in text first, and do not run git init with bash/)
  assert.doesNotMatch(refused, /Ask the user|their yes/)
})

// A fresh module instance stands in for a restarted nurelcode process: brokers are cached per
// process, and the original job object keeps running in the old instance.
async function restartedBroker({ workspace, client, registry }, tag) {
  const api = await import(`${moduleURL}?restart=${tag}`)
  return api.createTeamBroker({ workspace, client, readRegistry: async () => registry, bootstrap: async () => {},
    discoveryFetch: async () => new Response(JSON.stringify([{ id: 2, n_ctx: 262144 }])) })
}

test("a coder whose nurelcode process ended mid-turn is reported interrupted after a restart, and its coordinator is told", async (t) => {
  const setup = await fixture(t)
  const { broker, controls, coordinator, start } = setup
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  t.after(() => pending.resolve())
  const task = await start()
  await waitFor(async () => (await broker.store.task(task.id)).phase === "executing" && controls.boundPrompts === 1)
  const running = await broker.runner.inspect(task.id)
  // The process that owned the turn is gone: its runner record names a pid that cannot exist.
  await broker.store.records("runners").write(`${task.id}.json`, { ...running.record, pid: process.pid + 100000 })
  const restarted = await restartedBroker(setup, `sweep-${task.id}`)
  const after = await restarted.store.task(task.id)
  assert.equal(after.state, "running")
  assert.equal(after.phase, "interrupted")
  assert.match(after.lastError, /process running this coder ended[\s\S]*workflow_task_resume/)
  assert.ok(await restarted.store.records("failure-notices").read(`${task.id}.json`), "the coordinator gets an urgent notice")
  assert.equal((await restarted.status(coordinator, task.id)).phase, "interrupted")
})

test("a coder owned by a nurelcode process on another machine is never marked interrupted from here", async (t) => {
  const setup = await fixture(t)
  const { broker, controls, coordinator, start } = setup
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  t.after(() => pending.resolve())
  const task = await start()
  await waitFor(async () => (await broker.store.task(task.id)).phase === "executing" && controls.boundPrompts === 1)
  const running = await broker.runner.inspect(task.id)
  // Another machine's record names that machine, not this one: on macOS a record naming this machine's
  // identity is this machine's whatever its host (src/lock.js thisMachine).
  await broker.store.records("runners").write(`${task.id}.json`, { ...running.record, pid: process.pid + 100000, host: "another-machine.local", machine: undefined })
  const restarted = await restartedBroker(setup, `remote-${task.id}`)
  assert.equal((await restarted.store.task(task.id)).phase, "executing")
  assert.equal((await restarted.status(coordinator, task.id)).phase, "executing")
})

test("status reports a coder interrupted once the process that owned its turn is gone", async (t) => {
  const setup = await fixture(t)
  const { broker, controls, coordinator, start } = setup
  const pending = Promise.withResolvers()
  controls.pause = pending.promise
  t.after(() => pending.resolve())
  const task = await start()
  await waitFor(async () => (await broker.store.task(task.id)).phase === "executing" && controls.boundPrompts === 1)
  // At this restart the owner is still alive, so the startup sweep leaves the task alone.
  const restarted = await restartedBroker(setup, `status-${task.id}`)
  assert.equal((await restarted.store.task(task.id)).phase, "executing")
  const running = await broker.runner.inspect(task.id)
  await broker.store.records("runners").write(`${task.id}.json`, { ...running.record, pid: process.pid + 100000 })
  const described = await restarted.status(coordinator, task.id)
  assert.equal(described.phase, "interrupted")
  assert.match(described.lastError, /coder is no longer working/)
})

test("a deadline that expires before the native prompt ends the task timed out, not interrupted", { timeout: 15000 }, async (t) => {
  const { api, broker, registry, workspace, start, calls } = await fixture(t)
  // A time limit the user set (team maxTaskMinutes): without one, time alone never ends a task.
  registry.team = { ...registry.team, maxTaskMinutes: 180 }
  const realNow = Date.now.bind(Date)
  const clock = { mock: undefined }
  // The admission hook runs after planning and before the prompt: the clock jumps a day there.
  const unregister = api.registerAdmissionHook(async () => {
    clock.mock = t.mock.method(Date, "now", () => realNow() + 86400000)
    return "expiry boundary"
  }, { workspace, key: "pre-prompt-expiry" })
  t.after(unregister)
  try {
    const task = await start()
    const result = await broker.wait(task.id)
    assert.match(result.error, /^Task time limit reached: glm-coder task task-\w+ started at .*, and its limit of 180 min \(team maxTaskMinutes when it started, or the agent's --timeout-ms if longer\) passed at .*; nothing extends it\. Next: start a new task with workflow_task_start continue_from: "task-\w+"; it starts from the work on branch nurel-\w+\.$/)
    assert.equal(calls.filter((call) => call.method === "prompt").length, 0)
    assert.equal((await broker.store.task(task.id)).state, "timed-out")
  } finally { clock.mock?.mock.restore() }
})

async function exhaustedCoder(t, { cutOff = false } = {}) {
  const setup = await fixture(t)
  if (cutOff) Object.assign(setup.controls, { finish: "length", finalParts: [{ type: "reasoning", text: "Planning without reaching a tool call." }] })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const options = { store: setup.broker.store, broker: setup.broker, directory: setup.workspace }
  for (let index = 0; index < (cutOff ? 1 : 3); index++) {
    assert.ok((await remindUnsubmitted(options, task, "code-review"))?.id)
    await setup.broker.wait(task.id)
  }
  return { ...setup, task, options }
}

for (const reason of ["submission reminders", "repeated output cutoff", "confirmed stop"]) test(`exhausted coder restart: explicit continuation carries work after ${reason}`, { timeout: 60000 }, async (t) => {
  const setup = await exhaustedCoder(t, { cutOff: reason === "repeated output cutoff" })
  assert.ok((await remindUnsubmitted(setup.options, setup.task, "code-review"))?.id, "the current exhausted turn has its own notice")
  await writeFile(path.join(setup.task.worktree, "src/api/account.js"), "export const account = 2\n")
  if (reason === "confirmed stop") assert.equal((await setup.broker.stop(setup.coordinator, setup.task.id, "Restart with a smaller first step")).stopped, true)
  const before = await setup.broker.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(setup.task.id)
  const successor = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish the smaller account step", prompt: "Preserve the account edit and finish one small step.", paths: ["src/api/**"], continueFrom: setup.task.id })
  await setup.broker.wait(successor.id)
  const ended = await setup.broker.store.task(setup.task.id)
  assert.equal(ended.state, "cancelled")
  assert.equal(cancelledBy({ state: ended.state, error: ended.lastError }).label, "restarted → new task")
  assert.deepEqual(ended.snapshot, before.snapshot, "the old input and allowances stay frozen")
  assert.deepEqual(ended.counters, before.counters, "restarting does not renew the old task's counters")
  assert.equal(ended.deadlineAt, before.deadlineAt)
  assert.deepEqual(await setup.broker.runner.originalAdmission(setup.task.id), original, "a completed input is never replayed")
  assert.equal(await readFile(path.join(successor.worktree, "src/api/account.js"), "utf8"), "export const account = 2\n")
  const saved = await setup.broker.store.records("salvage").read(`${successor.id}.json`)
  assert.equal(saved.from, setup.task.id)
  assert.equal(saved.status, "applied")
  assert.deepEqual(saved.files, ["src/api/account.js"])
  assert.notEqual(successor.id, setup.task.id)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.ok(inbox.messages.some((message) => message.body.includes(`workflow_task_start continue_from: "${setup.task.id}"`)), "the notice names the explicit recovery")
})

for (const guard of ["missing notice", "stale notice", "changed notice", "active owner", "unconfirmed stop", "paused team"]) test(`exhausted coder restart: refuses a ${guard}`, { timeout: 60000 }, async (t) => {
  const setup = await exhaustedCoder(t)
  if (guard !== "missing notice") assert.ok((await remindUnsubmitted(setup.options, setup.task, "code-review"))?.id)
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  if (guard === "stale notice") {
    await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), { to: setup.task.id, urgent: true, intent: "request", body: "Take a different small next step." }, { wake: setup.broker.wake })
    await setup.broker.wait(setup.task.id)
    assert.notEqual((await setup.broker.runner.latestCompletion(setup.task.id)).id, admission.id)
  }
  if (guard === "changed notice") {
    const records = setup.broker.store.records(`root-reminder-notices/${setup.task.id}`)
    const notice = await records.read(`${admission.id}.json`)
    await records.write(`${admission.id}.json`, { ...notice, source: { ...notice.source, digest: "0".repeat(64) } })
  }
  if (guard === "unconfirmed stop") {
    const records = setup.broker.store.records("runners")
    const runner = await records.read(`${setup.task.id}.json`)
    await records.write(`${setup.task.id}.json`, { ...runner, nativeStop: { status: "unconfirmed", at: Date.now(), detail: "The runtime has not confirmed it stopped" } })
  }
  if (guard === "paused team") await pauseTeam(setup.broker.store, { reason: "Keep the team paused" })
  const held = guard === "active owner" ? await setup.broker.runner.acquire(setup.task.id) : undefined
  if (held) assert.equal(held.acquired, true)
  const before = await setup.broker.store.task(setup.task.id)
  const tasks = (await setup.broker.store.tasks()).map((task) => task.id)
  try {
    await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "A guarded restart", prompt: "Do one small step.", paths: ["src/api/**"], continueFrom: setup.task.id }))
    assert.deepEqual(await setup.broker.store.task(setup.task.id), before, "refusal cannot cancel or change the original task")
    assert.deepEqual((await setup.broker.store.tasks()).map((task) => task.id), tasks, "refusal creates no successor")
    if (guard === "paused team") assert.ok(await readTeamPause(setup.broker.store))
  } finally {
    if (held?.ticket) await setup.broker.runner.release(held.ticket)
  }
})

test("exhausted coder restart: a deliberate stop before exhaustion stays stopped", async (t) => {
  const setup = await fixture(t)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal((await setup.broker.stop(setup.coordinator, task.id, "Main will do the work itself")).stopped, true)
  const before = await setup.broker.store.task(task.id)
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "An unexhausted restart", prompt: "Do the next step.", paths: ["src/api/**"], continueFrom: task.id }))
  assert.deepEqual(await setup.broker.store.task(task.id), before)
  assert.equal((await setup.broker.store.tasks()).length, 1)
})

test("exhausted coder restart race: a new owner between the check and cancellation retains the original task", { timeout: 60000 }, async (t) => {
  const setup = await exhaustedCoder(t)
  assert.ok((await remindUnsubmitted(setup.options, setup.task, "code-review"))?.id)
  const before = await setup.broker.store.task(setup.task.id)
  const transact = setup.broker.store.withStoreLock
  const held = { ticket: undefined }
  setup.broker.store.withStoreLock = async (action, options) => {
    const result = await transact(action, options)
    if (options?.operation === "task.restart-check" && !held.ticket) {
      const acquired = await setup.broker.runner.acquire(setup.task.id)
      assert.equal(acquired.acquired, true)
      held.ticket = acquired.ticket
    }
    return result
  }
  try {
    await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "A raced restart", prompt: "Do a smaller next step.", paths: ["src/api/**"], continueFrom: setup.task.id }), /changed while it was being released/)
    assert.ok(held.ticket, "a real runner owner was acquired after the restart check")
    assert.deepEqual(await setup.broker.store.task(setup.task.id), before)
    assert.equal((await setup.broker.store.tasks()).length, 1)
  } finally {
    setup.broker.store.withStoreLock = transact
    if (held.ticket) await setup.broker.runner.release(held.ticket)
  }
})

for (const boundary of ["before-plan", "before-publication"]) test(`exhaustion notice retries with the same Set after an owner releases: ${boundary}`, async (t) => {
  const setup = await exhaustedCoder(t)
  const before = await setup.broker.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(setup.task.id)
  const state = { locks: 0 }
  const acquire = async () => {
    const held = await setup.broker.runner.acquire(setup.task.id)
    assert.equal(held.acquired, true)
    state.ticket = held.ticket
  }
  const store = { ...setup.broker.store, async withStoreLock(action) {
    if (++state.locks === 2 && boundary === "before-publication") await acquire()
    return setup.broker.store.withStoreLock(action)
  } }
  if (boundary === "before-plan") await acquire()
  const reminded = new Set()
  try {
    assert.equal(await remindUnsubmitted({ ...setup.options, store }, setup.task, "code-review", reminded), undefined)
    assert.equal(reminded.size, 0, "an active owner before admitting input is temporary busy")
  } finally {
    if (state.ticket) await setup.broker.runner.release(state.ticket)
  }
  const sent = await remindUnsubmitted(setup.options, setup.task, "code-review", reminded)
  assert.ok(sent?.id)
  assert.equal(reminded.size, 1)
  assert.equal((await remindUnsubmitted(setup.options, setup.task, "other-reviewer"))?.id, sent.id)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 1)
  const after = await setup.broker.store.task(setup.task.id)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.deepEqual(after.counters, before.counters)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.deepEqual(await setup.broker.runner.originalAdmission(setup.task.id), original)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
})

for (const boundary of ["before-plan", "before-publication"]) test(`ordinary reminder retries after a temporarily active owner: ${boundary}`, async (t) => {
  const setup = await fixture(t)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const state = { locks: 0 }
  const acquire = async () => {
    const held = await setup.broker.runner.acquire(task.id)
    assert.equal(held.acquired, true)
    state.ticket = held.ticket
  }
  const store = { ...setup.broker.store, async withStoreLock(action) {
    if (++state.locks === 2 && boundary === "before-publication") await acquire()
    return setup.broker.store.withStoreLock(action)
  } }
  if (boundary === "before-plan") await acquire()
  const reminded = new Set()
  const options = { store, broker: setup.broker, directory: setup.workspace }
  try {
    assert.equal(await remindUnsubmitted(options, task, "code-review", reminded), undefined)
    assert.equal(reminded.size, 0)
  } finally {
    if (state.ticket) await setup.broker.runner.release(state.ticket)
  }
  assert.ok((await remindUnsubmitted(options, task, "code-review", reminded))?.id)
  await setup.broker.wait(task.id)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 2)
})

test("exhaustion advice uses fresh urgent mail while completed input stays non-replayable", async (t) => {
  const setup = await exhaustedCoder(t)
  const before = await setup.broker.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(setup.task.id)
  await remindUnsubmitted(setup.options, setup.task, "code-review")
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  const notice = inbox.messages.find(message => message.body.includes("after 3 reminders"))
  assert.match(notice.body, /workflow_task_status and workflow_inbox/)
  assert.match(notice.body, /send workflow_message.*urgent: true.*explicit fresh instructions/)
  assert.match(notice.body, /completed input cannot be replayed with workflow_task_resume/)
  assert.match(notice.body, /workflow_task_cancel retains the private work/)
  assert.equal((await setup.broker.resume(setup.coordinator, setup.task.id)).started, false)
  await setup.broker.wait(setup.task.id)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
  const sent = await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), {
    to: setup.task.id, urgent: true, intent: "request", body: "Commit and submit, or explain the exact blocker.",
  }, { wake: setup.broker.wake })
  await setup.broker.wait(setup.task.id)
  assert.equal(sent.wake.delivered, true)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 5)
  assert.equal((await setup.broker.runner.latestCompletion(setup.task.id)).payload.kind, "mail")
  assert.deepEqual(await setup.broker.runner.originalAdmission(setup.task.id), original)
  const after = await setup.broker.store.task(setup.task.id)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal((await setup.broker.store.records("root-reminders").read(`${setup.task.id}.json`)).turns.length, 3)
})

for (const change of ["cancelled", "new-input", "epoch", "completed-record"]) test(`exhaustion notice fences a source changed before publication: ${change}`, async (t) => {
  const setup = await exhaustedCoder(t)
  const before = await setup.broker.store.task(setup.task.id)
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  const state = { locks: 0, raced: false }
  const store = { ...setup.broker.store, async withStoreLock(action) {
    if (++state.locks === 2) {
      state.raced = true
      if (change === "cancelled") await setup.broker.store.transition(setup.task.id, { revision: before.revision, state: "cancelled", phase: "ended" })
      if (change === "epoch") await setup.broker.store.records("tasks").write(`${setup.task.id}.json`, { ...before, revision: before.revision + 1, writeEpoch: before.writeEpoch + 1 })
      if (change === "completed-record") await setup.broker.store.records(`admissions/${setup.task.id}`).write(`${admission.id}.json`, { ...admission, completionOutcome: undefined })
      if (change === "new-input") {
        await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), {
          to: setup.task.id, urgent: true, intent: "request", body: "Fresh instructions supersede the old completion.",
        }, { wake: setup.broker.wake })
        await setup.broker.wait(setup.task.id)
      }
    }
    return setup.broker.store.withStoreLock(action)
  } }
  const reminded = new Set()
  assert.equal(await remindUnsubmitted({ ...setup.options, store }, setup.task, "code-review", reminded), undefined)
  assert.equal(state.raced, true)
  assert.equal(reminded.size, 0)
  await notifyReminderExhausted(setup.broker.store, await setup.broker.store.task(setup.task.id))
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 0)
})

for (const fault of ["intent", "plan", "publication", "acknowledgment"]) test(`exhaustion notice recovers durable I/O without spending a new turn: ${fault}`, async (t) => {
  const setup = await exhaustedCoder(t)
  const before = await setup.broker.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(setup.task.id)
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  const notices = `root-reminder-notices/${setup.task.id}`
  const mailbox = `mail/coordinator-${setup.coordinator.sessionID}`
  const state = { failed: false }
  const store = { ...setup.broker.store, records(group) {
    const records = setup.broker.store.records(group)
    return { ...records, async write(name, value) {
      if (!state.failed && (fault === "intent" && group === notices && !value.messageID
        || fault === "plan" && group === mailbox && name === "pending-delivery.json"
        || fault === "acknowledgment" && group === notices && value.messageID)) {
        state.failed = true
        throw new Error(`Temporary ${fault} failure`)
      }
      return records.write(name, value)
    }, async publish(name, value) {
      if (!state.failed && fault === "publication" && group === mailbox) {
        state.failed = true
        throw new Error("Temporary publication failure")
      }
      return records.publish(name, value)
    } }
  } }
  const reminded = new Set()
  await assert.rejects(remindUnsubmitted({ ...setup.options, store }, setup.task, "code-review", reminded), /Temporary/)
  assert.equal(state.failed, true)
  assert.equal(reminded.size, 0)
  const frozen = await setup.broker.store.records(notices).read(`${admission.id}.json`)
  const sent = await remindUnsubmitted({ ...setup.options, store }, setup.task, "different-reviewer", reminded)
  assert.ok(sent?.id)
  assert.equal(reminded.size, 1)
  const saved = await setup.broker.store.records(notices).read(`${admission.id}.json`)
  if (frozen) {
    assert.equal(saved.body, frozen.body)
    assert.equal(saved.deliveryKey, frozen.deliveryKey)
  }
  assert.equal(saved.messageID, sent.id)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 1)
  const after = await setup.broker.store.task(setup.task.id)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.deepEqual(after.counters, before.counters)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.deepEqual(await setup.broker.runner.originalAdmission(setup.task.id), original)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
})

for (const initialStatus of ["idle", "busy"]) test(`reloaded root finishes committed exhaustion mail after cancellation and wakes once: ${initialStatus}`, async (t) => {
  const setup = await exhaustedCoder(t)
  const state = { failed: false, mainPrompts: 0, status: initialStatus }
  const store = { ...setup.broker.store, records(group) {
    const records = setup.broker.store.records(group)
    if (group !== `mail/coordinator-${setup.coordinator.sessionID}`) return records
    return { ...records, async publish(name, value) {
      if (!state.failed) { state.failed = true; throw new Error("Crash after committed mail plan") }
      return records.publish(name, value)
    } }
  } }
  await assert.rejects(remindUnsubmitted({ ...setup.options, store }, setup.task, "code-review"), /Crash after committed/)
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  const pending = await setup.broker.store.records(`root-reminder-notices/${setup.task.id}`).read(`${admission.id}.json`)
  assert.equal(pending.messageID, undefined)
  await setup.broker.cancel(setup.coordinator, setup.task.id)
  const before = await setup.broker.store.task(setup.task.id)
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: state.status } } })
  setup.client.session.promptAsync = async () => { state.mainPrompts++; return { data: true } }
  const { teamEventPlugin } = await import("./fixtures/session-events.js")
  const { buildConfig } = await import("../src/config.js")
  const filename = path.join(setup.workspace, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.broker.store, setup.coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  try {
    for (let index = 0; index < 2; index++) await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    const saved = await setup.broker.store.records(`root-reminder-notices/${setup.task.id}`).read(`${admission.id}.json`)
    assert.ok(saved.messageID)
    assert.equal(saved.body, pending.body)
    assert.equal(saved.deliveryKey, pending.deliveryKey)
    if (initialStatus === "busy") {
      assert.equal(state.mainPrompts, 0, "recovered terminal mail never interrupts a busy coordinator")
      state.status = "idle"
      for (let index = 0; index < 2; index++) await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    }
    assert.equal(state.mainPrompts, 1)
    const names = await setup.broker.store.records("root-wakes").list()
    assert.equal(names.length, 1)
    const wakes = await setup.broker.store.records("root-wakes").read(names[0])
    assert.equal(wakes.messages[saved.messageID].tries, 1)
    assert.equal(wakes.messages[saved.messageID].status, "sent")
    const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
    assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 1)
    assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
    assert.deepEqual(await setup.broker.store.task(setup.task.id), before)
  } finally {
    await hooks.dispose()
  }
})

test("foreign active owners suppress exhaustion while dead completed-turn bookkeeping permits it", async (t) => {
  const setup = await exhaustedCoder(t)
  const { HOST } = await import("../src/lock.js")
  const records = setup.broker.store.records("runners")
  const record = await records.read(`${setup.task.id}.json`)
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  await records.write(`${setup.task.id}.json`, { ...record, status: "active", host: `${HOST}-foreign`, machine: "0123456789abcdef0123456789abcdef", activeAdmissionID: null })
  const reminded = new Set()
  assert.equal(await remindUnsubmitted(setup.options, setup.task, "code-review", reminded), undefined)
  assert.equal(reminded.size, 0)
  // This owned child has actually exited; no unrelated process is signalled.
  const ended = await execute(process.execPath, ["-e", "process.stdout.write(String(process.pid))"])
  await records.write(`${setup.task.id}.json`, { ...record, status: "active", host: HOST, pid: Number(ended.stdout), activeAdmissionID: admission.id })
  assert.ok((await remindUnsubmitted(setup.options, setup.task, "code-review", reminded))?.id)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
  assert.equal((await setup.broker.resume(setup.coordinator, setup.task.id)).started, false)
  await setup.broker.wait(setup.task.id)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
})

// A versioned corrected notice must never overwrite experimental old keyed mail.
for (const stage of ["receipt", "pending-plan"]) test(`corrected exhaustion format preserves existing legacy mail: ${stage}`, async (t) => {
  const setup = await exhaustedCoder(t)
  const { createHash } = await import("node:crypto")
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  const key = createHash("sha256").update(`root-unsubmitted-exhausted:${setup.task.id}:${admission.id}`).digest("hex")
  const legacyBody = "Experimental old recovery advice."
  const state = { failed: false }
  const store = { ...setup.broker.store, records(group) {
    const records = setup.broker.store.records(group)
    if (stage !== "pending-plan" || group !== `mail/coordinator-${setup.coordinator.sessionID}`) return records
    return { ...records, async publish(name, value) {
      if (!state.failed) { state.failed = true; throw new Error("Legacy pending plan") }
      return records.publish(name, value)
    } }
  } }
  const delivery = sendMail(store, await setup.broker.store.actor(setup.coordinator), {
    to: "coordinator", intent: "finding", urgent: true, body: legacyBody,
  }, { noticeTask: setup.task.id, deliveryKey: key })
  const legacy = stage === "receipt" ? await delivery : await assert.rejects(delivery, /Legacy pending plan/)
  const receipts = setup.broker.store.records(`mail/coordinator-${setup.coordinator.sessionID}/deliveries`)
  const before = await receipts.read(`${key}.json`)
  const pending = await setup.broker.store.records(`mail/coordinator-${setup.coordinator.sessionID}`).read("pending-delivery.json")
  const corrected = await remindUnsubmitted(setup.options, setup.task, "code-review")
  assert.ok(corrected?.id)
  const preserved = await receipts.read(`${key}.json`)
  assert.notEqual(corrected.id, preserved.record.id)
  assert.equal(preserved.record.body, legacyBody)
  if (stage === "receipt") {
    assert.notEqual(corrected.id, legacy.id)
    assert.deepEqual(preserved, before)
  }
  if (stage === "pending-plan") assert.deepEqual(preserved.record, pending.record)
  assert.equal((await remindUnsubmitted(setup.options, setup.task, "other-reviewer"))?.id, corrected.id)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 1)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
})

test("concurrent roots freeze one exhaustion body and acknowledge the same delivery", async (t) => {
  const setup = await exhaustedCoder(t)
  const [first, second] = await Promise.all([
    remindUnsubmitted(setup.options, setup.task, "code-review"),
    remindUnsubmitted(setup.options, setup.task, "different-reviewer"),
  ])
  assert.ok(first?.id)
  assert.equal(first.id, second.id)
  const notices = setup.broker.store.records(`root-reminder-notices/${setup.task.id}`)
  const names = await notices.list()
  assert.equal(names.length, 1)
  assert.equal((await notices.read(names[0])).messageID, first.id)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 1)
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 4)
})

test("committed historical exhaustion mail recovers after fresh input and a new active claim", async (t) => {
  const setup = await exhaustedCoder(t)
  const before = await setup.broker.store.task(setup.task.id)
  const original = await setup.broker.runner.originalAdmission(setup.task.id)
  const admission = await setup.broker.runner.latestCompletion(setup.task.id)
  const state = { failed: false }
  const store = { ...setup.broker.store, records(group) {
    const records = setup.broker.store.records(group)
    if (group !== `mail/coordinator-${setup.coordinator.sessionID}`) return records
    return { ...records, async publish(name, value) {
      if (!state.failed) { state.failed = true; throw new Error("Committed historical plan") }
      return records.publish(name, value)
    } }
  } }
  await assert.rejects(remindUnsubmitted({ ...setup.options, store }, setup.task, "code-review"), /Committed historical plan/)
  const notices = setup.broker.store.records(`root-reminder-notices/${setup.task.id}`)
  const frozen = await notices.read(`${admission.id}.json`)
  await sendMail(setup.broker.store, await setup.broker.store.actor(setup.coordinator), {
    to: setup.task.id, intent: "request", urgent: true, body: "Fresh explicit coordinator instructions.",
  }, { wake: setup.broker.wake })
  await setup.broker.wait(setup.task.id)
  assert.notEqual((await setup.broker.runner.latestCompletion(setup.task.id)).id, admission.id)
  const held = await setup.broker.runner.acquire(setup.task.id)
  assert.equal(held.acquired, true)
  try {
    const sent = await notifyReminderExhausted(setup.broker.store, setup.task, admission.id)
    assert.ok(sent?.id)
    assert.equal((await notifyReminderExhausted(setup.broker.store, setup.task, admission.id)).id, sent.id)
    const saved = await notices.read(`${admission.id}.json`)
    assert.equal(saved.body, frozen.body)
    assert.equal(saved.deliveryKey, frozen.deliveryKey)
    assert.equal(saved.messageID, sent.id)
  } finally {
    await setup.broker.runner.release(held.ticket)
  }
  assert.equal(setup.calls.filter(call => call.method === "prompt").length, 5, "only explicit fresh mail generated a fifth turn")
  assert.deepEqual(await setup.broker.runner.originalAdmission(setup.task.id), original)
  const after = await setup.broker.store.task(setup.task.id)
  assert.deepEqual(after.snapshot, before.snapshot)
  assert.equal(after.deadlineAt, before.deadlineAt)
  assert.equal((await setup.broker.store.records("root-reminders").read(`${setup.task.id}.json`)).turns.length, 3)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.equal(inbox.messages.filter(message => message.body.includes("after 3 reminders")).length, 1)
})

// The live failures of a beta.97 coder on a gateway whose model the inference team took offline: an
// answer that broke off, and a failure of the engine that had the request.
const OUTAGES = {
  broken: { name: "UnknownError", data: { message: "NurelCode: the answer from the nurel gateway broke off while the model was answering; that reply is lost, and a tool call it had not finished was not run." } },
  upstream: { name: "APIError", data: { message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran.", statusCode: 400, isRetryable: false } },
}

for (const [kind, error] of Object.entries(OUTAGES)) test(`a coder's turn ended by a model outage (${kind}) waits for the model and goes on by itself, with no message from anyone`, async (t) => {
  const observing = { published: false, released: false, setup: undefined, release: undefined }
  const released = new Promise((resolve) => { observing.release = resolve })
  const setup = await fixture(t, { async readRegistry() {
    if (observing.setup && !observing.released && (await observing.setup.broker.store.records("outages").list()).length) {
      observing.published = true
      await released
    }
    return observing.setup?.registry ?? teamRegistry()
  } })
  observing.setup = setup
  const prompts = []
  const seen = {}
  setup.controls.promptHook = async (number) => {
    prompts.push({ number, at: Date.now() })
    if (number !== 2) return
    // While it waited, its card said so, and its quiet was no stall.
    seen.record = await setup.broker.store.records("outages").read(`${task.id}.json`)
  }
  setup.controls.reply = (number) => number === 1 ? { id: "msg_native_failed", error, finish: undefined } : {}
  const views = []
  const task = await setup.start()
  try {
    // Hold a real metadata read after the outage is published. The snapshot and live inactivity
    // clock now refer to the same wait, rather than an unjoined timer sampling after it ended.
    await waitFor(() => observing.published)
    const view = await readTeamView(setup.broker.store, { sessionID: setup.coordinator.sessionID })
    const row = view?.tasks.find((item) => item.id === task.id)
    // Even a turn that had already been quiet for a minute receives the wait's activity credit.
    if (row?.outage) views.push({ row, inactive: inactiveFor(task.id, performance.now() + 60001) })
  } finally {
    observing.released = true
    observing.release()
    await setup.broker.wait(task.id)
  }
  const sent = setup.calls.filter((call) => call.method === "prompt")
  assert.equal(sent.length, 2, "one automatic continue")
  assert.equal(sent[1].args.body.messageID, "msg_native_user", "the continue is the admitted input prompted again, as a stalled turn resumes")
  assert.deepEqual(sent[1].args.body.parts, sent[0].args.body.parts)
  assert.ok(prompts[1].at - prompts[0].at >= OUTAGE.firstMs - 50, `it waited ${prompts[1].at - prompts[0].at} ms for the model`)
  assert.ok(views.length > 0, "the team view showed the wait")
  assert.match(views[0].row.outage.text, /^waiting for \S+ \((?:failing|unreachable) since \d\d:\d\d\)$/)
  assert.ok(views.every((view) => view.inactive === 0), "a coder waiting for its model is not stalled")
  const card = teamPanel({ main: { id: "nurel" }, specialists: [{ id: "glm-coder", role: "coder", kind: "agent", enabled: true }] }, [views[0].row])
    .flatMap((group) => group.items).find((item) => item.id === "glm-coder")
  assert.deepEqual([card.status, card.label], ["waiting", views[0].row.outage.text], "its card says waiting for the model, not stopped")
  assert.equal(seen.record, undefined, "the record goes once the wait ends")
  const after = await setup.broker.store.task(task.id)
  assert.notEqual(after.phase, "interrupted")
  assert.equal(after.lastError ?? null, null)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.ok(!inbox.messages.some((message) => /Automatic team notice|stopped/.test(message.body)), "main is not told the task stopped")
  assert.equal((await setup.broker.runner.inspect(task.id)).record.nextSequence, 2, "no new input was admitted")
})

test("an outage whose record cannot be written releases its waiting activity", async (t) => {
  const setup = await fixture(t)
  const obstruction = path.join(setup.broker.store.directory, "outages")
  setup.controls.promptHook = async () => {
    await rm(obstruction, { recursive: true, force: true })
    await writeFile(obstruction, "owned file obstructing an outage record directory")
  }
  setup.controls.reply = () => ({ id: "msg_native_failed", error: OUTAGES.broken, finish: undefined })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 1)
  assert.ok(inactiveFor(task.id, performance.now() + 60001) > 60000, "the failed record leaves no waiting token")
  assert.equal((await setup.broker.store.task(task.id)).phase, "interrupted")
})

test("a coder's turn whose gateway stalls and then cannot be reached waits for it and goes on by itself once it serves, and the task is never stopped or handed to main", { timeout: 60000 }, async (t) => {
  const KEY = "NUREL_OUTAGE_RESUME_KEY"
  const gateway = await nurelGateway()
  const relay = await switchableGateway(gateway.url)
  t.after(async () => { await releaseLeases(); await relay.close(); await gateway.close() })
  const env = { ...process.env, [KEY]: gateway.key }
  const setup = await fixture(t, { env })
  // The coder's model is served behind that gateway, as flashnext is behind the nurel gateway.
  const provider = { ...setup.registry.providers.lan, kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY }
  setup.registry.providers.lan = provider
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-outage-resume-"))
  removeLast(t, directory)
  const file = path.join(directory, "workflow.json")
  // The provider's own bound between chunks (600 ms) is the stalled answer's bound here.
  await writeFile(file, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY, timeoutMs: 600,
    models: { coder: { id: "@coder", context: 262144, tools: true } } } } }))
  const send = connectFetch(fetch, { registry: file, provider: "gw", label: "glm-coder", role: "coder", env })
  t.after(() => send.release())
  const data = (delta) => `data: ${JSON.stringify({ id: "stall", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen36" })
    response.write(data({ role: "assistant", content: "" }) + data({ reasoning_content: "The account API needs its routes." }))
    const keepalive = setInterval(() => response.write(": keepalive\n\n"), 100)
    response.once("close", () => clearInterval(keepalive))
  })
  // One request as the runtime sends it, and how the runtime stores its failure on the reply.
  const runtime = async () => {
    const response = await send(`${relay.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-agent": "nurel-writer" },
      body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Build the account API" }] }) }).catch((error) => ({ thrown: error }))
    if (response.thrown) return { name: "UnknownError", data: { message: `${response.thrown.cause?.code ?? response.thrown.code}: ${response.thrown.message}` } }
    if (!response.ok) return { name: "APIError", data: { message: (await response.json()).error.message, statusCode: response.status, isRetryable: false } }
    return response.text().then(() => undefined, (error) => ({ name: "UnknownError", data: { message: error.message } }))
  }
  const timeline = { stalled: 0, back: 0, prompts: [], errors: [] }
  setup.controls.promptHook = async (number) => {
    timeline.prompts.push(Date.now())
    const error = await runtime()
    timeline.errors[number] = error
    if (number !== 1) return
    // The answer stalled; the gateway's host goes down, and is back 7 s later.
    timeline.stalled = Date.now()
    await relay.down()
    setTimeout(() => void relay.up().then(() => { timeline.back = Date.now() }), 7000).unref()
  }
  setup.controls.reply = (number) => timeline.errors[number] ? { id: `msg_native_failed_${number}`, error: timeline.errors[number], finish: undefined } : {}
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.match(timeline.errors[1]?.data.message ?? "", /broke off \(output_stall\)/, "the first answer stalled")
  assert.equal(timeline.prompts.length, 2, `one automatic continue, and no try went to the gateway while it was gone: ${timeline.errors.map((error) => error?.data.message).join(" | ")}`)
  assert.equal(timeline.errors[2], undefined, "the continue was answered")
  assert.ok(timeline.back > 0 && timeline.prompts[1] >= timeline.back, "the continue went once the gateway was back")
  assert.ok(timeline.prompts[1] - timeline.back < OUTAGE.firstMs + 2000, `and within seconds of its return: ${timeline.prompts[1] - timeline.back} ms`)
  const sent = setup.calls.filter((call) => call.method === "prompt")
  assert.equal(sent[1].args.body.messageID, "msg_native_user", "the same session's admitted input, prompted again")
  assert.equal(gateway.chats().length, 2, "the gateway saw the stalled request and its continue, nothing else")
  const after = await setup.broker.store.task(task.id)
  assert.notEqual(after.phase, "interrupted")
  assert.notEqual(after.phase, "stopped")
  assert.equal(after.lastError ?? null, null)
  assert.equal((await setup.broker.runner.inspect(task.id)).record.nextSequence, 2, "no new input was admitted")
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.ok(!inbox.messages.some((message) => /Automatic team notice|stopped|resume/.test(message.body)), "main is not told the task stopped, nor asked to resume it")
  const notes = (await readTeamLog(setup.broker.store.directory)).filter((entry) => entry.type === "note" && entry.task === task.id && /failed glm-coder's turn/.test(entry.detail))
  assert.deepEqual(notes.map((entry) => entry.detail), ["/weights/glm.gguf failed glm-coder's turn (output_stall); NurelCode continues it once /weights/glm.gguf serves again"], "one note, not urgent")
})

test("a coder waiting out a gateway outage is not stopped by the pause the outage brings on, and goes on by itself within seconds of the gateway's return", { timeout: 60000 }, async (t) => {
  const KEY = "NUREL_OUTAGE_AUTOPAUSE_KEY"
  const gateway = await nurelGateway()
  const relay = await switchableGateway(gateway.url)
  t.after(async () => { await releaseLeases(); await relay.close(); await gateway.close() })
  const env = { ...process.env, [KEY]: gateway.key }
  const setup = await fixture(t, { env })
  setup.registry.providers.lan = { ...setup.registry.providers.lan, kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY }
  setup.registry.team = { ...setup.registry.team, outageMinutes: 2 }
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-outage-autopause-"))
  removeLast(t, directory)
  const file = path.join(directory, "workflow.json")
  await writeFile(file, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${relay.url}/v1`, apiKeyEnv: KEY, timeoutMs: 600,
    models: { coder: { id: "@coder", context: 262144, tools: true } } } } }))
  const send = connectFetch(fetch, { registry: file, provider: "gw", label: "glm-coder", role: "coder", env })
  t.after(() => send.release())
  const data = (delta) => `data: ${JSON.stringify({ id: "stall", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen36" })
    response.write(data({ role: "assistant", content: "" }) + data({ reasoning_content: "The account API needs its routes." }))
    const keepalive = setInterval(() => response.write(": keepalive\n\n"), 100)
    response.once("close", () => clearInterval(keepalive))
  })
  const runtime = async () => {
    const response = await send(`${relay.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-agent": "nurel-writer" },
      body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Build the account API" }] }) }).catch((error) => ({ thrown: error }))
    if (response.thrown) return { name: "UnknownError", data: { message: `${response.thrown.cause?.code ?? response.thrown.code}: ${response.thrown.message}` } }
    if (!response.ok) return { name: "APIError", data: { message: (await response.json()).error.message, statusCode: response.status, isRetryable: false } }
    return response.text().then(() => undefined, (error) => ({ name: "UnknownError", data: { message: error.message } }))
  }
  // The root's pause controller, its outage minutes on an injected clock and its watch for a server
  // answering again at its own pace.
  const clock = { now: Date.now() }
  const aborted = []
  const pauses = createPauseController({ store: setup.broker.store, broker: setup.broker, directory: setup.workspace, now: () => clock.now,
    client: { session: { abort: async (request) => { aborted.push(request); return { data: true } } }, tui: { showToast: async () => {} } } })
  t.after(() => pauses.stop())
  const timeline = { back: 0, paused: undefined, prompts: [], errors: [] }
  setup.controls.promptHook = async (number) => {
    timeline.prompts.push(Date.now())
    timeline.errors[number] = await runtime()
    if (number !== 1) return
    // The answer stalled and the gateway is gone; the team's two minutes pass and it pauses itself.
    await relay.down()
    setTimeout(() => void (async () => {
      await pauses.watchOutage(setup.registry)
      clock.now += 125000
      await pauses.watchOutage(setup.registry)
      await pauses.step()
      timeline.paused = await readTeamPause(setup.broker.store)
      await delay(3000)
      await relay.up()
      timeline.back = Date.now()
    })(), 1000).unref()
  }
  setup.controls.reply = (number) => timeline.errors[number] ? { id: `msg_native_failed_${number}`, error: timeline.errors[number], finish: undefined } : {}
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(timeline.paused?.by, "auto", "the team paused itself while the coder waited")
  assert.equal(timeline.paused.state, "paused")
  assert.deepEqual([timeline.paused.tasks[task.id]?.status, timeline.paused.tasks[task.id]?.outage], ["held", true], "the waiting coder was held, not wound down")
  assert.equal(aborted.length, 0, "its turn was never stopped")
  assert.equal(timeline.prompts.length, 2, `one automatic continue: ${timeline.errors.map((error) => error?.data.message).join(" | ")}`)
  assert.equal(timeline.errors[2], undefined, "the continue was answered")
  assert.ok(timeline.back > 0 && timeline.prompts[1] >= timeline.back, "it went once the gateway was back")
  assert.ok(timeline.prompts[1] - timeline.back < OUTAGE.firstMs + 1500, `within about 5 s of its return: ${timeline.prompts[1] - timeline.back} ms`)
  const after = await setup.broker.store.task(task.id)
  assert.notEqual(after.phase, "interrupted")
  assert.equal(after.lastError ?? null, null)
  assert.equal((await setup.broker.runner.inspect(task.id)).record.nextSequence, 2, "the same input, in the same session")
  // The pause lifted by itself once the gateway answered.
  const lifted = Date.now()
  while (await readTeamPause(setup.broker.store) && Date.now() - lifted < 5000) await delay(20)
  assert.equal(await readTeamPause(setup.broker.store), undefined)
  const inbox = await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))
  assert.ok(!inbox.messages.some((message) => /Automatic team notice|stopped/.test(message.body)), "main is not told the task stopped")
})

test("the user's team pause still stops a coder waiting out a model outage, for the team's resume to continue", async (t) => {
  const setup = await fixture(t)
  setup.controls.reply = (number) => number === 1 ? { id: "msg_native_failed", error: OUTAGES.upstream, finish: undefined } : {}
  setup.controls.promptHook = async (number) => {
    if (number === 1) setTimeout(() => void pauseTeam(setup.broker.store, { reason: "GPU maintenance" }), 500).unref()
  }
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 1)
  const after = await setup.broker.store.task(task.id)
  assert.equal(after.phase, "interrupted")
  assert.match(after.lastError, /The team paused while glm-coder was waiting for .+; the team's resume continues its turn\./)
})

test("a coder's turn that ends on a failure no outage names still stops the task for main, as before", async (t) => {
  const setup = await fixture(t)
  setup.controls.reply = (number) => number === 1 ? { id: "msg_native_failed", error: { name: "UnknownError", data: { message: "The model's chat template rejected the request" } }, finish: undefined } : {}
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 1, "nothing continued it")
  const after = await setup.broker.store.task(task.id)
  assert.equal(after.phase, "interrupted")
  assert.match(after.lastError, /did not reach a confirmed native final response.*chat template rejected/)
})

test("main hears exactly once, through the team watch, of the coders a long model outage keeps waiting", async (t) => {
  const setup = await fixture(t)
  const reference = setup.registry.specialists["glm-coder"].model
  const model = outageModel(reference, setup.registry.providers[reference.split("/")[0]])
  // Another coder has waited on the same model for six minutes already.
  t.after(() => outageCleared("ses_other_coder"))
  outageFailed("ses_other_coder", model, { kind: "engine", code: "upstream_error" }, { agent: "other-coder", taskID: "task-other", title: "Other work", coordinator: setup.coordinator.sessionID }, {}, Date.now() - 6 * 60000)
  // Two tries in a row fail before the model serves again.
  setup.controls.reply = (number) => number <= 2 ? { id: `msg_native_failed_${number}`, error: OUTAGES.upstream, finish: undefined } : {}
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 3)
  const box = await setup.broker.store.records("watch-notes").read(`${createHash("sha256").update(setup.coordinator.sessionID).digest("hex")}.json`)
  const notes = box.pending.filter((note) => note.kind === "outage")
  assert.equal(notes.length, 1, "one note, however many tries fail")
  assert.match(notes[0].text, /^\[Team watch\] \S+ \(.+\) has failed every try since \d\d:\d\d \(6 min\): other-coder task task-other \(Other work, 1 failed try\); glm-coder task \S+ \(Implement accounts, 1 failed try\) wait for it, and NurelCode continues each as soon as it serves again\./)
  assert.match(notes[0].text, /workflow_task_stop saves its work, then workflow_task_cancel it and workflow_task_start that coder with continue_from: its id; or ask the user to pause the team \(\/team pause\); or keep waiting/)
  const taken = await takeWatchNotes(setup.broker.store, setup.coordinator.sessionID)
  assert.equal(taken, notes[0].text, "main reads it with its next team wake or tool result")
})

// Submission discipline (src/team-submission.js). The live loss: a coder ended three turns without
// submitting, holding its whole evidence set back, and two tasks hit the continuation ceiling
// mid-work, each costing main a cancel-and-reissue cycle.

test("a coder turn that ends without a submission banks its uncommitted work once as a WIP checkpoint: within its paths, never a dependency folder, an ignored file or a credential, and never a milestone", async (t) => {
  const setup = await fixture(t)
  setup.controls.promptHook = async () => {
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    const write = async (file, text) => {
      await mkdir(path.dirname(path.join(task.worktree, file)), { recursive: true })
      await writeFile(path.join(task.worktree, file), text)
    }
    await write(".gitignore", "*.log\n")
    await write("src/api/ledger.js", "export const ledger = []\n")
    await write("src/api/debug.log", "ignored output\n")
    await write("src/api/node_modules/left-pad/index.js", "module.exports = 1\n")
    await write("src/api/.env", "SERVICE_TOKEN=1\n")
    await write("src/api/settings.js", 'export const api_key = "not-a-real-value-123"\n')
    await write("src/other.js", "outside its paths\n")
  }
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const git = async (args, cwd = setup.workspace) => (await runGit(cwd, args)).toString().trim()
  const tip = await git(["rev-parse", task.branch])
  const admission = (await setup.broker.runner.latestCompletion(task.id)).id
  assert.equal(await git(["log", "-1", "--format=%s", task.branch]), `WIP checkpoint: glm-coder's uncommitted work at the end of a turn without a submission (task ${task.id}, ${admission})`)
  assert.equal(await git(["rev-parse", `${tip}^`]), task.baseCommit)
  assert.equal(await git(["show", "--format=", "--name-only", tip]), "src/api/ledger.js", "only the work within its paths that holds no credential")
  assert.equal(await git(["status", "--porcelain", "--untracked-files=all"], task.worktree),
    ["?? .gitignore", "?? src/api/.env", "?? src/api/node_modules/left-pad/index.js", "?? src/api/settings.js", "?? src/other.js"].join("\n"), "the rest stays in its worktree, named; the ignored log is never touched")
  const record = await setup.broker.store.records("banks").read(`${task.id}.json`)
  assert.deepEqual([record.status, record.admissionID, record.saved], ["done", admission, { commit: tip, files: 1, held: ["src/api/.env", "src/api/node_modules/left-pad/index.js", "src/api/settings.js"], outside: [".gitignore", "src/other.js"], error: null }])
  assert.deepEqual(await readMilestones(setup.broker.store, task.id), [], "a bank is preservation, not a milestone")
  const findings = (await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))).messages.filter((message) => /ended its turn without submitting/.test(message.body))
  assert.equal(findings.length, 1)
  assert.match(findings[0].body, new RegExp(`NurelCode banked its uncommitted work as WIP checkpoint ${tip.slice(0, 12)} on its branch\\.`))
  // A crash after the commit, before its receipt: the commit is recognised by its message, never made twice.
  await setup.broker.store.records("banks").write(`${task.id}.json`, { ...record, status: "intent", saved: undefined })
  await setup.broker.status(setup.coordinator, task.id)
  assert.equal(await git(["rev-parse", task.branch]), tip)
  assert.deepEqual((await setup.broker.store.records("banks").read(`${task.id}.json`)).saved, { commit: tip, files: 1, error: null, recovered: true })
})

test("a clean turn end banks nothing, and a bank never counts as the coder's progress at its next checkpoint", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  const task = await setup.start()
  await setup.broker.wait(task.id)
  assert.equal(await setup.broker.store.records("banks").read(`${task.id}.json`), undefined, "nothing to bank, no intent")
  // A checkpoint baseline at the dirty worktree a bank then commits moves with the bank.
  const { shiftBaseline, worktreeState } = await import("../src/team-budget.js")
  const current = await setup.broker.store.task(task.id)
  await writeFile(path.join(current.worktree, "src/api/account.js"), "export const account = 3\n")
  const before = await worktreeState(current)
  const budgets = setup.broker.store.records("budgets")
  await budgets.write(`${task.id}.json`, { ...await budgets.read(`${task.id}.json`), baseline: { head: before.head, files: before.files, seen: [], at: Date.now() } })
  await runGit(current.worktree, ["commit", "-qam", "WIP checkpoint: fixture bank"])
  const after = await worktreeState(current)
  await shiftBaseline(setup.broker.store, current, before, after)
  const baseline = (await readBudget(setup.broker.store, current)).baseline
  assert.deepEqual([baseline.head, baseline.files], [after.head, after.files])
})

for (const crash of ["after its commit, before its receipt", "after its receipt, before the baseline moved"])
  test(`a bank a crash cut short ${crash} still never counts as the coder's progress once it is replayed`, { timeout: 60000 }, async (t) => {
    const setup = await fixture(t)
    // The coder's turn leaves uncommitted work, with its checkpoint baseline at that worktree.
    let preBank
    setup.controls.promptHook = async () => {
      const [task] = await setup.broker.store.tasks({ activeOnly: true })
      await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 7\n")
      preBank = await worktreeState(task)
      const budgets = setup.broker.store.records("budgets")
      await budgets.write(`${task.id}.json`, { ...await budgets.read(`${task.id}.json`), baseline: { head: preBank.head, files: preBank.files, seen: [], at: Date.now() } })
    }
    const created = await setup.start()
    await setup.broker.wait(created.id)
    const task = await setup.broker.store.task(created.id)
    const banks = setup.broker.store.records("banks")
    const receipt = await banks.read(`${task.id}.json`)
    assert.equal(receipt.status, "done")
    const tip = (await runGit(task.worktree, ["rev-parse", "HEAD"])).toString().trim()
    assert.equal(receipt.saved.commit, tip)
    const ceiling = budgetCeiling(setup.registry)
    // The checkpoint after the bank, with no coder action since: the same decision whatever the crash.
    const decide = async () => {
      const saved = await readBudget(setup.broker.store, task)
      return checkpointDecision({ budget: effectiveBudget(task, saved, ceiling), baseline: saved.baseline, evidence: { ...await worktreeState(task), calls: [] }, counters: task.counters, base: task.snapshot.bounds, ceiling })
    }
    const uncrashed = await decide()
    assert.deepEqual([uncrashed.action, uncrashed.reason], ["stop", "no-progress"])
    // What the process left when it died: the baseline still at the worktree the bank committed, and
    // the bank's record at its intent or at its receipt.
    const budgets = setup.broker.store.records("budgets")
    await budgets.write(`${task.id}.json`, { ...await budgets.read(`${task.id}.json`), baseline: { head: preBank.head, files: preBank.files, seen: [], at: Date.now() } })
    if (crash.startsWith("after its commit")) await banks.write(`${task.id}.json`, { ...receipt, status: "intent", saved: undefined })
    await setup.broker.status(setup.coordinator, task.id)
    assert.equal((await runGit(task.worktree, ["rev-parse", "HEAD"])).toString().trim(), tip, "never banked twice")
    assert.equal((await banks.read(`${task.id}.json`)).saved.commit, tip)
    const replayed = await decide()
    assert.deepEqual([replayed.action, replayed.reason], ["stop", "no-progress"], "the banked work is NurelCode's, not the coder's progress")
    // Replayed again, nothing moves.
    const baseline = (await readBudget(setup.broker.store, task)).baseline
    await setup.broker.status(setup.coordinator, task.id)
    assert.deepEqual((await readBudget(setup.broker.store, task)).baseline, baseline)
  })

test("after two turns without a submission the submit script goes in once, main hears once, banks in between change nothing, and the reminder cap and exhaustion notice stay", async (t) => {
  const { broker, start, workspace, coordinator, controls } = await fixture(t)
  // Every turn leaves an uncommitted change that NurelCode banks.
  controls.promptHook = async (n) => {
    const [task] = await broker.store.tasks({ activeOnly: true })
    await writeFile(path.join(task.worktree, "src/api/account.js"), `export const account = ${n}\n`)
  }
  const task = await start()
  await broker.wait(task.id)
  const reminded = new Set()
  const options = { store: broker.store, broker, directory: workspace }
  const bodies = async () => (await broker.store.records("root-reminders").read(`${task.id}.json`)).turns.map((turn) => turn.body)
  const mainMail = async () => (await readInbox(broker.store, await broker.store.actor(coordinator))).messages
  const switched = []
  for (let turn = 1; turn <= 3; turn++) {
    assert.ok((await remindUnsubmitted(options, task, "code-review", reminded))?.id, `reminder ${turn}`)
    switched.push(...(await mainMail()).filter((message) => /switched to submit mode/.test(message.body)))
    await broker.wait(task.id)
  }
  const [first, script, third] = await bodies()
  assert.equal((await broker.store.records("banks").read(`${task.id}.json`)).saved.files, 1, "each turn was banked")
  assert.match(first, /^Automatic team reminder: your last turn ended without submitting your work\. Submit what works now/)
  assert.match(script, /^Automatic team submit script: two turns ended without a submission, so finish now with these steps and nothing else\. 1\. Commit what is uncommitted with workflow_task_commit, alone in its step\. 2\. Run workflow_task_test once on that commit.* 4\. Call workflow_review_request with reviewer "code-review" alone in its step\. A final message is not a submission\.$/)
  assert.equal(third, first, "the script goes in once; the third reminder is the generic one")
  assert.equal(switched.length, 1, "main hears once that the coder switched")
  assert.match(switched[0].body, new RegExp(`^glm-coder switched to submit mode after two turns without submitting \\(task ${task.id}, Implement accounts\\): NurelCode sent it the submit script once`))
  assert.deepEqual([switched[0].urgent, switched[0].intent], [false, "update"], "nothing is asked of main")
  // The backstop: after the last reminder main is told, urgently, as before.
  assert.ok((await remindUnsubmitted(options, task, "code-review", reminded))?.id)
  const last = (await mainMail()).at(-1)
  assert.deepEqual([last.urgent, last.intent], [true, "finding"])
  assert.match(last.body, /ended another turn without submitting after 3 reminders.*No more automatic coder reminders/)
})

test("a team the user pauses gets no submission reminder planned", async (t) => {
  const { broker, start, workspace } = await fixture(t)
  const task = await start()
  await broker.wait(task.id)
  await pauseTeam(broker.store, { reason: "GPU maintenance" })
  assert.equal(await remindUnsubmitted({ store: broker.store, broker, directory: workspace }, task, "code-review", new Set()), undefined)
  assert.equal(await broker.store.records("root-reminders").read(`${task.id}.json`), undefined, "nothing was planned or counted")
})

// A coder at its continuation ceiling mid-work, whose brief lists three items. turn(task) runs
// inside the coder's turn, after its budget limit is set.
async function ceilingTask(t, turn, prepareGoal, settings) {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  setup.controls.reply = (n) => ({ id: `msg_native_answer_${n}` })
  setup.controls.promptHook = async (n) => {
    const [task] = await setup.broker.store.tasks({ activeOnly: true })
    const inspected = await setup.broker.runner.inspect(task.id)
    const budgets = setup.broker.store.records("budgets")
    await budgets.write(`${task.id}.json`, { ...await budgets.read(`${task.id}.json`),
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_native_answer_${n}`, kind: "steps", count: 1 } })
    await turn(task)
  }
  const goal = await prepareGoal?.(setup)
  const request = await setup.bindRequest(undefined, settings)
  const task = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Build accounts", paths: ["src/api/**"], request, goal,
    prompt: "Build the account API.\n- Accounts open\n- Accounts close\n- Balances add up" })
  await setup.broker.wait(task.id)
  const git = async (args, cwd = setup.workspace) => (await runGit(cwd, args)).toString().trim()
  return { ...setup, task, git, tip: await git(["rev-parse", task.branch]) }
}
const RECEIPT = `int-${"a".repeat(32)}`
const mergeTask = async (store, id) => {
  let task = await store.task(id)
  for (const change of [{ state: "reviewing", reviewID: `review-${"c".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }, { state: "integrating" }, { state: "merged" }])
    task = await store.transition(id, { revision: task.revision, ...change })
  // What the integration queue does once it merged, before its cleanup.
  return recordFollowUp(store, { taskID: id, intentID: RECEIPT, target: "main" })
}

test("at its ceiling, a coder whose own commit mapped items on the exact checkpoint is submitted for ordinary review on its behalf, the rest gaps; once merged, its gaps start one child from the current main, never a second", { timeout: 60000 }, async (t) => {
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const open = () => true\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  })
  const { task, tip } = setup
  const submitted = await setup.broker.store.task(task.id)
  assert.equal(submitted.state, "waiting-review", "an ordinary submission: its reviewer and gate still decide")
  assert.equal(submitted.candidate.writerCommit, tip, "the coder's own commit, no NurelCode save on top")
  const reason = "not done before the continuation ceiling"
  assert.deepEqual(submitted.candidate.scope, { by: "nurelcode", shipped: ["I1"], gaps: [{ id: "I2", reason, kind: "todo" }, { id: "I3", reason, kind: "todo" }] })
  const [notice, ...more] = await budgetNotices(setup)
  assert.deepEqual(more, [], "main hears once")
  assert.match(notice.body, new RegExp(`^Automatic team notice: glm-coder task ${task.id} \\(Build accounts\\) reached its step budget for a turn mid-work, and NurelCode did not continue it: the user's ceiling allows 0 automatic continuations .* It had no uncommitted work to save\\. Its coder's own commits mapped I1 \\("Items:" lines\\) on that exact checkpoint, so NurelCode submitted it for ordinary review on the coder's behalf, marked as NurelCode's \\(candidate ${submitted.candidate.commit.slice(0, 12)}\\): shipped I1, and its other 2 items declared as gaps\\. Its reviewer and the exact-candidate gate still decide\\..*Nothing needs cancelling or reissuing\\.$`))
  await setup.broker.status(setup.coordinator, task.id)
  assert.equal((await budgetNotices(setup)).length, 1, "a status call neither submits nor tells main again")
  // Merged: one follow-up, recorded once, keyed by parent, merge receipt and manifest.
  const followUp = await mergeTask(setup.broker.store, task.id)
  assert.deepEqual(await recordFollowUp(setup.broker.store, { taskID: task.id, intentID: RECEIPT, target: "main" }), followUp)
  assert.deepEqual(followUp.gaps.map((gap) => [gap.id, gap.text]), [["I2", "Accounts close"], ["I3", "Balances add up"]])
  const main = await setup.git(["rev-parse", "HEAD"])
  const child = await setup.broker.materialise(task.id, { agent: "glm-coder" })
  await setup.broker.wait(child.id)
  const started = await setup.broker.store.task(child.id)
  const parent = await setup.broker.store.task(task.id)
  assert.equal(started.baseCommit, main, "from the current main")
  assert.equal(await setup.broker.store.records("salvage").read(`${child.id}.json`), undefined, "the merged patch is never replayed")
  assert.deepEqual(started.snapshot.items, [{ id: "I1", text: "Accounts close", from: "I2" }, { id: "I2", text: "Balances add up", from: "I3" }], "its items are the open gaps")
  assert.deepEqual(started.snapshot.permission.taskPaths, ["src/api/**"], "never wider than its parent's paths")
  assert.deepEqual(started.snapshot.lineage, { parent: task.id, root: task.id, depth: 1, key: followUp.key,
    consumed: { modelRequests: parent.counters.modelRequests, toolCalls: parent.counters.toolCalls, reviewRounds: parent.counters.reviewRounds } }, "a fresh budget, its line's consumption kept")
  assert.match(await followUpAssignment(setup.broker.store, child.id), new RegExp(`^This task follows up task ${task.id} \\(Build accounts\\), follow-up generation 1\\. Its work merged into main at [a-f0-9]{12} \\(merge receipt ${RECEIPT}\\), so your base already holds it; it shipped I1\\..*Its original requirements, for context:\\nBuild the account API\\.`, "s"))
  assert.deepEqual([(await readFollowUp(setup.broker.store, task.id)).status, (await readFollowUp(setup.broker.store, task.id)).child], ["started", child.id])
  // A crash after the child's creation, before its record said so: the sweep adopts it.
  await setup.broker.store.records("follow-ups").write(`${task.id}.json`, { ...await readFollowUp(setup.broker.store, task.id), status: "pending", child: null, children: [] })
  assert.equal((await setup.broker.materialise(task.id, { agent: "glm-coder" })).id, child.id)
  assert.equal((await setup.broker.store.tasks()).filter((item) => item.snapshot.lineage?.key === followUp.key).length, 1, "exactly one child")
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Again", prompt: "Again", continueFrom: task.id }), new RegExp(`follow-up already runs as task ${child.id}`))
  await setup.broker.cancel(setup.coordinator, child.id)
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Wider", prompt: "Wider", paths: ["src/**"], continueFrom: task.id }), /A follow-up keeps its parent's paths \(src\/api\/\*\*\)/)
  // Crash before linking, then the user cancels the admitted child.
  await setup.broker.store.records("follow-ups").write(`${task.id}.json`, followUp)
  assert.equal((await setup.broker.materialise(task.id, { agent: "glm-coder" })).id, child.id)
  assert.equal((await setup.broker.store.tasks()).filter((item) => item.snapshot.lineage?.key === followUp.key).length, 1)
  // Past the generations NurelCode starts by itself, a follow-up waits for main, its gaps open.
  await setup.broker.store.records("follow-ups").write(`${task.id}.json`, { ...await readFollowUp(setup.broker.store, task.id), status: "pending", child: null, depth: HANDOFFS + 1 })
  assert.equal(await setup.broker.materialise(task.id, { agent: "glm-coder" }), undefined)
  const held = await readFollowUp(setup.broker.store, task.id)
  assert.equal(held.status, "held")
  assert.match(held.note, new RegExp(`follow-up generation ${HANDOFFS + 1} is past the ${HANDOFFS} NurelCode starts by itself; main decides with workflow_task_start continue_from`))
  // A paused team starts no child: the follow-up stays pending, with why.
  await setup.broker.store.records("follow-ups").write(`${task.id}.json`, { ...held, status: "pending", depth: 1, note: null })
  await pauseTeam(setup.broker.store, { reason: "GPU maintenance" })
  await assert.rejects(setup.broker.materialise(task.id, { agent: "glm-coder" }), /The team is pausing/)
  const waiting = await readFollowUp(setup.broker.store, task.id)
  assert.deepEqual([waiting.status, /^not started yet: /.test(waiting.note)], ["pending", true])
})

test("a follow-up selected just before a goal replacement cannot take the new goal's criterion", { timeout: 60000 }, async (t) => {
  const { setUserGoal, applyCriterionChange } = await import("../src/goal.js")
  const { goalFocus, goalLink } = await import("../src/goal-focus.js")
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  }, async (project) => {
    await setUserGoal(project.workspace, "Manage accounts")
    await applyCriterionChange(project.workspace, { action: "add", payload: { text: "Accounts work" }, reason: "Plan", by: "nurel" })
    return goalLink(await goalFocus(project.broker.store), { serves: "C1" })
  })
  await runGit(setup.workspace, ["merge", "--ff-only", setup.task.branch])
  await mergeTask(setup.broker.store, setup.task.id)
  await setUserGoal(setup.workspace, "Build an unrelated game")
  const start = () => setup.broker.materialise(setup.task.id, { agent: "glm-coder" })
  assert.equal(await start(), undefined)
  await applyCriterionChange(setup.workspace, { action: "add", payload: { text: "Player can jump" }, reason: "Plan", by: "nurel" })
  assert.equal(await start(), undefined)
  assert.equal((await setup.broker.store.tasks()).length, 1)
  assert.equal((await readFollowUp(setup.broker.store, setup.task.id)).status, "pending")
})

test("two sweeps starting one merged follow-up at once on different coders admit exactly one child; the other is refused naming it, and the parent's record names that child once", { timeout: 60000 }, async (t) => {
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const account = 2\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  })
  await runGit(setup.workspace, ["merge", "--ff-only", setup.task.branch])
  const followUp = await mergeTask(setup.broker.store, setup.task.id)
  setup.controls.promptHook = undefined
  // A second coder on its own server, so the coder busy check cannot tell the two starts apart.
  setup.registry.providers.fake = { kind: "openai-compatible", baseURL: "http://fixture.invalid/v1", models: { model: { id: "fixture", context: 32768, contextMode: "manual", tools: true } } }
  Object.assign(setup.registry, await withNewAgent(setup.registry, { name: "other-coder", model: "fake/model", role: "coder", description: "Fixture coder" }))
  const results = await Promise.allSettled(["glm-coder", "other-coder"].map((agent) => setup.broker.materialise(setup.task.id, { agent })))
  const admitted = results.filter((result) => result.status === "fulfilled").map((result) => result.value)
  assert.equal(admitted.length, 1, JSON.stringify(results.map((result) => result.reason?.message ?? result.value?.id)))
  const [child] = admitted
  await setup.broker.wait(child.id)
  const refused = results.find((result) => result.status === "rejected").reason
  assert.match(refused.message, new RegExp(`^Task ${setup.task.id}'s follow-up already runs as task ${child.id}`), "the refusal names the task that carries the follow-up")
  assert.deepEqual((await setup.broker.store.tasks()).filter((task) => task.snapshot.lineage?.key === followUp.key).map((task) => task.id), [child.id], "exactly one child")
  const record = await readFollowUp(setup.broker.store, setup.task.id)
  assert.deepEqual([record.status, record.child, record.children, record.note], ["started", child.id, [child.id], null])
})

test("at its ceiling, a coder with no item mapping on the exact checkpoint gets nothing submitted: its work is banked, it stops as before, and the proposed handoff carries every item into a continue_from task", { timeout: 60000 }, async (t) => {
  const setup = await ceilingTask(t, async (task) => {
    // A mapped commit, then more work NurelCode banks on top: the mapping no longer covers the checkpoint.
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const open = () => true\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
    await writeFile(path.join(task.worktree, "src/api/ledger.js"), "export const ledger = []\n")
  })
  const { task, tip } = setup
  const stopped = await setup.broker.store.task(task.id)
  assert.deepEqual([stopped.state, stopped.candidate], ["running", null], "nothing was submitted")
  assert.match(await setup.git(["log", "-1", "--format=%s", task.branch]), /^WIP: glm-coder's uncommitted work, saved by NurelCode/, "its work is banked")
  const handoff = await readFollowUp(setup.broker.store, task.id)
  assert.deepEqual([handoff.kind, handoff.status, handoff.gaps.map((gap) => gap.id), handoff.report], ["stopped", "proposed", ["I1", "I2", "I3"], "Coding task finished"])
  const [notice, ...more] = await budgetNotices(setup)
  assert.deepEqual(more, [])
  assert.match(notice.body, /reached its step budget for a turn and NurelCode did not continue it: .* Raising that ceiling is the user's decision.*Or cancel it with workflow_task_cancel\. NurelCode submitted nothing \(no commit of its coder maps items with an "Items:" line on the exact banked checkpoint\): its work stays banked, and NurelCode proposes a handoff with every item open\. If the coder should not go on with this task, cancel it with workflow_task_cancel, then start workflow_task_start continue_from: "task-\w+", which brings in its banked work and the open items\.$/)
  await setup.broker.cancel(setup.coordinator, task.id)
  const next = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", continueFrom: task.id })
  await setup.broker.wait(next.id)
  assert.equal((await setup.broker.store.records("salvage").read(`${next.id}.json`)).commit, tip, "an unmerged source brings in its banked work")
  assert.deepEqual((await setup.broker.store.task(next.id)).snapshot.items.map((item) => item.from), ["I1", "I2", "I3"])
  assert.match(await followUpAssignment(setup.broker.store, next.id), new RegExp(`^This task follows up task ${task.id} \\(Build accounts\\), follow-up generation 1\\. It stopped at its continuation ceiling; its banked work came into your worktree\\..*Its coder's last report: Coding task finished`, "s"))
})

test("L65 Item 1: checkpoint stop surfaces durably across views, ignores ordinary mail and ineffective budget changes, and resumes once explicitly after raising budget or via urgent mail", { timeout: 60000 }, async (t) => {
  // 1. Stop at continuation ceiling with uncommitted work banked (no mapped candidate submitted).
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const open = () => true\n")
  })
  const { task } = setup
  const store = setup.broker.store
  const promptsBefore = setup.calls.filter((call) => call.method === "prompt").length

  // Status, limits, readTeamView, formatTeamTask, teamPanel, and teamCapacity all surface the checkpoint stop.
  const status = await setup.broker.status(setup.coordinator, task.id)
  assert.equal(status.state, "running")
  assert.equal(status.execution.runner, "idle")
  assert.ok(status.execution.checkpointStop, "broker.status must expose execution.checkpointStop")
  assert.equal(status.execution.checkpointStop.reason, "max-continuations")
  assert.equal(status.execution.checkpointStop.writeEpoch, task.writeEpoch)
  assert.ok(status.execution.checkpointStop.savedCommit, "checkpointStop carries banked commit")
  const budget0 = await readBudget(store, status)
  const limits0 = taskLimits(status, budget0, budgetCeiling(setup.registry), undefined, status.execution.checkpointStop)
  assert.match(limits0.stopped ?? "", /checkpoint stop \(max-continuations\)/)

  const view = await readTeamView(store, { sessionID: setup.coordinator.sessionID })
  const row = view.tasks.find((item) => item.id === task.id)
  assert.ok(row?.checkpointStop, "readTeamView row exposes checkpointStop")
  assert.equal(taskStateLabel(row), "stopped")
  assert.match(formatTeamTask(row), /Stopped: checkpoint \(max-continuations\)/)
  const card = teamPanel({ main: { id: "nurel" }, specialists: [{ id: "glm-coder", role: "coder", kind: "agent", enabled: true }] }, view.tasks)
    .flatMap((group) => group.items).find((item) => item.id === "glm-coder")
  assert.deepEqual([card.status, card.label], ["stopped", "stopped"])
  assert.match(card.details.join(" "), /Stopped at checkpoint \(max-continuations\)/)
  const twoCoders = { ...setup.registry, specialists: { ...setup.registry.specialists, "glm-coder-2": { ...setup.registry.specialists["glm-coder"] } } }
  const capLine = teamCapacity(twoCoders, [row])
  assert.match(capLine, /glm-coder stopped on/)

  // 2. Ordinary mail stays in inbox, does NOT resume the coder, and leaves checkpointStop active.
  const coordActor = await store.actor(setup.coordinator)
  await sendMail(store, coordActor, { to: task.id, intent: "note", urgent: false, body: "FYI ordinary note" })
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, promptsBefore, "ordinary mail must not resume a checkpoint-stopped coder")
  assert.ok((await setup.broker.status(setup.coordinator, task.id)).execution.checkpointStop, "ordinary mail must not clear checkpointStop")

  // 3. Effort-only or ineffective budget change (while maxContinuations is still 0) must NOT resume,
  //    and explicit resume MUST refuse while the required budget stays exhausted (preserving used counters).
  const effortOnly = budgetChange(status, budget0, { steps: 10 }, budgetCeiling(setup.registry))
  assert.ok(effortOnly.record, effortOnly.refused)
  await store.records("budgets").write(`${task.id}.json`, effortOnly.record)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, promptsBefore, "budget change must not auto-resume")
  const autoRefused = await setup.broker.resume(setup.coordinator, task.id, { automatic: true })
  assert.equal(autoRefused.started, false)
  const exhaustedRefused = await setup.broker.resume(setup.coordinator, task.id)
  assert.equal(exhaustedRefused.started, false, "resume must refuse while max-continuations ceiling is still reached")
  assert.match(exhaustedRefused.reason, /maxContinuations|continuations/i)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, promptsBefore)

  // 4. Raise the user's maxContinuations ceiling AND task continuations while preserving used counters,
  //    then race two explicit resume calls -> exactly ONE fresh input is admitted and clears checkpointStop!
  setup.registry.team = { ...setup.registry.team, maxContinuations: 2 }
  const raised = budgetChange(await store.task(task.id), await readBudget(store, await store.task(task.id)), { continuations: 2 }, budgetCeiling(setup.registry))
  assert.ok(raised.record, raised.refused)
  assert.equal(raised.record.used, budget0.used, "raising budget must preserve used counters")
  await store.records("budgets").write(`${task.id}.json`, raised.record)
  setup.controls.promptHook = undefined
  const [res1, res2] = await Promise.all([
    setup.broker.resume(setup.coordinator, task.id),
    setup.broker.resume(setup.coordinator, task.id),
  ])
  assert.equal(Number(res1.started === true) + Number(res2.started === true), 1, "concurrent resumes must admit at most one fresh turn")
  await setup.broker.wait(task.id)
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, promptsBefore + 1, "explicit resume sent one fresh turn")
  const afterResume = await setup.broker.status(setup.coordinator, task.id)
  assert.equal(afterResume.execution.checkpointStop, undefined, "newer admitted input clears checkpointStop")
  const viewAfter = await readTeamView(store, { sessionID: setup.coordinator.sessionID })
  assert.equal(viewAfter.tasks.find((item) => item.id === task.id)?.checkpointStop, null)
  await setup.broker.cancel(setup.coordinator, task.id)

  // 5. Urgent request mail ALSO admits a fresh turn and clears checkpointStop; candidate submission clears it too.
  const setup2 = await ceilingTask(t, async (current) => {
    await writeFile(path.join(current.worktree, "src/api/account.js"), "export const open2 = () => true\n")
  })
  assert.ok((await setup2.broker.status(setup2.coordinator, setup2.task.id)).execution.checkpointStop)
  const beforeUrgent = setup2.calls.filter((call) => call.method === "prompt").length
  setup2.controls.promptHook = undefined
  const coord2 = await setup2.broker.store.actor(setup2.coordinator)
  await sendMail(setup2.broker.store, coord2, { to: setup2.task.id, intent: "request", urgent: true, body: "Finish and submit now" })
  const woken = await setup2.broker.wake(setup2.task.id, { source: "mail" })
  assert.equal(woken.delivered, true)
  await setup2.broker.wait(setup2.task.id)
  assert.equal(setup2.calls.filter((call) => call.method === "prompt").length, beforeUrgent + 1)
  assert.equal((await setup2.broker.status(setup2.coordinator, setup2.task.id)).execution.checkpointStop, undefined, "urgent request mail clears checkpointStop")
  await setup2.broker.cancel(setup2.coordinator, setup2.task.id)
})

test("a follow-up child that merges closes its parent's follow-up; one that ships every gap leaves nothing open", { timeout: 60000 }, async (t) => {
  // The parent maps I1 on its checkpoint; its child only writes, so its stop banks and proposes a handoff.
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), `export const open = () => ${task.snapshot.lineage ? "1" : "0"}\n`)
    if (!task.snapshot.lineage) await runGit(task.worktree, ["commit", "-qam", "feat: accounts\n\nItems: I1"])
  })
  await mergeTask(setup.broker.store, setup.task.id)
  const child = await setup.broker.materialise(setup.task.id, { agent: "glm-coder" })
  await setup.broker.wait(child.id)
  assert.deepEqual((await openFollowUps(setup.broker.store)).map((record) => [record.parent, record.kind]).sort(), [[child.id, "stopped"], [setup.task.id, "merged"]].sort(),
    "the parent's gaps stay open while its child works; the child stopped at its ceiling with a proposed handoff")
  // The child's own candidate ships everything: a whole submission, merged.
  let current = await setup.broker.store.task(child.id)
  const { prepareTaskCandidate } = await import("../src/team-worktree.js")
  const candidate = await prepareTaskCandidate(setup.workspace, current)
  current = await setup.broker.store.transition(child.id, { revision: current.revision, state: "waiting-review", candidate })
  await mergeTask(setup.broker.store, child.id)
  const stale = await readFollowUp(setup.broker.store, setup.task.id)
  await closeFollowUp(setup.broker.store, child.id)
  await setup.broker.settleFollowUp(stale, { status: "held", note: "late observation" })
  const closed = await readFollowUp(setup.broker.store, setup.task.id)
  assert.deepEqual([closed.status, closed.child, closed.note], ["closed", child.id, `task ${child.id} merged with every gap shipped`])
  assert.deepEqual(await openFollowUps(setup.broker.store), [], "nothing left open")
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Again", prompt: "Again", continueFrom: setup.task.id }), /follow-up is closed/)
})

test("the root starts a merged parent's pending follow-up on a free coder once, for an attached coordinator, and holds one whose child ended without merging for main", { timeout: 90000 }, async (t) => {
  const setup = await ceilingTask(t, async (task) => {
    if (task.snapshot.lineage) return
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const open = () => true\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  })
  const followUp = await mergeTask(setup.broker.store, setup.task.id)
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-follow-up-registry-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.broker.store, setup.coordinator.sessionID)
  const root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => root.dispose?.())
  const idle = () => root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await idle()
  const children = async () => (await setup.broker.store.tasks()).filter((task) => task.snapshot.lineage?.key === followUp.key)
  await waitFor(async () => (await children()).length === 1)
  const [child] = await children()
  await setup.broker.wait(child.id)
  await idle()
  assert.equal((await children()).length, 1, "a later pass starts no second child")
  assert.deepEqual([(await readFollowUp(setup.broker.store, setup.task.id)).status, (await readFollowUp(setup.broker.store, setup.task.id)).child], ["started", child.id])
  // The child ends without merging: the root does not churn a new one; main decides.
  await setup.broker.cancel(setup.coordinator, child.id)
  await idle()
  await waitFor(async () => (await readFollowUp(setup.broker.store, setup.task.id)).status === "held")
  assert.match((await readFollowUp(setup.broker.store, setup.task.id)).note, new RegExp(`its follow-up task ${child.id} ended cancelled without merging; main decides`))
  assert.equal((await children()).length, 1)
})

// The reply the runtime stores when NurelCode refuses a summary that would drop the turns an earlier
// failed summary hides (src/generation-runtime.js answers it 400 with type nurel_summary_input).
const summaryRefusal = (number) => ({ id: `msg_summary_refused_${number}`, agent: "compaction", summary: true, mode: "compaction", finish: undefined,
  error: { name: "APIError", data: { message: "NurelCode: an earlier summary request in this session failed; history was preserved.", statusCode: 400, isRetryable: false,
    responseBody: JSON.stringify({ error: { message: "NurelCode: an earlier summary request in this session failed; history was preserved.", type: "nurel_summary_input" } }) } } })
const coordinatorMail = async (store) => {
  const box = store.records("mail/coordinator-ses_main")
  return (await Promise.all((await box.list({ namesOnly: true })).map((name) => box.read(name)))).filter((message) => typeof message?.body === "string")
}

test("a coder whose summary NurelCode refused is history blocked, and main's resume continues its work in a fresh session, never the blocked one", async (t) => {
  const setup = await fixture(t)
  // The coder leaves uncommitted work before its summary is refused.
  setup.controls.promptHook = async (number) => {
    if (number === 1) await writeFile(path.join(setup.calls.findLast((call) => call.method === "prompt").args.query.directory, "src/api/account.js"), "export const account = 42\n")
  }
  setup.controls.reply = (number) => number === 1 ? summaryRefusal(number) : {}
  const routing = { roster: rosterDigest(teamRoster(setup.registry)), assignment: "require", pinned: "glm-coder", specialties: [], minimum_context: 4096, reason: "required" }
  const task = await setup.start({ request: await setup.bindRequest(), routing })
  await setup.broker.wait(task.id)
  const blocked = await setup.broker.store.task(task.id)
  assert.equal(blocked.phase, "interrupted")
  assert.deepEqual(blocked.disposition, { kind: "history-blocked", recovered: 0 })
  assert.match(blocked.lastError, /^History blocked: an earlier summary in glm-coder's session failed, and NurelCode will not summarize past it.*NurelCode continues it in a fresh session by itself, once\. Next: workflow_task_resume continues the task in a fresh session/)
  assert.ok((await readTeamLog(setup.broker.store.directory)).some((entry) => entry.type === "note" && entry.task === task.id && /^History blocked: an earlier summary failed in its session/.test(entry.detail)))
  const resumed = await setup.broker.resume(setup.coordinator, task.id)
  assert.equal(resumed.started, true, resumed.reason)
  assert.equal(resumed.freshSession, true)
  assert.notEqual(resumed.taskID, task.id)
  await setup.broker.wait(resumed.taskID)
  const next = await setup.broker.store.task(resumed.taskID)
  assert.notEqual(next.sessionID, blocked.sessionID)
  assert.deepEqual(next.snapshot.routing, routing, "a fresh session must retain required assignment and context")
  assert.deepEqual(setup.calls.filter((call) => call.method === "prompt").map((call) => call.args.path.id), [blocked.sessionID, next.sessionID], "the blocked session got no second prompt")
  const ended = await setup.broker.store.task(task.id)
  assert.equal(ended.state, "cancelled")
  assert.deepEqual(cancelledBy({ state: ended.state, error: ended.lastError }), { label: "history blocked → fresh session" })
  assert.deepEqual([next.agent, next.title, next.prompt, next.snapshot.permission.taskPaths], [task.agent, task.title, task.prompt, ["src/api/**"]])
  // The handoff is continue_from's: the work its cancellation saved comes into the fresh worktree, uncommitted.
  const salvage = await setup.broker.store.records("salvage").read(`${next.id}.json`)
  assert.deepEqual([salvage.status, salvage.from, salvage.files], ["applied", task.id, ["src/api/account.js"]])
  assert.equal(await readFile(path.join(next.worktree, "src/api/account.js"), "utf8"), "export const account = 42\n")
  const records = setup.broker.store.records("history-recovery")
  assert.deepEqual([(await records.read(`${task.id}.json`)).to, (await records.read(`${task.id}.json`)).status], [next.id, "started"])
  assert.deepEqual((await setup.broker.status(setup.coordinator, next.id)).historyRecovery, { from: task.id, to: null, recovered: 0 }, "main's resume starts the count again")
  assert.ok((await readTeamLog(setup.broker.store.directory)).some((entry) => entry.type === "note" && entry.detail === `History blocked → resumed in a fresh session: task ${next.id} continues ${task.id} with glm-coder, the same brief and paths, and its committed work`))
  const again = await setup.broker.resume(setup.coordinator, task.id)
  assert.deepEqual([again.started, again.continuedAs], [false, next.id], "a second resume names the fresh session instead of starting another")
})

test("NurelCode continues a history-blocked coder in a fresh session once; blocked again, it waits for main, which hears once and may still resume it", async (t) => {
  const setup = await fixture(t)
  setup.controls.reply = (number) => number <= 2 ? summaryRefusal(number) : {}
  const task = await setup.start({ request: await setup.bindRequest() })
  await setup.broker.wait(task.id)
  const first = await setup.broker.resume(setup.coordinator, task.id, { automatic: true })
  assert.equal(first.started, true, first.reason)
  await setup.broker.wait(first.taskID)
  const blocked = await setup.broker.store.task(first.taskID)
  assert.deepEqual(blocked.disposition, { kind: "history-blocked", recovered: 1 })
  assert.match(blocked.lastError, new RegExp(`It already continues task ${task.id} in the fresh session NurelCode started when that one was history blocked, so NurelCode stops here instead of spending resumes\\.`))
  const refused = await setup.broker.resume(setup.coordinator, first.taskID, { automatic: true })
  assert.deepEqual([refused.started, refused.reason], [false, blocked.lastError])
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 2, "no resume was spent on either blocked session")
  assert.equal((await setup.broker.store.task(first.taskID)).state, "running", "the refused automatic resume left the task for main")
  const view = await readTeamView(setup.broker.store, { sessionID: setup.coordinator.sessionID })
  const card = teamPanel({ main: { id: "nurel" }, specialists: [{ id: "glm-coder", role: "coder", kind: "agent", enabled: true }] }, view.tasks)
    .flatMap((group) => group.items).find((item) => item.id === "glm-coder")
  assert.deepEqual([card.status, card.label], ["error", "stopped"])
  assert.match(card.details[1], /^History blocked: an earlier summary in glm-coder's session failed/, "its card says plainly why it stopped")
  const mail = await coordinatorMail(setup.broker.store)
  assert.equal(mail.filter((message) => message.body.includes(`NurelCode continued it once in a fresh session as task ${first.taskID}`)).length, 1, "main hears the new task id once")
  const notices = mail.filter((message) => message.body.includes(`task ${first.taskID}`) && message.body.includes("stopped: History blocked"))
  assert.equal(notices.length, 1, "one actionable notice for the second block")
  assert.match(notices[0].body, /workflow_task_resume continues it in a fresh session \(never the blocked one\)/)
  assert.match(notices[0].body, new RegExp(`workflow_task_start continue_from: "${first.taskID}"`))
  assert.ok((await readTeamLog(setup.broker.store.directory)).some((entry) => entry.type === "note" && entry.task === first.taskID && /^History blocked again/.test(entry.detail)))
  // Main's own resume still continues it, in another fresh session.
  const explicit = await setup.broker.resume(setup.coordinator, first.taskID)
  assert.equal(explicit.started, true, explicit.reason)
  await setup.broker.wait(explicit.taskID)
  assert.deepEqual(await setup.broker.store.records("history-recovery").read(`${explicit.taskID}.json`).then((record) => [record.from, record.recovered]), [first.taskID, 0])
})

test("an interrupted coder whose turn failed for another reason keeps resuming in its own session", async (t) => {
  const setup = await fixture(t)
  setup.controls.reply = (number) => number === 1 ? { id: "msg_gateway_refused", finish: undefined, error: { name: "APIError", data: { message: "The provider refused the request", statusCode: 400, isRetryable: false,
    responseBody: JSON.stringify({ error: { message: "The provider refused the request", type: "invalid_request_error" } }) } } } : {}
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const interrupted = await setup.broker.store.task(task.id)
  assert.equal(interrupted.phase, "interrupted")
  assert.equal(interrupted.disposition, undefined)
  assert.match(interrupted.lastError, /did not reach a confirmed native final response.*provider refused the request/)
  const resumed = await setup.broker.resume(setup.coordinator, task.id)
  assert.equal(resumed.started, true, resumed.reason)
  await setup.broker.wait(task.id)
  assert.deepEqual(setup.calls.filter((call) => call.method === "prompt").map((call) => call.args.path.id), [interrupted.sessionID, interrupted.sessionID])
  assert.equal((await setup.broker.store.task(task.id)).state, "running")
})

// A merged parent's follow-up child whose summary NurelCode refused: history blocked, with its own
// uncommitted work and model requests of its own. Later turns answer.
async function blockedFollowUp(t) {
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const open = () => true\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  })
  const followUp = await mergeTask(setup.broker.store, setup.task.id)
  setup.controls.reply = (n) => n === 2 ? summaryRefusal(n) : { id: `msg_native_answer_${n}` }
  setup.controls.promptHook = async (n) => {
    if (n !== 2) return
    const [child] = await setup.broker.store.tasks({ activeOnly: true })
    await writeFile(path.join(child.worktree, "src/api/ledger.js"), "export const ledger = []\n")
  }
  const created = await setup.broker.materialise(setup.task.id, { agent: "glm-coder" })
  await setup.broker.wait(created.id)
  const child = await setup.broker.store.task(created.id)
  assert.deepEqual(child.disposition, { kind: "history-blocked", recovered: 0 })
  await setup.broker.store.transition(child.id, { revision: child.revision, state: child.state, counters: { ...child.counters, modelRequests: child.counters.modelRequests + 7, toolCalls: child.counters.toolCalls + 3 } })
  return { ...setup, followUp, child: await setup.broker.store.task(child.id) }
}

test("a history-blocked follow-up child's successor keeps its lineage and frozen items, takes its place in the parent's follow-up, and the sweep never holds it", { timeout: 60000 }, async (t) => {
  const setup = await blockedFollowUp(t)
  const { child, followUp, task } = setup
  // What the sweep read while the child was the record's: once the successor runs, that read holds nothing.
  const stale = await readFollowUp(setup.broker.store, task.id)
  assert.deepEqual([stale.status, stale.child, stale.children], ["started", child.id, [child.id]])
  const resumed = await setup.broker.resume(setup.coordinator, child.id)
  assert.equal(resumed.started, true, resumed.reason)
  await setup.broker.wait(resumed.taskID)
  const successor = await setup.broker.store.task(resumed.taskID)
  const ended = await setup.broker.store.task(child.id)
  assert.equal(ended.state, "cancelled")
  assert.deepEqual(successor.snapshot.lineage, { parent: task.id, root: task.id, depth: 1, key: followUp.key,
    consumed: Object.fromEntries(Object.entries(child.snapshot.lineage.consumed).map(([key, value]) => [key, value + ended.counters[key]])) },
  "the same place in the line, the blocked session's consumption added")
  assert.ok(successor.snapshot.lineage.consumed.modelRequests >= child.snapshot.lineage.consumed.modelRequests + 7)
  assert.deepEqual(successor.snapshot.items, [{ id: "I1", text: "Accounts close", from: "I2" }, { id: "I2", text: "Balances add up", from: "I3" }], "the blocked child's frozen items, never re-derived from its brief")
  assert.deepEqual(successor.snapshot.permission.taskPaths, ["src/api/**"])
  const salvage = await setup.broker.store.records("salvage").read(`${successor.id}.json`)
  assert.deepEqual([salvage.status, salvage.from, salvage.files], ["applied", child.id, ["src/api/ledger.js"]], "the blocked child's work, though its parent merged")
  const linked = await readFollowUp(setup.broker.store, task.id)
  assert.deepEqual([linked.status, linked.child, linked.children], ["started", successor.id, [child.id, successor.id]])
  await setup.broker.settleFollowUp(stale, { status: "held", note: "its follow-up task ended cancelled without merging" })
  assert.deepEqual(await readFollowUp(setup.broker.store, task.id), linked, "the sweep's stale read of the cancelled child holds nothing")
  assert.match(await followUpAssignment(setup.broker.store, successor.id), new RegExp(`^This task follows up task ${task.id} \\(Build accounts\\), follow-up generation 1\\.`))
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Again", prompt: "Again", continueFrom: task.id }), new RegExp(`follow-up already runs as task ${successor.id}`))
  // The successor ends without merging: that one is main's to decide, as for any child.
  await setup.broker.cancel(setup.coordinator, successor.id)
  await setup.broker.settleFollowUp(linked, { status: "held", note: "ended" })
  assert.equal((await readFollowUp(setup.broker.store, task.id)).status, "held")
})

for (const crash of ["before its successor started", "after the store created its successor, before anything else was recorded"])
  test(`a history-blocked follow-up child whose recovery a crash cut short ${crash} gets one successor, linked into its parent's follow-up once, with the child's work`, { timeout: 60000 }, async (t) => {
    const setup = await blockedFollowUp(t)
    const { child, followUp, task } = setup
    // What continueFresh had done when the process died: the intent recorded, then the cancellation.
    const records = setup.broker.store.records("history-recovery")
    await records.write(`${child.id}.json`, { version: 1, taskID: child.id, from: null, recovered: 0, to: null, automatic: true, token: randomUUID(), status: "intent", at: Date.now() })
    await setup.broker.cancel(setup.coordinator, child.id, { history: true, onlyIf: (current) => current.phase === "interrupted" })
    const before = await readFollowUp(setup.broker.store, task.id)
    await setup.broker.settleFollowUp(before, { status: "held", note: "its follow-up task ended cancelled without merging" })
    assert.deepEqual(await readFollowUp(setup.broker.store, task.id), before, "a child its recovery cancelled is never held")
    await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Again", prompt: "Again", continueFrom: task.id }), new RegExp(`follow-up continues in a fresh session: its task ${child.id} was history blocked`))
    // Only the recovery continues the child: main's continue_from names the way on instead of starting a second.
    await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: child.title, prompt: child.prompt, continueFrom: child.id }),
      new RegExp(`Task ${child.id} was history blocked and continues in a fresh session: .*workflow_task_resume ${child.id} starts it now`))
    // The recovery's own start, held before its successor's first turn; the process then dies having
    // recorded nothing past the successor's creation: no salvage record, no link, the recovery at its start.
    let release
    const unlinked = crash.startsWith("after") ? await (async () => {
      const held = new Promise((reached) => {
        setup.controls.bootstrapPause = (task) => task.snapshot.recovery ? new Promise((resolve) => { release = resolve; reached() }) : undefined
      })
      const [first] = await setup.broker.completeRecoveries()
      assert.equal(first.started, true, first.reason)
      await held
      await records.write(`${child.id}.json`, { ...await records.read(`${child.id}.json`), status: "starting", to: null })
      await records.remove(`${first.taskID}.json`)
      await setup.broker.store.records("salvage").remove(`${first.taskID}.json`)
      await setup.broker.store.records("follow-ups").write(`${task.id}.json`, before)
      return setup.broker.store.task(first.taskID)
    })() : undefined
    if (unlinked) assert.deepEqual(unlinked.snapshot.recovery, { from: child.id, token: (await records.read(`${child.id}.json`)).token, ...(child.snapshot.request ? { chargeID: child.id } : {}) }, "bound to the recovery as the store created it")
    const [completed, ...others] = await setup.broker.completeRecoveries()
    assert.deepEqual(others, [])
    assert.equal(completed.started, true, completed.reason)
    if (unlinked) assert.deepEqual([completed.taskID, completed.linked], [unlinked.id, true], "the successor the crash left is linked by its binding, not doubled")
    release?.()
    await setup.broker.wait(completed.taskID)
    const salvage = await setup.broker.store.records("salvage").read(`${completed.taskID}.json`)
    assert.deepEqual([salvage?.status, salvage?.from, salvage?.files], ["applied", child.id, ["src/api/ledger.js"]], "the child's work comes in, its salvage record lost or not")
    assert.deepEqual(await setup.broker.completeRecoveries(), [], "completed once")
    const successor = await setup.broker.store.task(completed.taskID)
    assert.deepEqual([successor.snapshot.lineage.parent, successor.snapshot.lineage.depth, successor.snapshot.lineage.key], [task.id, 1, followUp.key])
    assert.deepEqual(successor.snapshot.items.map((item) => item.from), ["I2", "I3"])
    const linked = await readFollowUp(setup.broker.store, task.id)
    assert.deepEqual([linked.status, linked.child, linked.children], ["started", successor.id, [child.id, successor.id]])
    assert.deepEqual((await setup.broker.store.tasks()).filter((item) => item.snapshot.lineage?.key === followUp.key).map((item) => item.id).sort(), [child.id, successor.id].sort(), "exactly one successor")
    assert.deepEqual([(await records.read(`${child.id}.json`)).status, (await records.read(`${child.id}.json`)).to], ["started", successor.id])
  })

test("a linked history recovery left queued when its process died starts its one successor and carries the saved work on the next sweep", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, merge: "manual" }
  setup.controls.reply = (number) => number === 1 ? summaryRefusal(number) : { id: `msg_linked_recovery_${number}` }
  setup.controls.promptHook = async (number) => {
    if (number === 1) await writeFile(path.join(setup.calls.findLast((call) => call.method === "prompt").args.query.directory, "src/api/account.js"), "export const account = 42\n")
  }
  const blocked = await setup.start({ request: await setup.bindRequest() })
  await setup.broker.wait(blocked.id)
  assert.equal((await setup.broker.store.task(blocked.id)).disposition.kind, "history-blocked")
  const records = setup.broker.store.records("history-recovery")
  const token = randomUUID()
  const intent = { version: 1, taskID: blocked.id, from: null, recovered: 0, to: null, automatic: true, token, status: "starting", at: Date.now() }
  await records.write(`${blocked.id}.json`, intent)
  await setup.broker.cancel(setup.coordinator, blocked.id, { history: true })
  const successor = await setup.broker.store.createTask({ coordinator: setup.coordinator,
    snapshot: { ...blocked.snapshot, recovery: { from: blocked.id, token } }, title: blocked.title, prompt: blocked.prompt, baseCommit: blocked.baseCommit, baseTree: blocked.baseTree })
  // The process died after these durable links, before execute: there is no job, runner claim,
  // worktree or salvage record whose still-running preparation could mask the recovery.
  await records.write(`${successor.id}.json`, { version: 1, taskID: successor.id, from: blocked.id, recovered: 1, to: null, automatic: true, at: Date.now() })
  await records.write(`${blocked.id}.json`, { ...intent, status: "started", to: successor.id })
  await setup.broker.completeRecoveries()
  await setup.broker.wait(successor.id)
  const resumed = await setup.broker.store.task(successor.id)
  assert.notEqual(resumed.state, "queued", "a linked successor is still started when its prior process died before execution")
  assert.ok(resumed.sessionID)
  const salvage = await setup.broker.store.records("salvage").read(`${successor.id}.json`)
  assert.deepEqual([salvage?.from, salvage?.status, salvage?.files], [blocked.id, "applied", ["src/api/account.js"]])
  assert.equal(await readFile(path.join(successor.worktree, "src/api/account.js"), "utf8"), "export const account = 42\n")
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 2, "exactly one fresh prompt after the original refusal")
  assert.equal((await setup.broker.store.tasks()).length, 2, "no duplicate successor")
  assert.deepEqual(await setup.broker.completeRecoveries(), [])
  assert.equal(setup.calls.filter((call) => call.method === "prompt").length, 2)
})

test("a task main starts on its own with a history-blocked task's coder and brief is never taken for its recovery's successor: main hears why none started, and continue_from still carries the blocked task's work and paths", { timeout: 60000 }, async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, merge: "manual" }
  setup.controls.promptHook = async (number) => {
    if (number === 1) await writeFile(path.join(setup.calls.findLast((call) => call.method === "prompt").args.query.directory, "src/api/account.js"), "export const account = 42\n")
  }
  setup.controls.reply = (number) => number === 1 ? summaryRefusal(number) : {}
  const blocked = await setup.start({ request: await setup.bindRequest() })
  await setup.broker.wait(blocked.id)
  assert.equal((await setup.broker.store.task(blocked.id)).disposition.kind, "history-blocked")
  // What continueFresh had done when the process died: the intent recorded, then the cancellation.
  const records = setup.broker.store.records("history-recovery")
  await records.write(`${blocked.id}.json`, { version: 1, taskID: blocked.id, from: null, recovered: 0, to: null, automatic: true, token: randomUUID(), status: "intent", at: Date.now() })
  await setup.broker.cancel(setup.coordinator, blocked.id, { history: true })
  // Main starts the same coder, title and brief itself, without continue_from and with wider paths.
  const lookalike = await setup.broker.start(setup.coordinator, { agent: blocked.agent, title: blocked.title, prompt: blocked.prompt, paths: ["src/**"] })
  await setup.broker.wait(lookalike.id)
  const [recovery, ...others] = await setup.broker.completeRecoveries()
  assert.deepEqual(others, [])
  assert.equal(recovery.started, false, "never adopted")
  assert.match(recovery.reason, new RegExp(`An active task already exists for glm-coder \\(${lookalike.id}.*Task ${lookalike.id} has the same coder and brief but was started on its own, without this task's work, so NurelCode did not take it for the continuation`))
  const record = await records.read(`${blocked.id}.json`)
  assert.deepEqual([record.status, record.to], ["failed", null])
  assert.equal(await records.read(`${lookalike.id}.json`), undefined)
  assert.equal(await setup.broker.store.records("salvage").read(`${lookalike.id}.json`), undefined)
  assert.equal((await setup.broker.store.task(lookalike.id)).snapshot.recovery, undefined)
  const notices = (await coordinatorMail(setup.broker.store)).filter((message) => message.body.includes(`could not start that session`) && message.body.includes(blocked.id))
  assert.equal(notices.length, 1, "main hears once")
  assert.match(notices[0].body, new RegExp(`Task ${lookalike.id} has the same coder and brief but was started on its own.*start it with workflow_task_start continue_from: "${blocked.id}"`))
  assert.deepEqual(await setup.broker.completeRecoveries(), [], "nothing left to adopt")
  // The way on: the look-alike ends, and continue_from brings in the blocked task's work, within its paths.
  await setup.broker.cancel(setup.coordinator, lookalike.id)
  const next = await setup.broker.start(setup.coordinator, { agent: blocked.agent, title: blocked.title, prompt: blocked.prompt, continueFrom: blocked.id, paths: ["src/api/**"] })
  await setup.broker.wait(next.id)
  const salvage = await setup.broker.store.records("salvage").read(`${next.id}.json`)
  assert.deepEqual([salvage.status, salvage.from, salvage.files], ["applied", blocked.id, ["src/api/account.js"]])
  assert.equal(await readFile(path.join(next.worktree, "src/api/account.js"), "utf8"), "export const account = 42\n")
})

test("a task with a ceiling handoff proposed that is then history blocked continues in exactly one successor, which hands off normally at its own ceiling", { timeout: 60000 }, async (t) => {
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, `src/api/${task.id}.js`), "export const work = 1\n")
  })
  const { task } = setup
  const store = setup.broker.store
  await waitFor(async () => (await readFollowUp(store, task.id))?.status === "proposed")
  // Main sends it on itself; that turn's summary is refused. The successor's own turn reaches the ceiling.
  setup.controls.reply = (n) => n === 2 ? summaryRefusal(n) : { id: `msg_native_answer_${n}` }
  const turn = setup.controls.promptHook
  setup.controls.promptHook = async (n) => { if (n !== 2) await turn(n) }
  assert.equal((await setup.broker.wake(task.id, { text: "Go on with the accounts." })).delivered, true)
  await setup.broker.wait(task.id)
  assert.equal((await store.task(task.id)).disposition?.kind, "history-blocked")
  const resumed = await setup.broker.resume(setup.coordinator, task.id)
  assert.equal(resumed.started, true, resumed.reason)
  await setup.broker.wait(resumed.taskID)
  const successor = await store.task(resumed.taskID)
  assert.equal(successor.snapshot.lineage, undefined, "the same task in a fresh session, not a follow-up of it")
  assert.deepEqual(successor.snapshot.items, (await store.task(task.id)).snapshot.items)
  const superseded = await readFollowUp(store, task.id)
  assert.deepEqual([superseded.status, superseded.child], ["closed", successor.id])
  assert.match(superseded.note, new RegExp(`continues in a fresh session as task ${successor.id}, which carries its items; continue from ${successor.id} instead`))
  // Main following the earlier proposal, a later status call, or the recovery asked again, starts nothing more.
  await assert.rejects(setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", continueFrom: task.id }), new RegExp(`follow-up is closed: .*continue from ${successor.id} instead`))
  await setup.broker.status(setup.coordinator, task.id)
  assert.deepEqual((await setup.broker.resume(setup.coordinator, task.id)).continuedAs, successor.id)
  assert.deepEqual((await store.tasks()).map((item) => item.id).sort(), [task.id, successor.id].sort(), "exactly one successor")
  assert.deepEqual(await readFollowUp(store, task.id), superseded)
  // The successor stopped at its own ceiling: its handoff is proposed as for any task.
  await waitFor(async () => (await readFollowUp(store, successor.id))?.status === "proposed")
  const handoff = await readFollowUp(store, successor.id)
  assert.deepEqual([handoff.kind, handoff.depth, handoff.root, handoff.gaps.map((gap) => gap.id)], ["stopped", 1, successor.id, ["I1", "I2", "I3"]])
  await setup.broker.cancel(setup.coordinator, successor.id)
  const next = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Finish accounts", prompt: "Finish the account API", continueFrom: successor.id })
  await setup.broker.wait(next.id)
  const lineage = (await store.task(next.id)).snapshot.lineage
  assert.deepEqual([lineage.parent, lineage.root, lineage.depth, lineage.key], [successor.id, successor.id, 1, handoff.key])
})

test("Stage 2: automatic follow-ups inherit the parent request, hold at cap without retrying, release only on a refill of that same request, and ignore unrelated new requests", { timeout: 60000 }, async (t) => {
  const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  setup.controls.reply = (n) => ({ id: `msg_native_answer_${n}` })
  const store = setup.broker.store
  const sessionID = setup.coordinator.sessionID
  const settings = { investigationTaskLimit: 1, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const opened = await recordCoordinatorMessage(store, { sessionID, message: { id: "msg_r1", role: "user" }, parts: [{ type: "text", text: "Investigate accounts" }], settings })

  let commitSeq = 1
  const submitAtCeiling = async (n) => {
    const [active] = await store.tasks({ activeOnly: true })
    const inspected = await setup.broker.runner.inspect(active.id)
    const budgets = store.records("budgets")
    await budgets.write(`${active.id}.json`, { ...await budgets.read(`${active.id}.json`),
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_native_answer_${n}`, kind: "steps", count: 1 } })
    await writeFile(path.join(active.worktree, "src/api/account.js"), `export const account = ${++commitSeq}\n`)
    await runGit(active.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  }
  setup.controls.promptHook = submitAtCeiling
  const parent = await setup.broker.start(setup.coordinator, {
    agent: "glm-coder", title: "Capped parent", prompt: "Build the account API.\n- Accounts open\n- Accounts close\n- Balances add up", paths: ["src/api/**"], request: opened.batch,
  })
  await setup.broker.wait(parent.id)
  await runGit(setup.workspace, ["merge", "--ff-only", parent.branch])
  const followUp = await mergeTask(store, parent.id)
  assert.equal(followUp.status, "pending")
  setup.controls.promptHook = undefined

  // Capped at 1/1: materialise holds the follow-up once instead of starting or leaving it pending.
  assert.equal(await setup.broker.materialise(parent.id, { agent: "glm-coder" }), undefined)
  const held = await readFollowUp(store, parent.id)
  assert.equal(held.status, "held")
  assert.equal(held.holdReason, "request-cap")
  assert.equal(held.holdRequestID, opened.batch.requestID)
  assert.equal(held.holdBatchID, opened.batch.batchID)
  assert.match(held.note, /^Request task limit reached \(1 of 1 tasks started\)/)
  assert.match(held.note, new RegExp(`Under a later request, start it with workflow_task_start continue_from: "${parent.id}"\\.`))

  // A new unrelated request (/team build) on the same session does NOT take ownership of R1's held child.
  await recordCoordinatorMessage(store, { sessionID, message: { id: "msg_r2", role: "user" }, parts: [{ type: "text", text: "/team build Unrelated" }], settings, command: { action: "build", request: "Unrelated" } })
  assert.equal(await setup.broker.materialise(parent.id, { agent: "glm-coder" }), undefined)
  assert.equal((await readFollowUp(store, parent.id)).status, "held", "new request did not release unrelated held follow-up")

  // Changing or replacing the coordinator session cannot silently rebind parent's held follow-up either.
  await store.registerCoordinator({ sessionID: "ses_replaced", directory: setup.workspace })
  await recordCoordinatorMessage(store, { sessionID: "ses_replaced", message: { id: "msg_rep", role: "user" }, parts: [{ type: "text", text: "/team build Replacement session" }], settings, command: { action: "build", request: "Replacement session" } })
  assert.equal(await setup.broker.materialise(parent.id, { agent: "glm-coder" }), undefined)
  assert.equal((await readFollowUp(store, parent.id)).status, "held", "new coordinator session did not rebind parent's held follow-up")

  // Now test refill of the SAME request releasing its held follow-up:
  const openR3 = await recordCoordinatorMessage(store, { sessionID: "ses_r3", message: { id: "msg_r3", role: "user" }, parts: [{ type: "text", text: "Check R3" }], settings })
  await store.registerCoordinator({ sessionID: "ses_r3", directory: setup.workspace })
  setup.controls.promptHook = submitAtCeiling
  const r3Parent = await setup.broker.start({ sessionID: "ses_r3", directory: setup.workspace }, {
    agent: "glm-coder", title: "R3 parent", prompt: "Build the account API.\n- Accounts open\n- Accounts close\n- Balances add up", paths: ["src/api/**"], request: openR3.batch,
  })
  await setup.broker.wait(r3Parent.id)
  await runGit(setup.workspace, ["merge", "--ff-only", r3Parent.branch])
  await mergeTask(store, r3Parent.id)
  setup.controls.promptHook = undefined
  assert.equal(await setup.broker.materialise(r3Parent.id, { agent: "glm-coder" }), undefined)
  assert.equal((await readFollowUp(store, r3Parent.id)).holdReason, "request-cap")
  // Refill R3 with /team more: now materialise releases the held child into R3's new batch!
  const refilled = await recordCoordinatorMessage(store, { sessionID: "ses_r3", message: { id: "msg_r3_more", role: "user" }, parts: [{ type: "text", text: "/team more" }], settings, command: { action: "more" } })
  const child = await setup.broker.materialise(r3Parent.id, { agent: "glm-coder" })
  assert.ok(child, "refill of the same request released its held follow-up")
  await setup.broker.wait(child.id)
  assert.equal((await store.task(child.id)).snapshot.request.requestID, openR3.batch.requestID)
  assert.equal((await store.task(child.id)).snapshot.request.batchID, refilled.batch.batchID)
})

test("Stage 2 (L64 17b): history-blocked recovery reuses parent batch and charge identity at capacity, leaves later refills untouched, and creates one successor across two stores", { timeout: 60000 }, async (t) => {
  const { recordCoordinatorMessage, readRequestCapStatus } = await import("../src/team-request-cap.js")
  const setup = await fixture(t)
  const store = setup.broker.store
  const settings = { investigationTaskLimit: 1, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const opened = await recordCoordinatorMessage(store, { sessionID: setup.coordinator.sessionID, message: { id: "msg_hb1", role: "user" }, parts: [{ type: "text", text: "Investigate bug" }], settings })

  // Case A: 1/1 already spent when task becomes history-blocked -> recovery reuses parent's slot and batch at full capacity.
  setup.controls.reply = (number) => number === 1 ? summaryRefusal(number) : {}
  const blocked = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Blocked 1/1", prompt: "Fix src/api/account.js", paths: ["src/api/**"], request: opened.batch })
  await setup.broker.wait(blocked.id)
  assert.equal((await store.task(blocked.id)).disposition?.kind, "history-blocked")
  const recovered1 = await setup.broker.resume(setup.coordinator, blocked.id, { automatic: true })
  assert.equal(recovered1.started, true, recovered1.reason)
  await setup.broker.wait(recovered1.taskID)
  const succ1 = await store.task(recovered1.taskID)
  assert.equal(succ1.snapshot.request.requestID, opened.batch.requestID)
  assert.equal(succ1.snapshot.request.batchID, opened.batch.batchID)
  assert.equal(succ1.snapshot.recovery.chargeID, blocked.id)
  const cap1 = await readRequestCapStatus(store, setup.coordinator.sessionID)
  assert.equal(cap1.used, 1, "verified recovery must not increment charged slots past parent's slot")
  assert.equal(cap1.limit, 1)
  await setup.broker.cancel(setup.coordinator, succ1.id)
  // S297: setting aside a damaged verified successor preserves parent's original charge identity, never adding a second charge.
  await writeFile(path.join(store.directory, "archive", `${succ1.id}.json`), "{broken")
  await store.setAsideTask(`${succ1.id}.json`)
  const { chargeLedgerName } = await import("../src/team-request-cap.js")
  const ledger1 = await store.records("request-charges").read(chargeLedgerName(opened.batch.batchID))
  assert.deepEqual(ledger1.admitted, [blocked.id], "quarantining a damaged verified successor keeps exactly one original charge")

  // Case B: owner refills (/team more) before recovery -> recovery stays on parent's original batch, never spending the refill.
  const opened2 = await recordCoordinatorMessage(store, { sessionID: "ses_hb2", message: { id: "msg_hb2", role: "user" }, parts: [{ type: "text", text: "Fix bug 2" }], settings })
  await store.registerCoordinator({ sessionID: "ses_hb2", directory: setup.workspace })
  const coord2 = { sessionID: "ses_hb2", directory: setup.workspace }
  setup.controls.reply = (number) => number === 3 ? summaryRefusal(number) : {}
  const blocked2 = await setup.broker.start(coord2, { agent: "glm-coder", title: "Blocked refill", prompt: "Fix src/api/account.js", paths: ["src/api/**"], request: opened2.batch })
  await setup.broker.wait(blocked2.id)
  const refilled = await recordCoordinatorMessage(store, { sessionID: "ses_hb2", message: { id: "msg_hb2_more", role: "user" }, parts: [{ type: "text", text: "/team more" }], settings, command: { action: "more" } })
  const recovered2 = await setup.broker.resume(coord2, blocked2.id, { automatic: true })
  assert.equal(recovered2.started, true, recovered2.reason)
  await setup.broker.wait(recovered2.taskID)
  const succ2 = await store.task(recovered2.taskID)
  assert.equal(succ2.snapshot.request.batchID, opened2.batch.batchID, "recovery stays on parent's original batch, not the refill")
  assert.equal(succ2.snapshot.recovery.chargeID, blocked2.id)
  const refillCap = await readRequestCapStatus(store, "ses_hb2")
  assert.equal(refillCap.batchID, refilled.batch.batchID)
  assert.equal(refillCap.used, 0, "refilled batch remains unspent by parent recovery")
  await setup.broker.cancel(coord2, succ2.id)
  // S298: setting aside a successor whose snapshot chargeID was damaged never writes an unreadable ID into the ledger;
  // it preserves the valid parent charge from recovery linkage (or leaves the confirmed ledger intact) so cap-status reads stay clean.
  const snapPath2 = path.join(store.directory, "snapshots", `${succ2.id}.json`)
  const rawSnap2 = JSON.parse(await readFile(snapPath2, "utf8"))
  rawSnap2.snapshot.recovery.chargeID = "damaged-charge-id"
  await writeFile(snapPath2, JSON.stringify(rawSnap2))
  await writeFile(path.join(store.directory, "archive", `${succ2.id}.json`), "{broken")
  await store.setAsideTask(`${succ2.id}.json`)
  const ledger2 = await store.records("request-charges").read(chargeLedgerName(opened2.batch.batchID))
  assert.deepEqual(ledger2.admitted, [blocked2.id], "damaged snapshot chargeID must never enter the batch ledger")
  assert.equal((await readRequestCapStatus(store, "ses_hb2", { batch: opened2.batch })).used, 1, "cap status remains readable and accurate after damaged-snapshot repair")

  // Case C: race where another start takes slot 2/2 after cancellation before completeRecoveries ->
  // recovery still succeeds on parent's slot 1/2, recovers saved work, and a second store sees one successor.
  const settings2 = { investigationTaskLimit: 2, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const opened3 = await recordCoordinatorMessage(store, { sessionID: "ses_hb3", message: { id: "msg_hb3", role: "user" }, parts: [{ type: "text", text: "Fix bug 3" }], settings: settings2 })
  await store.registerCoordinator({ sessionID: "ses_hb3", directory: setup.workspace })
  const coord3 = { sessionID: "ses_hb3", directory: setup.workspace }
  setup.controls.reply = (number) => number === 5 ? summaryRefusal(number) : {}
  setup.controls.promptHook = async () => {
    const [active] = await store.tasks({ activeOnly: true })
    if (active?.title === "Blocked race") {
      await writeFile(path.join(active.worktree, "src/api/account.js"), "export const account = 99\n")
      await runGit(active.worktree, ["commit", "-qam", "WIP: saved work"])
    }
  }
  const raceBlocked = await setup.broker.start(coord3, { agent: "glm-coder", title: "Blocked race", prompt: "Fix src/api/account.js", paths: ["src/api/**"], request: opened3.batch })
  await setup.broker.wait(raceBlocked.id)
  setup.controls.promptHook = undefined
  const records = store.records("history-recovery")
  const token = randomUUID()
  await records.write(`${raceBlocked.id}.json`, { version: 1, taskID: raceBlocked.id, from: null, recovered: 0, to: null, automatic: true, token, status: "intent", at: Date.now() })
  await setup.broker.cancel(coord3, raceBlocked.id, { history: true })
  // Competing start takes slot 2/2 before completeRecoveries runs startSuccessor.
  const thief = await setup.broker.start(coord3, { agent: "glm-coder", title: "Took final slot", prompt: "Other work", request: opened3.batch })
  await setup.broker.wait(thief.id)
  await setup.broker.cancel(coord3, thief.id)
  // Two separate store instances observe the unlinked intent concurrently: only one successor is admitted.
  const { createTeamBroker } = await import(moduleURL)
  const secondStore = await teamStore(setup.workspace)
  const secondBroker = await createTeamBroker({ workspace: setup.workspace, store: secondStore, client: setup.client, registry: async () => setup.registry,
    discoveryFetch: async () => assert.fail("manual-context fixture must not contact a provider"), env: {} })
  const [firstList, secondList] = await Promise.all([setup.broker.completeRecoveries(), secondBroker.completeRecoveries()])
  const started = [...firstList, ...secondList].find((entry) => entry?.started)
  assert.ok(started?.taskID, `expected a recovered successor, got ${JSON.stringify([firstList, secondList])}`)
  for (const entry of [...firstList, ...secondList])
    assert.equal(entry.taskID ?? entry.continuedAs, started.taskID, "concurrent crash recovery across two stores admits or adopts the same successor")
  const boundTasks = (await store.tasks()).filter((item) => item.snapshot.recovery?.token === token)
  assert.deepEqual(boundTasks.map((item) => item.id), [started.taskID], "exactly one successor task exists for the recovery token")
  await setup.broker.wait(started.taskID)
  await secondBroker.wait(started.taskID)
  const cap3 = await readRequestCapStatus(store, "ses_hb3")
  assert.equal(cap3.used, 2, "batch stays at 2/2 (raceBlocked + thief), never 3")
  const savedContent = (await runGit(setup.workspace, ["show", `${raceBlocked.branch}:src/api/account.js`])).toString("utf8")
  assert.equal(savedContent, "export const account = 99\n", "saved work preserved on parent branch")
  await setup.broker.cancel(coord3, started.taskID)
})

test("L64 17(b)/(c): forged or widened recovery is refused under the store lock; workflow_task_start reuses open recovery free and distinguishes finished-work re-admission from unrelated starts at cap", { timeout: 60000 }, async (t) => {
  const { recordCoordinatorMessage, readRequestCapStatus } = await import("../src/team-request-cap.js")
  const setup = await fixture(t)
  const store = setup.broker.store
  const settings = { investigationTaskLimit: 1, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const opened = await recordCoordinatorMessage(store, { sessionID: setup.coordinator.sessionID, message: { id: "msg_17bc", role: "user" }, parts: [{ type: "text", text: "Investigate bug" }], settings })

  // 1. Direct store forgery check: forged recovery/chargeID without a valid receipt or with widened paths is refused under the store lock.
  setup.controls.reply = () => ({})
  const parent = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Parent task", prompt: "Fix src/api/account.js", paths: ["src/api/**"], request: opened.batch })
  await setup.broker.wait(parent.id)
  const [baseCommit, baseTree] = (await runGit(setup.workspace, ["rev-parse", "HEAD", "HEAD^{tree}"])).toString("utf8").trim().split("\n")
  await setup.broker.cancel(setup.coordinator, parent.id)
  // Forged chargeID with no recovery receipt -> refused.
  await assert.rejects(store.createTask({ coordinator: setup.coordinator, snapshot: { ...parent.snapshot, recovery: { from: parent.id, token: "forged-token", chargeID: parent.id } },
    title: parent.title, prompt: parent.prompt, baseCommit, baseTree }), /verified replacement|recovery/i)
  // Open recovery receipt exists, but widened paths -> refused under store lock.
  const openToken = randomUUID()
  await store.records("history-recovery").write(`${parent.id}.json`, { version: 1, taskID: parent.id, from: null, recovered: 0, to: null, automatic: true, token: openToken, status: "failed", detail: "transient", at: Date.now() })
  await assert.rejects(store.createTask({ coordinator: setup.coordinator, snapshot: { ...parent.snapshot, permission: { ...parent.snapshot.permission, taskPaths: ["src/**"] }, recovery: { from: parent.id, token: openToken, chargeID: parent.id } },
    title: parent.title, prompt: parent.prompt, baseCommit, baseTree }), /verified replacement|scope|paths/i)

  // 2. Coordinator workflow_task_start at full 1/1 batch:
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-17bc-registry-"))
  removeLast(t, folder)
  const registryPath = path.join(folder, "registry.json")
  await writeFile(registryPath, JSON.stringify(setup.registry))
  const pluginOptions = buildConfig(setup.registry, registryPath, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const pluginClient = {
    ...setup.client,
    session: {
      ...setup.client.session,
      message: async ({ path: target }) => ({ data: target.messageID === "msg_17bc"
        ? { info: { id: "msg_17bc", role: "user", sessionID: setup.coordinator.sessionID }, parts: [{ type: "text", text: "Investigate bug" }] }
        : { info: { id: "msg_asst_17bc", role: "assistant", sessionID: setup.coordinator.sessionID, parentID: "msg_17bc" }, parts: [] } }),
    },
  }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client: pluginClient }, pluginOptions)
  t.after(() => hooks.dispose?.())
  const context = { sessionID: setup.coordinator.sessionID, messageID: "msg_asst_17bc" }

  // 2a. Unrelated start at 1/1 gets ordinary cap refusal (must NOT say "re-admissions of finished work").
  await assert.rejects(hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: "Unrelated work", prompt: "Do something else", paths: ["src/api/**"] }, context),
    (error) => error.code === "NUREL_REQUEST_CAP" && !/re-admissions of finished work/i.test(error.message))

  // 2b. Widened scope on parent with open recovery receipt at 1/1 is refused naming parent and exact recovery action,
  // WITHOUT mislabelling the widened scope as "finished work" (S298).
  await assert.rejects(hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: parent.title, prompt: parent.prompt, paths: ["src/**"], continue_from: parent.id }, context),
    (error) => error.code === "NUREL_REQUEST_CAP" && error.message.includes(parent.id) && /changed its.*counts as a new start/i.test(error.message) && !/re-admissions of finished work/i.test(error.message))

  // 2c. Matching unchanged scope on parent with open recovery receipt at 1/1 SUCCEEDS for free, links receipt, and keeps used at 1/1.
  const started = JSON.parse(await hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: parent.title, prompt: parent.prompt, paths: ["src/api/**"], continue_from: parent.id }, context))
  assert.ok(started.id, "verified recovery start via workflow_task_start succeeds at full 1/1 batch")
  await setup.broker.wait(started.id)
  const capAfter = await readRequestCapStatus(store, setup.coordinator.sessionID)
  assert.equal(capAfter.used, 1, "free verified recovery keeps batch at 1/1")
  assert.equal((await store.records("history-recovery").read(`${parent.id}.json`)).to, started.id)

  // 2d. Finished/submitted work cancelled without a recovery receipt: continue_from at 1/1 refuses with 17(c) wording naming parent.
  const { prepareTaskCandidate } = await import("../src/team-worktree.js")
  const liveSucc = await store.task(started.id)
  await writeFile(path.join(liveSucc.worktree, "src/api/account.js"), "export const account = 123\n")
  await runGit(liveSucc.worktree, ["commit", "-qam", "feat: finish work"])
  const candidate = await prepareTaskCandidate(setup.workspace, liveSucc)
  await store.transition(liveSucc.id, { revision: liveSucc.revision, state: "waiting-review", candidate })
  await setup.broker.cancel(setup.coordinator, liveSucc.id)
  await assert.rejects(hooks.tool.workflow_task_start.execute({ agent: "glm-coder", title: liveSucc.title, prompt: liveSucc.prompt, paths: ["src/api/**"], continue_from: liveSucc.id }, context),
    (error) => error.code === "NUREL_REQUEST_CAP" && error.message.includes(liveSucc.id) && /re-admissions of finished work, not new work/i.test(error.message))
})

test("S300: changed frozen asset target/file with same asset ID is refused under the store lock; unchanged manifest continues for one charge; one-way recovery pointer is ignored on damaged snapshot", { timeout: 60000 }, async (t) => {
  const { recordCoordinatorMessage, chargeLedgerName } = await import("../src/team-request-cap.js")
  const setup = await fixture(t)
  const store = setup.broker.store
  const settings = { investigationTaskLimit: 1, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const opened = await recordCoordinatorMessage(store, { sessionID: setup.coordinator.sessionID, message: { id: "msg_s300", role: "user" }, parts: [{ type: "text", text: "Build prop" }], settings })

  // Start parent with frozen asset obligation (using direct store snapshot so no Blender binary is needed).
  const [baseCommit, baseTree] = (await runGit(setup.workspace, ["rev-parse", "HEAD", "HEAD^{tree}"])).toString("utf8").trim().split("\n")
  const baseTask = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Build asset", prompt: "Build crate", paths: ["src/api/**"], request: opened.batch })
  await setup.broker.wait(baseTask.id)
  await setup.broker.cancel(setup.coordinator, baseTask.id)

  // Seed a frozen assets block on baseTask's snapshot (same manifest & target), then test changed file/size with SAME asset ID!
  const snapFile = path.join(store.directory, "snapshots", `${baseTask.id}.json`)
  const snapRecord = JSON.parse(await readFile(snapFile, "utf8"))
  const { recordDigest } = await import("../src/record-digest.js")
  const assetsV1 = { manifest: "assets/manifest.json", manifestSha: "a".repeat(64),
    files: { crate: "assets/crate.glb", barrel: "assets/barrel.glb" },
    targets: { crate: { file: "assets/crate.glb", size_m: 1, tris: 500 }, barrel: { file: "assets/barrel.glb", size_m: 1, tris: 400 } },
    scene: { tris: 1000, decodedMB: 16 } }
  const assetsV1ReversedOrder = { manifest: "assets/manifest.json", manifestSha: "a".repeat(64),
    files: { barrel: "assets/barrel.glb", crate: "assets/crate.glb" },
    targets: { barrel: { file: "assets/barrel.glb", size_m: 1, tris: 400 }, crate: { file: "assets/crate.glb", size_m: 1, tris: 500 } },
    scene: { tris: 1000, decodedMB: 16 } }
  const assetsV2Moved = { manifest: "assets/manifest.json", manifestSha: "b".repeat(64),
    files: { crate: "assets/moved_crate.glb", barrel: "assets/barrel.glb" },
    targets: { crate: { file: "assets/moved_crate.glb", size_m: 3, tris: 500 }, barrel: { file: "assets/barrel.glb", size_m: 1, tris: 400 } },
    scene: { tris: 1000, decodedMB: 16 } }
  const updatedSnap = { ...snapRecord.snapshot, assets: assetsV1 }
  const updatedDigest = recordDigest(updatedSnap)
  await writeFile(snapFile, JSON.stringify({ version: 1, digest: updatedDigest, snapshot: updatedSnap }))
  const archivedTaskFile = path.join(store.directory, "archive", `${baseTask.id}.json`)
  const rawTask = JSON.parse(await readFile(archivedTaskFile, "utf8"))
  await writeFile(archivedTaskFile, JSON.stringify({ ...rawTask, snapshotDigest: updatedDigest }))

  const token = randomUUID()
  await store.records("history-recovery").write(`${baseTask.id}.json`, { version: 1, taskID: baseTask.id, from: null, recovered: 0, to: null, automatic: true, token, status: "failed", detail: "retry", at: Date.now() })

  // 1. Same asset IDs ("crate", "barrel") but moved output file / changed size -> MUST be refused under the store lock!
  await assert.rejects(store.createTask({ coordinator: setup.coordinator,
    snapshot: { ...updatedSnap, assets: assetsV2Moved, recovery: { from: baseTask.id, token, chargeID: baseTask.id } },
    title: baseTask.title, prompt: baseTask.prompt, baseCommit, baseTree }), /verified replacement/i)

  // 2. S305: Unchanged frozen assets with reversed object property order (e.g. ["barrel", "crate"] vs ["crate", "barrel"]) -> succeeds for ONE charge!
  const succ = await store.createTask({ coordinator: setup.coordinator,
    snapshot: { ...updatedSnap, assets: assetsV1ReversedOrder, recovery: { from: baseTask.id, token, chargeID: baseTask.id } },
    title: baseTask.title, prompt: baseTask.prompt, baseCommit, baseTree })
  assert.ok(succ.id)
  const ledgerBefore = await store.records("request-charges").read(chargeLedgerName(opened.batch.batchID))
  assert.deepEqual(ledgerBefore.admitted, [baseTask.id])

  // 3. One-way (non-reciprocal) history-recovery pointer on a damaged snapshot leaves confirmed ledger intact.
  const bogusID = `task-${"f".repeat(32)}`
  const bogusSnap = { ...updatedSnap, recovery: { from: baseTask.id, token: "other", chargeID: "corrupt-id" } }
  await writeFile(path.join(store.directory, "snapshots", `${bogusID}.json`), JSON.stringify({ version: 1, digest: "0".repeat(64), snapshot: bogusSnap }))
  await writeFile(path.join(store.directory, "tasks", `${bogusID}.json`), "{broken")
  // One-way child pointer only: history-recovery/<baseTask.id>.json does NOT have to === bogusID!
  await store.records("history-recovery").write(`${bogusID}.json`, { version: 1, taskID: bogusID, from: baseTask.id, recovered: 0, to: null, automatic: false, at: Date.now() })
  // Remove baseTask from ledger temporarily so we can prove one-way pointer did NOT write into the ledger!
  await store.records("request-charges").write(chargeLedgerName(opened.batch.batchID), { ...ledgerBefore, admitted: [] })
  await store.setAsideTask(`${bogusID}.json`)
  const ledgerAfter = await store.records("request-charges").read(chargeLedgerName(opened.batch.batchID))
  assert.deepEqual(ledgerAfter.admitted, [], "one-way non-reciprocal recovery pointer must not write a charge on damaged snapshot")
})

test("Stage 2 (S36): legacy tasks without a verified request hold follow-ups, refuse new history-blocked replacements at both boundaries, allow same-ID resumes, and adopt already-admitted successors", { timeout: 60000 }, async (t) => {
  const { MISSING_REQUEST_REFUSAL } = await import("../src/team-request-cap.js")
  const setup = await fixture(t)
  const store = setup.broker.store

  // 1. Legacy merged follow-up (no snapshot.request, no active owner goal) is held as unverified-scope.
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  setup.controls.reply = (n) => ({ id: `msg_legacy_${n}` })
  setup.controls.promptHook = async (n) => {
    const [active] = await store.tasks({ activeOnly: true })
    if (!active || active.title !== "Legacy parent") return
    const inspected = await setup.broker.runner.inspect(active.id)
    const budgets = store.records("budgets")
    await budgets.write(`${active.id}.json`, { ...await budgets.read(`${active.id}.json`),
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_legacy_${n}`, kind: "steps", count: 1 } })
    await writeFile(path.join(active.worktree, "src/api/account.js"), "export const legacy = 1\n")
    await runGit(active.worktree, ["commit", "-qam", "feat: legacy item\n\nItems: I1"])
  }
  const legacyParent = await setup.broker.start(setup.coordinator, {
    agent: "glm-coder", title: "Legacy parent", prompt: "Build accounts.\n- Accounts open\n- Accounts close", paths: ["src/api/**"],
  })
  await setup.broker.wait(legacyParent.id)
  await runGit(setup.workspace, ["merge", "--ff-only", legacyParent.branch])
  await mergeTask(store, legacyParent.id)
  setup.controls.promptHook = undefined
  assert.equal(await setup.broker.materialise(legacyParent.id, { agent: "glm-coder" }), undefined)
  const heldLegacy = await readFollowUp(store, legacyParent.id)
  assert.equal(heldLegacy.status, "held")
  assert.equal(heldLegacy.holdReason, "unverified-scope")

  // 2. Same-ID resume on an ordinary interrupted legacy task is STILL allowed (no new task ID).
  setup.controls.reply = (n) => n === 2 ? { id: "msg_legacy_err", finish: undefined, error: { name: "APIError", data: { message: "transient", statusCode: 500, isRetryable: false, responseBody: "{}" } } } : {}
  const ordinary = await setup.start({ title: "Legacy ordinary interrupted" })
  await setup.broker.wait(ordinary.id)
  assert.equal((await store.task(ordinary.id)).phase, "interrupted")
  const sameIdResumed = await setup.broker.resume(setup.coordinator, ordinary.id)
  assert.equal(sameIdResumed.started, true, sameIdResumed.reason)
  await setup.broker.wait(ordinary.id)
  await setup.broker.cancel(setup.coordinator, ordinary.id)

  // 3. History-blocked legacy task: both automatic and explicit resume without verified request refuse
  // BEFORE writing intent or cancelling, preserving the blocked task and its saved work.
  setup.controls.reply = (n) => n === 4 ? summaryRefusal(n) : {}
  setup.controls.promptHook = async () => {
    const [active] = await store.tasks({ activeOnly: true })
    if (active?.title === "Legacy history blocked") {
      await writeFile(path.join(active.worktree, "src/api/account.js"), "export const legacyBlocked = 77\n")
      await runGit(active.worktree, ["commit", "-qam", "WIP: legacy blocked work"])
    }
  }
  const legacyBlocked = await setup.start({ title: "Legacy history blocked" })
  await setup.broker.wait(legacyBlocked.id)
  setup.controls.promptHook = undefined
  assert.equal((await store.task(legacyBlocked.id)).disposition?.kind, "history-blocked")
  const explicitRefused = await setup.broker.resume(setup.coordinator, legacyBlocked.id)
  assert.equal(explicitRefused.started, false)
  assert.equal(explicitRefused.reason, MISSING_REQUEST_REFUSAL)
  assert.equal((await store.task(legacyBlocked.id)).state, "running", "explicit resume preserved unverified legacy blocked task")
  assert.equal(await store.records("history-recovery").read(`${legacyBlocked.id}.json`), undefined, "no recovery intent written")
  const autoRefused = await setup.broker.resume(setup.coordinator, legacyBlocked.id, { automatic: true })
  assert.equal(autoRefused.started, false)
  assert.equal(autoRefused.reason, MISSING_REQUEST_REFUSAL)
  assert.equal((await store.task(legacyBlocked.id)).state, "running", "automatic resume preserved unverified legacy blocked task")

  // 4. Crash after cancellation on a legacy task: completeRecoveries refuses to create a new unverified
  // successor, preserves saved work on task.branch, and marks recovery failed.
  const records = store.records("history-recovery")
  const token1 = randomUUID()
  await records.write(`${legacyBlocked.id}.json`, { version: 1, taskID: legacyBlocked.id, from: null, recovered: 0, to: null, automatic: true, token: token1, status: "intent", at: Date.now() })
  await setup.broker.cancel(setup.coordinator, legacyBlocked.id, { history: true })
  const [crashRefused] = await setup.broker.completeRecoveries()
  assert.equal(crashRefused.started, false)
  assert.match(crashRefused.reason, new RegExp(MISSING_REQUEST_REFUSAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.equal((await records.read(`${legacyBlocked.id}.json`)).status, "failed")
  assert.equal((await runGit(setup.workspace, ["show", `${legacyBlocked.branch}:src/api/account.js`])).toString("utf8"), "export const legacyBlocked = 77\n")

  // 5. Already-admitted successor for a legacy task IS adopted by completeRecoveries without needing a request.
  const token2 = randomUUID()
  await records.write(`${legacyBlocked.id}.json`, { version: 1, taskID: legacyBlocked.id, from: null, recovered: 0, to: null, automatic: true, token: token2, status: "starting", at: Date.now() })
  const alreadyAdmitted = await store.createTask({ coordinator: setup.coordinator,
    snapshot: { ...legacyBlocked.snapshot, recovery: { from: legacyBlocked.id, token: token2 } },
    title: legacyBlocked.title, prompt: legacyBlocked.prompt, baseCommit: legacyBlocked.baseCommit, baseTree: legacyBlocked.baseTree })
  const [adopted] = await setup.broker.completeRecoveries()
  assert.equal(adopted.started, true, adopted.reason)
  assert.equal(adopted.taskID, alreadyAdmitted.id)
  assert.equal(adopted.linked, true)
  await setup.broker.wait(alreadyAdmitted.id)
  await setup.broker.cancel(setup.coordinator, alreadyAdmitted.id)
})

test("Stage 2 (S36): provisional goal keeps broker follow-ups charged and held at cap; confirming that goal lets the automatic sweep and materialise start the follow-up uncharged", { timeout: 90000 }, async (t) => {
  const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
  const { confirmGoal, loadGoal, proposeGoalChange, shownGoal } = await import("../src/goal.js")
  const setup = await fixture(t)
  const store = setup.broker.store
  const sessionID = setup.coordinator.sessionID
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  setup.controls.reply = (n) => ({ id: `msg_goal_broker_${n}` })

  // Provisional goal (not confirmed by owner): cap STILL applies!
  await proposeGoalChange(setup.workspace, { action: "goal", payload: { statement: "Ship accounts cleanly", criteria: ["Accounts open and close"] }, reason: "initial plan", by: "main" })
  const settings = { investigationTaskLimit: 1, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const opened = await recordCoordinatorMessage(store, { sessionID, message: { id: "msg_prov_1", role: "user" }, parts: [{ type: "text", text: "Start accounts" }], settings })

  setup.controls.promptHook = async (n) => {
    const [active] = await store.tasks({ activeOnly: true })
    if (!active || active.snapshot.lineage) return
    const inspected = await setup.broker.runner.inspect(active.id)
    const budgets = store.records("budgets")
    await budgets.write(`${active.id}.json`, { ...await budgets.read(`${active.id}.json`),
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_goal_broker_${n}`, kind: "steps", count: 1 } })
    await writeFile(path.join(active.worktree, "src/api/account.js"), "export const goalOpen = true\n")
    await runGit(active.worktree, ["commit", "-qam", "feat: goal item 1\n\nItems: I1"])
  }
  const parent = await setup.broker.start(setup.coordinator, {
    agent: "glm-coder", title: "Provisional parent", prompt: "Build accounts.\n- Accounts open\n- Accounts close", paths: ["src/api/**"], request: opened.batch,
  })
  await setup.broker.wait(parent.id)
  await runGit(setup.workspace, ["merge", "--ff-only", parent.branch])
  const followUp = await mergeTask(store, parent.id)
  setup.controls.promptHook = undefined

  // Attach the automatic sweep plugin and run an idle sweep while goal is STILL provisional -> held at cap!
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-goal-sweep-registry-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(store, sessionID)
  const root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => root.dispose?.())
  const idle = () => root.event({ event: { type: "session.idle", properties: { sessionID } } })
  await idle()
  await waitFor(async () => (await readFollowUp(store, parent.id))?.status === "held")
  assert.equal((await readFollowUp(store, parent.id)).holdReason, "request-cap", "provisional goal still enforces request cap in sweep")
  assert.equal(await setup.broker.materialise(parent.id, { agent: "glm-coder" }), undefined, "provisional goal still enforces request cap in materialise")

  // Owner confirms that same goal: now the automatic sweep releases and starts the follow-up UNCHARGED!
  await confirmGoal(setup.workspace, { by: "user", shown: shownGoal(await loadGoal(setup.workspace)) })
  await idle()
  const children = async () => (await store.tasks()).filter((task) => task.snapshot.lineage?.key === followUp.key)
  await waitFor(async () => (await children()).length === 1)
  const [child] = await children()
  await setup.broker.wait(child.id)
  assert.equal((await store.task(child.id)).snapshot.request, undefined, "confirmed owner goal starts follow-up uncharged")
})

test("Stage 2 (S37): legacy manual recovery persists its verified fallback request across restart; sweep updates holdBatchID when a refilled batch is already full", { timeout: 90000 }, async (t) => {
  const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
  const setup = await fixture(t)
  const store = setup.broker.store
  const sessionID = setup.coordinator.sessionID
  const settings = { investigationTaskLimit: 1, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }

  // 1. Verified legacy manual replacement persists request on the intent and survives restart before successor admission.
  const ownerBatch = (await recordCoordinatorMessage(store, { sessionID, message: { id: "msg_s37_owner", role: "user" }, parts: [{ type: "text", text: "/team build Manual legacy recovery" }], settings, command: { action: "build", request: "Manual legacy recovery" } })).batch
  setup.controls.reply = (n) => n === 1 ? summaryRefusal(n) : {}
  const legacyBlocked = await setup.start({ title: "Legacy manual blocked" })
  await setup.broker.wait(legacyBlocked.id)
  assert.equal((await store.task(legacyBlocked.id)).snapshot.request, undefined)
  // Simulate crash after continueFresh writes intent with fallback request and cancels legacyBlocked:
  const records = store.records("history-recovery")
  const intent = { version: 1, taskID: legacyBlocked.id, from: null, recovered: 0, to: null, automatic: false, token: randomUUID(), status: "intent", at: Date.now(), request: ownerBatch }
  await records.write(`${legacyBlocked.id}.json`, intent)
  await setup.broker.cancel(setup.coordinator, legacyBlocked.id, { history: true })
  const [completed] = await setup.broker.completeRecoveries()
  assert.equal(completed.started, true, completed.reason)
  await setup.broker.wait(completed.taskID)
  assert.equal((await store.task(completed.taskID)).snapshot.request?.batchID, ownerBatch.batchID, "restart recovery admitted successor into persisted fallback batch")
  await setup.broker.cancel(setup.coordinator, completed.taskID)

  // Also verify continueFresh itself persists the fallback request onto the intent record.
  setup.controls.reply = (n) => n === 3 ? summaryRefusal(n) : {}
  const legacy2 = await setup.start({ title: "Legacy manual 2" })
  await setup.broker.wait(legacy2.id)
  const direct = await setup.broker.resume(setup.coordinator, legacy2.id, { request: ownerBatch })
  assert.equal(direct.started, true, direct.reason)
  await setup.broker.wait(direct.taskID)
  assert.equal((await records.read(`${legacy2.id}.json`)).request?.batchID, ownerBatch.batchID, "continueFresh persisted fallback request on recovery record")
  assert.equal((await store.task(direct.taskID)).snapshot.request?.batchID, ownerBatch.batchID)
  await setup.broker.cancel(setup.coordinator, direct.taskID)

  // 2. Sweep updates holdBatchID from batch A to batch B when batch B is already full before the sweep runs.
  setup.registry.team = { ...setup.registry.team, maxContinuations: 0 }
  setup.controls.reply = (n) => ({ id: `msg_s37_sweep_${n}` })
  const s37Session = "ses_s37_sweep"
  await store.registerCoordinator({ sessionID: s37Session, directory: setup.workspace })
  const s37Coord = { sessionID: s37Session, directory: setup.workspace }
  const batchA = (await recordCoordinatorMessage(store, { sessionID: s37Session, message: { id: "msg_s37_a", role: "user" }, parts: [{ type: "text", text: "Check S37" }], settings })).batch
  setup.controls.promptHook = async (n) => {
    const [active] = await store.tasks({ activeOnly: true })
    if (!active || active.title !== "S37 parent") return
    const inspected = await setup.broker.runner.inspect(active.id)
    const budgets = store.records("budgets")
    await budgets.write(`${active.id}.json`, { ...await budgets.read(`${active.id}.json`),
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_s37_sweep_${n}`, kind: "steps", count: 1 } })
    await writeFile(path.join(active.worktree, "src/api/account.js"), "export const s37 = true\n")
    await runGit(active.worktree, ["commit", "-qam", "feat: s37 item\n\nItems: I1"])
  }
  const parent = await setup.broker.start(s37Coord, {
    agent: "glm-coder", title: "S37 parent", prompt: "Build accounts.\n- Accounts open\n- Accounts close", paths: ["src/api/**"], request: batchA,
  })
  await setup.broker.wait(parent.id)
  await runGit(setup.workspace, ["merge", "--ff-only", parent.branch])
  await mergeTask(store, parent.id)
  setup.controls.promptHook = undefined

  const folder = await mkdtemp(path.join(tmpdir(), "nurel-s37-sweep-registry-"))
  removeLast(t, folder)
  const filename = path.join(folder, "registry.json")
  await writeFile(filename, JSON.stringify(setup.registry))
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(store, s37Session)
  const root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  t.after(() => root.dispose?.())
  const idle = () => root.event({ event: { type: "session.idle", properties: { sessionID: s37Session } } })
  await idle()
  await waitFor(async () => (await readFollowUp(store, parent.id))?.holdBatchID === batchA.batchID)

  // Refill to batch B and fill batch B (1/1) BEFORE the next sweep sees it.
  const batchB = (await recordCoordinatorMessage(store, { sessionID: s37Session, message: { id: "msg_s37_b", role: "user" }, parts: [{ type: "text", text: "/team more" }], settings, command: { action: "more" } })).batch
  const filler = await setup.broker.start(s37Coord, { agent: "glm-coder", title: "Fill batch B", prompt: "Fill slot", request: batchB })
  await setup.broker.wait(filler.id)
  await setup.broker.cancel(s37Coord, filler.id)
  await idle()
  await waitFor(async () => (await readFollowUp(store, parent.id))?.holdBatchID === batchB.batchID)
  const updatedHold = await readFollowUp(store, parent.id)
  assert.equal(updatedHold.status, "held")
  assert.equal(updatedHold.holdReason, "request-cap")
  assert.equal(updatedHold.holdBatchID, batchB.batchID, "sweep advanced holdBatchID to already-full batch B")
  assert.match(updatedHold.note, new RegExp(`Under a later request, start it with workflow_task_start continue_from: "${parent.id}"\\.`))

  // 3. S39: an existing unfinished legacy intent with a persisted request keeps THAT binding even
  // when a later owner turn calls resume with a newer batch; and an older intent without a
  // persisted request saves a genuine owner turn's fallback before starting the successor.
  const newerBatch = (await recordCoordinatorMessage(store, { sessionID, message: { id: "msg_s39_newer", role: "user" }, parts: [{ type: "text", text: "/team build Newer batch" }], settings, command: { action: "build", request: "Newer batch" } })).batch
  setup.controls.reply = (n) => n === 7 ? summaryRefusal(n) : {}
  const s39a = await setup.start({ title: "S39 keep persisted" })
  await setup.broker.wait(s39a.id)
  await records.write(`${s39a.id}.json`, { version: 1, taskID: s39a.id, from: null, recovered: 0, to: null, automatic: false, token: randomUUID(), status: "intent", at: Date.now(), request: ownerBatch })
  await setup.broker.cancel(setup.coordinator, s39a.id, { history: true })
  const kept = await setup.broker.resume(setup.coordinator, s39a.id, { request: newerBatch })
  assert.equal(kept.started, true, kept.reason)
  await setup.broker.wait(kept.taskID)
  assert.equal((await store.task(kept.taskID)).snapshot.request?.batchID, ownerBatch.batchID, "existing intent kept its persisted request instead of moving to later caller's batch")
  await setup.broker.cancel(setup.coordinator, kept.taskID)

  setup.controls.reply = (n) => n === 9 ? summaryRefusal(n) : {}
  const s39b = await setup.start({ title: "S39 save fallback" })
  await setup.broker.wait(s39b.id)
  await records.write(`${s39b.id}.json`, { version: 1, taskID: s39b.id, from: null, recovered: 0, to: null, automatic: false, token: randomUUID(), status: "intent", at: Date.now() })
  await setup.broker.cancel(setup.coordinator, s39b.id, { history: true })
  const savedFallback = await setup.broker.resume(setup.coordinator, s39b.id, { request: newerBatch })
  assert.equal(savedFallback.started, true, savedFallback.reason)
  await setup.broker.wait(savedFallback.taskID)
  assert.equal((await records.read(`${s39b.id}.json`)).request?.batchID, newerBatch.batchID, "older intent without request persisted the owner fallback before starting")
  assert.equal((await store.task(savedFallback.taskID)).snapshot.request?.batchID, newerBatch.batchID)
  await setup.broker.cancel(setup.coordinator, savedFallback.taskID)

  // 4. S45: when an automatic follow-up started by the root sweep fills the final slot (2/2),
  // the sweep emits the request's single exhaustion transition notice.
  const s45Session = "ses_s45_auto_exhaust"
  await store.registerCoordinator({ sessionID: s45Session, directory: setup.workspace })
  const s45Coord = { sessionID: s45Session, directory: setup.workspace }
  const s45Settings = { investigationTaskLimit: 2, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const s45Batch = (await recordCoordinatorMessage(store, { sessionID: s45Session, message: { id: "msg_s45", role: "user" }, parts: [{ type: "text", text: "Auto exhaust" }], settings: s45Settings })).batch
  setup.controls.reply = (n) => ({ id: `msg_s45_reply_${n}` })
  setup.controls.promptHook = async (n) => {
    const [active] = await store.tasks({ activeOnly: true })
    if (!active || active.title !== "S45 parent") return
    const inspected = await setup.broker.runner.inspect(active.id)
    const budgets = store.records("budgets")
    await budgets.write(`${active.id}.json`, { ...await budgets.read(`${active.id}.json`),
      limit: { turn: `${inspected.admission.id}:${inspected.record.token}`, admissionID: inspected.admission.id, assistantID: `msg_s45_reply_${n}`, kind: "steps", count: 1 } })
    await writeFile(path.join(active.worktree, "src/api/account.js"), "export const s45 = true\n")
    await runGit(active.worktree, ["commit", "-qam", "feat: s45 item\n\nItems: I1"])
  }
  const s45Parent = await setup.broker.start(s45Coord, {
    agent: "glm-coder", title: "S45 parent", prompt: "Build accounts.\n- Accounts open\n- Accounts close", paths: ["src/api/**"], request: s45Batch,
  })
  await setup.broker.wait(s45Parent.id)
  await runGit(setup.workspace, ["merge", "--ff-only", s45Parent.branch])
  const s45FollowUp = await mergeTask(store, s45Parent.id)
  setup.controls.promptHook = undefined
  await attachSession(store, s45Session)
  await root.event({ event: { type: "session.idle", properties: { sessionID: s45Session } } })
  const s45Children = async () => (await store.tasks()).filter((task) => task.snapshot.lineage?.key === s45FollowUp.key)
  await waitFor(async () => (await s45Children()).length === 1)
  const [s45Child] = await s45Children()
  await setup.broker.wait(s45Child.id)
  const s45Notices = async () => (await readTeamLog(store.directory)).filter((entry) => entry.type === "note" && /^Request task limit reached \(2\/2\)\./.test(entry.detail))
  await waitFor(async () => (await s45Notices()).length === 1)
  assert.equal((await s45Notices()).length, 1, "automatic follow-up filling final slot emitted one exhaustion transition notice")
  await setup.broker.cancel(s45Coord, s45Child.id)
})

async function gitIndexRendezvous(t, worktree) {
  const realGit = gitBinary()
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-rendezvous-")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const paused = path.join(dir, "paused")
  const release = path.join(dir, "release")
  const once = path.join(dir, "once")
  const adds = path.join(dir, "adds")
  const script = path.join(dir, "git.sh")
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  await writeFile(script, [
    "#!/bin/sh",
    `if [ "$PWD" = ${quote(worktree)} ]; then`,
    "  seen_add=0",
    '  for arg in "$@"; do',
    '    if [ "$arg" = "add" ]; then seen_add=1; break; fi',
    "  done",
    '  if [ "$seen_add" = "1" ]; then',
    `    printf 'add\\n' >> ${quote(adds)}`,
    `    if [ ! -f ${quote(once)} ]; then`,
    `      : > ${quote(once)}`,
    `      : > ${quote(paused)}`,
    "      i=0",
    `      while [ ! -f ${quote(release)} ] && [ "$i" -lt 400 ]; do`,
    "        sleep 0.025",
    "        i=$((i + 1))",
    "      done",
    "    fi",
    "  fi",
    "fi",
    `exec ${quote(realGit)} "$@"`,
    "",
  ].join("\n"))
  await chmod(script, 0o755)
  const previous = process.env.NUREL_GIT
  const restore = () => {
    if (previous === undefined) delete process.env.NUREL_GIT
    else process.env.NUREL_GIT = previous
  }
  t.after(async () => {
    await writeFile(release, "cleanup\n").catch(() => {})
    restore()
  })
  process.env.NUREL_GIT = script
  const waitPaused = async (ms = 5000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await readFile(paused).then(() => true, () => false)) return
      await delay(15)
    }
    throw new Error("Timed out waiting for commitWork to reach its first index write")
  }
  const unblock = () => writeFile(release, "go\n")
  const addCount = () => readFile(adds, "utf8").then((text) => text.split("\n").filter(Boolean).length, () => 0)
  return { waitPaused, unblock, restore, addCount }
}

test("idle stop fallback holds writer ownership across commitWork and defers when another owner or unconfirmed stop is live", async (t) => {
  // Ordering A: idle stop fallback pauses at its first index write; a second broker cannot dispatch a prompt while it holds ownership.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'stop-saved'\n")

    const promptsBefore = setup.calls.filter((call) => call.method === "prompt").length
    const rendezvous = await gitIndexRendezvous(t, idle.worktree)
    const stopping = setup.broker.stop(setup.coordinator, task.id, "redirect work")
    t.after(async () => { await rendezvous.unblock().catch(() => {}); await stopping.catch(() => {}) })
    await rendezvous.waitPaused()

    const { createTeamBroker } = await import(`${moduleURL}?stop-race=${randomUUID()}`)
    const secondBroker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry,
      bootstrap: async () => {}, discoveryFetch: async () => assert.fail("no discovery") })
    const competing = await secondBroker.execute(task.id, { kind: "mail", text: "Competing turn while stop saves" })
    assert.equal(competing.started, false, "second broker must not dispatch a coder turn while stop fallback holds writer ownership")
    assert.equal(setup.calls.filter((call) => call.method === "prompt").length, promptsBefore, "no native prompt dispatched during stop fallback save")

    await rendezvous.unblock()
    const result = await stopping
    rendezvous.restore()
    assert.equal(result.stopped, true, result.reason ?? result.detail)
    assert.match(result.detail, /^Stopped by main \(redirect work\)\. NurelCode committed its uncommitted work as WIP [a-f0-9]{12}/)
    const after = await setup.broker.store.task(task.id)
    assert.equal(after.phase, "stopped")
    const git = (args) => runGit(setup.workspace, args).then((out) => out.toString().trim())
    const tip = await git(["rev-parse", after.branch])
    assert.equal(await git(["rev-parse", `${tip}^`]), task.baseCommit, "exactly one WIP commit preserved")
    assert.equal(await git(["show", `${after.branch}:src/api/account.js`]), "export const account = 'stop-saved'")
    const runner = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(runner.status, "idle", "save-only claim released cleanly after publication")
    assert.equal(runner.saveOnly, undefined)
  }

  // Ordering B: a live competing owner or unresolved native stop is held first; stop fallback defers without staging, committing or overwriting state.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    const { createTeamBroker } = await import(`${moduleURL}?stop-busy=${randomUUID()}`)
    const secondBroker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry,
      bootstrap: async () => {}, discoveryFetch: async () => assert.fail("no discovery") })
    const held = await secondBroker.runner.acquire(task.id)
    assert.equal(held.acquired, true)
    t.after(() => secondBroker.runner.release(held.ticket).catch(() => {}))
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'competing-owner'\n")

    const deferred = await setup.broker.stop(setup.coordinator, task.id, "stop while competing owner runs")
    assert.equal(deferred.stopped, false)
    assert.equal(deferred.deferred, true)
    assert.equal(deferred.reason, `Task ${task.id}'s coder runs in another NurelCode process; stop it there`)
    assert.doesNotMatch(deferred.reason, /writer owner|native stop|ownership|deferred/i)
    assert.equal((await setup.broker.store.task(task.id)).phase, idle.phase, "deferred stop must not overwrite task phase")
    assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), task.baseCommit, "nothing committed on deferral")
    assert.equal((await runGit(idle.worktree, ["diff", "--cached", "--name-only"])).toString().trim(), "", "nothing staged on deferral")
    assert.equal((await setup.broker.runner.inspect(task.id)).record.token, held.ticket.token, "competing owner claim preserved")
    await secondBroker.runner.release(held.ticket)

    // Save-in-flight deferral uses main's words and names the next step.
    const saveHeld = await secondBroker.runner.acquireSave(task.id)
    assert.equal(saveHeld.acquired, true)
    t.after(() => secondBroker.runner.releaseSave(saveHeld.ticket).catch(() => {}))
    const duringSave = await setup.broker.stop(setup.coordinator, task.id, "stop while saving")
    assert.equal(duringSave.stopped, false)
    assert.equal(duringSave.deferred, true)
    assert.equal(duringSave.reason, `NurelCode is saving task ${task.id}'s work right now; nothing was stopped. Call workflow_task_stop again in a few seconds.`)
    assert.doesNotMatch(duringSave.reason, /writer owner|native stop|ownership|deferred/i)
    await secondBroker.runner.releaseSave(saveHeld.ticket)

    // Unresolved nativeStop on a retained live active owner (normal post-abort retention) returns the unconfirmed-stop wording.
    const retained = await secondBroker.runner.acquire(task.id)
    assert.equal(retained.acquired, true)
    t.after(() => secondBroker.runner.release(retained.ticket).catch(() => {}))
    await secondBroker.runner.markStop(retained.ticket, { status: "unconfirmed", detail: "abort pending" })
    const unresolved = await setup.broker.stop(setup.coordinator, task.id, "stop while native stop unresolved")
    assert.equal(unresolved.stopped, false)
    assert.equal(unresolved.deferred, true)
    assert.equal(unresolved.reason, `Task ${task.id}'s coder has not confirmed an earlier stop (abort pending); nothing was changed. workflow_task_status re-checks it; call workflow_task_stop again once it shows stopped or interrupted.`)
    assert.doesNotMatch(unresolved.reason, /writer owner|native stop|ownership|deferred/i)
    assert.equal((await setup.broker.store.task(task.id)).phase, idle.phase)
    assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), task.baseCommit)
    assert.equal((await setup.broker.runner.inspect(task.id)).record.token, retained.ticket.token, "retained active unconfirmed-stop claim preserved")
    await secondBroker.runner.markStop(retained.ticket, { status: "confirmed", detail: "now idle" })
    await secondBroker.runner.release(retained.ticket)
  }
})

test("completion replay holds writer ownership across banking, defers when a newer writer owns the task, and preserves cancelled-task saves", async (t) => {
  // Ordering A: replay of an unbanked completed input pauses at its first index write; a second broker cannot dispatch while it holds ownership.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    assert.equal(await setup.broker.store.records("banks").read(`${task.id}.json`), undefined, "clean turn end left no bank record")
    // Simulate uncommitted work left unbanked from that completed unsubmitted turn.
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'replayed-bank'\n")

    const promptsBefore = setup.calls.filter((call) => call.method === "prompt").length
    const rendezvous = await gitIndexRendezvous(t, idle.worktree)
    const replaying = setup.broker.status(setup.coordinator, task.id)
    t.after(async () => { await rendezvous.unblock().catch(() => {}); await replaying.catch(() => {}) })
    await rendezvous.waitPaused()

    const { createTeamBroker } = await import(`${moduleURL}?replay-race=${randomUUID()}`)
    const secondBroker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry,
      bootstrap: async () => {}, discoveryFetch: async () => assert.fail("no discovery") })
    const competing = await secondBroker.execute(task.id, { kind: "mail", text: "Competing turn during completion replay" })
    assert.equal(competing.started, false, "second broker must not dispatch a coder turn while completion replay holds writer ownership")
    assert.equal(setup.calls.filter((call) => call.method === "prompt").length, promptsBefore)
    assert.equal((await setup.broker.store.records("banks").read(`${task.id}.json`))?.status, "intent")

    await rendezvous.unblock()
    await replaying
    rendezvous.restore()

    const git = (args) => runGit(setup.workspace, args).then((out) => out.toString().trim())
    const tip = await git(["rev-parse", idle.branch])
    assert.equal(await git(["rev-parse", `${tip}^`]), task.baseCommit, "exactly one banked commit")
    assert.equal(await git(["show", `${idle.branch}:src/api/account.js`]), "export const account = 'replayed-bank'")
    const receipt = await setup.broker.store.records("banks").read(`${task.id}.json`)
    assert.equal(receipt.status, "done")
    assert.equal(receipt.saved.commit, tip)
    const runner = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(runner.status, "idle", "save-only claim released after bank receipt publication")
    assert.equal(runner.saveOnly, undefined)
  }

  // Ordering B: a competing writer owns the task first; completion replay defers without staging, committing or recording a completed bank.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    const { createTeamBroker } = await import(`${moduleURL}?replay-busy=${randomUUID()}`)
    const secondBroker = await createTeamBroker({ workspace: setup.workspace, client: setup.client, readRegistry: async () => setup.registry,
      bootstrap: async () => {}, discoveryFetch: async () => assert.fail("no discovery") })
    const held = await secondBroker.runner.acquire(task.id)
    assert.equal(held.acquired, true)
    t.after(() => secondBroker.runner.release(held.ticket).catch(() => {}))
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'competing-bank'\n")

    await setup.broker.status(setup.coordinator, task.id)
    assert.equal(await setup.broker.store.records("banks").read(`${task.id}.json`), undefined, "deferred replay writes no bank intent or receipt")
    assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), task.baseCommit, "deferred replay commits nothing")
    assert.equal((await runGit(idle.worktree, ["diff", "--cached", "--name-only"])).toString().trim(), "", "deferred replay stages nothing")
    assert.equal((await setup.broker.runner.inspect(task.id)).record.token, held.ticket.token, "competing owner claim preserved")
    await secondBroker.runner.release(held.ticket)
  }

  // Cancelled-task preservation: normal runner acquisition rejects ended tasks, but cancel still saves uncommitted work through a save-only reservation.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'cancelled-saved'\n")
    const cancelled = await setup.broker.cancel(setup.coordinator, task.id)
    assert.equal(cancelled.cancelled, true)
    assert.ok(cancelled.saved?.commit, "cancelled task preserved uncommitted work")
    assert.equal((await runGit(setup.workspace, ["show", `${idle.branch}:src/api/account.js`])).toString().trim(), "export const account = 'cancelled-saved'")
    const runner = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(runner.status, "idle")
    assert.equal(runner.saveOnly, undefined)
  }

  // A save-only reservation carrying prior confirmed nativeStop survives same-process status() probes and rejects native stop mutation/release.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    const runners = setup.broker.store.records("runners")
    const prior = await runners.read(`${task.id}.json`)
    await runners.write(`${task.id}.json`, { ...prior, nativeStop: { status: "confirmed", detail: "prior confirmed stop", at: Date.now() } })
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'confirmed-stop-save'\n")

    const rendezvous = await gitIndexRendezvous(t, idle.worktree)
    const replaying = setup.broker.status(setup.coordinator, task.id)
    t.after(async () => { await rendezvous.unblock().catch(() => {}); await replaying.catch(() => {}) })
    await rendezvous.waitPaused()

    const held = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(held.status, "active")
    assert.equal(held.saveOnly, true)
    assert.equal(held.nativeStop?.status, "confirmed")

    // Calling status() in the same process must not release or corrupt the in-flight save reservation.
    await setup.broker.status(setup.coordinator, task.id)
    const stillHeld = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(stillHeld.token, held.token, "same-process status() must preserve the live save token")
    assert.equal(stillHeld.status, "active")
    assert.equal(stillHeld.saveOnly, true)

    // Native stop mutation and native release entry points must reject a save-only token.
    const saveTicket = { taskID: task.id, token: held.token }
    await assert.rejects(setup.broker.runner.markStop(saveTicket, { status: "confirmed", detail: "forged" }), /different runner owner/)
    await assert.rejects(setup.broker.runner.release(saveTicket), /different owner or token/)
    await assert.rejects(setup.broker.runner.releaseConfirmedStop(saveTicket), /different runner execution/)

    await rendezvous.unblock()
    await replaying
    rendezvous.restore()

    const receipt = await setup.broker.store.records("banks").read(`${task.id}.json`)
    assert.equal(receipt.status, "done")
    assert.ok(receipt.saved.commit)
    const after = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(after.status, "idle")
    assert.equal(after.saveOnly, undefined)
    assert.equal(after.nativeStop?.status, "confirmed")
  }

  // A failed save-reservation restore write exposes the error, retains local ownership, and retries cleanly without a second Git write.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'retry-release-save'\n")

    const runnersDir = path.join(setup.broker.store.directory, "runners")
    t.after(() => chmod(runnersDir, 0o755).catch(() => {}))
    const rendezvous = await gitIndexRendezvous(t, idle.worktree)
    const replaying = setup.broker.status(setup.coordinator, task.id)
    t.after(async () => { await chmod(runnersDir, 0o755).catch(() => {}); await rendezvous.unblock().catch(() => {}); await replaying.catch(() => {}) })
    await rendezvous.waitPaused()

    const held = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(held.saveOnly, true)
    // Fail the restore write in releaseSave after commitWork and receipt publication succeed.
    await chmod(runnersDir, 0o555)
    await rendezvous.unblock()
    const failedStatus = await replaying
    assert.ok(failedStatus.execution.cleanupError, "failed save-reservation release must be exposed")
    const receipt = await setup.broker.store.records("banks").read(`${task.id}.json`)
    assert.equal(receipt.status, "done")
    assert.ok(receipt.saved.commit)
    const stillActive = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(stillActive.token, held.token, "failed restore leaves exact token durable for owner retry")
    assert.equal(stillActive.status, "active")
    assert.equal(stillActive.saveOnly, true)
    assert.equal(await rendezvous.addCount(), 1, "first save ran one git add")

    // Restore write permission and trigger two concurrent status() retries: shared per-token release
    // succeeds cleanly, leaves no residual cleanupError on the next call, and performs zero second Git writes.
    await chmod(runnersDir, 0o755)
    const [firstRetry, secondRetry] = await Promise.all([
      setup.broker.status(setup.coordinator, task.id),
      setup.broker.status(setup.coordinator, task.id),
    ])
    const followUp = await setup.broker.status(setup.coordinator, task.id)
    rendezvous.restore()
    for (const observed of [firstRetry, secondRetry, followUp]) {
      assert.equal(observed.execution.cleanupError, undefined)
      assert.equal(observed.execution.runner, "idle")
    }
    const restored = (await setup.broker.runner.inspect(task.id)).record
    assert.equal(restored.status, "idle")
    assert.equal(restored.saveOnly, undefined)
    assert.equal(await rendezvous.addCount(), 1, "retrying releaseSave must not perform a second Git write")
    assert.equal((await runGit(setup.workspace, ["rev-parse", idle.branch])).toString().trim(), receipt.saved.commit)
    const reacquired = await setup.broker.runner.acquire(task.id)
    assert.equal(reacquired.acquired, true, "runner is cleanly acquirable after retried save release")
    await setup.broker.runner.release(reacquired.ticket)
  }
})

test("a refused bank still delivers the unsubmitted mail once, and the turn's own ticket saves in a submitted tail", async (t) => {
  // 1. HEAD advances while bank drains an earlier mutator, so bank's ready check skips;
  // notifyCompletion must still deliver main's unsubmitted notice once (deferred only on contended ownership).
  {
    const setup = await fixture(t)
    const drained = Promise.withResolvers()
    setup.controls.promptHook = async () => {
      const [active] = await setup.broker.store.tasks({ activeOnly: true })
      const inspected = await setup.broker.runner.inspect(active.id)
      const file = path.join(active.worktree, "src/api/account.js")
      await writeFile(file, "export const account = 'before-head-move'\n")
      const claims = setup.broker.store.records(`tool-claims/${active.id}`)
      await claims.write(`${"a".repeat(32)}.json`, editClaim(active, inspected))
      void delay(350).then(async () => {
        await writeFile(file, "export const account = 'committed-while-draining'\n")
        await runGit(active.worktree, ["add", "src/api/account.js"])
        await runGit(active.worktree, ["commit", "-qm", "late writer commit"])
        await claims.remove(`${"a".repeat(32)}.json`)
      }).then(drained.resolve, drained.reject)
    }
    const task = await setup.start()
    await setup.broker.wait(task.id)
    await drained.promise
    assert.equal(await setup.broker.store.records("banks").read(`${task.id}.json`), undefined, "refused bank wrote no bank record")
    const findings = async () => (await readInbox(setup.broker.store, await setup.broker.store.actor(setup.coordinator))).messages
      .filter((message) => /ended its turn without submitting a candidate/.test(message.body))
    const first = await findings()
    assert.equal(first.length, 1, "refused bank must not silence main's unsubmitted notice")
    assert.doesNotMatch(first[0].body, /WIP checkpoint/)
    // Replaying status does not duplicate the notice.
    await setup.broker.status(setup.coordinator, task.id)
    assert.equal((await findings()).length, 0)
  }

  // 2. The turn's own runner claim excludes every other writer, so saveWork does not refuse waiting-review in a turn's tail.
  {
    const setup = await fixture(t)
    setup.registry.specialists["glm-coder"].timeoutMs = 2000
    const paused = Promise.withResolvers()
    t.after(() => paused.resolve())
    setup.controls.pause = paused.promise
    const task = await setup.start()
    try {
      await waitFor(async () => setup.controls.boundPrompts === 1)
      const active = await setup.broker.store.task(task.id)
      await writeFile(path.join(active.worktree, "src/api/account.js"), "export const account = 'tail-save'\n")
      await setup.broker.store.transition(active.id, { revision: active.revision, state: "waiting-review", phase: "waiting-review" })
      const result = await setup.broker.wait(task.id)
      assert.doesNotMatch(result.error ?? "", /task is waiting-review/, `turn's own ticket must not be refused for waiting-review: ${result.error}`)
      assert.match(result.error ?? "", /NurelCode committed its uncommitted work as WIP [a-f0-9]{12}/)
      assert.equal((await runGit(setup.workspace, ["show", `${task.branch}:src/api/account.js`])).toString().trim(), "export const account = 'tail-save'")
    } finally { paused.resolve() }
  }

  // 3. Banking on a dead active runner record restores the runner file byte-for-byte unchanged so orphan detection stays intact.
  {
    const setup = await fixture(t)
    const task = await setup.start()
    await setup.broker.wait(task.id)
    const idle = await setup.broker.store.task(task.id)
    const runnerFile = path.join(setup.broker.store.directory, "runners", `${task.id}.json`)
    const prior = await setup.broker.store.records("runners").read(`${task.id}.json`)
    const latest = await setup.broker.runner.latestCompletion(task.id)
    await setup.broker.store.records("runners").write(`${task.id}.json`, { ...prior, status: "active", pid: endedPID(), claimedAt: latest.completedAt + 1000 })
    const bytesBefore = await readFile(runnerFile, "utf8")
    await writeFile(path.join(idle.worktree, "src/api/account.js"), "export const account = 'dead-active-bank'\n")

    const status = await setup.broker.status(setup.coordinator, task.id)
    const receipt = await setup.broker.store.records("banks").read(`${task.id}.json`)
    assert.equal(receipt.status, "done")
    assert.ok(receipt.saved.commit, "uncommitted work banked despite dead active prior record")
    assert.equal(await readFile(runnerFile, "utf8"), bytesBefore, "releaseSave restored the dead active runner record byte-for-byte")
    assert.equal(status.phase, "interrupted", "orphan check still saw the restored dead active runner record")
  }
})

test("adaptive build restores a single slot after integration and releases a held follow-up in the same batch", { timeout: 60000 }, async (t) => {
  const { checkRequestCapacity, readRequestCapStatus } = await import("../src/team-request-cap.js")
  const setup = await ceilingTask(t, async (task) => {
    await writeFile(path.join(task.worktree, "src/api/account.js"), "export const open = () => true\n")
    await runGit(task.worktree, ["commit", "-qam", "feat: accounts open\n\nItems: I1"])
  }, undefined, { adaptiveBuild: true, buildTaskLimit: 1, refill: { build: "human-message" } })
  const store = setup.broker.store
  const batch = setup.task.snapshot.request
  const status = () => readRequestCapStatus(store, setup.coordinator.sessionID)
  assert.equal((await status()).waiting, true)
  assert.equal((await status()).exhausted, false)
  await assert.rejects(checkRequestCapacity(store, batch), /occupied/)
  await runGit(setup.workspace, ["merge", "--ff-only", setup.task.branch])
  await mergeTask(store, setup.task.id)
  setup.controls.promptHook = undefined
  assert.equal((await status()).restored, 1)
  assert.equal((await checkRequestCapacity(store, batch)).remaining, 1)
  const race = await Promise.allSettled([store.claimRequestSlot(batch), store.claimRequestSlot(batch)])
  const won = race.filter((claim) => claim.status === "fulfilled")
  assert.equal(won.length, 1)
  assert.equal(race.find((claim) => claim.status === "rejected").reason.code, "NUREL_REQUEST_CAP")
  assert.equal(await setup.broker.materialise(setup.task.id, { agent: "glm-coder" }), undefined)
  assert.equal((await readFollowUp(store, setup.task.id)).status, "held")
  await store.releaseRequestSlot(batch.batchID, won[0].value)
  const child = await setup.broker.materialise(setup.task.id, { agent: "glm-coder" })
  await setup.broker.wait(child.id)
  assert.deepEqual((await store.task(child.id)).snapshot.request, batch)
  assert.equal((await status()).used, 2)
  assert.equal((await status()).remaining, 0)
  await setup.broker.cancel(setup.coordinator, child.id)
  assert.equal((await status()).exhausted, true)
})

test("a reasoning-only stop gets one action reminder and escalation even though the engine reported success", async (t) => {
  const setup = await fixture(t)
  Object.assign(setup.controls, { finish: "stop", finalParts: [{ type: "reasoning", text: "Planning." }, { type: "text", text: "  " }] })
  const task = await setup.start()
  await setup.broker.wait(task.id)
  const first = await setup.broker.runner.latestCompletion(task.id)
  assert.deepEqual([first.completionOutcome, first.cutOff], ["unsubmitted", "reasoning"])
  const remind = () => setup.broker.store.task(task.id).then((current) => remindUnsubmitted({ store: setup.broker.store, broker: setup.broker, directory: setup.workspace }, current, "code-review", new Set()))
  assert.ok((await remind()).id)
  await setup.broker.wait(task.id)
  await remind()
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 2)
  const coordinator = await setup.broker.store.actor(setup.coordinator)
  assert.match((await readInbox(setup.broker.store, coordinator)).messages.at(-1).body, /stopped twice without a usable answer/)
})
