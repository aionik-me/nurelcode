import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { HOST, processMark } from "../src/lock.js"
import path from "node:path"
import { teamStore } from "../src/team-store.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createTaskSetup, setupNote } from "../src/team-setup.js"
import { runGit, createTaskWorktree } from "../src/team-worktree.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { setTimeout } from "node:timers/promises"
import { saveRegistry } from "../src/registry.js"
import { machinePool } from "../src/machine-pool.js"
import { readTeamLog } from "../src/team-log.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { lowered } from "./fixtures/priority.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t, command, { setupTimeoutMs } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-setup-")))
  removeLast(t, workspace)
  await runGit(workspace, ["init", "-q"])
  await runGit(workspace, ["-c", "user.name=Fixture", "-c", "user.email=fixture@nurel.invalid", "commit", "--allow-empty", "-qm", "base"])
  const oid = async (name) => (await runGit(workspace, ["rev-parse", name])).toString().trim()
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot()
  frozen.team.setup = command
  if (setupTimeoutMs) frozen.bounds.setupTimeoutMs = setupTimeoutMs
  const task = await store.createTask({ coordinator, snapshot: frozen, title: "Setup", prompt: "Work", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, task)
  const runner = createTaskRunner(store)
  const held = await runner.acquire(task.id)
  t.after(() => runner.release(held.ticket).catch(() => {}))
  return { store, task, runner, held, options: {} }
}

test("successful configured setup runs privately once and recorded evidence prevents replay", async (t) => {
  const { store, task, options } = await fixture(t, "printf installed >> setup.txt")
  const prepare = createTaskSetup({ store })
  const result = await prepare(task, options)
  assert.equal(result.passed, true)
  await prepare(task, options)
  assert.equal(await readFile(path.join(task.worktree, "setup.txt"), "utf8"), "installed")
  const record = await store.records("setup").read(`${task.id}.json`)
  assert.deepEqual([record.status, record.ownerPID, record.host, record.boot, record.start], ["passed", process.pid, HOST, processMark().boot, processMark().start],
    "the record carries its owner's mark (src/lock.js processMark)")
  await assert.rejects(readFile(path.join(store.workspace, "setup.txt")), /ENOENT/)
})

test("a definitely completed setup failure is retryable under the same frozen command", async (t) => {
  const { store, task, options } = await fixture(t, "test -f attempted || { touch attempted; exit 7; }; printf ready > setup.txt")
  const prepare = createTaskSetup({ store })
  assert.equal((await prepare(task, options)).code, 7)
  assert.equal((await store.records("setup").read(`${task.id}.json`)).status, "failed")
  const result = await prepare(task, options)
  assert.equal(result.passed, true)
  assert.equal(await readFile(path.join(task.worktree, "setup.txt"), "utf8"), "ready")
})

test("a setup that fails is no dead end: the coder starts with its output and is told to fix it or tell main", async (t) => {
  const { store, task, options } = await fixture(t, "printf 'npm error code EUSAGE\nnpm error npm ci requires a package-lock.json\n' >&2; exit 1")
  const result = await createTaskSetup({ store })(task, options)
  assert.deepEqual([result.passed, result.code], [false, 1])
  const record = await store.records("setup").read(`${task.id}.json`)
  assert.equal(record.status, "failed")
  assert.match(record.result.stderr, /npm error code EUSAGE/)
  const note = setupNote(task, record)
  assert.ok(note.startsWith("Checkout setup failed before you started: `printf 'npm error code EUSAGE"), note)
  assert.match(note, /exited 1\. The end of its output:\n```\nnpm error code EUSAGE\nnpm error npm ci requires a package-lock\.json\n```\n/)
  assert.match(note, /Fix what it needs as part of this task .* workflow_task_test runs the setup again\. Otherwise tell main with workflow_message what the setup needs/)
  assert.equal(setupNote({ ...task, snapshotDigest: "other" }, record), undefined, "another task's record says nothing")
  assert.match((await readTeamLog(store.directory)).map((entry) => entry.detail).join("\n"), /The checkout setup failed \(exit 1\): npm ci requires a package-lock\.json; .* starts with its output/)
})

