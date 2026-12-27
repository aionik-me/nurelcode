import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import v8 from "node:v8"
import vm from "node:vm"
import { setTimeout } from "node:timers/promises"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const moduleURL = new URL("../src/team-store.js", import.meta.url).href
// Garbage collection on demand, as --expose-gc gives it.
v8.setFlagsFromString("--expose-gc")
const gc = vm.runInNewContext("gc")

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-store-")))
  removeLast(t, directory)
  return directory
}

async function open(directory) {
  const { teamStore } = await import(moduleURL)
  return teamStore(directory)
}

// A store of another thread or process: this thread's callers share one store per workspace.
async function openElsewhere(directory) {
  const { teamStore } = await import(`${moduleURL}?elsewhere=${Math.random()}`)
  return teamStore(directory)
}

async function admit(store, directory, selected = snapshot()) {
  return store.createTask({ snapshot: selected, coordinator: { sessionID: "ses_main", directory },
    title: "Implement accounts", prompt: "Work only inside src/api.", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
}

test("a session's actor record is read anew whenever its file was replaced, and each read is the caller's own copy", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const identity = { sessionID: "ses_main", directory }
  const first = await store.actor(identity)
  first.role = "changed by its caller"
  assert.equal((await store.actor(identity)).role, "coordinator")
  assert.equal(await store.isCouncil("ses_main"), false)
  const file = path.join(directory, ".nurel/team/actors", `${createHash("sha256").update("ses_main").digest("hex")}.json`)
  const record = JSON.parse(await readFile(file, "utf8"))
  // Replaced whole by another writer, as the store replaces records: a damaged coordinator record.
  await writeFile(`${file}.next`, `${JSON.stringify({ ...record, extra: true })}\n`, { mode: 0o600 })
  await rename(`${file}.next`, file)
  await assert.rejects(store.actor(identity), /Invalid actor identity record/)
  await assert.rejects(store.isCouncil("ses_main"), /Invalid actor identity record/)
  // Rewritten in place, to the same length: still read anew.
  const createdAt = record.createdAt % 2 ? record.createdAt - 1 : record.createdAt + 1
  await writeFile(file, `${JSON.stringify({ ...record, createdAt })}\n`, { mode: 0o600 })
  assert.equal((await store.actor(identity)).createdAt, createdAt)
})

test("every caller in a thread shares its workspace's one store, which opens again once its team folder is replaced", async (t) => {
  const directory = await workspace(t)
  const { teamStore } = await import(moduleURL)
  const { sizeReport } = await import("../src/memory-sizes.js")
  const first = await teamStore(directory)
  const before = sizeReport()["team-store"].instances
  const opened = await Promise.all(Array.from({ length: 100 }, (_, index) => teamStore(directory, { initialize: index % 2 === 0 })))
  assert.ok(opened.every((store) => store === first), "one store, and so one set of caches, for every caller")
  assert.ok(sizeReport()["team-store"].instances - before <= 0, "no further store is tracked while all hundred are held")
  await first.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(first, directory)
  assert.equal((await opened[1].task(task.id)).id, task.id)
  // A team folder removed and made again is another folder: the next caller opens a store on it.
  await rm(path.join(directory, ".nurel/team"), { recursive: true })
  await assert.rejects(teamStore(directory, { initialize: false }), { code: "ENOENT" })
  const reopened = await teamStore(directory)
  assert.notEqual(reopened, first)
  assert.equal((await reopened.tasks()).length, 0)
  assert.equal(await teamStore(directory, { initialize: false }), reopened)
})

test("a store its callers hold stays the workspace's one store; one nobody holds is collected, a removed workspace's too", async (t) => {
  const { teamStore } = await import(moduleURL)
  const [held, dropped, removed] = [await workspace(t), await workspace(t), await workspace(t)]
  const collected = new Set()
  const watch = new FinalizationRegistry((name) => collected.add(name))
  const kept = await teamStore(held)
  watch.register(kept, "held")
  await Promise.all([[dropped, "dropped"], [removed, "removed"]].map(async ([directory, name]) => watch.register(await teamStore(directory), name)))
  await rm(removed, { recursive: true, force: true })
  for (let round = 0; round < 100 && collected.size < 2; round++) {
    gc()
    await setTimeout(10)
  }
  assert.deepEqual([...collected].sort(), ["dropped", "removed"], "stores nobody holds are collected with their caches")
  assert.equal(await teamStore(held), kept, "a held store still serves every caller")
  assert.notEqual(await teamStore(dropped), undefined, "a collected workspace's store opens again")
  await assert.rejects(teamStore(removed), { code: "ENOENT" })
})

test("task admission freezes settings, uses opaque paths, and survives a new store instance", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const selected = snapshot()
  const task = await admit(store, directory, selected)
  selected.profile = "Later registry profile"
  selected.model.provider.models.writer.slot = 2
  assert.match(task.id, /^task-[a-f0-9]{32}$/)
  assert.equal(task.branch, `nurel-${task.id.slice(5)}`)
  assert.equal(task.worktree, path.join(directory, ".nurel/worktrees", task.id))
  assert.equal(task.state, "queued")
  assert.equal(task.revision, 1)
  const restored = await (await openElsewhere(directory)).task(task.id)
  assert.equal(restored.snapshot.profile, "Frozen backend specialty")
  assert.equal(restored.snapshot.model.provider.models.writer.slot, 1)
  assert.equal(restored.snapshot.model.provider.apiKeyEnv, "FIXTURE_KEY")
  assert.equal(restored.coordinator.sessionID, "ses_main")
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n")
  restored.snapshot.profile = "Caller mutation"
  assert.equal((await store.task(task.id)).snapshot.profile, "Frozen backend specialty")
})

