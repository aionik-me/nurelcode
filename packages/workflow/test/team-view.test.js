import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { readTeamView, teamTaskLabel, teamTaskSummary, formatTeamTask } from "../src/team-view.js"
import { sendMail } from "../src/team-mail.js"
import { laneFile } from "../src/team-transport.js"
import { enqueueIntegration } from "../src/team-integration-queue.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { readLockDiagnostics } from "../src/lock.js"
import { withFileCalls } from "./fixtures/file-calls.js"
import { readStanding } from "../src/team-standing.js"
import { attachSession, claimTakeovers, detachSession, finishTakeover, requestTakeover } from "../src/team-attach.js"
import { earlierHolders } from "../src/ui/earlier-model.js"
import { removeLast } from "./fixtures/remove-last.js"

async function setup(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-view-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  const coordinator = { sessionID: "ses_main", directory }
  await store.registerCoordinator(coordinator)
  const create = async (agent = "backend", identity = coordinator) => {
    const task = await store.createTask({ snapshot: snapshot(agent), coordinator: identity,
      title: "Implement accounts", prompt: "Implement accounts", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
    await mkdir(task.worktree, { recursive: true })
    return task
  }
  return { directory, store, coordinator, create }
}

async function contents(folder) {
  const entries = []
  for (const item of await readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, item.name)
    // Reading uses the existing store lock; its numbered ownership generations
    // change, but all task/evidence/mail/lane contents must stay byte-identical.
    if (item.isDirectory() && item.name !== "locks") entries.push(...await contents(file))
    if (item.isFile()) entries.push([file, createHash("sha256").update(await readFile(file)).digest("hex")])
  }
  return entries.sort((a, b) => a[0].localeCompare(b[0]))
}

test("a team view reads the whole standing entries without repairing the ledger or taking its store lock again", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  const whole = { at: 1, agent: task.agent, kind: "concern", task: task.id, title: task.title, reason: "Evidence checked in the task", by: repo.coordinator.sessionID }
  await repo.store.records("standing").write("ledger.json", { version: 1, entries: [whole, { at: 2, agent: "incomplete" }] })
  const file = path.join(repo.store.directory, "standing/ledger.json")
  const before = await contents(repo.store.directory)
  const view = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.equal(view.standing[task.agent].score, -1)
  assert.deepEqual(await contents(repo.store.directory), before, "the view changes no team content, including the damaged ledger")
  // This is also the view's locked fallback: reading standing must not wait on its own lock.
  assert.deepEqual(await repo.store.withStoreLock(() => readStanding(repo.store, { setAside: false })), [whole])
  const damaged = await readFile(file, "utf8")
  assert.deepEqual(await readStanding(repo.store), [whole], "the next ordinary reader still repairs it")
  const copies = await readdir(path.join(repo.store.directory, "damaged"))
  assert.equal(copies.length, 1)
  assert.equal(await readFile(path.join(repo.store.directory, "damaged", copies[0]), "utf8"), damaged, "the original bytes stay available")
})

test("view reload uses the saved coder state and frozen destination without changing team files", async (t) => {
  const repo = await setup(t)
  const original = await repo.create()
  const bound = await repo.store.bindSession(original.id, { revision: original.revision, sessionID: "ses_coder" })
  await repo.store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
  const reopened = await teamStore(repo.directory)
  const before = await contents(reopened.directory)
  const view = await readTeamView(reopened, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual(await contents(reopened.directory), before)
  assert.equal(view.tasks.length, 1)
  const row = view.tasks[0]
  assert.deepEqual([row.role, row.state, row.phase, row.sessionID], ["coder", "running", "executing", "ses_coder"])
  assert.deepEqual([row.destination, row.slot, row.context], ["fixture.invalid:8090", 1, 524288])
  assert.match(teamTaskLabel(row), /backend · running/)
  assert.match(formatTeamTask(row), /Branch: nurel-/)
  for (const hidden of ["FIXTURE_KEY", "Frozen backend specialty", "Implement accounts\",\"prompt", "maximumPaths"])
    assert.ok(!JSON.stringify(view).includes(hidden), hidden)
})

test("a view takes no turn of the store lock while nothing writes", async (t) => {
  const repo = await setup(t)
  await repo.create()
  const lock = path.join(repo.store.directory, "locks/store.lock")
  const before = await readLockDiagnostics(lock)
  const view = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.equal(view.tasks.length, 1)
  assert.deepEqual(await readLockDiagnostics(lock), before)
})

test("a view that overlapped a write reads once more, without the lock", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  const racing = { reads: 0 }
  // The write lands while the view reads: the store lock's generation moves under it.
  const store = { ...repo.store, async task(id) {
    if (++racing.reads === 1) {
      const current = await repo.store.task(task.id)
      await repo.store.transition(task.id, { revision: current.revision, state: current.state, counters: { toolCalls: current.counters.toolCalls + 1 } })
    }
    return repo.store.task(id)
  } }
  const view = await readTeamView(store, { sessionID: repo.coordinator.sessionID })
  assert.equal(racing.reads, 2)
  assert.equal(view.tasks[0].counters.toolCalls, 1)
  assert.equal(view.unavailable, 0)
  assert.notEqual((await readLockDiagnostics(path.join(repo.store.directory, "locks/store.lock"))).current.operation, "team.view")
})