test("a setup whose target the checkout lacks is skipped without a run, and its note rides on the assignment", async (t) => {
  const { store, task, options } = await fixture(t, "npm --prefix web ci")
  let calls = 0
  const result = await createTaskSetup({ store, run: async () => { calls++; throw new Error("nothing should run") } })(task, options)
  assert.deepEqual([result.passed, calls], [true, 0])
  const record = await store.records("setup").read(`${task.id}.json`)
  assert.equal(record.status, "passed")
  assert.equal(setupNote(task, record), "Checkout setup: The setup `npm --prefix web ci` was skipped: this checkout has no web/package.json.")
})

// TE6: the setup's bound ran from the task's first claim, so a wait for a machine slot or a restart spent
// it, and a setup cut off by it ended the task before its coder ran.
test("a setup command has its own bound from its start, and one that runs past it is a failed setup its coder starts with", async (t) => {
  const { store, task, options } = await fixture(t, "make deps")
  const runs = []
  const timedOut = async (input) => {
    runs.push(input.deadline)
    return { passed: false, code: null, killedBy: "SIGTERM", timedOut: true, aborted: false, background: false, truncated: false,
      stdout: "", stderr: "make: building the parser\n", elapsedMs: 600000, completionScope: "foreground-and-original-process-group" }
  }
  const before = Date.now()
  const result = await createTaskSetup({ store, run: timedOut })(task, options)
  const after = Date.now()
  assert.ok(runs[0] >= before + task.snapshot.bounds.setupTimeoutMs && runs[0] <= after + task.snapshot.bounds.setupTimeoutMs, "its bound runs from its own start")
  assert.deepEqual([result.passed, result.timedOut], [false, true])
  const record = await store.records("setup").read(`${task.id}.json`)
  assert.equal(record.status, "failed")
  assert.equal(setupNote(task, record).split("\n")[0], "Checkout setup failed before you started: `make deps` ran past its 10 min bound (team setupTimeoutMs) and was stopped. The end of its output:")
  assert.match((await readTeamLog(store.directory)).map((entry) => entry.detail).join("\n"), /The checkout setup failed \(ran past its 10 min bound\): make: building the parser; .* starts with its output/)
})

test("a full machine pool delays a heavy setup for as long as it stays full and never ends it", async (t) => {
  const { store, task, options } = await fixture(t, "sleep 0; printf ready > setup.txt", { setupTimeoutMs: 400 })
  const registry = path.join(store.workspace, ".nurel", "machine-registry.json")
  await saveRegistry(registry, { ...teamRegistry(), machine: { heavySlots: 1, heavy: ["sleep*"] } })
  const machine = machinePool({ registry, directory: path.join(store.workspace, ".nurel", "machine-slots"), pollMs: 10 })
  const holder = await machine.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  const pending = createTaskSetup({ store, machine })(task, options)
  // Full for three times the setup's own bound.
  await setTimeout(1200)
  await holder.release()
  assert.equal((await pending).passed, true)
  assert.equal(await readFile(path.join(task.worktree, "setup.txt"), "utf8"), "ready")
})

test("an unknown setup outcome and a crashed running intent never silently rerun", async (t) => {
  const { store, task, options } = await fixture(t, "printf configured")
  let calls = 0
  const prepare = createTaskSetup({ store, run: async () => { calls++; throw new Error("process cleanup uncertain") } })
  await assert.rejects(prepare(task, options), /cleanup uncertain/)
  await assert.rejects(prepare(task, options), /unconfirmed/)
  assert.equal(calls, 1)
  const records = store.records("setup")
  const record = await records.read(`${task.id}.json`)
  await store.withStoreLock(() => records.write(`${task.id}.json`, { ...record, status: "running" }))
  await assert.rejects(prepare(task, options), /unconfirmed/)
  assert.equal(calls, 1)
})