test("actors require both a registered session and its canonical directory", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  await mkdir(task.worktree, { recursive: true })
  await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_writer" })
  const actor = await (await open(directory)).actor({ sessionID: "ses_writer", directory: task.worktree })
  assert.equal(actor.role, "coder")
  assert.equal(actor.agent, "backend")
  assert.equal(actor.taskID, task.id)
  assert.equal(actor.directory, task.worktree)
  await assert.rejects(store.actor({ sessionID: "ses_writer", directory }), /identity|directory/i)
  await assert.rejects(store.actor({ sessionID: "ses_main", directory: task.worktree }), /identity|directory/i)
  await assert.rejects(store.actor({ sessionID: "ses_unknown", directory: task.worktree }), /unknown|identity/i)
  const coordinator = await store.actor({ sessionID: "ses_main", directory })
  assert.equal(coordinator.role, "coordinator")
  await assert.rejects(store.registerCoordinator({ sessionID: "ses_other", directory: task.worktree }), /workspace|directory/i)
})

test("revision checks prevent two Instances from starting the same task twice", async (t) => {
  const directory = await workspace(t)
  const first = await open(directory)
  const second = await open(directory)
  await first.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(first, directory)
  await mkdir(task.worktree, { recursive: true })
  const bound = await first.bindSession(task.id, { revision: task.revision, sessionID: "ses_writer" })
  const results = await Promise.allSettled([first, second].map((store) =>
    store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })))
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1)
  assert.match(results.find((result) => result.status === "rejected").reason.message, /revision|stale/i)
  assert.equal((await first.task(task.id)).revision, bound.revision + 1)
  await assert.rejects(first.transition(task.id, { revision: bound.revision + 1, state: "merged" }), /transition|review|ready/i)
})

test("terminal tasks cannot be resumed and immutable identity cannot be replaced through transitions", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  await assert.rejects(store.transition(task.id, { revision: task.revision, state: "running", worktree: directory }), /immutable|field|worktree/i)
  const ended = await store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  await assert.rejects(store.transition(task.id, { revision: ended.revision, state: "running" }), /terminal|transition/i)
  const next = await admit(store, directory)
  assert.notEqual(next.id, ended.id)
})

test("corrupt task or snapshot records fail closed, never creating a new empty task", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  const file = path.join(directory, ".nurel/team/tasks", `${task.id}.json`)
  await writeFile(file, "{")
  await assert.rejects(store.task(task.id), /corrupt|invalid|parse|JSON/i)
  await assert.rejects(admit(store, directory), /corrupt|invalid|parse|JSON/i)
  assert.equal(await readFile(file, "utf8"), "{")
  await assert.rejects(store.task("../outside"), /id|path|invalid/i)
})

test("state-directory symlinks cannot redirect broker writes outside the workspace", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  await symlink(outside, path.join(directory, ".nurel"), "dir")
  await assert.rejects(open(directory), /outside|contain|escape|workspace/i)
  assert.deepEqual(await readdir(outside), [])
})

test("snapshot tampering and an unsupported manifest cannot silently replace frozen settings", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  const file = path.join(store.directory, "snapshots", `${task.id}.json`)
  const stored = JSON.parse(await readFile(file, "utf8"))
  stored.snapshot.profile = "Unexpected changed profile"
  await writeFile(file, JSON.stringify(stored))
  await assert.rejects(store.task(task.id), /corrupt.*snapshot/i)
  await writeFile(path.join(store.directory, "manifest.json"), JSON.stringify({ version: 99, workspace: directory }))
  await assert.rejects(open(directory), /manifest|version/i)
})

test("a derived actor index lost during a crash is recovered from its authoritative task binding", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  await mkdir(task.worktree, { recursive: true })
  await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_writer" })
  const { createHash } = await import("node:crypto")
  await rm(path.join(store.directory, "actors", `${createHash("sha256").update("ses_writer").digest("hex")}.json`))
  const recovered = await (await open(directory)).actor({ sessionID: "ses_writer", directory: task.worktree })
  assert.equal(recovered.taskID, task.id)
  await assert.rejects(store.bindSession(task.id, { revision: task.revision, sessionID: "ses_duplicate" }), /revision|bound/i)
})

test("state subdirectories replaced after opening the store cannot redirect later reads or mutations", async (t) => {
  const directory = await workspace(t)
  const outside = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  await rm(path.join(store.directory, "tasks"), { recursive: true })
  await symlink(outside, path.join(store.directory, "tasks"), "dir")
  await assert.rejects(store.task(task.id), /escape|contain|workspace/i)
  await assert.rejects(store.tasks(), /escape|contain|workspace/i)
  await assert.rejects(admit(store, directory, snapshot("frontend")), /escape|contain|workspace/i)
  assert.deepEqual(await readdir(outside), [])
})