test("a view that overlapped writes and found damage is read again, without taking the lock, until the damage is gone", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  const racing = { reads: 0 }
  // The first two reads meet a write and a half-written state; the third meets neither.
  const store = { ...repo.store, async task(id) {
    if (++racing.reads <= 2) {
      const current = await repo.store.task(task.id)
      await repo.store.transition(task.id, { revision: current.revision, state: current.state, counters: { toolCalls: current.counters.toolCalls + 1 } })
      throw new Error("half-written")
    }
    return repo.store.task(id)
  } }
  const view = await readTeamView(store, { sessionID: repo.coordinator.sessionID })
  assert.equal(racing.reads, 3)
  assert.deepEqual([view.unavailable, view.issues, view.tasks[0].counters.toolCalls], [0, [], 2])
  const record = await readLockDiagnostics(path.join(repo.store.directory, "locks/store.lock"))
  assert.ok(![record.current, ...record.recent].some((holder) => holder.operation === "team.view"), "the view never held the lock")
})

test("a corrupt snapshot is reported, never shown as a task", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  await writeFile(path.join(repo.store.directory, "snapshots", `${task.id}.json`), "{broken")
  const view = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.equal(view.tasks.length, 0)
  assert.equal(view.unavailable, 1)
  assert.match(view.issues.join("\n"), /Corrupt JSON team record/)
})

test("the view refuses an escaped task directory before enumerating it", { skip: process.platform === "win32" }, async (t) => {
  const repo = await setup(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-foreign-view-")))
  removeLast(t, outside)
  await rename(path.join(repo.store.directory, "tasks"), path.join(repo.store.directory, "tasks.saved"))
  await symlink(outside, path.join(repo.store.directory, "tasks"), "dir")
  const measured = await withFileCalls(repo.store.directory, async () => {
    await readdir(repo.store.directory) // Positive counter control, delegated to the real filesystem.
    await assert.rejects(readTeamView(repo.store, { sessionID: repo.coordinator.sessionID }), /escaped its workspace/)
  }, ["readdir"])
  assert.equal(measured.calls.readdir, 1, "only the explicit control enumerated a directory")
})

test("view filters other coordinators, caps rows and can retain an explicitly selected terminal task", async (t) => {
  const repo = await setup(t)
  const ended = await repo.create()
  await repo.store.transition(ended.id, { revision: ended.revision, state: "cancelled", phase: "ended", lastError: "No longer needed" })
  const current = await repo.create("frontend")
  const other = { sessionID: "ses_other", directory: repo.directory }
  await repo.store.registerCoordinator(other)
  const foreign = await repo.create("foreign", other)
  const active = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID, taskIDs: [foreign.id] })
  assert.deepEqual(active.tasks.map((row) => row.id), [current.id])
  assert.deepEqual(active.held.map((row) => [row.id, row.agent, row.heldBy]), [[foreign.id, foreign.agent, other.sessionID]], "only whose coder another session holds")
  const retained = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID, taskIDs: [ended.id, ended.id] })
  assert.equal(retained.tasks.length, 2)
  assert.equal(retained.tasks.find((row) => row.id === ended.id).state, "cancelled")
  const capped = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID, taskIDs: [ended.id], limit: 1 })
  assert.equal(capped.tasks.length, 1)
  assert.equal(capped.omitted, 1)
  const newer = await repo.create()
  await repo.store.transition(newer.id, { revision: newer.revision, state: "cancelled", phase: "ended" })
  const priority = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID, taskIDs: [newer.id], limit: 1 })
  assert.equal(priority.tasks[0].id, current.id, "newer terminal history cannot push an older active task out of the view")
  await rm(path.join(repo.store.directory, "archive", `${ended.id}.json`))
  const pruned = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID, taskIDs: [ended.id] })
  assert.deepEqual(pruned.tasks.map((row) => row.id), [current.id], "explicitly pruned history never hides active work")
  await rm(path.join(repo.store.directory, "snapshots", `${current.id}.json`))
  const damaged = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.equal(damaged.tasks.length, 0)
  assert.equal(damaged.unavailable, 1)
  assert.match(damaged.issues[0], new RegExp(`${current.id}.*ENOENT`), "missing evidence stays visible without inventing task state")
})

