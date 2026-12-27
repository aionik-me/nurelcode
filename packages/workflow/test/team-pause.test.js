import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { buildConfig } from "../src/config.js"
import { HOST } from "../src/lock.js"
import { readTeamLog } from "../src/team-log.js"
import { readInbox, sendMail } from "../src/team-mail.js"
import pausePlugin from "../src/pause-plugin.js"
import userWaitingPlugin from "../src/user-waiting-plugin.js"
import { userWaiting } from "../src/user-waiting.js"
import { parseTeamCommand } from "../src/pause.js"
import { attachSession } from "../src/team-attach.js"
import { createTeamBroker } from "../src/team-broker.js"
import { teamStore } from "../src/team-store.js"
import { createPauseController, pauseHolds, pauseLabel, pauseTeam, readTeamPause, refuseWhilePaused, resumeTeam, waitWhilePaused, wrapUpNotice } from "../src/team-pause.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { reviewTask } from "./fixtures/review-task.js"
import { createReviewExecution } from "../src/team-review-execution.js"

const launched = (workspace) => buildConfig(teamRegistry(), "/tmp/registry.json", workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
const git = (cwd, ...args) => {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
  if (result.status) throw new Error(result.stderr)
  return result.stdout.trim()
}

// The fixture's coder worktree as a real checkout with one commit, so what a paused coder leaves
// (a commit, uncommitted changes) is read from git.
async function checkout(task) {
  git(task.worktree, "init", "-q")
  await writeFile(path.join(task.worktree, "api.js"), "export const api = 1\n")
  git(task.worktree, "add", "api.js")
  git(task.worktree, "commit", "-q", "-m", "base")
}

// A coder turn this process runs, as the broker's runner record has it.
const running = (store, task, status = "active") => store.records("runners").write(`${task.id}.json`, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest,
  status, token: randomUUID(), pid: process.pid, host: HOST, claimedAt: Date.now(), setupDeadlineAt: Date.now() + 60000, nextSequence: 2, activeAdmissionID: null, sessionIntent: null })

test("parses /team pause and /team resume, with only the first line as the command", () => {
  assert.deepEqual(parseTeamCommand("/team pause GPU maintenance tonight"), { action: "pause", reason: "GPU maintenance tonight" })
  assert.deepEqual(parseTeamCommand("/team pause"), { action: "pause", reason: undefined })
  assert.deepEqual(parseTeamCommand("/team resume\nand go on"), { action: "resume" })
  for (const text of ["/team", "/pause 3", "team pause", "/team stop", undefined]) assert.equal(parseTeamCommand(text), undefined, String(text))
})

test("while the team pauses only a coder still wrapping up may call its model; paused, nothing but main does", () => {
  const record = { state: "pausing", tasks: { "task-a": { status: "wrapping-up" }, "task-b": { status: "paused" } } }
  assert.equal(pauseHolds(record, { role: "coder", taskID: "task-a" }), false)
  assert.equal(pauseHolds(record, { role: "coder", taskID: "task-b" }), true)
  assert.equal(pauseHolds(record, { role: "coder", taskID: "task-new" }), true, "a coder the root has not looked at yet waits")
  assert.equal(pauseHolds(record, { role: "reviewer", taskID: "task-c" }), false, "a running review finishes while the team pauses")
  for (const role of ["coder", "reviewer", "council"]) assert.equal(pauseHolds({ ...record, state: "paused" }, { role, taskID: "task-a" }), true, role)
  assert.equal(pauseHolds({ ...record, state: "paused" }, { role: "coordinator" }), false, "main answers the user")
  assert.equal(pauseHolds({ ...record, state: "resuming" }, { role: "coder", taskID: "task-b" }), false)
  assert.equal(pauseHolds(undefined, { role: "coder", taskID: "task-b" }), false)
})