test("a dead metadata-lock owner is replaceable without treating generation leases as free", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  await writeFile(path.join(store.directory, "locks/store.lock.99"), JSON.stringify({ token: "dead-metadata-owner", pid: child.pid }))
  const registered = await (await open(directory)).registerCoordinator({ sessionID: "ses_main", directory })
  assert.equal(registered.sessionID, "ses_main")
})

test("request counters and execution deadlines survive later turns and a fresh store", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  await mkdir(task.worktree, { recursive: true })
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_writer" })
  const running = await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  const next = await (await openElsewhere(directory)).transition(task.id, { revision: running.revision, state: "running", counters: { modelRequests: 1 } })
  assert.equal(next.deadlineAt, running.deadlineAt)
  assert.equal(next.deadlineAt - next.startedAt, snapshot().bounds.timeoutMs)
  assert.equal(next.counters.modelRequests, 1)
  await assert.rejects(store.transition(task.id, { revision: next.revision, state: "running", counters: { modelRequests: 0 } }), /counter|decrease/i)
  await assert.rejects(store.transition(task.id, { revision: next.revision, state: "running", deadlineAt: Date.now() + 9999999 }), /immutable|field/i)
})

test("valid JSON with an invalid shape never resets a manifest or admits impossible timer bounds", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const invalid = snapshot()
  invalid.bounds.timeoutMs = 2147483648
  await assert.rejects(admit(store, directory, invalid), /bound|timeout/i)
  for (const value of [null, false, [], 99, {}]) {
    await writeFile(path.join(store.directory, "manifest.json"), JSON.stringify(value))
    await assert.rejects(open(directory), /record|manifest|JSON/i)
    assert.deepEqual(JSON.parse(await readFile(path.join(store.directory, "manifest.json"), "utf8")), value)
  }
})

test("a locked transaction updates a task without reacquiring its own metadata lock", { timeout: 3000 }, async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const task = await admit(store, directory)
  const result = await store.withStoreLock(async (transaction) => {
    const current = await transaction.task(task.id)
    await transaction.writeRecord("lanes/probe.json", { version: 1, key: "probe", attempt: 1 })
    const changed = await transaction.transition(task.id, { revision: current.revision, state: "queued", phase: "creating-worktree" })
    assert.equal((await transaction.readRecord("lanes/probe.json")).attempt, 1)
    await assert.rejects(transaction.writeRecord("../escape.json", {}), /path|escape|relative/i)
    return changed
  })
  assert.equal(result.phase, "creating-worktree")
  assert.equal(result.revision, task.revision + 1)
})

test("independent processes cannot admit duplicate active tasks for one coder", { timeout: 15000 }, async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const source = `
    const { teamStore } = await import(${JSON.stringify(moduleURL)});
    const store = await teamStore(process.argv[1]);
    try {
      const task = await store.createTask(JSON.parse(process.argv[2]));
      process.stdout.write(JSON.stringify({ id: task.id }));
    } catch (error) {
      if (!/active task|already.*task/i.test(error.message)) throw error;
      process.stdout.write(JSON.stringify({ blocked: true }));
    }
  `
  const input = JSON.stringify({ snapshot: snapshot(), coordinator: { sessionID: "ses_main", directory },
    title: "Concurrent start", prompt: "Implement account API", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  const runs = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, directory, input], { stdio: ["ignore", "pipe", "pipe"] })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
    const output = []
    const errors = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.stderr.on("data", (chunk) => errors.push(chunk))
    return new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code) => {
        if (code !== 0) return reject(new Error(Buffer.concat(errors).toString()))
        resolve(JSON.parse(Buffer.concat(output).toString()))
      })
    })
  })
  const results = await Promise.all(runs)
  assert.equal(results.filter((result) => result.id).length, 1)
  assert.equal(results.filter((result) => result.blocked).length, 5)
  assert.equal((await store.tasks()).length, 1)
})

test("independent processes cannot admit two active tasks of one follow-up line, even for different coders; once its child ends the line is free again", { timeout: 15000 }, async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const source = `
    const { teamStore } = await import(${JSON.stringify(moduleURL)});
    const store = await teamStore(process.argv[1]);
    try {
      const task = await store.createTask(JSON.parse(process.argv[2]));
      process.stdout.write(JSON.stringify({ id: task.id }));
    } catch (error) {
      if (error.code !== "NUREL_FOLLOWUP_RUNNING") throw error;
      process.stdout.write(JSON.stringify({ refused: error.message, running: error.taskID }));
    }
  `
  const lineage = { parent: `task-${"a".repeat(32)}`, root: `task-${"a".repeat(32)}`, depth: 1, key: "b".repeat(64), consumed: { modelRequests: 0, toolCalls: 0, reviewRounds: 0 } }
  const input = (agent) => JSON.stringify({ snapshot: { ...snapshot(agent), lineage }, coordinator: { sessionID: "ses_main", directory },
    title: "Follow-up: accounts", prompt: "Build what was left open", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  const runs = Array.from({ length: 6 }, (_, index) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, directory, input(`coder-${index}`)], { stdio: ["ignore", "pipe", "pipe"] })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
    const output = []
    const errors = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.stderr.on("data", (chunk) => errors.push(chunk))
    return new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code) => {
        if (code !== 0) return reject(new Error(Buffer.concat(errors).toString()))
        resolve(JSON.parse(Buffer.concat(output).toString()))
      })
    })
  })
  const results = await Promise.all(runs)
  const [admitted, ...more] = results.filter((result) => result.id)
  assert.deepEqual(more, [])
  const refused = results.filter((result) => result.refused)
  assert.equal(refused.length, 5)
  for (const result of refused) {
    assert.equal(result.running, admitted.id)
    assert.match(result.refused, new RegExp(`^Task ${lineage.parent}'s follow-up already runs as task ${admitted.id} \\(coder-\\d, queued\\)`))
  }
  assert.deepEqual((await store.tasks()).map((task) => task.id), [admitted.id])
  const child = await store.task(admitted.id)
  await store.transition(child.id, { revision: child.revision, state: "cancelled", phase: "ended" })
  assert.equal((await admit(store, directory, { ...snapshot("coder-9"), lineage })).snapshot.lineage.key, lineage.key, "an ended child holds the line no longer")
})