test("a task this session took over reads as its own while no terminal UI shows its holder, and the takeover lasts while that task is active", async (t) => {
  const repo = await setup(t)
  const earlier = { sessionID: "ses_earlier", directory: repo.directory }
  await repo.store.registerCoordinator(earlier)
  const managed = await repo.create("frontend", earlier)
  const left = await repo.create("database", earlier)
  const before = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual(earlierHolders(before, repo.coordinator.sessionID).map((holder) => [holder.sessionID, holder.tasks.length]), [[earlier.sessionID, 2]])
  // The root's answer: one task left for this session to manage, one that stayed with its holder.
  await requestTakeover(repo.store, { from: earlier.sessionID, to: repo.coordinator.sessionID })
  const [request] = await claimTakeovers(repo.store)
  await finishTakeover(repo.store, request, { results: [{ id: managed.id, agent: managed.agent, state: managed.state, managed: true },
    { id: left.id, agent: left.agent, state: left.state, taken: false, reason: "a turn of this task is still running" }] })
  const after = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual(after.tasks.map((row) => [row.id, row.state, row.branch]), [[managed.id, managed.state, managed.branch]], "a full row, as this session's own")
  assert.deepEqual(after.held.map((row) => row.id), [left.id], "what stayed with its holder is still held")
  assert.deepEqual(earlierHolders(after, repo.coordinator.sessionID).map((holder) => holder.tasks.map((task) => task.id)), [[left.id]])
  const third = await readTeamView(repo.store, { sessionID: "ses_third" })
  assert.deepEqual(third.held.map((row) => row.id).sort(), [managed.id, left.id].sort(), "another session still sees both held")
  // Its holder shown again is active again: the task is its holder's.
  await attachSession(repo.store, earlier.sessionID)
  t.after(() => detachSession(repo.store))
  const shown = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual([shown.tasks.map((row) => row.id), shown.held.map((row) => [row.id, row.attached]).sort()], [[], [[managed.id, true], [left.id, true]].sort()])
  await detachSession(repo.store)
  // The answer outlives the takeover's request window while the task it hands over is active, and goes with it.
  const later = Date.now() + 6 * 60000
  await requestTakeover(repo.store, { from: "ses_gone", to: repo.coordinator.sessionID })
  assert.deepEqual(await claimTakeovers(repo.store, later), [], "an unanswered request that old is not taken up")
  assert.deepEqual((await repo.store.records("takeovers").list({ namesOnly: true })).length, 1, "only the answer that hands over an active task is kept")
  assert.deepEqual((await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })).tasks.map((row) => row.id), [managed.id])
  // A task it hands over that cannot be read just then may still be active: the answer stays.
  const file = path.join(repo.store.directory, "tasks", `${managed.id}.json`)
  const bytes = await readFile(file)
  await writeFile(file, "{broken")
  await claimTakeovers(repo.store, later)
  await writeFile(file, bytes)
  assert.deepEqual((await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })).tasks.map((row) => row.id), [managed.id], "restored, the task is still this session's")
  const current = await repo.store.task(managed.id)
  await repo.store.transition(current.id, { revision: current.revision, state: "cancelled", phase: "ended" })
  await claimTakeovers(repo.store, later)
  assert.deepEqual(await repo.store.records("takeovers").list({ namesOnly: true }), [], "once that task ended, the answer goes too")
})