test("a paused team starts no task, resumes no coder and its held model requests wait until the resume", async (t) => {
  const setup = await team(t)
  const prompts = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (request) => { prompts.push(request); return { data: {} } }, prompt: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  await pauseTeam(setup.store, { reason: "GPU maintenance" })
  const context = { sessionID: setup.coordinator.sessionID }
  await assert.rejects(hooks.tool.workflow_task_start.execute({ agent: "auto", title: "More", prompt: "Build more" }, context),
    /The team is (pausing|paused) \(GPU maintenance\): no new task starts until the user resumes it with \/team resume/)
  const resumed = JSON.parse(await hooks.tool.workflow_task_resume.execute({ task_id: setup.task.id }, context))
  assert.equal(resumed.started, false)
  assert.match(resumed.reason, /The team is (pausing|paused)/)
  await assert.rejects(hooks.tool.workflow_task_review.execute({ task_id: setup.task.id, reviewer: "code-review" }, context), /no new review starts/)
  // A model request of the coder waits while the pause holds it, and goes on once the team resumes.
  let released = false
  const waiting = waitWhilePaused(setup.store, { role: "coder", taskID: setup.task.id }).then(() => { released = true })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(released, false, "the coder's model request waits while paused")
  const stopped = new AbortController()
  const abandoned = assert.rejects(waitWhilePaused(setup.store, { role: "coder", taskID: setup.task.id }, stopped.signal), { name: "AbortError" })
  stopped.abort()
  await abandoned
  await resumeTeam(setup.store)
  await waiting
  assert.equal(released, true)
  assert.equal(prompts.length, 0, "nothing woke main")
})

test("a paused team does not retry an interrupted coder or tell main it failed; after the resume the usual retries go on", async (t) => {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The model server went away" })
  const prompts = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (request) => { prompts.push(request); return { data: {} } }, prompt: async () => ({ data: {} }) } }
  await pauseTeam(setup.store, { reason: "outage" })
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  const broker = await createTeamBroker({ workspace: setup.workspace })
  const idle = async () => {
    await attachSession(setup.store, setup.coordinator.sessionID)
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
    await broker.wait(setup.task.id)
  }
  const attempts = async () => (await readTeamLog(path.join(setup.workspace, ".nurel", "team"))).filter((entry) => entry.type === "note" && /root (resumed|could not resume) the interrupted task/i.test(entry.detail ?? "")).length
  await idle()
  await idle()
  assert.equal((await readTeamPause(setup.store)).state, "paused", "nothing was running, so the team is paused at once")
  assert.equal((await readTeamPause(setup.store)).tasks[setup.task.id].status, "paused")
  assert.equal(await attempts(), 0, "no retry while paused")
  assert.equal(await setup.store.records("failure-notices").read(`${setup.task.id}.json`), undefined, "main is not told the paused task failed")
  assert.equal(prompts.length, 0, "no wake while paused")
  await resumeTeam(setup.store)
  await idle()
  assert.equal(await readTeamPause(setup.store), undefined, "the resume was carried out")
  assert.equal(await attempts(), 1, "the root's usual retry goes on after the resume")
})

test("a coder at work hears the wrap-up instruction once, with its next tool result", async (t) => {
  const setup = await team(t)
  await checkout(setup.task)
  await running(setup.store, setup.task)
  await pauseTeam(setup.store, { reason: "GPU maintenance" })
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client: {}, broker: {} })
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).tasks[setup.task.id].status, "wrapping-up")
  assert.equal((await readTeamPause(setup.store)).state, "pausing")
  const notice = await wrapUpNotice(setup.store, setup.task.id, "call_1")
  assert.equal(notice, "[Urgent from NurelCode] The team is pausing (GPU maintenance). Finish the step in progress, commit your work with workflow_task_commit — WIP is fine, say what's left in the commit message — then stop and wait. If you changed nothing, just stop. Do not request a review or start anything new; you hear when the team resumes.")
  assert.equal(await wrapUpNotice(setup.store, setup.task.id, "call_1"), notice, "the same tool call reads it again on a retry")
  assert.equal(await wrapUpNotice(setup.store, setup.task.id, "call_2"), undefined, "a later tool call does not repeat it")
  // It commits its work and ends its turn: the team is paused, its card says the WIP is committed.
  await writeFile(path.join(setup.task.worktree, "api.js"), "export const api = 2\n")
  git(setup.task.worktree, "commit", "-q", "-am", "wip: api 2; left: tests")
  await running(setup.store, setup.task, "idle")
  await controller.step()
  const record = await readTeamPause(setup.store)
  assert.equal(record.state, "paused")
  assert.equal(record.tasks[setup.task.id].outcome, "committed")
  assert.equal(pauseLabel(record.tasks[setup.task.id]), "paused · WIP committed")
})