test("a history recovery has one successor: a second task bound to its token is refused naming the first, ended or not, and the binding is checked", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const recovery = { from: `task-${"c".repeat(32)}`, token: "d".repeat(32) }
  const [first, second] = await Promise.allSettled([admit(store, directory, { ...snapshot("coder-a"), recovery }), admit(await openElsewhere(directory), directory, { ...snapshot("coder-b"), recovery })])
  const admitted = [first, second].filter((result) => result.status === "fulfilled").map((result) => result.value)
  assert.equal(admitted.length, 1)
  const refused = [first, second].find((result) => result.status === "rejected").reason
  assert.deepEqual([refused.code, refused.taskID], ["NUREL_RECOVERY_BOUND", admitted[0].id])
  assert.match(refused.message, new RegExp(`^Task ${recovery.from} already continues in a fresh session as task ${admitted[0].id}`))
  const task = await store.task(admitted[0].id)
  assert.deepEqual(task.snapshot.recovery, recovery)
  await store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  await assert.rejects(admit(store, directory, { ...snapshot("coder-c"), recovery }), (error) => error.code === "NUREL_RECOVERY_BOUND" && error.taskID === task.id, "an ended successor is still the recovery's one")
  await assert.rejects(admit(store, directory, { ...snapshot("coder-c"), recovery: { from: "not-a-task", token: "e" } }), /Invalid frozen recovery binding/)
})

test("record facades share guarded atomic storage inside a transaction without another lock", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  const mail = store.records("mail/inbox")
  assert.deepEqual(await mail.list(), [])
  assert.equal(await mail.read("missing.json"), undefined)
  await store.withStoreLock(async () => {
    await mail.publish("first.json", { version: 1, text: "frozen" })
    await mail.write("cursor.json", { version: 1, count: 1 })
    await mail.write("cursor.json", { version: 1, count: 2 })
    await assert.rejects(mail.publish("first.json", { text: "changed" }), /EEXIST/)
  })
  assert.deepEqual(await mail.list(), ["cursor.json", "first.json"])
  assert.equal((await mail.read("first.json")).text, "frozen")
  assert.equal((await mail.read("cursor.json")).count, 2)
  assert.throws(() => store.records("../outside"), /relative|path/i)
  await assert.rejects(mail.write("../outside.json", {}), /name|path/i)
  await assert.rejects(mail.write("huge.json", { data: "x".repeat(4 * 1024 * 1024) }), /limit/i)
})

test("a captured transaction cannot regain authority during a later lock", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  const captured = await store.withStoreLock((transaction) => transaction)
  await store.withStoreLock(async (current) => {
    await assert.rejects(captured.writeRecord("lanes/stale.json", { version: 1 }), /outside|expired|lock/i)
    await current.writeRecord("lanes/current.json", { version: 1 })
  })
})

test("record writes reject symlink ancestors before creating descendants", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  const outside = await workspace(t)
  await symlink(outside, path.join(store.directory, "mail"))
  await assert.rejects(store.records("mail/inbox").write("probe.json", { version: 1 }), /escape|workspace/i)
  assert.deepEqual(await readdir(outside), [])
})

test("terminal tasks archive without slowing admission or losing actor lookup", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const created = await admit(store, directory)
  await mkdir(created.worktree, { recursive: true })
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_finished" })
  const terminal = await store.transition(created.id, { revision: bound.revision, state: "failed", phase: "ended" })
  assert.equal((await store.task(terminal.id)).state, "failed")
  assert.equal((await store.actor({ sessionID: "ses_finished", directory: created.worktree })).taskID, created.id)
  assert.deepEqual(await readdir(path.join(store.directory, "tasks")), [])
  assert.deepEqual(await readdir(path.join(store.directory, "archive")), [`${created.id}.json`])
  // Admission must not load all historical snapshots. A corrupt archive is
  // reported when requested, while unrelated active admission remains possible.
  await writeFile(path.join(store.directory, "snapshots", `${created.id}.json`), "broken archive snapshot")
  const next = await admit(store, directory)
  assert.notEqual(next.id, created.id)
  await assert.rejects(store.task(created.id), /corrupt|JSON/i)
})