test("lane queue positions include preceding peers and unknown occupancy stays explicitly unconfirmed", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  await repo.store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  const entry = (ticket, sessionID) => ({ token: randomUUID(), ticket, pid: process.pid, sessionID, main: false, taskID: task.id,
    directory: task.worktree, modelReference: "lan/writer", deadlineAt: Date.now() + 60000, createdAt: Date.now() })
  const key = task.snapshot.model.lane
  await repo.store.records("lanes").write(path.basename(laneFile(key)), { version: 1, key, baseURL: "http://fixture.invalid:8090/v1", physical: "fixture.invalid:8090", slot: 1,
    capacity: 1, prefillLimit: 0, reconcile: "manual", revision: 1, nextTicket: 4,
    queue: [entry(2, "ses_coder"), entry(1, "ses_peer")], leases: [{ ...entry(3, "ses_unknown"), state: "unknown", prefillDone: false }], completed: [] })
  const before = await contents(repo.store.directory)
  const row = (await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })).tasks[0]
  assert.deepEqual(row.queue, { position: 2, quarantined: true })
  assert.equal(row.state, "queued", "lane occupancy never substitutes for task state")
  assert.match(teamTaskLabel(row), /queue 2 · lane unconfirmed/)
  assert.deepEqual(await contents(repo.store.directory), before, "view never sweeps, releases or reconciles a lane")
})

test("unconfirmed work flags only the tasks it holds up: its own session's, or one queued behind it", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  const bound = await repo.store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  await repo.store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve) => exited.once("close", resolve))
  const entry = (ticket, sessionID, extra = {}) => ({ token: randomUUID(), ticket, pid: process.pid, sessionID, main: false, taskID: task.id,
    directory: task.worktree, modelReference: "lan/writer", deadlineAt: Date.now() + 60000, createdAt: Date.now(), state: "unknown", prefillDone: true, ...extra })
  const key = task.snapshot.model.lane
  const view = async (leases, queue = []) => {
    await repo.store.records("lanes").write(path.basename(laneFile(key)), { version: 1, key, baseURL: "http://fixture.invalid:8090/v1", physical: "fixture.invalid:8090", slot: 1,
      capacity: 1, prefillLimit: 0, reconcile: "manual", revision: 1, nextTicket: 4, queue, leases, completed: [] })
    return (await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })).tasks[0]
  }
  // An earlier session's interrupted request on the lane this coder runs on is not its problem.
  const running = await view([entry(1, "ses_earlier")])
  assert.deepEqual(running.queue, { position: null, quarantined: false })
  assert.doesNotMatch(teamTaskLabel(running), /unconfirmed/)
  assert.doesNotMatch(formatTeamTask(running), /unconfirmed/i)
  // Its own session's is: its next request is refused until it is reconciled, also when the
  // request's owner exited while dispatched (the scheduler counts that unknown too).
  assert.equal((await view([entry(1, "ses_coder")])).queue.quarantined, true)
  assert.equal((await view([entry(1, "ses_coder", { pid: exited.pid, state: "dispatching" })])).queue.quarantined, true)
  assert.equal((await view([entry(1, "ses_coder", { state: "dispatching" })])).queue.quarantined, false, "a request still streaming is not unconfirmed")
  const queued = await view([entry(1, "ses_earlier")], [{ ...entry(2, "ses_coder"), state: undefined, prefillDone: undefined }])
  assert.deepEqual(queued.queue, { position: 1, quarantined: true }, "waiting for the place the unconfirmed request holds")
  assert.match(formatTeamTask(queued), /Blocked by an unconfirmed earlier request; inspect nurelcode team reconcile --lanes/)
})

test("last message is a bounded preview and inspecting it does not consume mail", async (t) => {
  const repo = await setup(t)
  const original = await repo.create()
  const bound = await repo.store.bindSession(original.id, { revision: original.revision, sessionID: "ses_coder" })
  await repo.store.transition(bound.id, { revision: bound.revision, state: "running" })
  const actor = await repo.store.actor(repo.coordinator)
  await sendMail(repo.store, actor, { to: original.id, intent: "request", body: "Check the API\nthen test it.\u001b[31m " + "x".repeat(1000) })
  const before = await contents(repo.store.directory)
  const row = (await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })).tasks[0]
  assert.equal(row.message.from, "coordinator")
  assert.equal(row.message.intent, "request")
  assert.ok(row.message.preview.length <= 160)
  assert.ok(!/[\u0000-\u001f]/.test(row.message.preview))
  assert.deepEqual(await contents(repo.store.directory), before)
  assert.equal(await repo.store.records(`mail/${original.id}`).read("cursor.json"), undefined)
})

