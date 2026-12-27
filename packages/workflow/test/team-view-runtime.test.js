import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"
import { once } from "node:events"
import path from "node:path"
import { setImmediate, setTimeout } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { teamTaskIDs, teamViewReader, observeTeamView, watchTeamMetadata } from "../src/team-view-runtime.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { workflowRoster } from "../src/status.js"
import { teamRoster } from "../src/team-config.js"
import { recordRoster } from "../src/team-roster.js"
import { sendMail } from "../src/team-mail.js"
import { sessionEvents } from "./fixtures/session-events.js"
import { attachSession, claimTakeovers, detachSession, finishTakeover, requestTakeover } from "../src/team-attach.js"
import { HOST } from "../src/lock.js"
import { removeLast } from "./fixtures/remove-last.js"

const id = (n) => `task-${n.toString(16).padStart(32, "0")}`
const row = (n, state = "running") => ({ id: id(n), state, sessionID: `ses_coder_${n}`, review: { sessionID: `ses_review_${n}` } })
const view = (sessionID, tasks = []) => ({ version: 1, sessionID, tasks, omitted: 0 })

test("roster exposes coder versus reviewer roles for the UI without enabling coder background reviews", async () => {
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.specialists.backend = { kind: "agent", role: "coder", enabled: true, background: true, model: "lan/glm" }
  const roster = workflowRoster(registry)
  assert.equal(roster.specialists.find((item) => item.id === "backend").role, "coder")
  assert.equal(roster.specialists.find((item) => item.id === "backend").background, false)
  assert.equal(roster.specialists.find((item) => item.id === "code-review").role, "reviewer")
  assert.equal(roster.specialists.find((item) => item.id === "image-to-text").role, undefined)
})

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-view-runtime-")))
  removeLast(t, directory)
  return directory
}

test("existing-store reader creates no state, rejects damaged state, and reopens durable tasks after restart", async (t) => {
  const directory = await workspace(t)
  const read = teamViewReader(directory)
  assert.deepEqual((await read({ sessionID: "ses_main" })).tasks, [])
  assert.deepEqual(await readdir(directory), [], "viewing a non-team workspace creates nothing")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  await recordRoster(directory, teamRoster(registry))
  assert.deepEqual((await read({ sessionID: "ses_main" })).tasks, [], "ordinary roster notices alone do not report a damaged coding store")
  const store = await teamStore(directory)
  const coordinator = { sessionID: "ses_main", directory }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ snapshot: snapshot(), coordinator, title: "Saved task", prompt: "Saved task",
    baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  await store.transition(bound.id, { revision: bound.revision, state: "running" })
  assert.equal((await read({ sessionID: "ses_main" })).tasks[0].state, "running")
  const running = await store.task(task.id)
  await store.transition(task.id, { revision: running.revision, state: "cancelled", phase: "ended" })
  const parts = [{ type: "tool", tool: "workflow_task_start", state: { status: "completed", output: JSON.stringify({ id: task.id }) } }]
  const restarted = teamViewReader(directory)
  assert.equal((await restarted({ sessionID: "ses_main", taskIDs: teamTaskIDs(parts) })).tasks[0].state, "cancelled")
  const manifest = path.join(directory, ".nurel/team/manifest.json")
  await writeFile(manifest, "{broken")
  await assert.rejects(teamViewReader(directory)({ sessionID: "ses_main" }), /JSON/)
  assert.equal(await readFile(manifest, "utf8"), "{broken", "reader never rebuilds a damaged manifest")
  await rm(manifest)
  await assert.rejects(teamViewReader(directory)({ sessionID: "ses_main" }), /ENOENT/, "missing manifest in an existing coding store is not an empty team")
  await rm(path.join(directory, ".nurel/team/actors"), { recursive: true })
  await assert.rejects(teamStore(directory, { initialize: false }), /ENOENT/)
  assert.ok(!(await readdir(path.join(directory, ".nurel/team"))).includes("actors"))
})