test("a crash between terminal publication and archival never consumes active capacity", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const created = await admit(store, directory)
  await store.transition(created.id, { revision: created.revision, state: "cancelled", phase: "ended" })
  await rename(path.join(store.directory, "archive", `${created.id}.json`), path.join(store.directory, "tasks", `${created.id}.json`))
  const next = await admit(await open(directory), directory)
  assert.notEqual(next.id, created.id)
  assert.equal((await store.task(created.id)).state, "cancelled")
  assert.deepEqual(await readdir(path.join(store.directory, "archive")), [`${created.id}.json`])
})

test("names-only record listing skips old JSON payloads while retaining file guards", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  const mail = store.records("mail/probe")
  await mail.publish("old.json", { version: 1 })
  await writeFile(path.join(store.directory, "mail/probe/old.json"), "invalid JSON")
  assert.deepEqual(await mail.list({ namesOnly: true }), ["old.json"])
  await assert.rejects(mail.list(), /JSON|corrupt/i)
  await assert.rejects(mail.read("old.json"), /JSON|corrupt/i)
  await symlink(path.join(store.directory, "manifest.json"), path.join(store.directory, "mail/probe/link.json"))
  await assert.rejects(mail.list({ namesOnly: true }), /record|regular|file/i)
})

test("record moves validate both names and atomically replace only another record in that folder", async (t) => {
  const store = await open(await workspace(t))
  const records = store.records("assets")
  await records.write("index.json", { version: 1, marker: "current" })
  await records.write("index.previous.json", { version: 1, marker: "previous" })
  await assert.rejects(records.move("../manifest.json", "index.previous.json"), /Invalid team record name/)
  await assert.rejects(records.move("index.json", "../manifest.json"), /Invalid team record name/)
  assert.equal((await records.read("index.json")).marker, "current")
  await records.move("index.json", "index.previous.json")
  assert.equal(await records.read("index.json"), undefined)
  assert.equal((await records.read("index.previous.json")).marker, "current")
})

test("active-only task observation excludes archived snapshots without changing legacy enumeration", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const created = await admit(store, directory)
  await store.transition(created.id, { revision: created.revision, state: "failed", phase: "ended" })
  const active = await admit(store, directory)
  await writeFile(path.join(store.directory, "snapshots", `${created.id}.json`), "broken archive snapshot")
  assert.deepEqual((await store.tasks({ activeOnly: true })).map((item) => item.id), [active.id])
  await assert.rejects(store.tasks(), /corrupt|JSON/i)
})

test("archived tasks are served from the cache without reading their files, each read a copy, and a replaced archive is read anew", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const created = await admit(store, directory)
  await store.transition(created.id, { revision: created.revision, state: "cancelled", phase: "ended", lastError: "No longer needed" })
  await store.task(created.id)
  const { withFileCalls } = await import("./fixtures/file-calls.js")
  const listed = await withFileCalls(store.directory, () => store.tasks(), ["readFile"])
  assert.equal(listed.calls.readFile, 0, "a cached archive is looked at, not read")
  listed.result[0].counters.toolCalls = 99
  listed.result[0].snapshot.profile = "Caller changed snapshot"
  const next = await store.task(created.id)
  assert.deepEqual([next.counters.toolCalls, next.snapshot.profile], [0, "Frozen backend specialty"], "a caller's change never reaches the cache")
  // Replacing the archived record changes its identity: the cache is never trusted past it.
  const file = path.join(store.directory, "archive", `${created.id}.json`)
  const record = JSON.parse(await readFile(file, "utf8"))
  await writeFile(`${file}.tmp`, JSON.stringify({ ...record, lastError: "Replaced" }))
  await rename(`${file}.tmp`, file)
  assert.equal((await store.task(created.id)).lastError, "Replaced")
})

test("the team's signature changes with its records, not with lock turns, terminal heartbeats or log appends", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const before = await store.signature()
  await store.withStoreLock(async () => {})
  await mkdir(path.join(store.directory, "attached"), { recursive: true })
  await writeFile(path.join(store.directory, "attached", "ses_main.json"), "{}")
  await mkdir(path.join(store.directory, "log"), { recursive: true })
  await writeFile(path.join(store.directory, "log", "2026-10-22.jsonl"), "{}\n")
  assert.equal(await store.signature(), before)
  const task = await admit(store, directory)
  const admitted = await store.signature()
  assert.notEqual(admitted, before)
  const { sendMail } = await import("../src/team-mail.js")
  await sendMail(store, { role: "coordinator", sessionID: "ses_main" }, { to: task.id, body: "One more thing", intent: "note" })
  const mailed = await store.signature()
  assert.notEqual(mailed, admitted, "a new mailbox shows")
  await sendMail(store, { role: "coordinator", sessionID: "ses_main" }, { to: task.id, body: "And another", intent: "note" })
  const again = await store.signature()
  assert.notEqual(again, mailed, "a message in an existing mailbox shows")
  const current = await store.task(task.id)
  await store.transition(task.id, { revision: current.revision, state: "cancelled", phase: "ended", lastError: "No longer needed" })
  assert.notEqual(await store.signature(), again, "archiving moves a record between folders")
})