test("a coder that does not wrap up in time has its turn stopped and its uncommitted changes kept", async (t) => {
  const setup = await team(t)
  await checkout(setup.task)
  await running(setup.store, setup.task)
  const clock = { now: Date.now() }
  const aborted = []
  const client = { session: { abort: async (request) => { aborted.push(request); await running(setup.store, setup.task, "interrupted") } }, tui: { showToast: async () => {} } }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client, broker: { wait: async () => {}, wake: async () => ({ delivered: false }) }, now: () => clock.now })
  await pauseTeam(setup.store, { wrapUpMs: 180000 })
  await controller.step()
  await writeFile(path.join(setup.task.worktree, "api.js"), "export const api = 'half done'\n")
  clock.now += 170000
  await controller.step()
  assert.equal(aborted.length, 0, "not stopped within its wrap-up time")
  clock.now += 20000
  await controller.step()
  assert.deepEqual(aborted, [{ path: { id: "ses_coder" }, query: { directory: setup.task.worktree } }])
  const record = await readTeamPause(setup.store)
  assert.equal(record.state, "paused")
  const entry = record.tasks[setup.task.id]
  assert.deepEqual({ status: entry.status, stopped: entry.stopped, dirty: entry.dirty, outcome: entry.outcome }, { status: "paused", stopped: true, dirty: true, outcome: "uncommitted" })
  assert.equal(pauseLabel(record.tasks[setup.task.id]), "paused · stopped, changes kept in worktree")
  assert.equal(await readFile(path.join(setup.task.worktree, "api.js"), "utf8"), "export const api = 'half done'\n", "nothing is discarded")
  assert.equal(git(setup.task.worktree, "status", "--porcelain"), "M api.js")
})

test("a pause another process records starts the root's pass at once; with no pause, a root's start starts none", async (t) => {
  const setup = await team(t)
  const calls = []
  const client = { session: { status: async () => { calls.push(performance.now()); return { data: {} } }, promptAsync: async () => ({ data: {} }), prompt: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  // Over two polls of the pause folder's watcher (500 ms), well inside the ten-second sweep.
  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.equal(calls.length, 0, "a missing pause folder is no pause: watching it starts no pass")
  const paused = performance.now()
  await pauseTeam(await teamStore(setup.workspace), { reason: "maintenance" })
  for (let wait = 0; !calls.length && wait < 100; wait++) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(calls[0] - paused < 5000, "the pause folder's watcher started a pass before the ten-second sweep")
})

// The team's emergency stop once refused with a bare SyntaxError when the registry was mid-edit.
test("nurelcode team pause stops the team with a registry that is not JSON", async (t) => {
  const setup = await team(t)
  const registry = path.join(setup.workspace, "registry.json")
  for (const text of ["{\"team\": {", "null"]) {
    await writeFile(registry, text)
    const cli = spawnSync(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--registry", registry, "--workspace", setup.workspace, "team", "pause"], { encoding: "utf8" })
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(cli.stdout, /Team paus/)
  }
  assert.ok(["pausing", "paused"].includes((await readTeamPause(setup.store)).state))
})

test("the pause survives a restart: a new store and root read it and keep the team paused", async (t) => {
  const setup = await team(t)
  await pauseTeam(setup.store, { reason: "maintenance" })
  await createPauseController({ store: setup.store, directory: setup.workspace }).step()
  const restarted = await teamStore(setup.workspace)
  const record = await readTeamPause(restarted)
  assert.equal(record.state, "paused")
  assert.equal(record.reason, "maintenance")
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }), prompt: async () => ({ data: {} }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => hooks.dispose?.())
  await assert.rejects(hooks.tool.workflow_task_start.execute({ agent: "auto", title: "More", prompt: "Build more" }, { sessionID: setup.coordinator.sessionID }), /The team is paused \(maintenance\)/)
  assert.deepEqual((await pauseTeam(restarted, { reason: "again" })).already, true, "a second pause keeps the first")
})

test("the resume sends each paused coder on from its last commit, gives a first pass its paused time back and tells main what was in flight", async (t) => {
  const setup = await team(t)
  await checkout(setup.task)
  await running(setup.store, setup.task)
  const clock = { now: Date.now() }
  const resumes = []
  const wakes = []
  const broker = { wait: async () => {}, resume: async (identity, id) => { resumes.push({ identity, id }); return { started: true } }, wake: async (id, input) => { wakes.push({ id, input }); return { delivered: true } } }
  const client = { session: { abort: async () => {
    await running(setup.store, setup.task, "interrupted")
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state: task.state, phase: "interrupted", lastError: "Aborted" })
  } }, tui: { showToast: async () => {} } }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client, broker, now: () => clock.now })
  // The coder works in a time window (src/team-budget.js), which the pause must not use up either.
  const runningTask = await setup.store.task(setup.task.id)
  const window = { start: Date.now(), endsAt: Date.now() + 600000, head: "h", files: "f", warned: false }
  await setup.store.records("budgets").write(`${setup.task.id}.json`, { version: 1, taskID: setup.task.id, snapshotDigest: runningTask.snapshotDigest, window })
  await pauseTeam(setup.store, { reason: "GPU maintenance", wrapUpMs: 60000 })
  await controller.step()
  await writeFile(path.join(setup.task.worktree, "api.js"), "export const api = 3\n")
  git(setup.task.worktree, "commit", "-q", "-am", "wip: api 3; left: docs")
  clock.now += 61000
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).state, "paused")
  const before = (await setup.store.task(setup.task.id)).deadlineAt
  clock.now += 3600000
  await resumeTeam(setup.store)
  await controller.step()
  assert.equal(await readTeamPause(setup.store), undefined)
  assert.deepEqual(resumes, [{ identity: { sessionID: "ses_coord", directory: setup.workspace }, id: setup.task.id }], "the stopped turn resumes")
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0].id, setup.task.id)
  const mail = await readInbox(setup.store, setup.coder)
  assert.match(mail.messages[0].body, /^The team resumed after the pause \(GPU maintenance\)\. Continue your task from your last commit \([a-f0-9]{12}\) and your worktree as it is/)
  const after = await setup.store.task(setup.task.id)
  assert.ok(after.deadlineAt - before >= 3600000, "the pause did not count against a first pass")
  const credited = (await setup.store.records("budgets").read(`${setup.task.id}.json`)).window
  assert.ok(credited.endsAt - window.endsAt >= 3600000, "nor against its time window")
  const notice = await readInbox(setup.store, setup.coordinator)
  assert.match(notice.messages[0].body, /^The team resumed after the pause \(GPU maintenance\), which lasted 6\d min\. In flight when it paused:\n- glm-coder · API \(task-[a-f0-9]{32}\): stopped at the wrap-up time limit, WIP committed; it continues from its last commit; the pause did not count against its time$/)
})