test("loaded tool-part discovery is bounded and ignores unrelated tools, oversized output and non-JSON", () => {
  const tool = (tool, state) => ({ type: "tool", tool, state })
  const parts = [tool("workflow_task_start", { status: "completed", output: JSON.stringify({ id: id(1) }) }),
    ...Array.from({ length: 81 }, () => ({ type: "text", text: "No transcript parsing" })),
    tool("task", { status: "completed", output: JSON.stringify({ id: id(2) }) }),
    tool("workflow_task_start", { status: "running", output: JSON.stringify({ id: id(3) }) }),
    tool("workflow_task_status", { input: { task_id: id(4) }, status: "completed", output: "not JSON" }),
    tool("workflow_task_start", { status: "completed", output: JSON.stringify({ id: id(5), text: "x".repeat(262144) }) }),
    tool("workflow_task_list", { status: "completed", output: JSON.stringify(Array.from({ length: 50 }, (_, index) => ({ id: id(index + 10) }))) })]
  const ids = teamTaskIDs(parts)
  assert.equal(ids.length, 40)
  assert.deepEqual(ids, Array.from({ length: 40 }, (_, index) => id(index + 10)))
  assert.ok(!ids.includes(id(1)) && !ids.includes(id(2)) && !ids.includes(id(3)) && !ids.includes(id(5)))
})

test("existing-store reader treats whole-store deletion as empty and reopens a recreated store", async (t) => {
  const directory = await workspace(t)
  const read = teamViewReader(directory)
  const coordinator = { sessionID: "ses_main", directory }
  const create = async () => {
    const store = await teamStore(directory)
    await store.registerCoordinator(coordinator)
    return store.createTask({ snapshot: snapshot(), coordinator, title: "Saved task", prompt: "Saved task",
      baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  }
  const original = await create()
  assert.equal((await read({ sessionID: coordinator.sessionID })).tasks[0].id, original.id)
  await rm(path.join(directory, ".nurel/team"), { recursive: true })
  assert.deepEqual((await read({ sessionID: coordinator.sessionID })).tasks, [])
  assert.ok(!(await readdir(path.join(directory, ".nurel"))).includes("team"), "view never recreates a deleted team")
  const recreated = await create()
  assert.equal((await read({ sessionID: coordinator.sessionID })).tasks[0].id, recreated.id)
})

test("global event filtering ignores token streams; relevant events coalesce and reconnect reconciles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 })
  const events = sessionEvents()
  const reads = []
  const changes = []
  const observer = observeTeamView({ client: events.client, onChange: (value) => changes.push(value),
    read: async (options) => { reads.push(options); return view(options.sessionID, [row(1)]) } })
  t.after(() => observer.dispose())
  await observer.select("ses_main")
  assert.equal(reads.length, 1)
  for (let n = 0; n < 1000; n++) {
    await events.emit("message.part.updated", { part: { sessionID: "ses_coder_1", type: "text", text: "token" } })
    await events.emit("message.part.delta", { sessionID: "ses_coder_1" })
    await events.emit("session.status", { sessionID: "ses_unrelated", status: { type: "busy" } })
    await events.emit("message.updated", { info: { sessionID: "ses_main", role: "assistant", time: { created: 1 } } })
  }
  t.mock.timers.tick(300)
  await setImmediate()
  assert.equal(reads.length, 1)
  await events.emit("session.status", { sessionID: "ses_review_1", status: { type: "busy" } })
  await events.emit("message.part.updated", { part: { sessionID: "ses_coder_1", type: "tool", state: { status: "completed" } } })
  await events.emit("session.created", { info: { id: "ses_new_child", parentID: "ses_main" } })
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(reads.length, 2, "one bounded snapshot for the burst")
  assert.deepEqual(reads[1].taskIDs, [id(1)])
  await events.emit("server.connected")
  t.mock.timers.tick(250)
  await setImmediate()
  assert.equal(reads.length, 3)
  await observer.dispose()
  assert.equal(events.active, false)
  t.mock.timers.tick(10000)
  await setImmediate()
  assert.equal(reads.length, 3)
  assert.equal(changes.filter((value) => value.loading).length, 1)
})

test("missed events use bounded periodic reconciliation, recover errors, and repeated part selection does no extra reads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 })
  const changes = []
  let calls = 0
  const observer = observeTeamView({ intervalMs: 1000, onChange: (value) => changes.push(value), read: async ({ sessionID }) => {
    if (++calls === 1) throw new Error("temporary\nstate error")
    return view(sessionID, [row(1, calls > 2 ? "cancelled" : "running"), row(2)])
  } })
  t.after(() => observer.dispose())
  await observer.select("ses_main", [id(2), id(1)])
  assert.match(changes.at(-1).error, /temporary state error/)
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.equal(changes.at(-1).tasks[0].state, "running")
  for (let n = 0; n < 1000; n++) await observer.select("ses_main", [id(2), id(1)])
  assert.equal(calls, 2, "different retained ordering must not refresh on every streamed token")
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.equal(changes.at(-1).tasks[0].state, "cancelled")
  assert.equal(calls, 3)
})