test("a read-only transaction never takes a lock turn; one that meets a writer reads again", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const own = await admit(store, directory, snapshot("backend"))
  const other = await admit(store, directory, snapshot("frontend"))
  const lock = path.join(store.directory, "locks/store.lock")
  const { readLockDiagnostics } = await import(new URL("../src/lock.js", import.meta.url).href)
  // A writer elsewhere in this process (another coder's step), started while the read runs.
  const writer = (id) => {
    const start = Promise.withResolvers()
    const done = start.promise.then(async () => {
      const current = await store.task(id)
      await store.transition(id, { revision: current.revision, state: current.state, counters: { toolCalls: current.counters.toolCalls + 1 } })
    })
    return { run: () => { start.resolve(); return done } }
  }
  const quiet = { runs: 0 }
  assert.equal(await store.withStoreLock(async (transaction) => { quiet.runs++; return (await transaction.task(own.id)).revision }, { readOnly: true, operation: "check" }), own.revision)
  assert.equal(quiet.runs, 1)
  assert.notEqual((await readLockDiagnostics(lock)).current.operation, "check", "it took no turn")
  // Another task's writer ran during the read: it reads once more, still without a turn.
  const once = { runs: 0, writes: [writer(other.id)] }
  const read = await store.withStoreLock(async (transaction) => {
    const current = await transaction.task(own.id)
    await once.writes[once.runs++]?.run()
    return current.revision
  }, { readOnly: true, operation: "check" })
  assert.deepEqual([read, once.runs], [own.revision, 2])
  assert.notEqual((await readLockDiagnostics(lock)).current.operation, "check", "it took no turn")
  // A writer met twice: the third read keeps what it read, still without a turn.
  const busy = { runs: 0, writes: [writer(own.id), writer(own.id)] }
  const seen = await store.withStoreLock(async (transaction) => {
    const current = await transaction.task(own.id)
    await busy.writes[busy.runs++]?.run()
    return current.counters.toolCalls
  }, { readOnly: true, operation: "check" })
  assert.deepEqual([seen, busy.runs], [2, 3])
  assert.notEqual((await readLockDiagnostics(lock)).current.operation, "check", "it took no turn")
  await assert.rejects(store.withStoreLock((transaction) => transaction.writeRecord("probe/x.json", {}), { readOnly: true }), /read-only transaction cannot write/)
})

test("a read-only transaction stops retrying at its deadline when writers invalidate every read", { timeout: 5000 }, async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const own = await admit(store, directory)
  const writes = Array.from({ length: 8 }, () => {
    const start = Promise.withResolvers()
    const done = start.promise.then(async () => {
      await setTimeout(25)
      const current = await store.task(own.id)
      await store.transition(own.id, { revision: current.revision, state: current.state, counters: { toolCalls: current.counters.toolCalls + 1 } })
    })
    return { run: () => { start.resolve(); return done } }
  })
  const reads = { count: 0 }
  await assert.rejects(store.withStoreLock(async (transaction) => {
    const current = await transaction.task(own.id)
    await writes[reads.count++]?.run()
    return current.counters.toolCalls
  }, { readOnly: true, timeoutMs: 50, operation: "bounded read" }), { code: "NUREL_LOCK_TIMEOUT" })
  assert.ok(reads.count < 9, "the read stops before all overlapping writers finish")
})

test("a read-only transaction never returns half of a related locked update, read by another store instance", async (t) => {
  const directory = await workspace(t)
  const writer = await open(directory)
  const reader = await openElsewhere(directory)
  await writer.records("probe").write("left.json", { version: 1, epoch: 0 })
  await writer.records("probe").write("right.json", { version: 1, epoch: 0 })
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  // One transaction writes both records, pausing between them with the lock held.
  const writing = writer.withStoreLock(async (transaction) => {
    await transaction.writeRecord("probe/left.json", { version: 1, epoch: 1 })
    entered.resolve()
    await release.promise
    await transaction.writeRecord("probe/right.json", { version: 1, epoch: 1 })
  }, { operation: "paired writer" })
  await entered.promise
  const reading = reader.withStoreLock(async (transaction) => [(await transaction.readRecord("probe/left.json")).epoch, (await transaction.readRecord("probe/right.json")).epoch],
    { readOnly: true, operation: "paired reader" })
  const early = await Promise.race([reading, setTimeout(300, "waiting")])
  release.resolve()
  await writing
  assert.equal(early, "waiting", "the read waits while the writer is midway")
  assert.deepEqual(await reading, [1, 1])
})