test("an outage of every server the team uses pauses the team, and the team resumes once a server answers", async (t) => {
  const setup = await team(t)
  const port = await new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)) }) })
  const registry = teamRegistry()
  registry.providers.lan.baseURL = `http://127.0.0.1:${port}/v1`
  registry.team = { ...registry.team, outageMinutes: 2 }
  const clock = { now: Date.now() }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client: {}, broker: {}, now: () => clock.now })
  await controller.watchOutage(registry)
  assert.equal(await readTeamPause(setup.store), undefined, "a short outage pauses nothing")
  clock.now += 125000
  await controller.watchOutage(registry)
  const paused = await readTeamPause(setup.store)
  assert.equal(paused?.by, "auto")
  assert.equal(paused.reason, "every model server the team uses has been unreachable for 2 min")
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).state, "paused")
  const server = createServer((request, response) => response.writeHead(401).end()).listen(port, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { if (server.listening) server.close() })
  clock.now += 31000
  await controller.watchOutage(registry)
  assert.equal((await readTeamPause(setup.store)).state, "resuming", "the server answered, so the outage's pause resumes")
  await controller.step()
  assert.equal(await readTeamPause(setup.store), undefined)
  // A pause the user asked for is never ended by the outage watch.
  await pauseTeam(setup.store, { reason: "user's own" })
  clock.now += 31000
  await controller.watchOutage(registry)
  assert.equal((await readTeamPause(setup.store)).reason, "user's own")
  assert.notEqual((await readTeamPause(setup.store)).state, "resuming")
  registry.team.autoPause = false
  await resumeTeam(setup.store)
  await controller.step()
  server.close()
  clock.now += 600000
  await controller.watchOutage(registry)
  clock.now += 600000
  await controller.watchOutage(registry)
  assert.equal(await readTeamPause(setup.store), undefined, "with autoPause off an outage pauses nothing")
})