test("route change and disposal discard old reads and never overlap metadata reads", async () => {
  const pending = []
  const changes = []
  let active = 0
  let maximum = 0
  const observer = observeTeamView({ onChange: (value) => changes.push(value), read: (options) => {
    maximum = Math.max(maximum, ++active)
    return new Promise((resolve) => pending.push({ options, resolve: (value) => { active--; resolve(value) } }))
  } })
  const first = observer.select("ses_old")
  await setImmediate()
  const second = observer.select("ses_new")
  assert.equal(pending.length, 1)
  pending[0].resolve(view("ses_old", [row(1)]))
  await setImmediate()
  assert.equal(pending.length, 2)
  assert.equal(pending[1].options.sessionID, "ses_new")
  assert.ok(!changes.some((value) => value.tasks.length))
  const disposed = observer.dispose()
  pending[1].resolve(view("ses_new", [row(2)]))
  await Promise.all([first, second, disposed])
  assert.equal(maximum, 1)
  assert.ok(!changes.some((value) => value.tasks.length))
})

test("clearing the route during a dirty in-flight read never reads or publishes a null session", async (t) => {
  const reads = []
  const changes = []
  let release
  const observer = observeTeamView({ onChange: (value) => changes.push(value), read: async ({ sessionID }) => {
    reads.push(sessionID)
    if (!sessionID) throw new Error("A cleared route must not read metadata")
    return new Promise((resolve) => { release = () => resolve(view(sessionID, [row(1)])) })
  } })
  t.after(() => observer.dispose())
  const first = observer.select("ses_old")
  await setImmediate()
  const dirty = observer.refresh()
  const cleared = observer.select(null)
  release()
  await Promise.all([first, dirty, cleared])
  assert.deepEqual(reads, ["ses_old"])
  assert.equal(changes.at(-1).sessionID, null)
  assert.equal(changes.at(-1).error, undefined)
  assert.deepEqual(changes.at(-1).tasks, [])
})

test("observer disposal closes subscriptions without waiting for a held metadata read", async () => {
  const events = sessionEvents()
  const changes = []
  let release
  const observer = observeTeamView({ client: events.client, onChange: (value) => changes.push(value),
    read: ({ sessionID }) => new Promise((resolve) => { release = () => resolve(view(sessionID, [row(1)])) }) })
  const pending = observer.select("ses_main")
  await setImmediate()
  let disposed = false
  const closing = observer.dispose().then(() => { disposed = true })
  await setImmediate()
  assert.equal(disposed, true, "UI teardown cannot wait for the store's 15-second lock timeout")
  assert.equal(events.active, false)
  release()
  await Promise.all([pending, closing])
  assert.ok(!changes.some((value) => value.tasks.length), "a late read cannot publish after disposal")
})