test("setup rejects a changed snapshot and damaged outcomes before executing a command", async (t) => {
  const { store, task, options } = await fixture(t, "printf configured")
  let calls = 0
  const prepare = createTaskSetup({ store, run: async () => { calls++; return { completionScope: "foreground-and-original-process-group", passed: true, stdout: "", stderr: "", code: 0, killedBy: null, timedOut: false, aborted: false, background: false, truncated: false, elapsedMs: 1 } } })
  await assert.rejects(prepare({ ...task, snapshotDigest: "forged" }, options), /snapshot identity/)
  await prepare(task, options)
  const records = store.records("setup")
  const record = await records.read(`${task.id}.json`)
  await store.withStoreLock(() => records.write(`${task.id}.json`, { ...record, commandHash: "forged" }))
  await assert.rejects(prepare(task, options), /Damaged frozen setup/)
  assert.equal(calls, 1)
})


test("setup cannot accept a forged or truncated success record as completed work", async (t) => {
  const { store, task, options } = await fixture(t, "printf configured")
  const prepare = createTaskSetup({ store })
  await prepare(task, options)
  const records = store.records("setup")
  const good = await records.read(`${task.id}.json`)
  for (const result of [undefined, { ...good.result, code: 7 }, { ...good.result, stdout: null }, { ...good.result, background: true }]) {
    await store.withStoreLock(() => records.write(`${task.id}.json`, { ...good, result }))
    await assert.rejects(prepare(task, options), /Damaged frozen setup/)
  }
})


test("a definite non-start between journaling and launch is retryable", async (t) => {
  const { store, task, options } = await fixture(t, "printf configured")
  let calls = 0
  const prepare = createTaskSetup({ store, run: async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error("cancelled before child spawn"), { code: "NUREL_COMMAND_NOT_STARTED", started: false })
    return { completionScope: "foreground-and-original-process-group", passed: true, stdout: "", stderr: "", code: 0, killedBy: null, timedOut: false, aborted: false, background: false, truncated: false, elapsedMs: 1 }
  } })
  await assert.rejects(prepare(task, options), /cancelled before child spawn/)
  const failure = await store.records("setup").read(`${task.id}.json`)
  assert.equal(failure.status, "failed")
  assert.equal(failure.failureKind, "not-started")
  await prepare(task, options)
  assert.equal(calls, 2)
})

test("a heavy setup takes a machine slot before its journal, at lower priority, and a passed one never waits", async (t) => {
  const { store, task, options } = await fixture(t, "sleep 0; ps -o nice= -p $$ > nice.txt")
  const registry = path.join(store.workspace, ".nurel", "machine-registry.json")
  await saveRegistry(registry, { ...teamRegistry(), machine: { heavySlots: 1, heavy: ["sleep*"] } })
  const machine = machinePool({ registry, directory: path.join(store.workspace, ".nurel", "machine-slots"), pollMs: 10 })
  const holder = await machine.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  const prepare = createTaskSetup({ store, machine })
  const pending = prepare(task, options)
  for (const deadline = Date.now() + 60000; !(await machine.inspect()).waiting.length; await setTimeout(5))
    if (Date.now() > deadline) assert.fail("the heavy setup never waited for a slot")
  assert.equal(await store.records("setup").read(`${task.id}.json`), undefined, "a restart during the wait leaves no unconfirmed record")
  await holder.release()
  assert.equal((await pending).passed, true)
  assert.equal((await readFile(path.join(task.worktree, "nice.txt"), "utf8")).trim(), String(lowered(10)), "10 below this process's priority")
  const again = await machine.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  assert.equal((await prepare(task, options)).passed, true, "the recorded pass returns while the pool is full")
  await again.release()
})