test("exact candidate review and broker-run tests appear separately from a recorded verdict", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const selected = setup.review.reviewer.snapshot.model
  const frozen = selected.provider.models[selected.alias]
  setup.registry.providers[selected.providerID].baseURL = "http://moved.invalid/v1"
  setup.registry.providers[selected.providerID].models[selected.alias].context = 1024
  const before = await contents(setup.store.directory)
  const row = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.equal(row.state, "ready")
  assert.equal(row.review.id, setup.review.id)
  assert.equal(row.review.role, "reviewer")
  assert.deepEqual([row.review.model, row.review.destination, row.review.slot, row.review.context],
    [selected.reference, new URL(selected.provider.baseURL).host, frozen.slot, frozen.context])
  assert.deepEqual(row.review.candidate, row.candidate)
  assert.equal(row.review.verdict.approved, true)
  assert.equal(row.review.verdict.recorded, true)
  assert.equal(row.review.test.status, "passed")
  assert.equal(row.review.test.exitCode, 0)
  assert.match(formatTeamTask(row), /approved \(recorded\)/)
  assert.ok(formatTeamTask(row).includes(`Reviewer model: ${selected.reference}`))
  assert.deepEqual(await contents(setup.store.directory), before)
  const record = await setup.store.records(`review-checks/${setup.review.id}`).read("test.json")
  await setup.store.records(`review-checks/${setup.review.id}`).write("test.json", { ...record, candidate: { ...record.candidate, commit: "f".repeat(40) } })
  const damaged = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.equal(damaged.review, null, "foreign or damaged proof never displays passed")
  assert.match(damaged.issues.join("\n"), /Damaged exact-candidate command evidence/)
  assert.match(formatTeamTask(damaged), /Unconfirmed: review:/)
})

test("foreign and damaged records cannot blank valid scoped tasks or claim their state", async (t) => {
  const repo = await setup(t)
  const own = await repo.create()
  const other = { sessionID: "ses_other", directory: repo.directory }
  await repo.store.registerCoordinator(other)
  const foreign = await repo.create("foreign", other)
  await rm(path.join(repo.store.directory, "snapshots", `${foreign.id}.json`))
  const scoped = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual(scoped.tasks.map((task) => task.id), [own.id])
  assert.equal(scoped.unavailable, 0, "foreign snapshots are neither loaded nor validated")
  await writeFile(path.join(repo.store.directory, "tasks", `${foreign.id}.json`), "{broken")
  const damaged = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual(damaged.tasks.map((task) => task.id), [own.id])
  assert.equal(damaged.unavailable, 1)
  assert.match(damaged.issues[0], new RegExp(foreign.id))
  await writeFile(path.join(repo.store.directory, "tasks", "unexpected.json"), "{}")
  const unknown = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.deepEqual(unknown.tasks.map((task) => task.id), [own.id])
  assert.equal(unknown.unavailable, 2)
  assert.ok(unknown.issues.some((issue) => issue.includes("Invalid task record filename")))
  await Promise.all(Array.from({ length: 25 }, (_, index) =>
    writeFile(path.join(repo.store.directory, "tasks", `unexpected-${index}.json`), "{}")))
  const bounded = await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })
  assert.equal(bounded.unavailable, 27)
  assert.equal(bounded.issues.length, 20, "damaged metadata diagnostics have their own bounded preview")
  assert.deepEqual(bounded.tasks.map((task) => task.id), [own.id])
})

test("sidebar summaries reserve title space even with the longest allowed agent names", () => {
  for (const state of ["running", "waiting-review", "tests-failed", "integrating"]) {
    const line = teamTaskSummary({ agent: "a".repeat(48), state, title: "Implement account settings and validate ownership" })
    assert.ok(line.length <= 36)
    assert.ok(line.includes(state))
    assert.match(line, /Implement|Impleme…/)
    assert.match(line, /^a+… · /)
  }
})

test("damaged optional lane or mailbox evidence is visible without falsely changing the task state", async (t) => {
  const repo = await setup(t)
  const task = await repo.create()
  await repo.store.records("lanes").write(path.basename(laneFile(task.snapshot.model.lane)), { version: 0 })
  await repo.store.records(`mail/${task.id}`).write("state.json", { version: 1, next: -1 })
  const row = (await readTeamView(repo.store, { sessionID: repo.coordinator.sessionID })).tasks[0]
  assert.equal(row.state, "queued")
  assert.equal(row.queue, null)
  assert.equal(row.message, null)
  assert.equal(row.issues.length, 2)
})