test("durable worktree task changes refresh by the store folders' one-second polls, without a host event, lock feedback, or five-second reconciliation", async (t) => {
  const directory = await workspace(t)
  const store = await teamStore(directory)
  const coordinator = { sessionID: "ses_main", directory }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ snapshot: snapshot(), coordinator, title: "Cross-instance task", prompt: "Inspect",
    baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  const read = teamViewReader(directory)
  const changes = []
  let reads = 0
  const observer = observeTeamView({ workspace: directory, intervalMs: 60000,
    read: (options) => { reads++; return read(options) }, onChange: (value) => changes.push(value) })
  t.after(() => observer.dispose())
  await observer.select(coordinator.sessionID)
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_separate_worktree" })
  // Each wait ends at half the 60-second fallback: what arrives by then came from the folders' polls.
  const start = Date.now()
  await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  while (changes.at(-1)?.tasks[0]?.state !== "running" && Date.now() - start < 30000) await setTimeout(10)
  assert.equal(changes.at(-1).tasks[0].state, "running", `metadata updates arrive before the 60-second fallback (${Date.now() - start} ms)`)
  const messageAt = Date.now()
  await sendMail(store, { role: "coordinator", sessionID: coordinator.sessionID }, { to: task.id, body: "Review the changed boundary", intent: "request" })
  while (!changes.at(-1)?.tasks[0]?.message && Date.now() - messageAt < 30000) await setTimeout(10)
  assert.equal(changes.at(-1).tasks[0].message?.preview, "Review the changed boundary", `late-created mailbox directories invalidate the bounded view before the 60-second fallback (${Date.now() - messageAt} ms)`)
  // Settled once no read came for longer than the stat poll's 1 s: each folder's poll reports the
  // writes above on its own second.
  const quiet = { reads, at: Date.now() }
  while (Date.now() - quiet.at < 1200 && Date.now() - messageAt < 6000) {
    await setTimeout(50)
    if (reads !== quiet.reads) Object.assign(quiet, { reads, at: Date.now() })
  }
  const settled = reads
  await setTimeout(1200)
  assert.equal(reads, settled, "read-side store lock generations never invalidate their own view")
  await observer.dispose()
  const running = await store.task(task.id)
  await store.transition(task.id, { revision: running.revision, state: "cancelled", phase: "ended" })
  await setTimeout(400)
  assert.equal(reads, settled, "closed watchers never schedule reads")
})