test("an outage's own pause leaves a coder waiting out the outage alone, stops new work, and lifts by itself within seconds of a server answering; the user's pause takes over", async (t) => {
  const setup = await team(t)
  await checkout(setup.task)
  await running(setup.store, setup.task)
  // The coder's turn waits out the outage, as its broker records it (src/team-broker.js).
  await setup.store.records("outages").write(`${setup.task.id}.json`, { version: 1, taskID: setup.task.id, pid: process.pid, host: HOST, model: "lan/glm", name: "glm", since: Date.now() })
  const port = await new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)) }) })
  const registry = teamRegistry()
  registry.providers.lan.baseURL = `http://127.0.0.1:${port}/v1`
  registry.team = { ...registry.team, outageMinutes: 2 }
  const clock = { now: Date.now() }
  const aborted = []
  const resumes = []
  const wakes = []
  const broker = { wait: async () => {}, resume: async (identity, id) => { resumes.push(id); return { started: true } }, wake: async (id) => { wakes.push(id); return { delivered: true } } }
  const client = { session: { abort: async (request) => { aborted.push(request) } }, tui: { showToast: async () => {} } }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client, broker, now: () => clock.now, returnMs: 100 })
  t.after(() => controller.stop())
  await controller.watchOutage(registry)
  clock.now += 125000
  await controller.watchOutage(registry)
  assert.equal((await readTeamPause(setup.store))?.by, "auto")
  await controller.step()
  const paused = await readTeamPause(setup.store)
  assert.equal(paused.state, "paused", "a coder waiting out the outage is nothing to wind down")
  assert.deepEqual([paused.tasks[setup.task.id].status, paused.tasks[setup.task.id].outage], ["held", true])
  assert.equal(pauseLabel(paused.tasks[setup.task.id]), "paused · waiting for its model")
  // Its turn is not stopped, however long the wrap-up time; it is not told to commit and stop.
  clock.now += 600000
  await controller.step()
  assert.deepEqual([aborted.length, wakes.length], [0, 0])
  // New work stays blocked, and the coder's next request waits for the resume.
  await assert.rejects(refuseWhilePaused(setup.store, "no new task starts"), /The team is paused \(every model server the team uses has been unreachable for 2 min\)/)
  assert.equal(pauseHolds(paused, { role: "coder", taskID: setup.task.id }), true)
  // A server answers again: the pause lifts by itself, with no sweep and no one's resume.
  const server = createServer((request, response) => response.writeHead(401).end()).listen(port, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { if (server.listening) server.close() })
  const back = Date.now()
  while (await readTeamPause(setup.store) && Date.now() - back < 5000) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(await readTeamPause(setup.store), undefined, `lifted and carried out ${Date.now() - back} ms after the server answered`)
  assert.ok(Date.now() - back < 2000, `within seconds: ${Date.now() - back} ms`)
  assert.deepEqual([resumes.length, wakes.length], [0, 0], "its own turn goes on from its wait: nothing resumed, no mail")
  // Interrupted meanwhile (a stop), it is resumed from its session at the resume.
  server.close()
  await once(server, "close")
  clock.now += 31000
  await controller.watchOutage(registry)
  clock.now += 125000
  await controller.watchOutage(registry)
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).tasks[setup.task.id].outage, true)
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: task.state, phase: "interrupted", lastError: "Stopped" })
  // The user's pause over it is the user's: no server answering ends it.
  const taken = await pauseTeam(setup.store, { reason: "GPU maintenance" })
  assert.deepEqual([taken.record.by, taken.record.reason], ["user", "GPU maintenance"])
  const again = createServer((request, response) => response.writeHead(401).end()).listen(port, "127.0.0.1")
  await once(again, "listening")
  t.after(() => { if (again.listening) again.close() })
  await new Promise((resolve) => setTimeout(resolve, 500))
  clock.now += 31000
  await controller.watchOutage(registry)
  assert.equal((await readTeamPause(setup.store)).state, "paused", "only the user's resume ends it")
  await resumeTeam(setup.store)
  await controller.step()
  assert.equal(await readTeamPause(setup.store), undefined)
  assert.deepEqual(resumes, [setup.task.id], "the interrupted coder resumes from its session")
  assert.equal(wakes.length, 0)
})