test("integration diagnostics retain their candidate identity instead of silently following a later candidate", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const records = setup.store.records("integration-queue")
  await records.write(`${setup.task.id}.json`, { ...request, status: "unknown", detail: "Private publication needs recovery" })
  const row = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.equal(row.integration.status, "unknown")
  assert.equal(row.integration.currentCandidate, true)
  assert.match(formatTeamTask(row), /Integration detail: Private publication needs recovery/)
  await records.write(`${setup.task.id}.json`, { ...request, candidate: { ...request.candidate, commit: "e".repeat(40) } })
  const previous = (await readTeamView(setup.store, { sessionID: setup.coordinator.sessionID })).tasks[0]
  assert.equal(previous.integration.currentCandidate, false)
  assert.match(formatTeamTask(previous), /Integration: queued \(earlier candidate\)/)
})

test("invalid view scope and unbounded historical requests are refused", async (t) => {
  const repo = await setup(t)
  for (const options of [{}, { sessionID: "../escape" }, { sessionID: "ses_main", limit: 0 }, { sessionID: "ses_main", limit: 41 },
    { sessionID: "ses_main", taskIDs: ["../../other"] }, { sessionID: "ses_main", taskIDs: Array(41).fill(`task-${"a".repeat(32)}`) }])
    await assert.rejects(readTeamView(repo.store, options), /Team view requires/)
})