// Metadata a reader cannot list, read or validate proves nothing about a writer. Once, a folder that
// could not be listed read as no lock at all, and an unreadable generation as abandoned once 40 s old.
for (const [kind, metadata] of [["folder", "a lock folder it cannot list"], ["record", "an unreadable lock generation 40 s old"]]) test(`a read-only transaction meeting ${metadata} waits, never reading beside a writer midway`, { skip: process.getuid?.() === 0 }, async (t) => {
  const directory = await workspace(t)
  const writer = await open(directory)
  const reader = await openElsewhere(directory)
  await writer.records("probe").write("left.json", { version: 1, epoch: 0 })
  await writer.records("probe").write("right.json", { version: 1, epoch: 0 })
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const writing = writer.withStoreLock(async (transaction) => {
    await transaction.writeRecord("probe/left.json", { version: 1, epoch: 1 })
    entered.resolve()
    await release.promise
    await transaction.writeRecord("probe/right.json", { version: 1, epoch: 1 })
  }, { operation: "paired writer" })
  await entered.promise
  const locks = path.join(writer.directory, "locks")
  const changed = kind === "folder" ? locks
    : path.join(locks, `store.lock.${Math.max(...(await readdir(locks)).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.slice("store.lock.".length))))}`)
  const mode = (await stat(changed)).mode & 0o777
  try {
    await chmod(changed, kind === "folder" ? 0o300 : 0)
    if (kind === "record") await utimes(changed, new Date(Date.now() - 40000), new Date(Date.now() - 40000))
    const reading = reader.withStoreLock(async (transaction) => [(await transaction.readRecord("probe/left.json")).epoch, (await transaction.readRecord("probe/right.json")).epoch],
      { readOnly: true, operation: "paired reader" })
    const early = await Promise.race([reading, setTimeout(300, "waiting")])
    // The writer reads its own generation to release it.
    await chmod(changed, mode)
    release.resolve()
    await writing
    assert.equal(early, "waiting", "the read waits: it neither fails nor reads beside the writer")
    assert.deepEqual(await reading, [1, 1])
  } finally {
    await chmod(changed, mode)
    release.resolve()
    await writing
  }
})

test("an active task is read again only once one of its files changed, and each read gets its own copy", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const created = await admit(store, directory)
  const { withFileCalls } = await import("./fixtures/file-calls.js")
  const first = await store.task(created.id)
  const again = await withFileCalls(store.directory, () => store.task(created.id), ["readFile"])
  assert.equal(again.calls.readFile, 0, "unchanged files are looked at, not read")
  assert.deepEqual(again.result, first)
  again.result.counters.toolCalls = 99
  assert.equal((await store.task(created.id)).counters.toolCalls, 0, "a caller's copy never reaches the cache")
  await store.transition(created.id, { revision: first.revision, state: first.state, counters: { toolCalls: 1 } })
  const moved = await withFileCalls(store.directory, () => store.task(created.id), ["readFile"])
  assert.ok(moved.calls.readFile > 0)
  assert.equal(moved.result.counters.toolCalls, 1)
})

test("a named read-only transaction answers from its last read while its records stay and the caller's own checks pass", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const created = await admit(store, directory)
  const runs = { count: 0 }
  const live = { ok: true }
  const read = () => store.withStoreLock(async (transaction) => { runs.count++; return (await transaction.task(created.id)).counters }, {
    operation: "check", readOnly: true, reuse: { key: `counters:${created.id}`, still: async () => live.ok } })
  assert.deepEqual([await read(), await read(), runs.count], [created.counters, created.counters, 1])
  const copy = await read()
  copy.toolCalls = 99
  assert.equal((await read()).toolCalls, 0, "each answer is a copy")
  live.ok = false
  await read()
  assert.equal(runs.count, 2, "a check of what no record shows that fails reads again")
  live.ok = true
  await store.transition(created.id, { revision: created.revision, state: created.state, counters: { toolCalls: 1 } })
  assert.equal((await read()).toolCalls, 1)
  assert.equal(runs.count, 3, "a changed record reads again")
})

test("a task archived while its folders are being read is listed once, never as a duplicate; one in both folders still is", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const team = path.join(directory, ".nurel", "team")
  const failures = []
  for (let round = 0; round < 40; round++) {
    const task = await admit(store, directory)
    const file = `${task.id}.json`
    const reads = Array.from({ length: 20 }, () => store.tasks().then((tasks) => {
      if (tasks.filter((item) => item.id === task.id).length !== 1) failures.push(`round ${round}: listed ${tasks.filter((item) => item.id === task.id).length} times`)
    }, (error) => failures.push(`round ${round}: ${error.message}`)))
    await setTimeout(0)
    await rename(path.join(team, "tasks", file), path.join(team, "archive", file))
    await Promise.all(reads)
  }
  assert.deepEqual(failures, [])
  // A record in both folders at once is no move: it still refuses.
  const task = await admit(store, directory)
  await writeFile(path.join(team, "archive", `${task.id}.json`), await readFile(path.join(team, "tasks", `${task.id}.json`)))
  await assert.rejects(store.tasks(), /Ambiguous duplicate active\/archived task/)
})