test("a [Team] wake is NurelCode's own: it releases no held /pause and is not the user writing, and /team pause is no go-ahead either", async (t) => {
  const setup = await team(t)
  await sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body: "Blocked on the schema" }, { noticeTask: setup.task.id })
  await attachSession(setup.store, setup.coordinator.sessionID)
  const prompts = []
  const plan = [{ content: "Add the form", status: "completed", priority: "high" }, { content: "Wire the API", status: "pending", priority: "high" }]
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (request) => { prompts.push(request); return { data: {} } }, prompt: async () => ({ data: {} }),
    todo: async () => ({ data: plan }) }, tui: { showToast: async () => {} } }
  const root = await teamEventPlugin({ directory: setup.workspace, client }, launched(setup.workspace))
  t.after(() => root.dispose?.())
  await root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  assert.match(prompts[0]?.body.parts[0].text ?? "", /^\[Team\] An urgent NurelCode notice\. /, "the idle coordinator was woken")
  const sessionID = setup.coordinator.sessionID
  const pauses = await pausePlugin({ directory: setup.workspace, client }, { workspace: setup.workspace, coordinator: "nurel" })
  const deliver = async (parts) => {
    const output = { message: { id: `msg_${randomUUID()}`, role: "user", agent: "nurel" }, parts: structuredClone(parts) }
    await pauses["chat.message"]({ agent: "nurel", sessionID, messageID: output.message.id }, output)
    return output.parts.filter((part) => part.synthetic).map((part) => part.text).join("\n")
  }
  const tool = (name, args = {}) => pauses["tool.execute.before"]({ tool: name, sessionID, callID: `call_${randomUUID()}` }, { args })
  await deliver([{ type: "text", text: "/pause wire the api" }])
  await assert.rejects(tool("todowrite", { todos: plan.map((todo) => todo.content === "Wire the API" ? { ...todo, status: "in_progress" } : todo) }), /Paused before "Wire the API"/)
  // The wake reaches main as its runtime stores it: a user message of NurelCode's synthetic text.
  assert.doesNotMatch(await deliver(prompts[0].body.parts), /may start now/)
  await assert.rejects(tool("edit"), /Paused before "Wire the API"/, "the wake released nothing")
  assert.doesNotMatch(await deliver([{ type: "text", text: "/team pause maintenance" }]), /may start now/)
  await assert.rejects(tool("edit"), /Paused before "Wire the API"/, "/team pause released nothing")
  // Nor is the wake the user writing, which would end main's waits and stop a cut reply's continuation.
  const waiting = await userWaitingPlugin({}, { coordinator: "nurel" })
  await waiting["chat.message"]({ agent: "nurel", sessionID: "ses_waiting" }, { message: { id: "msg_wake", role: "user", agent: "nurel" }, parts: structuredClone(prompts[0].body.parts) })
  assert.equal(userWaiting("ses_waiting").aborted, false)
  await waiting["chat.message"]({ agent: "nurel", sessionID: "ses_waiting" }, { message: { id: "msg_user", role: "user", agent: "nurel" }, parts: [{ type: "text", text: "go on" }] })
  assert.equal(userWaiting("ses_waiting").aborted, true)
  // The user's own reply is still the go-ahead.
  assert.match(await deliver([{ type: "text", text: "Tested it, go ahead" }]), /That step may start now/)
  await tool("edit")
})

// A coder that submitted just before the team paused: its review was admitted and its runner sets up
// the review checkout while the task still waits for review. Held as it stood, the team was paused
// under it, and the review then prompted its reviewer, whose model requests waited out the pause
// while the review's own time ran.
test("a review admitted before the pause and still setting up is wound down as a running review, so the team is not paused under it", async (t) => {
  const setup = await reviewTask(t)
  const execution = createReviewExecution(setup.store)
  const claim = await execution.acquire(setup.review.id)
  t.after(() => execution.release(claim.ticket, { interrupted: true }).catch(() => {}))
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  await pauseTeam(setup.store, { reason: "GPU maintenance" })
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client: {}, broker: {} })
  await controller.step()
  const pausing = await readTeamPause(setup.store)
  assert.deepEqual([pausing.state, pausing.tasks[setup.task.id].status, pausing.tasks[setup.task.id].reviewID], ["pausing", "reviewing", setup.review.id])
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).state, "pausing", "still winding down while its runner sets up")
  await execution.release(claim.ticket, { interrupted: true })
  await controller.step()
  const paused = await readTeamPause(setup.store)
  assert.deepEqual([paused.state, paused.tasks[setup.task.id].status], ["paused", "held"])
})