test("a taken-over task goes back to its holder in the view as soon as a terminal UI shows the holder again, with no other write", async (t) => {
  const directory = await workspace(t)
  const store = await teamStore(directory)
  const holder = { sessionID: "ses_earlier", directory }
  await store.registerCoordinator(holder)
  await store.registerCoordinator({ sessionID: "ses_later", directory })
  const task = await store.createTask({ snapshot: snapshot(), coordinator: holder, title: "Taken-over task", prompt: "Inspect",
    baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  await requestTakeover(store, { from: holder.sessionID, to: "ses_later" })
  const [request] = await claimTakeovers(store)
  await finishTakeover(store, request, { results: [{ id: task.id, agent: task.agent, state: task.state, managed: true }] })
  const read = teamViewReader(directory)
  const changes = []
  const observer = observeTeamView({ workspace: directory, intervalMs: 60000, read, onChange: (value) => changes.push(value) })
  t.after(() => observer.dispose())
  // This process's terminal UI shows the later session.
  await attachSession(store, "ses_later")
  t.after(() => detachSession(store))
  await observer.select("ses_later")
  assert.deepEqual([changes.at(-1).tasks.map((row) => row.id), changes.at(-1).held], [[task.id], []], "the later session's own task")
  // Another terminal UI, on the same host, shows the holder again.
  // The wait ends at half the 60-second fallback: what arrives by then came from the attachment itself.
  const shownAt = Date.now()
  await store.records("attached").write("other-ui.json", { version: 1, sessionID: holder.sessionID, pid: process.pid, host: HOST, at: shownAt })
  while (!changes.at(-1).held?.length && Date.now() - shownAt < 30000) await setTimeout(10)
  assert.deepEqual([changes.at(-1).tasks, changes.at(-1).held?.map((row) => [row.id, row.heldBy, row.attached])], [[], [[task.id, holder.sessionID, true]]],
    `the attachment itself is seen, well before the 60-second fallback (${Date.now() - shownAt} ms)`)
})

test("metadata polls attach only existing paths and recover late store creation", async (t) => {
  const directory = await workspace(t)
  let changes = 0
  const watcher = watchTeamMetadata(directory, () => changes++)
  t.after(() => watcher.dispose())
  await watcher.update({ tasks: [] })
  assert.deepEqual(await readdir(directory), [], "observation creates no directories")
  await mkdir(path.join(directory, ".nurel/team/tasks"), { recursive: true })
  for (let n = 0; n < 300 && !changes; n++) await setTimeout(10)
  assert.ok(changes > 0)
  await watcher.update({ tasks: [] })
  changes = 0
  await writeFile(path.join(directory, ".nurel/team/tasks", `${id(1)}.json`), "{}")
  for (let n = 0; n < 300 && !changes; n++) await setTimeout(10)
  assert.ok(changes > 0, "new task directory was attached")
  await watcher.pause()
  changes = 0
  await writeFile(path.join(directory, ".nurel/team/tasks", `${id(2)}.json`), "{}")
  await setTimeout(350)
  assert.equal(changes, 0, "paused subscriptions do no background invalidation")
  await watcher.update({ tasks: [] })
  await writeFile(path.join(directory, ".nurel/team/tasks", `${id(3)}.json`), "{}")
  for (let n = 0; n < 300 && !changes; n++) await setTimeout(10)
  assert.ok(changes > 0, "a later selected view resumes subscriptions")
  await watcher.dispose()
  changes = 0
  await writeFile(path.join(directory, ".nurel/team/tasks", `${id(4)}.json`), "{}")
  await setTimeout(100)
  assert.equal(changes, 0)
})

// On macOS each fs.watch() and close() of a folder waits for fseventsd: a stalled one would hold the
// terminal UI's thread, and image paste with it. The view's folders are polled, never watched, through
// attaching, a change, a mailbox that comes and goes, a pause and disposal.
test("the team view's metadata polls never open a file-system watch", { timeout: 20000 }, async (t) => {
  const directory = await workspace(t)
  const script = `const { createRequire, syncBuiltinESMExports } = await import("node:module")
    const fs = createRequire(import.meta.url)("node:fs"); const opened = []
    for (const key of ["watch", "watchFile"]) {
      const original = fs[key]
      fs[key] = (...args) => { opened.push(String(args[0])); return original(...args) }
    }
    syncBuiltinESMExports()
    const { mkdir, writeFile } = await import("node:fs/promises"); const path = await import("node:path")
    const { watchTeamMetadata } = await import(${JSON.stringify(new URL("../src/team-view-runtime.js", import.meta.url).href)})
    const directory = ${JSON.stringify(directory)}; const mail = path.join(directory, ".nurel/team/mail", ${JSON.stringify(id(1))})
    await mkdir(mail, { recursive: true }); await mkdir(path.join(directory, ".nurel/team/tasks"), { recursive: true })
    const seen = { changes: 0 }; const metadata = watchTeamMetadata(directory, () => seen.changes++)
    await metadata.update({ tasks: [${JSON.stringify(row(1))}] })
    await writeFile(path.join(directory, ".nurel/team/tasks", ${JSON.stringify(`${id(1)}.json`)}), "{}")
    for (let n = 0; n < 300 && !seen.changes; n++) await new Promise((resolve) => setTimeout(resolve, 10))
    await metadata.update({ tasks: [] }); await metadata.pause(); await metadata.update({ tasks: [] }); await metadata.dispose()
    process.stdout.write(JSON.stringify({ opened, changes: seen.changes }))`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  assert.equal((await once(child, "exit"))[0], 0)
  const result = JSON.parse(Buffer.concat(output).toString())
  assert.deepEqual(result.opened, [], "no folder watched")
  assert.ok(result.changes > 0, "the task written was seen by the poll")
})

test("metadata polls observe the current carried check directory", async (t) => {
  const directory = await workspace(t)
  const approvalID = `approval-${"a".repeat(32)}`
  const folder = path.join(directory, ".nurel/team/review-checks", approvalID)
  await mkdir(folder, { recursive: true })
  const observed = { changes: 0 }
  const watcher = watchTeamMetadata(directory, () => observed.changes++)
  t.after(() => watcher.dispose())
  await watcher.update({ tasks: [{ ...row(1), review: { id: `review-${"b".repeat(32)}`, checkID: approvalID, sessionID: null } }] })
  await writeFile(path.join(folder, "test.json"), JSON.stringify({ status: "passed" }))
  for (let attempt = 0; attempt < 300 && !observed.changes; attempt++) await setTimeout(10)
  assert.ok(observed.changes > 0, "check publication refreshes carried status without a native session event")
})

test("S46: watchTeamMetadata refreshes on requests and request-charges mutations without any task mutation", async (t) => {
  const directory = await workspace(t)
  const requests = path.join(directory, ".nurel/team/requests")
  const charges = path.join(directory, ".nurel/team/request-charges")
  await mkdir(requests, { recursive: true })
  await mkdir(charges, { recursive: true })
  const observed = { changes: 0 }
  const watcher = watchTeamMetadata(directory, () => observed.changes++)
  t.after(() => watcher.dispose())
  await watcher.update({ tasks: [] })

  await writeFile(path.join(requests, "ses.json"), JSON.stringify({ version: 1 }))
  for (let attempt = 0; attempt < 300 && observed.changes < 1; attempt++) await setTimeout(10)
  assert.ok(observed.changes >= 1, "refill in requests/ refreshes metadata watcher without a task event")

  const beforeCharge = observed.changes
  await writeFile(path.join(charges, "batch.json"), JSON.stringify({ version: 1 }))
  for (let attempt = 0; attempt < 300 && observed.changes === beforeCharge; attempt++) await setTimeout(10)
  assert.ok(observed.changes > beforeCharge, "reservation or charge in request-charges/ refreshes metadata watcher without a task event")
})

test("a busy team's view is read every two seconds once changes keep coming, a change during a read waits its turn, and quiet resets it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 })
  const events = sessionEvents()
  const reads = []
  const reading = { release: null }
  const observer = observeTeamView({ client: events.client, onChange: () => {}, read: async (options) => {
    reads.push(Date.now())
    // A read under load takes a while: changes keep landing while it runs.
    if (reading.release) await new Promise((resolve) => { reading.release = resolve })
    return view(options.sessionID, [row(1)])
  } })
  t.after(() => observer.dispose())
  await observer.select("ses_main")
  const change = () => events.emit("message.part.updated", { part: { sessionID: "ses_coder_1", type: "tool", state: { status: "completed" } } })
  // The coder's tools complete every 100 ms for ten seconds.
  for (let ms = 0; ms < 10000; ms += 100) {
    await change()
    t.mock.timers.tick(100)
    await setImmediate()
  }
  const gaps = reads.slice(1).map((at, index) => at - reads[index])
  assert.ok(gaps.slice(0, 3).every((gap) => gap <= 300), `first changes are read quickly: ${gaps}`)
  assert.ok(gaps.slice(-3).every((gap) => gap >= 2000), `a sustained stream is read every two seconds: ${gaps}`)
  assert.ok(reads.length <= 14, `${reads.length} reads in ten seconds, against a hundred changes`)
  // A change while a read runs is read after it at the spacing, not back to back. The stream's last
  // read lands first; then the team is quiet.
  t.mock.timers.tick(5000)
  await setImmediate()
  t.mock.timers.tick(3000)
  await setImmediate()
  reading.release = () => {}
  const before = reads.length
  await change()
  t.mock.timers.tick(250)
  await setImmediate()
  assert.equal(reads.length, before + 1)
  await change()
  const unblock = reading.release
  reading.release = null
  unblock()
  await setImmediate()
  await setImmediate()
  assert.equal(reads.length, before + 1, "no second read straight after the first")
  t.mock.timers.tick(250)
  await setImmediate()
  assert.equal(reads.length, before + 2)
})