test("createTask enforces request cap atomically across two stores, archival, set-aside damaged records, orphan snapshots, cancellation and slot claims", async (t) => {
  const directory = await workspace(t)
  const firstStore = await open(directory)
  const secondStore = await openElsewhere(directory)
  await firstStore.registerCoordinator({ sessionID: "ses_main", directory })
  const request = {
    version: 1,
    requestID: `req-${"1".repeat(32)}`,
    batchID: `batch-${"a".repeat(32)}`,
    mode: "investigation",
    limit: 2,
    refill: "explicit",
    openedBy: { kind: "human-message", sessionID: "ses_main", messageID: "msg_1" },
    openedAt: Date.now(),
  }
  const withRequest = (agent) => ({ ...snapshot(), agent, request })
  // An orphan snapshot without a durable task record spends nothing.
  const orphanID = `task-${"f".repeat(32)}`
  await writeFile(path.join(directory, ".nurel/team/snapshots", `${orphanID}.json`),
    JSON.stringify({ version: 1, digest: "0".repeat(64), snapshot: withRequest("writer") }))

  // Admit task 1, then cancel and archive it: cancellation + archive preserve the charge.
  const first = await admit(firstStore, directory, withRequest("writer"))
  await firstStore.transition(first.id, { revision: first.revision, state: "cancelled", phase: "ended" })
  await firstStore.archiveEnded(first.id)

  // Failed pre-admission attempt (invalid prompt) spends nothing.
  await assert.rejects(firstStore.createTask({ snapshot: withRequest("writer"), coordinator: { sessionID: "ses_main", directory },
    title: "Bad", prompt: "", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) }), /Invalid task title/)

  // Compete across two store instances for the final slot (2 of 2).
  const competing = await Promise.allSettled([
    admit(firstStore, directory, withRequest("writer-a")),
    admit(secondStore, directory, withRequest("writer-b")),
  ])
  const won = competing.filter((item) => item.status === "fulfilled")
  const lost = competing.filter((item) => item.status === "rejected")
  assert.equal(won.length, 1, "exactly one contender wins the final slot")
  assert.equal(lost.length, 1, "the other contender is refused")
  assert.equal(lost[0].reason.message, "Request task limit reached (2 of 2 tasks started). Report what is known, what remains, and what evidence or decision you need. Existing tasks can finish. New tasks require another allowance from the user.")

  // Corrupting and setting aside a charged task preserves its charge across restarts.
  const winner = won[0].value
  const winnerFile = path.join(directory, ".nurel/team/tasks", `${winner.id}.json`)
  await writeFile(winnerFile, "{corrupt json")
  // While corrupt and unreadable, new admission is refused rather than resetting the count.
  await assert.rejects(admit(await openElsewhere(directory), directory, withRequest("writer-c")), /Corrupt JSON|damaged|limit/i)
  await firstStore.setAsideTask(winner.id)
  // After setting aside the damaged task, the batch is STILL at 2 of 2 (charge preserved!).
  await assert.rejects(admit(await openElsewhere(directory), directory, withRequest("writer-c")), /Request task limit reached \(2 of 2 tasks started\)/)

  // Slot claims reserve capacity before side effects, release cleanly, and reconcile dead-PID claims.
  const batch2 = { ...request, batchID: `batch-${"b".repeat(32)}`, limit: 1 }
  const claim = await firstStore.claimRequestSlot(batch2)
  await assert.rejects(admit(secondStore, directory, { ...snapshot(), agent: "writer-d", request: batch2 }), /Request task limit reached \(1 of 1 tasks started\)/)
  await firstStore.releaseRequestSlot(batch2.batchID, claim)
  // Simulate an abandoned claim left by a dead process: reconciled automatically before next start.
  const ledgerName = `${createHash("sha256").update(batch2.batchID).digest("hex").slice(0, 32)}.json`
  const ledgerFile = path.join(directory, ".nurel/team/request-charges", ledgerName)
  const existing = JSON.parse(await readFile(ledgerFile, "utf8"))
  await writeFile(ledgerFile, JSON.stringify({ ...existing, claims: [{ token: "dead-claim", pid: 99999999, host: existing.claims?.[0]?.host, createdAt: Date.now() }] }))
  const admitted = await admit(secondStore, directory, { ...snapshot(), agent: "writer-d", request: batch2 })
  assert.match(admitted.id, /^task-[a-f0-9]{32}$/)
})

test("S33/L19: a charge-ledger write failure after task publication still returns the admitted task and reconciles its charge; pre-publication failure spends nothing", async (t) => {
  const directory = await workspace(t)
  const store = await open(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const request = {
    version: 1,
    requestID: `req-${"2".repeat(32)}`,
    batchID: `batch-${"c".repeat(32)}`,
    mode: "investigation",
    limit: 2,
    refill: "explicit",
    openedBy: { kind: "human-message", sessionID: "ses_main", messageID: "msg_1" },
    openedAt: Date.now(),
  }
  const withRequest = (agent) => ({ ...snapshot(), agent, request })
  const tasksDir = path.join(directory, ".nurel/team/tasks")
  const chargesDir = path.join(directory, ".nurel/team/request-charges")
  await mkdir(chargesDir, { recursive: true, mode: 0o700 })
  t.after(async () => {
    await chmod(tasksDir, 0o700).catch(() => undefined)
    await chmod(chargesDir, 0o700).catch(() => undefined)
  })

  // Pre-publication failure (tasks/ unwritable): throws and spends nothing.
  await chmod(tasksDir, 0o500)
  await assert.rejects(admit(store, directory, withRequest("writer-pre")), /EACCES|EPERM/)
  await chmod(tasksDir, 0o700)

  // Post-publication ledger write failure (request-charges/ unwritable): task IS durably published,
  // createTask returns its ID, and the count stays accurate (1 of 2).
  await chmod(chargesDir, 0o500)
  const first = await admit(store, directory, withRequest("writer-1"))
  assert.match(first.id, /^task-[a-f0-9]{32}$/)
  await chmod(chargesDir, 0o700)

  // Next admission sees `first` via the union, reconciles both into the ledger, and caps at 2/2.
  const second = await admit(await openElsewhere(directory), directory, withRequest("writer-2"))
  assert.match(second.id, /^task-[a-f0-9]{32}$/)
  await assert.rejects(admit(await openElsewhere(directory), directory, withRequest("writer-3")), /Request task limit reached \(2 of 2 tasks started\)/)
})