test("Stage 5: readTeamView exposes persistent request-cap state (used, limit, remaining, active, exhaustion text for explicit and human-message) without writing or locking, and hides it under an active owner goal", async (t) => {
  const { recordCoordinatorMessage } = await import("../src/team-request-cap.js")
  const { confirmGoal, loadGoal, proposeGoalChange, shownGoal } = await import("../src/goal.js")
  const repo = await setup(t)
  const sessionID = repo.coordinator.sessionID
  const lock = path.join(repo.store.directory, "locks/store.lock")

  // Unbound session has requestCap === null.
  assert.equal((await readTeamView(repo.store, { sessionID })).requestCap, null)

  // Explicit refill mode: 2-task limit, 1 active + 1 cancelled = 2/2 exhausted with 1 still in progress.
  const explicit = { investigationTaskLimit: 2, buildTaskLimit: 4, refill: { investigation: "explicit", build: "explicit" } }
  const b1 = (await recordCoordinatorMessage(repo.store, { sessionID, message: { id: "msg_v1", role: "user" }, parts: [{ type: "text", text: "Check auth" }], settings: explicit })).batch
  const snap1 = { ...snapshot("backend"), request: b1 }
  const t1 = await repo.store.createTask({ snapshot: snap1, coordinator: repo.coordinator, title: "Task 1", prompt: "Work 1", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  const view1 = await readTeamView(repo.store, { sessionID })
  assert.deepEqual(view1.requestCap, {
    requestID: b1.requestID, batchID: b1.batchID, mode: "investigation", refill: "explicit",
    used: 1, limit: 2, remaining: 1, active: 1, exhausted: false, message: null,
  })

  // S45: temporary reservation reduces remaining capacity (reserved: 1) without counting as a
  // started task or marking the request exhausted before durable admission.
  const tempClaim = await repo.store.claimRequestSlot(b1)
  const reservedView = await readTeamView(repo.store, { sessionID })
  assert.deepEqual(reservedView.requestCap, {
    requestID: b1.requestID, batchID: b1.batchID, mode: "investigation", refill: "explicit",
    used: 1, limit: 2, remaining: 0, reserved: 1, active: 1, exhausted: false, message: null,
  })
  await repo.store.releaseRequestSlot(b1.batchID, tempClaim)
  assert.equal((await readTeamView(repo.store, { sessionID })).requestCap.remaining, 1)

  const snap2 = { ...snapshot("frontend"), request: b1 }
  const t2 = await repo.store.createTask({ snapshot: snap2, coordinator: repo.coordinator, title: "Task 2", prompt: "Work 2", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await repo.store.transition(t2.id, { revision: t2.revision, state: "cancelled", phase: "ended", lastError: "done" })

  const beforeFiles = await contents(repo.store.directory)
  const beforeLock = await readLockDiagnostics(lock)
  const exhaustedExplicit = await readTeamView(repo.store, { sessionID })
  assert.deepEqual(await contents(repo.store.directory), beforeFiles, "readTeamView modifies no files when reading requestCap")
  assert.deepEqual(await readLockDiagnostics(lock), beforeLock, "readTeamView takes no store lock when reading requestCap")
  assert.deepEqual(exhaustedExplicit.requestCap, {
    requestID: b1.requestID, batchID: b1.batchID, mode: "investigation", refill: "explicit",
    used: 2, limit: 2, remaining: 0, active: 1, exhausted: true,
    message: "Request task limit reached (2/2). 1 tasks still in progress. Type /team more to continue.",
  })

  // After all tasks end (active === 0), exhausted status still persists with 0 tasks still in progress.
  await repo.store.transition(t1.id, { revision: t1.revision, state: "cancelled", phase: "ended", lastError: "done" })
  const allEnded = await readTeamView(repo.store, { sessionID })
  assert.equal(allEnded.requestCap.active, 0)
  assert.equal(allEnded.requestCap.exhausted, true)
  assert.equal(allEnded.requestCap.message, "Request task limit reached (2/2). 0 tasks still in progress. Type /team more to continue.")

  // Provisional goal does NOT hide requestCap; confirming that goal switches to goal rules (requestCap: null).
  await proposeGoalChange(repo.directory, { action: "goal", payload: { statement: "Ship auth", criteria: ["Auth passes"] }, reason: "plan", by: "main" })
  assert.equal((await readTeamView(repo.store, { sessionID })).requestCap.exhausted, true, "provisional goal keeps requestCap visible")
  await confirmGoal(repo.directory, { by: "user", shown: shownGoal(await loadGoal(repo.directory)) })
  assert.equal((await readTeamView(repo.store, { sessionID })).requestCap, null, "confirmed owner goal hides requestCap")

  // Separate session under human-message refill shows "Reply to open the next batch." while active,
  // and qualifies it once 0 tasks remain in progress (S44 / L19 settlement rule).
  const repo2 = await setup(t)
  const hm = { investigationTaskLimit: 1, buildTaskLimit: 2, refill: { investigation: "human-message", build: "human-message" } }
  const b2 = (await recordCoordinatorMessage(repo2.store, { sessionID: "ses_main", message: { id: "msg_hm", role: "user" }, parts: [{ type: "text", text: "Check" }], settings: hm })).batch
  const hmTask = await repo2.store.createTask({ snapshot: { ...snapshot("backend"), request: b2 }, coordinator: repo2.coordinator, title: "HM task", prompt: "Work", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  const viewHm = await readTeamView(repo2.store, { sessionID: "ses_main" })
  assert.equal(viewHm.requestCap.exhausted, true)
  assert.equal(viewHm.requestCap.message, "Request task limit reached (1/1). 1 tasks still in progress. Reply to open the next batch.")
  await repo2.store.transition(hmTask.id, { revision: hmTask.revision, state: "cancelled", phase: "ended", lastError: "done" })
  const viewHmEnded = await readTeamView(repo2.store, { sessionID: "ses_main" })
  assert.equal(viewHmEnded.requestCap.message, "Request task limit reached (1/1). 0 tasks still in progress. Type /team more to continue this request.")
})

test("only the main session running Relentless can see a dispatched independent review", async (t) => {
  const { store, coordinator } = await setup(t)
  const at = Date.now()
  const sessionID = coordinator.sessionID
  const pending = { sessionID, messageID: "msg_review", id: randomUUID(), at, status: "sent", review: { agent: "code-review" }, child: "ses_verification" }
  const keeper = { version: 1, idleRounds: 0, observedAt: at, quietSince: at, run: { sessionID }, generation: "goal", progress: { movedAt: at, tasks: [] },
    owner: { sessionID, messageID: "msg_main", pid: process.pid, host: "fixture", at, headless: false } }
  const save = (pending) => store.withStoreLock(() => store.records("goal-keeper").write("current.json", { ...keeper, pending }))
  await save(pending)
  assert.deepEqual((await readTeamView(store, { sessionID })).audit, { agent: "code-review", sessionID: "ses_verification" })
  assert.equal((await readTeamView(store, { sessionID: "ses_other" })).audit, undefined)
  await save({ ...pending, status: "uncertain" })
  assert.equal((await readTeamView(store, { sessionID })).audit, undefined)
  await save(null)
  assert.equal((await readTeamView(store, { sessionID })).audit, undefined)
})
