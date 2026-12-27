import { test } from "node:test"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { mkdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { cleanupTask, pruneTeamTasks, retireWorktrees, terminalHistoryDirectory } from "../src/team-cleanup.js"
import { createTaskWorktree, runGit, taskScratch } from "../src/team-worktree.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { repository } from "./fixtures/team-repo.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { reviewTask } from "./fixtures/review-task.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { setAsideCommand } from "../src/team-store.js"
import { readTeamLog } from "../src/team-log.js"
import { peer, team } from "./fixtures/team-mail.js"
import { alive, HOST, processMark } from "../src/lock.js"

const exists = (directory) => stat(directory).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
const gitAt = async (directory, args) => (await runGit(directory, args)).toString().trim()

async function merged(t, options) {
  const setup = await rebaseTask(t, options)
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [result] = await createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled }).drain()
  assert.equal(result.status, "merged", result.detail)
  return setup
}

// The task cancelled, with its coder and reviewer owners' records changed by change(folder, owner).
async function cancelled(setup, change) {
  const task = await setup.store.task(setup.task.id)
  const ended = await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  for (const [folder, id] of [["runners", task.id], ["review-runners", setup.review.id]]) {
    const owner = await setup.store.records(folder).read(`${id}.json`)
    await setup.store.records(folder).write(`${id}.json`, await change(folder, owner))
  }
  return ended
}
const confirmedStop = (folder, owner) => ({ ...owner, status: "interrupted", nativeStop: { status: "confirmed", at: Date.now(), detail: "Original native loop was confirmed idle" } })

// A pid no process has: a child's, once it ran and was reaped.
async function endedPID() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve) => child.once("exit", resolve))
  return child.pid
}

// A boot of this machine other than this one, as a record's process mark names it (src/lock.js processMark).
const EARLIER_BOOT = "00000000-0000-4000-8000-000000000000"
// Another machine with this machine's host name, as a record's process mark names it.
const TWIN_MACHINE = "0123456789abcdef0123456789abcdef"
// A record as NurelCode wrote it before records carried their writer's process mark.
const unmarked = (record) => ({ ...record, boot: undefined, start: undefined, started: undefined, machine: undefined })
// The boot witness's entry for a record of this machine: keyed by its host and machine identity.
const witnessKey = (key) => processMark().machine ? `${HOST} ${processMark().machine} ${key}` : `${HOST} ${key}`
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")


const claim = (task, pid, at = Date.now()) => ({ version: 1, token: "c".repeat(32), taskID: task.id, pid, at, sessionID: task.sessionID, callID: "call_bash",
  tool: "bash", userID: "msg_coder_user", assistantID: "msg_coder_final", admissionID: null, mutating: true, writeEpoch: 0 })

const cli = (workspace, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--workspace", workspace, ...args], { stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  let errors = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { errors += chunk })
  child.on("error", reject)
  child.on("close", code => resolve({ code, output, errors }))
})

test("confirmed native merge retires owned writer and reviewer worktrees and the coder's scratch folder while keeping their branch and audit", async (t) => {
  const setup = await rebaseTask(t)
  const before = await setup.store.task(setup.task.id)
  await mkdir(path.join(taskScratch(before), "clean"), { recursive: true })
  await writeFile(path.join(taskScratch(before), "clean", "probe.mjs"), "console.log(1)\n")
  const branch = await setup.git(["rev-parse", `refs/heads/${before.branch}`])
  const worker = createIntegrationWorker(setup.store, {
    settled: setup.broker.verifySettled,
    cleanup: (identity, taskID) => setup.broker.cleanup(identity, taskID),
  })
  await enqueueIntegration(setup.store, setup.coordinator, before.id)
  const [result] = await worker.drain()
  assert.equal(result.status, "merged", result.detail)
  assert.equal(await exists(before.worktree), false, "completed task checkout must not leak after integration")
  assert.equal(await exists(setup.review.directory), false, "completed detached review must not leak")
  assert.equal(await exists(taskScratch(before)), false, "the coder's scratch folder goes with its checkouts")
  // The writer checkout is its coder's warm worktree now, detached from the task branch.
  const warm = path.join(setup.workspace, ".nurel/warm", before.agent)
  assert.deepEqual([(await setup.store.records("warm").read(`${before.agent}.json`)).status, await gitAt(warm, ["rev-parse", "HEAD"])], ["parked", before.candidate.writerCommit])
  assert.equal(await runGit(warm, ["symbolic-ref", "-q", "HEAD"]).then(() => "branch", () => "detached"), "detached")
  assert.equal(await setup.git(["rev-parse", `refs/heads/${before.branch}`]), branch)
  const task = await setup.store.task(before.id)
  assert.equal(task.state, "merged")
  assert.deepEqual(task.snapshot, before.snapshot)
  assert.deepEqual(task.counters, before.counters)
  assert.equal(await exists(`${setup.store.directory}/archive/${task.id}.json`), true)
  assert.equal((await setup.store.records("cleanup").read(`${task.id}.json`)).status, "done")
})

test("dry-run lists exact worktrees and opt-in branch deletion without receipts, archive changes or removal", async (t) => {
  const setup = await merged(t)
  const before = await setup.store.task(setup.task.id)
  const result = await setup.broker.cleanup(setup.coordinator, before.id, { dryRun: true, deleteBranches: true })
  assert.equal(result.status, "planned")
  assert.deepEqual(result.worktrees.map(item => item.directory), [before.worktree, setup.review.directory])
  assert.ok(result.worktrees.every(item => item.action === "remove"))
  assert.equal(result.branch.action, "delete")
  assert.equal(await setup.store.records("cleanup").read(`${before.id}.json`), undefined)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.ok(await exists(before.worktree))
  assert.ok(await exists(setup.review.directory))
})

test("CLI keeps uncertain legacy native sessions and supports offline help, dry-run and branch prune", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  const refused = await cli(setup.workspace, ["team", "prune", "--dry-run", "--json"])
  assert.equal(refused.code, 1)
  assert.match(refused.output, /native work is unconfirmed/)
  assert.ok(await exists(task.worktree))
  await setup.broker.cleanup(setup.coordinator, task.id)
  const dry = await cli(setup.workspace, ["team", "prune", "--dry-run", "--delete-branches", "--json"])
  assert.equal(dry.code, 0, dry.errors)
  assert.equal(JSON.parse(dry.output)[0].branch.action, "delete")
  assert.equal(await setup.git(["rev-parse", `refs/heads/${task.branch}`]), task.candidate.writerCommit)
  const pruned = await cli(setup.workspace, ["team", "prune", "--task", task.id, "--delete-branches", "--json"])
  assert.equal(pruned.code, 0, pruned.errors)
  assert.equal(JSON.parse(pruned.output)[0].branch.action, "deleted")
  assert.equal(await setup.git(["branch", "--list", task.branch]), "")
  assert.ok(await exists(`${setup.store.directory}/archive/${task.id}.json`))
  for (const args of [["team", "prune", "-h"], ["help", "team", "prune"]]) {
    const help = await cli(setup.workspace, args)
    assert.equal(help.code, 0, help.errors)
    assert.match(help.output, /--dry-run/)
    assert.match(help.output, /--delete-branches/)
    assert.match(help.output, /Examples:/)
  }
})

test("team prune without --task prunes what reads and names a record that cannot be read with the command that sets it aside", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await setup.broker.cleanup(setup.coordinator, task.id)
  // An archived record that cannot be read: every full listing, the broker's start among them, refuses on it.
  const damaged = `task-${"f".repeat(32)}`
  await writeFile(path.join(setup.store.directory, "archive", `${damaged}.json`), "{broken")
  const pruned = await cli(setup.workspace, ["team", "prune", "--delete-branches"])
  assert.equal(pruned.code, 1, "a record left to set aside is not a clean prune")
  assert.equal(pruned.errors, "")
  assert.match(pruned.output, new RegExp(`^${task.id} · done\\n.*\\n  branch deleted refs/heads/${task.branch}\\n`, "s"))
  assert.ok(pruned.output.includes(`\n${damaged} · damaged · its record could not be read (Corrupt JSON team record ${damaged}.json); set it aside with nurelcode team prune --task ${damaged}\n`), pruned.output)
  assert.equal(await setup.git(["branch", "--list", task.branch]), "", "the rest of the prune happened")

  const aside = await cli(setup.workspace, ["team", "prune", "--task", damaged])
  assert.equal(aside.code, 0, aside.errors)
  assert.match(aside.output, new RegExp(`^${damaged} · set aside · its record could not be read \\(Corrupt JSON team record ${damaged}\\.json\\); kept as .*/\\.nurel/team/damaged/\\d+-${damaged}\\.json\\n$`))
  assert.equal(await exists(path.join(setup.store.directory, "archive", `${damaged}.json`)), false)
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.detail?.startsWith(`Set aside the archived task record ${damaged}.json, which could not be read`)))
  assert.equal((await cli(setup.workspace, ["team", "prune"])).code, 0, "nothing is left to set aside")
})

test("prune never initializes absent team state or contacts a model registry", async (t) => {
  const setup = await repository(t)
  const folder = path.join(setup.directory, "empty")
  await mkdir(folder)
  const result = await cli(folder, ["team", "prune", "--dry-run"])
  assert.equal(result.code, 0, result.errors)
  assert.match(result.output, /No ended team tasks/)
  assert.equal(await exists(path.join(folder, ".nurel")), false)
  for (const args of [["list", "--dry-run"], ["team", "log", "--delete-branches"], ["team", "prune", "--since", "2h"]]) assert.equal((await cli(folder, args)).code, 1)
})

test("team prune --task sets aside a task record that cannot be read, its bytes kept, and never one that reads", async (t) => {
  const setup = await team(t)
  const tasks = path.join(setup.store.directory, "tasks")
  // A copy the Finder made: no task record's name, so the team cannot read its tasks while it is there.
  const copy = "task copy.json"
  const bytes = JSON.stringify({ copied: true })
  await writeFile(path.join(tasks, copy), bytes)
  await assert.rejects(setup.store.tasks({ activeOnly: true }), /Invalid task record filename/)
  assert.deepEqual((await setup.store.taskRecords({ activeOnly: true })).damaged, [{ name: copy, reason: "Invalid task record filename" }])
  assert.equal(setAsideCommand(copy), "nurelcode team prune --task='task copy.json'", "a name the shell would split is quoted")
  assert.equal(setAsideCommand("-v.json"), "nurelcode team prune --task='-v.json'", "and one the option parser would take for an option")
  assert.equal(setAsideCommand("a\u001b[2Jb's.json"), "nurelcode team prune --task='a?[2Jb'\\''s.json'", "a control character is never shown")

  const planned = await cli(setup.workspace, ["team", "prune", "--task", copy, "--dry-run"])
  assert.equal(planned.code, 0, planned.errors)
  assert.match(planned.output, /^task copy\.json · planned · its record could not be read \(Invalid task record filename\); it would be kept as \/.*\/\.nurel\/team\/damaged\/\d+-task copy\.json\n$/)
  assert.equal(await readFile(path.join(tasks, copy), "utf8"), bytes, "a dry run moves nothing")

  const done = await cli(setup.workspace, ["team", "prune", "--task", copy])
  assert.equal(done.code, 0, done.errors)
  const kept = done.output.match(/^task copy\.json · set aside · its record could not be read \(Invalid task record filename\); kept as (\/.*\/\.nurel\/team\/damaged\/\d+-task copy\.json)\n$/)?.[1]
  assert.ok(kept, done.output)
  assert.equal(await readFile(kept, "utf8"), bytes, "its bytes are kept")
  assert.equal(await exists(path.join(tasks, copy)), false)
  assert.deepEqual((await setup.store.tasks({ activeOnly: true })).map((task) => task.id), [setup.task.id], "the team reads its tasks again")

  // A record that reads stays: the running task is pruned as before, which keeps active work.
  await assert.rejects(setup.store.setAsideTask(setup.task.id), new RegExp(`^Error: Task record ${setup.task.id}\\.json can be read, so it stays`))
  const running = await cli(setup.workspace, ["team", "prune", "--task", setup.task.id])
  assert.equal(running.code, 1)
  assert.match(running.output, new RegExp(`^${setup.task.id} · retained · Task ${setup.task.id} is running; cancel resumable work before pruning`))
  assert.equal((await setup.store.task(setup.task.id)).state, "running")
  await assert.rejects(setup.store.setAsideTask("task-missing.json"), /^Error: No task record task-missing\.json in /)

  // A task whose snapshot is gone cannot be loaded either, though its record reads: it goes aside too.
  const other = await peer(setup.store, "coder-b")
  await rm(path.join(setup.store.directory, "snapshots", `${other.task.id}.json`))
  assert.match((await setup.store.setAsideTask(other.task.id)).reason, /^ENOENT: no such file or directory, lstat '.*snapshots\/task-[a-f0-9]{32}\.json'$/)
  assert.equal(await exists(path.join(tasks, `${other.task.id}.json`)), false)
})

for (const kind of ["tracked edits", "staged edits", "untracked files", "ignored files", "hidden index flags", "stat-hidden edits", "changed reviewer HEAD", "symlinked parent"]) test(`cleanup retains every checkout on ${kind}`, async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  const file = path.join(setup.review.directory, "src/api/app.js")
  if (["tracked edits", "staged edits", "stat-hidden edits"].includes(kind)) {
    const before = await stat(file)
    const old = await readFile(file, "utf8")
    await writeFile(file, kind === "stat-hidden edits" ? old.replace(/./, "X") : "Unexpected user edit\n")
    if (kind === "stat-hidden edits") await utimes(file, before.atime, before.mtime)
    if (kind === "staged edits") await gitAt(setup.review.directory, ["add", "src/api/app.js"])
  }
  if (kind === "untracked files") await writeFile(path.join(setup.review.directory, "notes.txt"), "keep me")
  if (kind === "ignored files") {
    const exclude = path.join(setup.workspace, ".git/info/exclude")
    await writeFile(exclude, `${await readFile(exclude, "utf8")}\nprivate-notes.txt\n`)
    await writeFile(path.join(setup.review.directory, "private-notes.txt"), "ignored must still be protected")
  }
  if (kind === "hidden index flags") await gitAt(setup.review.directory, ["update-index", "--assume-unchanged", "src/api/app.js"])
  if (kind === "changed reviewer HEAD") await gitAt(setup.review.directory, ["checkout", "--detach", task.baseCommit])
  if (kind === "symlinked parent") {
    const folder = path.dirname(setup.review.directory)
    await rename(folder, `${folder}-saved`)
    await symlink(`${folder}-saved`, folder)
  }
  await assert.rejects(setup.broker.cleanup(setup.coordinator, task.id), /unexpected|hidden|registration|escaped/)
  assert.ok(await exists(task.worktree), "preflight every resource before removing any checkout")
  assert.ok(await exists(setup.review.directory))
  assert.equal((await setup.store.task(task.id)).state, "merged")
})

for (const kind of ["tool claim", "submission barrier", "native still busy", "unconfirmed native stop", "active owner", "unconfirmed review creation", "unknown test process", "unknown setup process"]) test(`cleanup refuses ${kind}`, async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  if (kind === "tool claim") await setup.store.records(`tool-claims/${task.id}`).write("claim.json", { pending: true })
  if (kind === "submission barrier") await setup.store.records("tool-gates").write(`${task.id}.json`, { version: 1, barrier: "pending" })
  if (kind === "native still busy") setup.client.session.status = async () => ({ data: { [task.sessionID]: { type: "busy" } } })
  if (["unconfirmed native stop", "active owner"].includes(kind)) {
    const record = await setup.store.records("runners").read(`${task.id}.json`)
    await setup.store.records("runners").write(`${task.id}.json`, { ...record, ...(kind === "active owner" ? { status: "active" } : { nativeStop: { status: "unconfirmed", at: Date.now(), detail: "unknown" } }) })
  }
  if (kind === "unconfirmed review creation") {
    const owner = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
    await setup.store.records("review-runners").write(`${setup.review.id}.json`, { ...owner, creation: { status: "unconfirmed", intent: { directory: setup.review.directory, parentID: task.coordinator.sessionID, title: `Nurel review ${setup.review.id}` } } })
  }
  if (kind === "unknown test process") {
    const record = await setup.store.records(`review-checks/${setup.review.id}`).read("test.json")
    await setup.store.records(`review-checks/${setup.review.id}`).write("test.json", { ...record, status: "unknown", result: undefined })
  }
  if (kind === "unknown setup process") await setup.store.records("setup").write(`${task.id}.json`, { version: 1, taskID: task.id,
    snapshotDigest: task.snapshotDigest, directory: task.worktree, status: "unknown" })
  await assert.rejects(setup.broker.cleanup(setup.coordinator, task.id), /drain|idle|unconfirmed|unfinished|ownership/)
  assert.ok(await exists(task.worktree))
  assert.ok(await exists(setup.review.directory))
})

test("automatic cleanup failure preserves successful merge and reports retained reason", async (t) => {
  const setup = await rebaseTask(t)
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, cleanup: async () => { throw new Error("native stop unconfirmed") } })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [result] = await worker.drain()
  assert.equal(result.status, "merged")
  assert.equal(result.cleanup.status, "retained")
  assert.equal(result.cleanup.detail, "native stop unconfirmed")
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.ok(await exists(setup.task.worktree))
})

test("a verified native cleanup proof permits offline retry after unexpected files are resolved", async (t) => {
  const setup = await merged(t)
  const note = path.join(setup.review.directory, "keep-me.txt")
  await writeFile(note, "user note must be retained")
  await assert.rejects(setup.broker.cleanup(setup.coordinator, setup.task.id), /unexpected/)
  assert.equal(await readFile(note, "utf8"), "user note must be retained")
  assert.equal((await setup.store.records("cleanup").read(`${setup.task.id}.json`))?.status, "retained")
  await rm(note)
  assert.equal((await cleanupTask(setup.store, setup.task.id)).status, "done")
  assert.equal(await exists(setup.task.worktree), false)
})

for (const permanent of [false, true]) test(`automatic cleanup ${permanent ? "stops after three refused observations" : "retries a transient release refusal on a later sweep"}`, async (t) => {
  const setup = await rebaseTask(t)
  let calls = 0
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, cleanup: async (...args) => {
    calls++
    if (permanent || calls === 1) throw new Error("Native reviewer is still releasing ownership")
    return setup.broker.cleanup(...args)
  } })
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const [first] = await worker.drain()
  assert.equal(first.cleanup.status, "retained")
  assert.equal(first.cleanup.attempts, 1)
  assert.ok(first.cleanup.retryAt > Date.now(), "no immediate spin on a refused cleanup")
  assert.deepEqual(await worker.drain(), [])
  assert.equal(calls, 1)
  for (let attempt = 1; attempt < (permanent ? 3 : 2); attempt++) {
    const record = await setup.store.records("integration-queue").read(`${setup.task.id}.json`)
    await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...record, cleanup: { ...record.cleanup, retryAt: 0 } })
    const [next] = await worker.drain()
    assert.equal(next.cleanup.attempts, attempt + 1)
    assert.equal(next.cleanup.status, permanent ? "retained" : "done")
  }
  assert.equal(calls, permanent ? 3 : 2)
  assert.deepEqual(await worker.drain(), [])
  assert.equal((await setup.store.task(setup.task.id)).state, "merged")
  assert.equal(await exists(setup.task.worktree), permanent)
})

test("a restarted root recovers cleanup after merge publication", async (t) => {
  const setup = await merged(t)
  const worker = createIntegrationWorker(setup.store, { settled: setup.broker.verifySettled, cleanup: setup.broker.cleanup })
  const [result] = await worker.drain()
  assert.equal(result.status, "merged")
  assert.equal(result.cleanup.status, "done", result.cleanup.detail)
  assert.equal(await exists(setup.task.worktree), false)
  assert.deepEqual(await worker.drain(), [])
})

test("a private rebase whose writer may still run keeps its ended task, the checkouts and its Git as they are, naming what ends the wait", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const operation = await setup.prepare()
  assert.equal((await setup.run(operation.id)).phase, "conflict")
  const task = await cancelled(setup, confirmedStop)
  const journal = await setup.publisher.inspect(operation.id)
  const head = await gitAt(task.worktree, ["rev-parse", "HEAD"])
  const kept = new RegExp(`^Error: Private rebase ${operation.id} of this task is open at conflict; NurelCode process ${process.pid} may still run it; `
    + `retained until the machine restarts, then NurelCode retires it at its next launch, or run nurelcode team prune --task ${task.id}$`)
  await assert.rejects(setup.broker.cleanup(setup.coordinator, task.id), kept)
  await assert.rejects(cleanupTask(setup.store, task.id, { dryRun: true }), kept)
  // Its writer ended in this boot: the Git it ran may outlive it.
  const ended = await heldBy(setup, journal, { ...journal.owner, pid: await endedPID() })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Private rebase ${operation.id} of this task is open at conflict; NurelCode process ${ended.owner.pid}, which ran it, `
    + "has ended in this boot without confirming it stopped, and what it started may outlive it; retained until the machine restarts"))
  assert.deepEqual(await setup.publisher.inspect(operation.id), ended, "the journal stays as it was")
  assert.equal(await gitAt(task.worktree, ["rev-parse", "HEAD"]), head)
  assert.ok((await runGit(task.worktree, ["ls-files", "--unmerged"])).length, "the conflict stays as Git left it")
  assert.equal(await setup.git(["rev-parse", task.branch]), operation.core.writerBefore.commit)
  assert.equal(await runGit(setup.workspace, ["rev-parse", "--verify", "--quiet", `refs/nurel/rebases/${operation.id}/stopped`]).then(() => true, () => false), false)
  assert.ok(await exists(task.worktree))
  assert.ok(await exists(setup.review.directory))
})

test("an ended task's private rebase that finished closes as it stands once its writer ran in an earlier boot: the branch keeps the rebased writer, the commit it rebased stays pinned, and the checkouts retire", async (t) => {
  let fail = true
  const setup = await rebaseTask(t, { afterPhase: (phase) => { if (fail && phase === "candidate-published") { fail = false; throw new Error("Lost after candidate publication") } } })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Lost after candidate publication/)
  const task = await cancelled(setup, confirmedStop)
  const journal = await setup.publisher.inspect(operation.id)
  assert.equal(journal.phase, "candidate-published")
  await heldBy(setup, journal, { ...journal.owner, boot: EARLIER_BOOT })
  const rebased = journal.writerAfter.commit
  assert.equal(await setup.git(["rev-parse", task.branch]), rebased)
  const planned = await cleanupTask(setup.store, task.id, { dryRun: true })
  assert.deepEqual(planned.rebases, [{ id: operation.id, phase: "candidate-published", action: "close" }])
  assert.deepEqual(planned.worktrees.map((item) => item.action), ["remove", "remove"])
  assert.equal((await setup.publisher.inspect(operation.id)).phase, "candidate-published", "a dry run closes nothing")
  const done = await cleanupTask(setup.store, task.id)
  assert.equal(done.status, "done")
  assert.deepEqual(done.rebases.map((item) => [item.id, item.action]), [[operation.id, "closed"]])
  const closed = await setup.publisher.inspect(operation.id)
  assert.deepEqual([closed.phase, closed.outcome, closed.stopped], ["abandoned", "ended", undefined])
  assert.equal(await setup.git(["rev-parse", task.branch]), rebased, "the branch keeps the rebased writer")
  assert.equal(await setup.git(["rev-parse", `refs/nurel/rebases/${operation.id}/writer-before`]), task.candidate.writerCommit, "the commit it rebased stays pinned")
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.detail === closed.detail
    && entry.detail === `Private rebase ${operation.id} of cancelled task ${task.id} closed at candidate-published: its rebase had finished, so branch ${task.branch} keeps the rebased commits `
      + `(at ${rebased}); the original, ${task.candidate.writerCommit}, is at refs/nurel/rebases/${operation.id}/writer-before`))
})

test("an ended task's private rebase stopped at a conflict puts its branch back where the rebase started once its writer is gone, the conflict and the rebase's HEAD kept as a ref", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const operation = await setup.prepare()
  const conflicted = await setup.run(operation.id)
  assert.equal(conflicted.phase, "conflict")
  const task = await cancelled(setup, confirmedStop)
  const before = operation.core.writerBefore.commit
  const head = await gitAt(task.worktree, ["rev-parse", "HEAD"])
  // Its writer's record predates boot identity: noted in this boot, it keeps everything until the machine restarts.
  const dead = await endedPID()
  const journal = await heldBy(setup, conflicted, { ...unmarked(conflicted.owner), pid: dead })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Private rebase ${operation.id} of this task is open at conflict; ${notedNow(dead, task, false)}`))
  assert.deepEqual(await setup.publisher.inspect(operation.id), journal)
  assert.equal(await gitAt(task.worktree, ["rev-parse", "HEAD"]), head)
  const witness = setup.store.records("boot-witness")
  const noted = await witness.read("witness.json")
  assert.deepEqual(Object.keys(noted.records), [witnessKey(`rebase-operations/${operation.id}`)])
  // The machine restarts.
  await witness.write("witness.json", { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) })
  const planned = await cleanupTask(setup.store, task.id, { dryRun: true })
  assert.deepEqual(planned.rebases, [{ id: operation.id, phase: "conflict", action: "restore" }])
  assert.deepEqual(planned.worktrees[0], { directory: task.worktree, action: "restore", commit: before })
  assert.equal(await gitAt(task.worktree, ["rev-parse", "HEAD"]), head, "a dry run puts nothing back")
  const done = await cleanupTask(setup.store, task.id)
  assert.equal(done.status, "done")
  assert.deepEqual(done.rebases.map((item) => [item.id, item.action]), [[operation.id, "restored"]])
  const kept = `refs/nurel/rebases/${operation.id}/stopped`
  const closed = await setup.publisher.inspect(operation.id)
  assert.deepEqual([closed.phase, closed.outcome, closed.stopped], ["abandoned", "ended", { commit: await setup.git(["rev-parse", kept]), ref: kept, head }])
  assert.equal(await setup.git(["rev-parse", `${kept}^`]), head, "the rebase's HEAD is kept, under a commit of what it had not committed")
  assert.match(await setup.git(["show", `${kept}:src/api/app.js`]), /^<<<<<<< /m, "the conflict is kept as Git left it")
  assert.equal(await setup.git(["rev-parse", task.branch]), before, "the branch is back where the rebase started")
  assert.equal(await setup.git(["rev-parse", `refs/nurel/rebases/${operation.id}/writer-before`]), before)
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.match(closed.detail, new RegExp(`closed at conflict: its rebase had not finished onto its target, so branch ${task.branch} is back at the commit it started from, ${before}; what Git had left is kept as ${kept}`))
})

for (const phase of ["prepared", "rebasing"]) test(`an ended task's private rebase stopped at ${phase} before its Git moved anything closes with its branch as it was`, async (t) => {
  const setup = await rebaseTask(t, { afterPhase: (stop) => { if (stop === phase) throw new Error(`Lost at ${phase}`) } })
  await setup.advance()
  if (phase === "prepared") await assert.rejects(setup.prepare(), /Lost at/)
  if (phase === "rebasing") await assert.rejects(setup.run((await setup.prepare()).id), /Lost at/)
  const journal = await setup.publisher.inspect((await setup.store.records("rebase-operations").list())[0].slice(0, -5))
  assert.equal(journal.phase, phase)
  const task = await cancelled(setup, confirmedStop)
  await heldBy(setup, journal, { ...journal.owner, boot: EARLIER_BOOT })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  const closed = await setup.publisher.inspect(journal.id)
  assert.deepEqual([closed.phase, closed.outcome, closed.stopped], ["abandoned", "ended", undefined])
  assert.match(closed.detail, phase === "prepared" ? new RegExp(`closed at prepared: its Git had not begun, so branch ${task.branch} is as it was$`)
    : new RegExp(`closed at rebasing: its rebase had not moved branch ${task.branch} from the commit it started from, ${journal.core.writerBefore.commit}$`))
  assert.equal(await setup.git(["rev-parse", task.branch]), journal.core.writerBefore.commit)
  assert.equal(await exists(task.worktree), false)
})

test("a private rebase stopped at rebasing whose Git visibly finished onto its target closes with the branch as Git left it, and the checkout is then judged as any other", async (t) => {
  const setup = await rebaseTask(t, { afterPhase: (phase) => { if (phase === "rebasing") throw new Error("Process lost during Git") } })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Process lost/)
  // Git finished the rebase, but its process stopped before the journal said so, leaving a scratch file.
  const directory = setup.task.worktree
  await gitAt(directory, ["rebase", "-q", "--merge", "--onto", operation.core.target.commit, operation.core.fromBase.commit, setup.task.branch])
  const rebased = await gitAt(directory, ["rev-parse", "HEAD"])
  await writeFile(path.join(directory, "scratch.txt"), "notes\n")
  const task = await cancelled(setup, confirmedStop)
  const journal = await setup.publisher.inspect(operation.id)
  assert.equal(journal.phase, "rebasing")
  await heldBy(setup, journal, { ...journal.owner, boot: EARLIER_BOOT })
  const before = operation.core.writerBefore.commit
  const planned = await cleanupTask(setup.store, task.id, { dryRun: true }).catch((error) => error)
  assert.match(planned.message, /unexpected tracked, untracked or ignored files \(.*scratch\.txt/, "a dry run judges the checkout as the branch stands")
  await assert.rejects(cleanupTask(setup.store, task.id), /unexpected tracked, untracked or ignored files \(.*scratch\.txt/)
  const closed = await setup.publisher.inspect(operation.id)
  assert.deepEqual([closed.phase, closed.outcome, closed.stopped], ["abandoned", "ended", undefined])
  assert.equal(closed.detail, `Private rebase ${operation.id} of cancelled task ${task.id} closed at rebasing: its rebase had finished, so branch ${task.branch} keeps the rebased commits `
    + `(at ${rebased}); the original, ${before}, is at refs/nurel/rebases/${operation.id}/writer-before`)
  assert.equal(await setup.git(["rev-parse", task.branch]), rebased, "the branch keeps the rebased commits")
  assert.equal(await setup.git(["rev-parse", `refs/nurel/rebases/${operation.id}/writer-before`]), before)
  assert.equal(await runGit(setup.workspace, ["rev-parse", "--verify", "--quiet", `refs/nurel/rebases/${operation.id}/stopped`]).then(() => true, () => false), false)
  await rm(path.join(directory, "scratch.txt"))
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(directory), false)
  assert.equal(await setup.git(["rev-parse", task.branch]), rebased)
})

test("a private rebase whose branch moved off its target is put back where the rebase started, what the branch held kept as a ref", async (t) => {
  const setup = await rebaseTask(t, { afterPhase: (phase) => { if (phase === "rebasing") throw new Error("Process lost during Git") } })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Process lost/)
  const directory = setup.task.worktree
  await writeFile(path.join(directory, "src/api/app.js"), "later\n")
  await gitAt(directory, ["commit", "-qam", "later, not on the target"])
  const moved = await gitAt(directory, ["rev-parse", "HEAD"])
  const task = await cancelled(setup, confirmedStop)
  const journal = await setup.publisher.inspect(operation.id)
  await heldBy(setup, journal, { ...journal.owner, boot: EARLIER_BOOT })
  const before = operation.core.writerBefore.commit
  assert.deepEqual((await cleanupTask(setup.store, task.id, { dryRun: true })).rebases, [{ id: operation.id, phase: "rebasing", action: "restore" }])
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  const kept = `refs/nurel/rebases/${operation.id}/stopped`
  assert.deepEqual((await setup.publisher.inspect(operation.id)).stopped, { commit: moved, ref: kept })
  assert.equal(await setup.git(["rev-parse", kept]), moved)
  assert.equal(await setup.git(["rev-parse", task.branch]), before)
  assert.equal(await exists(directory), false)
})

test("a private rebase still in progress is put back, never over an untracked file: Git refuses and the task waits until the file moves", async (t) => {
  const setup = await rebaseTask(t, { candidateFiles: { "extra.js": "extra\n" } })
  await setup.advance({ conflict: true })
  const operation = await setup.prepare()
  assert.equal((await setup.run(operation.id)).phase, "conflict")
  // The conflicted pick staged the file the original commit adds; out of the index, it is in the way of
  // that commit as an untracked file.
  const directory = setup.task.worktree
  await gitAt(directory, ["rm", "-q", "--cached", "src/api/extra.js"])
  const head = await gitAt(directory, ["rev-parse", "HEAD"])
  const task = await cancelled(setup, confirmedStop)
  const journal = await setup.publisher.inspect(operation.id)
  await heldBy(setup, journal, { ...journal.owner, boot: EARLIER_BOOT })
  const before = operation.core.writerBefore.commit
  const kept = `refs/nurel/rebases/${operation.id}/stopped`
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Private rebase ${operation.id} of this task is open at conflict, and Git would not put ${literal(directory)} back at ${before} `
    + `\\([^)]*untracked working tree files would be overwritten by reset:\\s+src/api/extra\\.js[^)]*\\); retained: move out of the checkout what Git names \\(what Git had left is kept as ${kept}\\)`))
  assert.equal(await readFile(path.join(directory, "src/api/extra.js"), "utf8"), "extra\n", "the untracked file stays")
  const first = await setup.git(["rev-parse", kept])
  assert.equal(await setup.git(["rev-parse", `${first}^`]), head, "what the rebase had not committed is kept on its HEAD before anything moves")
  assert.equal(await gitAt(directory, ["rev-parse", "HEAD"]), head, "the rebase stays in progress")
  assert.equal((await setup.publisher.inspect(operation.id)).phase, "conflict")
  // Out of the way, the file is the checkout's own: the branch goes back, the same kept commit serves, and the file keeps the checkout.
  await rename(path.join(directory, "src/api/extra.js"), path.join(directory, "scratch.txt"))
  await assert.rejects(cleanupTask(setup.store, task.id), /unexpected tracked, untracked or ignored files \(.*scratch\.txt/)
  const closed = await setup.publisher.inspect(operation.id)
  assert.deepEqual([closed.phase, closed.outcome, closed.stopped], ["abandoned", "ended", { commit: first, ref: kept, head }])
  assert.equal(await setup.git(["rev-parse", task.branch]), before)
  assert.equal(await gitAt(directory, ["rev-parse", "HEAD"]), before)
  await rm(path.join(directory, "scratch.txt"))
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(directory), false)
})

test("one look notes every record of an ended task from before boot identity, so a single restart retires it whichever check refuses first", async (t) => {
  const setup = await rebaseTask(t)
  await setup.advance({ conflict: true })
  const operation = await setup.prepare()
  assert.equal((await setup.run(operation.id)).phase, "conflict")
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...unmarked(owner), status: "active", pid: dead })
  await heldBy(setup, await setup.publisher.inspect(operation.id), { ...unmarked((await setup.publisher.inspect(operation.id)).owner), pid: dead })
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, claim(task, dead))
  // The tool claim refuses first, as before; the journal's holder and the reviewer are noted all the same.
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Native tool claims have not drained \\(bash\\); ${notedNow(dead, task)}`))
  const witness = setup.store.records("boot-witness")
  const noted = await witness.read("witness.json")
  assert.deepEqual(Object.keys(noted.records).sort(), [witnessKey(`rebase-operations/${operation.id}`), witnessKey(`review-runners/${setup.review.id}`), witnessKey(`tool-claims/${task.id}/${"c".repeat(32)}`)].sort())
  assert.ok(Object.values(noted.records).every((entry) => entry.boot === processMark().boot))
  // The machine restarts once.
  await witness.write("witness.json", { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal((await setup.publisher.inspect(operation.id)).phase, "abandoned")
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
})

test("a private rebase journal that cannot be read keeps an ended task, naming the file; an intact journal of another task does not", async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, confirmedStop)
  const id = `rebase-${"d".repeat(32)}`
  const file = path.join(setup.store.directory, "rebase-operations", `${id}.json`)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, "{broken")
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: The private rebase journal ${literal(file)} cannot be read \\(.+\\), and it may be this task's, whose Git may still change its checkouts; `
    + `retained: once no rebase of it runs, move that file out of ${literal(path.dirname(file))} \\(keeping it\\), then NurelCode retires it at its next launch`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  const core = { operationID: id, taskID: `task-${"e".repeat(32)}` }
  await writeFile(file, JSON.stringify({ version: 1, id, core, digest: createHash("sha256").update(JSON.stringify(core)).digest("hex"), phase: "conflict" }))
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(task.worktree), false)
})

test("durable confirmed stops allow offline terminal prune but an older stop cannot cover a newer admission", async (t) => {
  const setup = await rebaseTask(t)
  const task = await setup.store.task(setup.task.id)
  const cancelled = await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  for (const [folder, id] of [["runners", task.id], ["review-runners", setup.review.id]]) {
    const owner = await setup.store.records(folder).read(`${id}.json`)
    await setup.store.records(folder).write(`${id}.json`, { ...owner, status: "interrupted", nativeStop: { status: "confirmed", at: 1, detail: "old stop" } })
  }
  await assert.rejects(cleanupTask(setup.store, task.id), /native work is unconfirmed/)
  for (const [folder, id] of [["runners", task.id], ["review-runners", setup.review.id]]) {
    const owner = await setup.store.records(folder).read(`${id}.json`)
    await setup.store.records(folder).write(`${id}.json`, { ...owner, nativeStop: { status: "confirmed", at: Date.now(), detail: "Original native loop was confirmed idle" } })
  }
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(task.worktree), false)
  assert.deepEqual(await setup.store.task(task.id), cancelled)
})

// A legacy record's retain reason: it was noted in this boot, and retires after the next restart. A
// private rebase's Git has no stop its owner confirms (sooner: false).
const notedNow = (pid, task, sooner = true) => `the record of NurelCode process ${pid}, which ran it, predates boot identity; NurelCode noted it in this boot, and it retires at the first launch `
  + `\\(or nurelcode team prune --task ${task.id}\\) after this machine next restarts \\(a reboot; restarting NurelCode is not one\\)${sooner ? ", or sooner if its owner confirms the stop" : ""}$`
// The journal of a private rebase, now held by owner (the process that last wrote it names itself there, src/team-rebase.js).
async function heldBy(setup, operation, owner) {
  const journals = setup.store.records("rebase-operations")
  await journals.write(`${operation.id}.json`, { ...await journals.read(`${operation.id}.json`), owner })
  return journals.read(`${operation.id}.json`)
}

test("owners whose boot mark names an earlier boot are gone with every tool they ran; a record from before boot identity is noted and kept, whatever its age", async (t) => {
  const setup = await rebaseTask(t)
  const old = Date.now() - 30 * 86400000
  // Both owners died mid-claim, and so did a tool the coder ran; this process has their pid now.
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? { ...owner, status: "active", pid: process.pid, boot: EARLIER_BOOT }
    : { ...unmarked(owner), status: "active", pid: process.pid, claimedAt: old })
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, claim(task, process.pid, old))
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Native tool claims have not drained \\(bash\\); ${notedNow(process.pid, task)}`))
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, process.pid, old), boot: EARLIER_BOOT, machine: processMark().machine })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${setup.review.id}: native ownership or session creation is unfinished; ${notedNow(process.pid, task)}`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  const reviewer = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
  await setup.store.records("review-runners").write(`${setup.review.id}.json`, { ...reviewer, boot: EARLIER_BOOT, machine: processMark().machine })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => [item.id, item.mode]),
    [[task.id, "owner-gone"], [setup.review.id, "owner-gone"]])
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit, "its branch, its work, stays")
  assert.equal(await terminalHistoryDirectory(setup.store, task.id, task.worktree), setup.workspace, "an owner-gone receipt reads as any other")
})

test("a record from before boot identity is noted with this boot and kept until the machine next restarts, then gone, its witness never moving to a later boot", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => ({ ...unmarked(owner), status: "active", pid: dead }))
  const witness = setup.store.records("boot-witness")
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native ownership or session creation is unfinished; ${notedNow(dead, task)}`))
  const noted = await witness.read("witness.json")
  assert.deepEqual([noted.version, Object.entries(noted.records).map(([key, entry]) => [key, entry.boot]).sort()],
    [1, [[witnessKey(`review-runners/${setup.review.id}`), processMark().boot], [witnessKey(`runners/${task.id}`), processMark().boot]]])
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(notedNow(dead, task)))
  assert.deepEqual(await witness.read("witness.json"), noted, "a record looked at again in this boot keeps its entry")
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  // The machine restarts: the boot the records were noted in is an earlier one now.
  const earlier = { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) }
  await witness.write("witness.json", earlier)
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => item.mode), ["owner-gone-witnessed", "owner-gone-witnessed"])
  assert.deepEqual(await witness.read("witness.json"), earlier, "a witness never moves to a later boot")
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
})

for (const damaged of ["", "bad boot", "x".repeat(65)]) test(`a boot id of the wrong shape (${JSON.stringify(damaged.slice(0, 12))}) in the witness or an owner's mark proves no earlier boot: a live owner keeps its checkouts`, async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, (folder, owner) => ({ ...unmarked(owner), status: "active", pid: process.pid }))
  const witness = setup.store.records("boot-witness")
  await assert.rejects(cleanupTask(setup.store, task.id))
  const noted = await witness.read("witness.json")
  await witness.write("witness.json", { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: damaged }])) })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(notedNow(process.pid, task)))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  const other = await rebaseTask(t)
  const marked = await cancelled(other, (folder, owner) => ({ ...owner, status: "active", pid: process.pid, boot: damaged }))
  await assert.rejects(cleanupTask(other.store, marked.id))
  assert.ok(await exists(marked.worktree) && await exists(other.review.directory))
  assert.equal(alive(process.pid, HOST, { boot: damaged }), true, "a damaged mark never makes a live process read as ended")
})

test("a dry run notes no record in the boot witness, though it reports the reason a real prune gives; a real prune notes it", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...unmarked(owner), pid: dead })
  const witness = setup.store.records("boot-witness")
  const kept = new RegExp(`^Error: ${setup.review.id}: native work is unconfirmed; ${notedNow(dead, task)}`)
  await assert.rejects(cleanupTask(setup.store, task.id, { dryRun: true }), kept)
  assert.equal(await exists(path.join(setup.store.directory, "boot-witness")), false, "a dry run writes no witness")
  await assert.rejects(cleanupTask(setup.store, task.id), kept)
  const noted = await witness.read("witness.json")
  assert.deepEqual(Object.entries(noted.records).map(([key, entry]) => [key, entry.boot]), [[witnessKey(`review-runners/${setup.review.id}`), processMark().boot]])
  // Noted in an earlier boot, the record projects as retired, and the dry run still writes nothing.
  const earlier = { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) }
  await witness.write("witness.json", earlier)
  assert.equal((await cleanupTask(setup.store, task.id, { dryRun: true })).status, "planned")
  assert.deepEqual(await witness.read("witness.json"), earlier)
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
})

test("a boot witness that cannot be read proves nothing: the record is noted anew in this boot and kept", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...unmarked(owner), pid: dead })
  const witness = setup.store.records("boot-witness")
  const kept = new RegExp(`^Error: ${setup.review.id}: native work is unconfirmed; ${notedNow(dead, task)}`)
  await assert.rejects(cleanupTask(setup.store, task.id), kept)
  const noted = await witness.read("witness.json")
  const earlier = Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }]))
  for (const damage of [{ version: 2, records: earlier }, { version: 1, records: [] }]) {
    await witness.write("witness.json", damage)
    await assert.rejects(cleanupTask(setup.store, task.id), kept, "a witness in another shape is never read as an earlier boot")
    assert.deepEqual(await witness.read("witness.json"), noted, "the record is noted anew in this boot")
  }
  await writeFile(path.join(setup.store.directory, "boot-witness", "witness.json"), "{broken")
  await assert.rejects(cleanupTask(setup.store, task.id), kept)
  assert.deepEqual(await witness.read("witness.json"), noted)
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
})

test("an owner or tool of another machine with this host name never ran in an earlier boot of this one: its checkouts stay, the reason names that machine, and the same records of this machine retire as before", { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const twin = { host: HOST, machine: TWIN_MACHINE, boot: EARLIER_BOOT }
  const there = (task) => `NurelCode process ${dead} on another machine named ${literal(HOST)} ran it; run nurelcode team prune --task ${task.id} there$`
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? { ...owner, ...twin, status: "active", pid: dead } : confirmedStop(folder, owner))
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native ownership or session creation is unfinished; ${there(task)}`))
  // A tool it ran is never drained from here either, with its boot or from before records carried one.
  const coder = await setup.store.records("runners").read(`${task.id}.json`)
  await setup.store.records("runners").write(`${task.id}.json`, confirmedStop("runners", coder))
  for (const mark of [twin, { host: HOST, machine: TWIN_MACHINE }]) {
    await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, dead), ...mark })
    await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Native tool claims have not drained \\(bash\\); ${there(task)}`))
  }
  assert.equal(await setup.store.records("boot-witness").read("witness.json"), undefined, "another machine's record is never noted in this machine's witness")
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  // The same owner and tool of this machine ran in an earlier boot: both are gone, and so are the checkouts.
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, dead), ...twin, machine: processMark().machine })
  await setup.store.records("runners").write(`${task.id}.json`, { ...coder, ...twin, machine: processMark().machine, status: "active", pid: dead })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => [item.id, item.mode]),
    [[task.id, "owner-gone"], [setup.review.id, "confirmed-stop"]])
  assert.equal(await exists(task.worktree), false)
})

test("the boot witness reads only this machine's own entries: one another machine with this host name noted, or one keyed by the host alone, is never an earlier boot here, and the record is noted anew", { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...unmarked(owner), pid: dead })
  const witness = setup.store.records("boot-witness")
  const kept = new RegExp(`^Error: ${setup.review.id}: native work is unconfirmed; ${notedNow(dead, task)}`)
  await assert.rejects(cleanupTask(setup.store, task.id), kept)
  const key = `review-runners/${setup.review.id}`
  const entry = (await witness.read("witness.json")).records[witnessKey(key)]
  // A same-named machine sharing the store noted it in a boot of its own; an entry keyed by the host
  // alone may be that machine's too, whichever NurelCode wrote it.
  for (const other of [`${HOST} ${TWIN_MACHINE} ${key}`, `${HOST} ${key}`]) {
    const elsewhere = { [other]: { ...entry, boot: EARLIER_BOOT } }
    await witness.write("witness.json", { version: 1, records: elsewhere })
    await assert.rejects(cleanupTask(setup.store, task.id), kept, `${other}: no earlier boot of this machine`)
    assert.deepEqual(await witness.read("witness.json"), { version: 1, records: { ...elsewhere, [witnessKey(key)]: entry } }, `${other}: noted anew in this machine's own entry`)
  }
  // This machine's own entry, from a boot before this one, retires it.
  await witness.write("witness.json", { version: 1, records: { [witnessKey(key)]: { ...entry, boot: EARLIER_BOOT } } })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => item.mode), ["confirmed-stop", "owner-gone-witnessed"])
})

test("an owner record from before records named their machine proves no stop by its boot: whichever boot it names, it is noted and kept until this machine restarts; one naming a machine in another shape is another machine's", { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  // As an older NurelCode wrote it: its host and boot, and no machine.
  const older = (record, fields) => ({ ...record, machine: undefined, status: "active", pid: dead, ...fields })
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? older(owner, { boot: processMark().boot }) : confirmedStop(folder, owner))
  const coder = await setup.store.records("runners").read(`${task.id}.json`)
  const noted = notedNow(dead, task).replace("predates boot identity", "predates machine identity")
  // (a) Its pid is gone and it names this boot, but nothing in it shows this machine wrote it. (b) One
  // naming another boot was written in an earlier boot of this machine or by another machine with this
  // host name, which nothing here tells apart: its boot proves nothing, and it is noted in this boot all
  // the same, never left for a stop no one will confirm.
  for (const fields of [{ boot: processMark().boot }, { boot: EARLIER_BOOT }]) {
    await setup.store.records("runners").write(`${task.id}.json`, older(coder, fields))
    await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native ownership or session creation is unfinished; ${noted}`), JSON.stringify(fields))
  }
  // (d) One naming a machine in another shape names none NurelCode can place: another machine's, never noted.
  await setup.store.records("runners").write(`${task.id}.json`, older(coder, { boot: EARLIER_BOOT, machine: "not a machine id" }))
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native ownership or session creation is unfinished; NurelCode process ${dead} on another machine named ${literal(HOST)} ran it; `))
  await setup.store.records("runners").write(`${task.id}.json`, older(coder, { boot: EARLIER_BOOT }))
  // Nor does a tool it ran drain by its boot: it is noted too.
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, dead), host: HOST, boot: EARLIER_BOOT })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Native tool claims have not drained \\(bash\\); ${noted}`))
  assert.deepEqual(Object.keys((await setup.store.records("boot-witness").read("witness.json")).records).sort(),
    [witnessKey(`runners/${task.id}`), witnessKey(`tool-claims/${task.id}/${"c".repeat(32)}`)].sort())
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  // Both are gone once this machine has restarted.
  const witness = setup.store.records("boot-witness")
  const recorded = await witness.read("witness.json")
  await witness.write("witness.json", { ...recorded, records: Object.fromEntries(Object.entries(recorded.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => [item.id, item.mode]),
    [[task.id, "owner-gone-witnessed"], [setup.review.id, "confirmed-stop"]])
})

test("a coder's owner marked in this boot that ended after a completed turn still needs its confirmed stop", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? { ...owner, pid: dead } : confirmedStop(folder, owner))
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native work is unconfirmed; NurelCode process ${dead}, which ran it, has ended in this boot without confirming it stopped, `
    + `and what it started may outlive it; retained until the machine restarts`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  assert.equal(await setup.store.records("boot-witness").read("witness.json"), undefined, "marked records need no witness")
})

test("a retry judges a receipt's saved stop proofs again: one no longer accepted leaves its actor to be judged now", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...unmarked(owner), pid: dead })
  const witness = setup.store.records("boot-witness")
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(notedNow(dead, task)))
  const noted = await witness.read("witness.json")
  const earlier = { ...noted, records: Object.fromEntries(Object.entries(noted.records).map(([key, entry]) => [key, { ...entry, boot: EARLIER_BOOT }])) }
  await witness.write("witness.json", earlier)
  // The first retirement stops at a file it may not remove, its proofs saved in the receipt.
  const note = path.join(task.worktree, "legacy-note.txt")
  await writeFile(note, "retain this first attempt")
  await assert.rejects(cleanupTask(setup.store, task.id), /untracked legacy-note\.txt/)
  const receipt = await setup.store.records("cleanup").read(`${task.id}.json`)
  assert.deepEqual(receipt.core.observations.map((item) => item.mode), ["confirmed-stop", "owner-gone-witnessed"])
  // As an earlier version saved it: the reviewer gone by a look at what ran, which proves nothing now.
  const core = { ...receipt.core, observations: receipt.core.observations.map((item) => item.id === setup.review.id ? { ...item, mode: "owner-gone-observed" } : item) }
  await setup.store.records("cleanup").write(`${task.id}.json`, { ...receipt, core, digest: createHash("sha256").update(JSON.stringify(core)).digest("hex") })
  await witness.write("witness.json", noted)
  await rm(note)
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${setup.review.id}: native work is unconfirmed; ${notedNow(dead, task)}`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory), "nothing goes on a proof no longer accepted")
  // Judged again with a proof that holds, the receipt takes it.
  await witness.write("witness.json", earlier)
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => item.mode), ["confirmed-stop", "owner-gone-witnessed"])
  assert.equal(await exists(task.worktree), false)
})

test("an owner marked in this boot that ended without confirming its stop keeps its checkout, though nothing works there", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...owner, pid: dead })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${setup.review.id}: native work is unconfirmed; NurelCode process ${dead}, which ran it, has ended in this boot without confirming it stopped, `
    + `and what it started may outlive it; retained until the machine restarts \\(a restart ends every process\\), then NurelCode retires it at its next launch, or run nurelcode team prune --task ${task.id}$`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  const reviewer = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
  await setup.store.records("review-runners").write(`${setup.review.id}.json`, confirmedStop("review-runners", reviewer))
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.deepEqual((await setup.store.records("cleanup").read(`${task.id}.json`)).core.observations.map((item) => item.mode), ["confirmed-stop", "confirmed-stop"])
})

test("a live owner, or a tool claim of this boot, keeps an ended task's checkouts, and each reason names the process and what retires the task", async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? { ...owner, status: "active" } : confirmedStop(folder, owner))
  const then = (until) => `retained until ${until}, then NurelCode retires it at its next launch, or run nurelcode team prune --task ${task.id}$`
  const mark = { host: HOST, ...processMark() }
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, process.pid), ...mark })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Native tool claims have not drained \\(bash\\); NurelCode process ${process.pid} may still run it; ${then("the call returns or the machine restarts")}`))
  // A Bash call's command runs detached: its claiming process having ended proves nothing.
  const dead = await endedPID()
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, dead), ...mark })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Native tool claims have not drained \\(bash\\); NurelCode process ${dead}, which ran it, has ended in this boot without confirming it stopped, `
    + `and what it started may outlive it; ${then("the machine restarts \\(a restart ends every process\\)")}`))
  await setup.store.records(`tool-claims/${task.id}`).write(`${"c".repeat(32)}.json`, { ...claim(task, dead), ...mark, boot: EARLIER_BOOT })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native ownership or session creation is unfinished; NurelCode process ${process.pid} may still run it; `
    + then("it confirms the work stopped or the machine restarts")))
  const owner = await setup.store.records("runners").read(`${task.id}.json`)
  await setup.store.records("runners").write(`${task.id}.json`, { ...owner, status: "idle" })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: ${task.id}: native work is unconfirmed; NurelCode process ${process.pid} may still run it; ${then("that process ends or the machine restarts")}`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  assert.equal(await setup.store.records("cleanup").read(`${task.id}.json`), undefined)
})

test("a setup or test command left running stops keeping its checkout once it is from an earlier boot, or once its owner and process group are gone, never by its age", async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, confirmedStop)
  const running = { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, directory: task.worktree, commandHash: "f".repeat(64), id: "e".repeat(32), status: "running", ownerPID: process.pid }
  const mark = { host: HOST, ...processMark() }
  const legacy = new RegExp(`^Error: Task setup process completion is unconfirmed; ${notedNow(process.pid, task)}`)
  await setup.store.records("setup").write(`${task.id}.json`, { ...running, startedAt: Date.now() })
  await assert.rejects(cleanupTask(setup.store, task.id), legacy)
  await setup.store.records("setup").write(`${task.id}.json`, { ...running, startedAt: Date.now() - 30 * 86400000 })
  await assert.rejects(cleanupTask(setup.store, task.id), legacy, "a record's age is no proof")
  await setup.store.records("setup").write(`${task.id}.json`, { ...running, ...mark, startedAt: Date.now() })
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`^Error: Task setup process completion is unconfirmed; NurelCode process ${process.pid} may still run it; `
    + `retained until the command finishes or the machine restarts, then NurelCode retires it at its next launch`))
  await setup.store.records("setup").write(`${task.id}.json`, { ...running, ...mark, boot: EARLIER_BOOT, startedAt: Date.now() })
  const dead = await endedPID()
  const run = { status: "unknown", ownerPID: process.pid, ...mark, processGroupPID: dead, startedAt: Date.now() }
  await setup.store.records(`task-tests/${task.id}`).write("run.json", run)
  await assert.rejects(cleanupTask(setup.store, task.id), /^Error: Task test process completion is unconfirmed; NurelCode process \d+ may still run it; retained until the command finishes or the machine restarts/)
  await setup.store.records(`task-tests/${task.id}`).write("run.json", { ...run, ownerPID: dead })
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(task.worktree), false)
})

test("owner and command records carry their writer's process mark, so a later cleanup tells their boot from the kernel and their machine from another of the same name", async (t) => {
  const setup = await rebaseTask(t)
  const identity = (record) => [record.pid ?? record.ownerPID, record.host, record.boot, record.start, record.machine]
  const mark = processMark()
  assert.deepEqual(identity(await setup.store.records("review-runners").read(`${setup.review.id}.json`)), [process.pid, HOST, mark.boot, mark.start, mark.machine])
  assert.deepEqual(identity(await setup.store.records(`review-checks/${setup.review.id}`).read("test.json")), [process.pid, HOST, mark.boot, mark.start, mark.machine])
  assert.deepEqual(identity(await setup.store.records("runners").read(`${setup.task.id}.json`)), [process.pid, HOST, mark.boot, mark.start, mark.machine])
})

// Build and install output the commit's own .gitignore (src/api/.gitignore) ignores, in each checkout.
const gitignore = { candidateFiles: { ".gitignore": "dist/\nnode_modules/\n" } }
async function buildOutput(directories) {
  for (const directory of directories) {
    await mkdir(path.join(directory, "src/api/dist"), { recursive: true })
    await writeFile(path.join(directory, "src/api/dist/bundle.js"), "built")
    await mkdir(path.join(directory, "src/api/node_modules/pkg"), { recursive: true })
    await writeFile(path.join(directory, "src/api/node_modules/pkg/index.js"), "installed")
  }
}
// Owner records of an earlier boot, by the boot their process mark names.
const fromEarlierBoot = (folder, owner) => ({ ...owner, boot: EARLIER_BOOT })

test("a merged task's checkouts go with the build output its commit's .gitignore ignores", async (t) => {
  const setup = await merged(t, gitignore)
  const task = await setup.store.task(setup.task.id)
  await buildOutput([task.worktree, setup.review.directory])
  assert.equal((await setup.broker.cleanup(setup.coordinator, task.id)).status, "done")
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.equal(await exists(path.join(setup.workspace, ".nurel/warm", task.agent, "src/api/dist")), false, "its parked writer checkout keeps no build output")
})

test("a cancelled task whose owners are gone goes with only ignored build output in its checkouts, its branch kept", async (t) => {
  const setup = await rebaseTask(t, gitignore)
  const task = await cancelled(setup, fromEarlierBoot)
  await buildOutput([task.worktree, setup.review.directory])
  const result = await cleanupTask(setup.store, task.id, { park: false })
  assert.equal(result.status, "done")
  assert.deepEqual(result.worktrees.map((item) => item.artifacts), [["src/api/dist", "src/api/node_modules"], ["src/api/dist", "src/api/node_modules"]])
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit, "the branch keeps everything that mattered in the checkout")
})

test("a cancelled task's checkout with an untracked file Git does not ignore is retained, naming it, and none of its build output goes", async (t) => {
  const setup = await rebaseTask(t, gitignore)
  const task = await cancelled(setup, fromEarlierBoot)
  await buildOutput([task.worktree, setup.review.directory])
  await writeFile(path.join(task.worktree, "src/api/notes.txt"), "keep me")
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`${task.worktree} has unexpected tracked, untracked or ignored files \\(untracked src/api/notes\\.txt\\); `
    + `retained: commit what you want to keep on its branch ${task.branch} and discard the rest`))
  for (const directory of [task.worktree, setup.review.directory]) assert.ok(await exists(path.join(directory, "src/api/dist/bundle.js")), "nothing goes while any checkout is retained")
  assert.equal(await readFile(path.join(task.worktree, "src/api/notes.txt"), "utf8"), "keep me")
})

test("a rejected task's checkout with a tracked edit is retained, naming it, and none of its build output goes", async (t) => {
  const setup = await reviewTask(t, gitignore)
  const coder = createTaskRunner(setup.store)
  const held = await coder.acquire(setup.task.id)
  const admission = await coder.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original coder system" })
  await coder.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: admission.payload.parts[0].id, messageID: "msg_coder" })
  await coder.complete(held.ticket, admission.id, { assistantID: "msg_coder_final" })
  await coder.markStop(held.ticket, { status: "confirmed", detail: "Coder finished and stopped" })
  await coder.release(held.ticket)
  await setup.state("reviewing")
  const task = await setup.state("rejected")
  await buildOutput([task.worktree, setup.review.directory])
  await writeFile(path.join(task.worktree, "src/api/app.js"), "unmerged edit\n")
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`${task.worktree} has unexpected index or content edits \\(changed src/api/app\\.js\\); `
    + `retained: commit what you want to keep on its branch ${task.branch} and discard the rest`))
  for (const directory of [task.worktree, setup.review.directory]) assert.ok(await exists(path.join(directory, "src/api/dist/bundle.js")), "nothing goes while any checkout is retained")
  assert.equal(await readFile(path.join(task.worktree, "src/api/app.js"), "utf8"), "unmerged edit\n")
})

test("a task checkout whose branch moved on after its submission is retired, the branch keeping those commits; a review checkout moved off its candidate stays, named with what puts it back", async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, confirmedStop)
  await writeFile(path.join(task.worktree, "src/api/later.js"), "export const later = 1\n")
  await gitAt(task.worktree, ["add", "src/api/later.js"])
  await gitAt(task.worktree, ["commit", "-qm", "feat: after submission"])
  const moved = await gitAt(task.worktree, ["rev-parse", "HEAD"])
  await writeFile(path.join(task.worktree, "src/api/notes.txt"), "uncommitted")
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`${task.worktree} has unexpected tracked, untracked or ignored files \\(untracked src/api/notes\\.txt\\); retained: commit what you want to keep on its branch ${task.branch}`))
  await rm(path.join(task.worktree, "src/api/notes.txt"))
  await gitAt(setup.review.directory, ["switch", "-q", "--detach", task.baseCommit])
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`registration, HEAD, branch or directory changed \\(it is at ${task.baseCommit}, not its candidate ${task.candidate.commit}\\); `
    + `retained: check its candidate out again \\(git -C ${setup.review.directory} switch --detach ${task.candidate.commit}\\)`))
  assert.ok(await exists(task.worktree), "nothing goes while any checkout is retained")
  await gitAt(setup.review.directory, ["switch", "-q", "--detach", task.candidate.commit])
  const result = await cleanupTask(setup.store, task.id)
  assert.equal(result.status, "done")
  assert.deepEqual(result.worktrees.map((item) => [item.directory, item.commit]), [[task.worktree, moved], [setup.review.directory, task.candidate.commit]])
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.equal(await setup.git(["rev-parse", task.branch]), moved, "the branch keeps what the checkout held")
  assert.equal(await setup.store.records("warm").read(`${task.agent}.json`), undefined, "a moved checkout is not parked: its warm slot would name the task's commit")
})

test("a task branch moved back behind its recorded commit keeps its checkout, naming the commit and how to put it back", async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, confirmedStop)
  const recorded = await gitAt(task.worktree, ["rev-parse", "HEAD"])
  await gitAt(task.worktree, ["reset", "-q", "--hard", task.baseCommit])
  await assert.rejects(cleanupTask(setup.store, task.id), new RegExp(`its branch moved back from its recorded commit ${recorded} to ${task.baseCommit}\\); retained: put the branch back`))
  assert.ok(await exists(task.worktree), "the checkout stays while its recorded commit is on no branch")
  await gitAt(task.worktree, ["reset", "-q", "--keep", recorded])
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await setup.git(["rev-parse", task.branch]), recorded)
})

test("the launch's retention retires an ended task's checkouts, keeps one warm worktree per coder on the team, and never a checkout a process works in", async (t) => {
  const setup = await rebaseTask(t)
  const task = await setup.store.task(setup.task.id)
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  for (const [folder, id] of [["runners", task.id], ["review-runners", setup.review.id]]) {
    const owner = await setup.store.records(folder).read(`${id}.json`)
    await setup.store.records(folder).write(`${id}.json`, { ...owner, status: "interrupted", nativeStop: { status: "confirmed", at: Date.now(), detail: "Original native loop was confirmed idle" } })
  }
  // A shell the user left in the review checkout, which NurelCode did not start and never stops.
  const shell = spawn("sleep", ["60"], { cwd: setup.review.directory, stdio: "ignore" })
  t.after(() => shell.kill("SIGKILL"))
  await new Promise((resolve) => shell.once("spawn", resolve))
  const held = await retireWorktrees(setup.store, { coders: [task.agent] })
  assert.deepEqual(held.tasks.map((item) => [item.taskID, item.status]), [[task.id, "retained"]])
  assert.match(held.tasks[0].detail, new RegExp(`a process works in ${setup.review.directory}`))
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory))
  shell.kill("SIGKILL")
  await new Promise((resolve) => shell.once("exit", resolve))
  const retired = await retireWorktrees(setup.store, { coders: [task.agent] })
  assert.deepEqual(retired.tasks.map((item) => [item.taskID, item.status]), [[task.id, "done"]], retired.tasks[0].detail)
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  const warm = path.join(setup.workspace, ".nurel/warm", task.agent)
  assert.equal((await setup.store.records("warm").read(`${task.agent}.json`)).status, "parked", "its coder, still on the team, keeps the checkout warm")
  assert.deepEqual(await retireWorktrees(setup.store, { coders: [task.agent] }), { tasks: [], warm: [] }, "nothing more to retire")
  const gone = await retireWorktrees(setup.store, { coders: [] })
  assert.deepEqual(gone.warm.map((item) => [item.agent, item.status]), [[task.agent, "removed"]], "an agent no longer coding keeps no warm worktree")
  assert.equal(await exists(warm), false)
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit, "the task's branch, its work, stays")
})

test("a launch that cannot tell which processes work in the checkouts retires and parks none of them, though each ended task's checks still run and note what they look at", async (t) => {
  const setup = await rebaseTask(t)
  const dead = await endedPID()
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? confirmedStop(folder, owner) : { ...unmarked(owner), pid: dead })
  // A look in which lsof read one process of this user but left out another that still runs (this
  // test's own): that one may work in any checkout, so none of them can be told.
  const { workingIn } = await import("../src/processes.js")
  const unreadable = (folders) => workingIn(folders, { platform: "darwin", uid: 501, run: async (file) => file === "ps" ? ` 11  501 Ss\n ${process.pid}  501 S\n` : "p11\nfcwd\nn/\n" })
  const held = await retireWorktrees(setup.store, { coders: [task.agent], working: unreadable })
  assert.deepEqual(held.tasks.map((item) => [item.taskID, item.status]), [[task.id, "retained"]])
  assert.match(held.tasks[0].detail, new RegExp(`^${setup.review.id}: native work is unconfirmed; ${notedNow(dead, task)}`))
  assert.deepEqual(Object.keys((await setup.store.records("boot-witness").read("witness.json")).records), [witnessKey(`review-runners/${setup.review.id}`)],
    "the record from before boot identity it looked at is noted, so a restart retires it")
  // Every owner's stop proven, only the look keeps the task, and its reason says so.
  await setup.store.records("review-runners").write(`${setup.review.id}.json`, confirmedStop("review-runners", await setup.store.records("review-runners").read(`${setup.review.id}.json`)))
  const unknown = await retireWorktrees(setup.store, { coders: [task.agent], working: unreadable })
  assert.deepEqual(unknown.tasks.map((item) => [item.taskID, item.status]), [[task.id, "retained"]])
  assert.equal(unknown.tasks[0].detail, `Which processes work in its checkouts could not be told (could not read process ${process.pid}'s open files), so they stay until a launch can tell; `
    + `NurelCode retires it at its next launch, or run nurelcode team prune --task ${task.id}`)
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory), "every checkout whose retirement needs the look stays")
  assert.equal(await setup.store.records("cleanup").read(`${task.id}.json`), undefined, "nothing was prepared or changed")
  assert.ok((await readTeamLog(setup.store.directory)).some((entry) => entry.detail === `No checkout was retired at this launch: which processes work in them could not be told (could not read process ${process.pid}'s open files)`))
  const retired = await retireWorktrees(setup.store, { coders: [task.agent] })
  assert.deepEqual(retired.tasks.map((item) => [item.taskID, item.status]), [[task.id, "done"]], retired.tasks[0]?.detail)
  // A warm worktree of an agent no longer coding stays too while the look cannot be had.
  const warm = path.join(setup.workspace, ".nurel/warm", task.agent)
  assert.deepEqual(await retireWorktrees(setup.store, { coders: [], working: unreadable }), { tasks: [], warm: [] })
  assert.ok(await exists(warm))
  assert.deepEqual((await retireWorktrees(setup.store, { coders: [] })).warm.map((item) => [item.agent, item.status]), [[task.agent, "removed"]])
})

test("per-checkout uncertainty retains only the affected checkout and lets unrelated sibling checkouts retire", { skip: process.getuid?.() === 0 }, async (t) => {
  const first = await rebaseTask(t)
  const second = await reviewTask(t, { shared: first, agent: "coder-b", sessionID: "ses_coder_b", request: false })
  const secondRunner = createTaskRunner(first.store)
  const heldSecond = await secondRunner.acquire(second.task.id)
  await secondRunner.markStop(heldSecond.ticket, { status: "confirmed", detail: "Coder finished and stopped" })
  await secondRunner.release(heldSecond.ticket, { interrupted: true })
  for (const current of [first, second]) {
    const task = await first.store.task(current.task.id)
    await first.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
    for (const [folder, id] of [["runners", task.id], ...(current.review ? [["review-runners", current.review.id]] : [])]) {
      const owner = await first.store.records(folder).read(`${id}.json`).catch(() => undefined)
      if (owner) await first.store.records(folder).write(`${id}.json`, confirmedStop(folder, owner))
    }
  }
  const taskA = await first.store.task(first.task.id)
  const taskB = await first.store.task(second.task.id)
  // Exercise the production workingIn Linux /proc path with an unreadable partial-read process in taskA's worktree
  // plus unlinked unreadable systemd/(sd-pam) supervisors: only taskA is retained; sibling taskB retires cleanly.
  const { workingIn } = await import("../src/processes.js")
  const { chmod, mkdtemp, symlink } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const proc = await mkdtemp(path.join(tmpdir(), "nurel-cleanup-proc-"))
  t.after(async () => {
    const fix = async (folder) => {
      await chmod(folder, 0o700).catch(() => undefined)
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(folder, { withFileTypes: true }).catch(() => []))
      for (const entry of entries) {
        const full = path.join(folder, entry.name)
        if (entry.isDirectory()) await fix(full)
        else await chmod(full, 0o600).catch(() => undefined)
      }
    }
    await fix(proc)
    await rm(proc, { recursive: true, force: true })
  })
  await writeFile(path.join(proc, "stat"), "cpu 1 2 3 4\nbtime 1700000000\n")
  const makeProc = async (pid, { comm, ppid, ticks, cwd, denyCwd = false, denyFd = false, denyMaps = false }) => {
    const dir = path.join(proc, String(pid))
    await mkdir(path.join(dir, "fd"), { recursive: true })
    await writeFile(path.join(dir, "stat"), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 1 0 0 0 20 0 1 0 ${ticks} 0 0\n`)
    if (denyCwd) await writeFile(path.join(dir, "cwd"), "")
    else await symlink(cwd, path.join(dir, "cwd"))
    if (denyFd) await chmod(path.join(dir, "fd"), 0o000)
    await writeFile(path.join(dir, "maps"), "")
    if (denyMaps) await chmod(path.join(dir, "maps"), 0o000)
  }
  await makeProc(200, { comm: "systemd", ppid: 1, ticks: 100, denyCwd: true, denyMaps: true })
  await makeProc(201, { comm: "(sd-pam)", ppid: 200, ticks: 101, denyCwd: true, denyFd: true, denyMaps: true })
  await makeProc(901, { comm: "secret-helper", ppid: 1, ticks: 500, cwd: taskA.worktree, denyMaps: true })
  const result = await retireWorktrees(first.store, { coders: [], working: (folders, options) => workingIn(folders, { ...options, platform: "linux", proc }) })
  const byTask = new Map(result.tasks.map((item) => [item.taskID, item]))
  assert.equal(byTask.get(taskA.id).status, "retained")
  assert.match(byTask.get(taskA.id).detail, /could not read process 901 \(secret-helper\)'s open files/)
  assert.equal(await exists(taskA.worktree), true, "uncertain checkout stays")
  assert.equal(byTask.get(taskB.id).status, "done", byTask.get(taskB.id).detail)
  assert.equal(await exists(taskB.worktree), false, "unrelated sibling checkout retires cleanly")

  // Persisted review record (review.sessionID) links an unreadable review service with unreadable
  // cwd to its exact review directory without tainting a sibling task.
  await chmod(path.join(proc, "901", "maps"), 0o600)
  await rm(path.join(proc, "901"), { recursive: true, force: true })
  const persistedReview = await first.store.records("reviews").read(`${first.review.id}.json`)
  assert.equal(typeof persistedReview.sessionID, "string", "persisted review publishes sessionID at top level")
  await makeProc(902, { comm: "review-svc", ppid: 1, ticks: 550, denyCwd: true, denyFd: true, denyMaps: true })
  const { serviceMarker } = await import("../src/services.js")
  const reviewMarked = async () => [{ pid: 902, start: "550", cwd: "", marker: serviceMarker({ project: first.workspace, kind: "agent", session: persistedReview.sessionID, call: "call_rev" }) }]
  const third = await reviewTask(t, { shared: first, agent: "coder-c", sessionID: "ses_coder_c", request: false })
  const thirdRunner = createTaskRunner(first.store)
  const heldThird = await thirdRunner.acquire(third.task.id)
  await thirdRunner.markStop(heldThird.ticket, { status: "confirmed", detail: "Coder finished and stopped" })
  await thirdRunner.release(heldThird.ticket, { interrupted: true })
  const taskC = await first.store.task(third.task.id)
  await first.store.transition(taskC.id, { revision: taskC.revision, state: "cancelled", phase: "ended" })
  const reviewResult = await retireWorktrees(first.store, { coders: [], marked: reviewMarked, working: (folders, options) => workingIn(folders, { ...options, platform: "linux", proc }) })
  const byReviewTask = new Map(reviewResult.tasks.map((item) => [item.taskID, item]))
  assert.equal(byReviewTask.get(taskA.id).status, "retained")
  assert.match(byReviewTask.get(taskA.id).detail, /could not read process 902 \(review-svc\)'s open files/)
  assert.equal(byReviewTask.get(taskC.id).status, "done", byReviewTask.get(taskC.id).detail)
  assert.equal(await exists(taskC.worktree), false, "sibling task retires cleanly while persisted review session holds taskA")
})

test("a stop before a dispatched verdict reminder cannot authorize offline cleanup", async (t) => {
  const setup = await reviewTask(t)
  const coder = createTaskRunner(setup.store)
  const held = await coder.acquire(setup.task.id)
  const admission = await coder.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Original coder system" })
  await coder.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: admission.payload.parts[0].id, messageID: "msg_coder" })
  await coder.complete(held.ticket, admission.id, { assistantID: "msg_coder_final" })
  await coder.markStop(held.ticket, { status: "confirmed", detail: "Coder finished and stopped" })
  await coder.release(held.ticket)
  await setup.state("reviewing")
  const execution = createReviewExecution(setup.store)
  const owner = await execution.acquire(setup.review.id)
  await execution.confirmSession(owner.ticket, { id: "ses_review", directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const input = await execution.admit(owner.ticket, { text: "Review", system: "Original reviewer system", planNotes: false })
  await execution.dispatch(owner.ticket)
  await execution.bind(await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory }), { partID: input.payload.parts[0].id, messageID: "msg_review" })
  await execution.markStop(owner.ticket, { status: "confirmed", detail: "First final without a verdict stopped" })
  const before = await execution.inspect(setup.review.id)
  await execution.prepareVerdictReminder(owner.ticket, { userID: "msg_review", assistantID: "msg_first_final" })
  const reminder = await execution.dispatchVerdictReminder(owner.ticket)
  assert.ok(reminder.dispatchedAt > before.record.nativeStop.at)
  await execution.release(owner.ticket, { interrupted: true })
  const cancelled = await setup.state("cancelled")
  await assert.rejects(cleanupTask(setup.store, setup.task.id), /native work is unconfirmed/)
  assert.ok(await exists(setup.task.worktree))
  assert.ok(await exists(setup.review.directory))
  assert.equal(await setup.store.records("cleanup").read(`${setup.task.id}.json`), undefined)
  const record = await setup.store.records("review-runners").read(`${setup.review.id}.json`)
  await setup.store.records("review-runners").write(`${setup.review.id}.json`, { ...record, nativeStop: { status: "confirmed", at: Date.now(), detail: "Original harness confirmed the reminder stopped" } })
  assert.equal((await cleanupTask(setup.store, setup.task.id)).status, "done")
  assert.equal(await exists(setup.task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.deepEqual(await setup.store.task(setup.task.id), cancelled)
})

test("native verification cannot publish cleanup authority over changed actor records", async (t) => {
  const setup = await merged(t)
  const original = setup.client.session.status
  setup.client.session.status = async (args) => {
    const owner = await setup.store.records("runners").read(`${setup.task.id}.json`)
    await setup.store.records("runners").write(`${setup.task.id}.json`, { ...owner, releasedAt: Date.now() + 1000 })
    return original(args)
  }
  await assert.rejects(setup.broker.cleanup(setup.coordinator, setup.task.id), /actor records changed/)
  assert.equal(await setup.store.records("cleanup").read(`${setup.task.id}.json`), undefined)
  assert.ok(await exists(setup.task.worktree))
})

test("recreated checkout and corrupt cleanup receipt never grant removal or root history", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await setup.broker.cleanup(setup.coordinator, task.id)
  await setup.git(["worktree", "add", task.worktree, task.branch])
  await assert.rejects(cleanupTask(setup.store, task.id), /recreated/)
  assert.ok(await exists(task.worktree))
  const receipt = await setup.store.records("cleanup").read(`${task.id}.json`)
  await setup.store.records("cleanup").write(`${task.id}.json`, { ...receipt, digest: "f".repeat(64) })
  await assert.rejects(cleanupTask(setup.store, task.id), /Damaged/)
  await assert.rejects(terminalHistoryDirectory(setup.store, task.id, task.worktree), /Damaged/)
})

test("cleanup resumes exact durable removal after a crash and preserves terminal transcripts and audit", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await assert.rejects(setup.broker.cleanup(setup.coordinator, task.id, { afterRemove: () => { throw new Error("crash after Git removed checkout") } }), /crash after Git/)
  assert.equal(await exists(task.worktree), false)
  assert.ok(await exists(setup.review.directory))
  const receipt = await setup.store.records("cleanup").read(`${task.id}.json`)
  assert.equal(receipt.status, "retained")
  assert.equal(receipt.removing, task.worktree)
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done", "prepared receipt can recover without another native request")
  for (const directory of [task.worktree, setup.review.directory]) {
    assert.equal(await exists(directory), false)
    assert.equal(await terminalHistoryDirectory(setup.store, task.id, directory), setup.workspace)
  }
  assert.equal(await terminalHistoryDirectory(setup.store, task.id, "/unrelated"), "/unrelated")
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done", "completed cleanup is idempotent")
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit)
  assert.deepEqual(await setup.store.task(task.id), task)
})

test("cleanup runs beforeRemove to its end while each checkout is still in place and registered, one checkout at a time, and only then parks or removes it", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  const events = []
  const running = { now: 0, most: 0 }
  const registered = async (directory) => (await gitAt(setup.workspace, ["worktree", "list", "--porcelain"])).split("\n").includes(`worktree ${directory}`)
  const result = await setup.broker.cleanup(setup.coordinator, task.id, {
    beforeRemove: async (resource) => {
      running.most = Math.max(running.most, ++running.now)
      events.push({ hook: "before", directory: resource.directory, present: await exists(resource.directory), registered: await registered(resource.directory) })
      // A disposal that takes a while: nothing in the checkout changes until it finished.
      await new Promise((resolve) => setTimeout(resolve, 100))
      events.push({ hook: "disposed", directory: resource.directory, present: await exists(resource.directory), registered: await registered(resource.directory) })
      running.now--
    },
    afterRemove: async (resource) => { events.push({ hook: "after", directory: resource.directory, present: await exists(resource.directory) }) },
  })
  assert.equal(result.status, "done")
  assert.deepEqual(events, [task.worktree, setup.review.directory].flatMap((directory) => [
    { hook: "before", directory, present: true, registered: true },
    { hook: "disposed", directory, present: true, registered: true },
    { hook: "after", directory, present: false },
  ]))
  assert.equal(running.most, 1, "no two checkouts' hooks overlap")
})

test("a beforeRemove answering false retains the task with that checkout untouched, and a later cleanup finishes it", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await assert.rejects(setup.broker.cleanup(setup.coordinator, task.id, { beforeRemove: async () => false }),
    new RegExp(`${task.worktree} is still in use by the runtime; retained until it lets go`))
  assert.equal((await setup.store.records("cleanup").read(`${task.id}.json`))?.status, "retained")
  assert.ok(await exists(task.worktree) && await exists(setup.review.directory), "nothing was parked or removed")
  const seen = []
  const result = await setup.broker.cleanup(setup.coordinator, task.id, { beforeRemove: async (resource) => { seen.push(resource.directory); return true } })
  assert.equal(result.status, "done")
  assert.deepEqual(seen, [task.worktree, setup.review.directory])
  assert.ok(!await exists(setup.review.directory))
})

test("moved branches and branches checked out elsewhere are retained on explicit branch prune", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await setup.broker.cleanup(setup.coordinator, task.id)
  const ref = `refs/heads/${task.branch}`
  await setup.git(["update-ref", ref, task.baseCommit])
  await assert.rejects(cleanupTask(setup.store, task.id, { deleteBranches: true }), /branch moved/)
  assert.equal(await setup.git(["rev-parse", ref]), task.baseCommit)
  await setup.git(["update-ref", ref, task.candidate.writerCommit])
  const other = path.join(setup.workspace, "keep-this-checkout")
  await setup.git(["worktree", "add", other, task.branch])
  await assert.rejects(cleanupTask(setup.store, task.id, { deleteBranches: true }), /checked out elsewhere/)
  assert.ok(await exists(other))
})

test("explicit branch prune keeps cancelled unmerged work while retiring its settled checkouts", async (t) => {
  const setup = await rebaseTask(t)
  const current = await setup.store.task(setup.task.id)
  const task = await setup.store.transition(current.id, { revision: current.revision, state: "cancelled", phase: "ended" })
  await assert.rejects(setup.git(["merge-base", "--is-ancestor", task.candidate.commit, "HEAD"]), error => error.code === 1)
  const dry = await setup.broker.cleanup(setup.coordinator, task.id, { dryRun: true, deleteBranches: true })
  assert.equal(dry.branch.action, "keep")
  assert.match(dry.branch.detail, /not merged/)
  assert.ok(await exists(task.worktree))
  const result = await setup.broker.cleanup(setup.coordinator, task.id, { deleteBranches: true })
  assert.equal(result.status, "done")
  assert.equal(result.branch.action, "keep")
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit)
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
})

test("merged branch prune proves the reviewed candidate reachable from its recorded target, not current HEAD or writer history", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await setup.broker.cleanup(setup.coordinator, task.id)
  const request = await setup.store.records("integration-queue").read(`${task.id}.json`)
  await assert.rejects(setup.git(["merge-base", "--is-ancestor", task.candidate.writerCommit, `refs/heads/${request.target}`]), error => error.code === 1)
  await setup.git(["checkout", "-qb", "audit-original-base", task.baseCommit])
  const result = await cleanupTask(setup.store, task.id, { deleteBranches: true })
  assert.equal(result.branch.action, "deleted")
  assert.equal(await setup.git(["branch", "--list", task.branch]), "")
  assert.equal(await setup.git(["rev-parse", request.target]), task.candidate.commit)
})

test("explicit branch prune keeps merged work if its target no longer contains the candidate", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await setup.broker.cleanup(setup.coordinator, task.id)
  await setup.git(["reset", "--hard", task.baseCommit])
  const result = await cleanupTask(setup.store, task.id, { deleteBranches: true })
  assert.equal(result.status, "done")
  assert.equal(result.branch.action, "keep")
  assert.match(result.branch.detail, /not reachable/)
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit)
})

test("branch deletion rechecks target reachability after checkout removal and obeys a new keep decision", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  const result = await setup.broker.cleanup(setup.coordinator, task.id, { deleteBranches: true, afterRemove: async resource => {
    if (resource.directory === setup.review.directory) await setup.git(["reset", "--hard", task.baseCommit])
  } })
  assert.equal(result.status, "done")
  assert.equal(result.branch.action, "keep")
  assert.match(result.branch.detail, /not reachable/)
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit)
  assert.equal(await exists(task.worktree), false)
  assert.equal(await exists(setup.review.directory), false)
  assert.equal((await setup.store.records("cleanup").read(`${task.id}.json`)).branchDeleted, false)
})

test("branch prune keeps a merged branch when its exact target proof is missing", async (t) => {
  const setup = await merged(t)
  const task = await setup.store.task(setup.task.id)
  await setup.broker.cleanup(setup.coordinator, task.id)
  await rm(path.join(setup.store.directory, "integration-queue", `${task.id}.json`))
  const result = await cleanupTask(setup.store, task.id, { deleteBranches: true })
  assert.equal(result.branch.action, "keep")
  assert.match(result.branch.detail, /unconfirmed/)
  assert.equal(await setup.git(["rev-parse", task.branch]), task.candidate.writerCommit)
})

test("cleanup cannot prune an active/resumable task", async (t) => {
  const setup = await rebaseTask(t)
  assert.equal(await terminalHistoryDirectory(setup.store, setup.task.id, setup.task.worktree), setup.task.worktree)
  const [result] = await pruneTeamTasks(setup.store, { taskID: setup.task.id })
  assert.equal(result.status, "retained")
  assert.match(result.detail, /cancel resumable work/)
  assert.ok(await exists(setup.task.worktree))
})

for (const state of ["cancelled", "timed-out", "failed"]) test(`offline prune safely removes never-started ${state} tasks and archives them`, async (t) => {
  const setup = await repository(t)
  const coordinator = { sessionID: "ses_coord", directory: setup.directory }
  await setup.store.registerCoordinator(coordinator)
  const base = setup.head()
  const task = await setup.store.createTask({ coordinator, snapshot: snapshot(), title: "Never started", prompt: "Implement API", baseCommit: base.commit, baseTree: base.tree })
  await createTaskWorktree(setup.directory, task)
  const ended = await setup.store.transition(task.id, { revision: task.revision, state, phase: "ended" })
  // Simulate process loss after terminal publication but before archive rename.
  await rename(`${setup.store.directory}/archive/${task.id}.json`, `${setup.store.directory}/tasks/${task.id}.json`)
  assert.equal((await cleanupTask(setup.store, task.id, { dryRun: true })).status, "planned")
  assert.ok(await exists(`${setup.store.directory}/tasks/${task.id}.json`))
  assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(task.worktree), false)
  assert.ok(await exists(`${setup.store.directory}/archive/${task.id}.json`))
  assert.deepEqual(await setup.store.task(task.id), ended)
})

for (const unsafe of [false, true]) test(`declared disposable artifacts ${unsafe ? "with an escaping symlink retain the checkout" : "are removed without force or unrelated directory changes"}`, async (t) => {
  const setup = await repository(t)
  const coordinator = { sessionID: "ses_coord", directory: setup.directory }
  await setup.store.registerCoordinator(coordinator)
  const frozen = snapshot()
  frozen.team.artifacts = ["node_modules", "coverage"]
  const base = setup.head()
  const task = await setup.store.createTask({ coordinator, snapshot: frozen, title: "Disposable artifacts", prompt: "Implement API", baseCommit: base.commit, baseTree: base.tree })
  await createTaskWorktree(setup.directory, task)
  await mkdir(path.join(task.worktree, "node_modules/package"), { recursive: true })
  await writeFile(path.join(task.worktree, "node_modules/package/index.js"), "dependency")
  await mkdir(path.join(task.worktree, "coverage"))
  await writeFile(path.join(task.worktree, "coverage/out.txt"), "disposable report")
  const external = path.join(setup.directory, "user-notes.txt")
  await writeFile(external, "preserve user data")
  if (unsafe) await symlink(external, path.join(task.worktree, "coverage/escape"))
  await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  if (unsafe) await assert.rejects(cleanupTask(setup.store, task.id), /symlink escapes/)
  if (!unsafe) assert.equal((await cleanupTask(setup.store, task.id)).status, "done")
  assert.equal(await exists(task.worktree), unsafe)
  assert.equal(await readFile(external, "utf8"), "preserve user data")
})

import { processGroupGone } from "../src/team-command.js"

for (const status of ["running", "unknown"]) test(`a retirement group proof retains a ${status} command whose known group is alive outside the checkout`, { timeout: 30000 }, async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, confirmedStop)
  const dead = await endedPID()
  const survivor = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"], { cwd: setup.workspace, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  t.after(async () => {
    if (survivor.exitCode !== null || survivor.signalCode !== null) return
    const stopped = new Promise((resolve) => survivor.once("exit", resolve))
    survivor.kill("SIGKILL")
    await stopped
  })
  await new Promise((resolve, reject) => { survivor.stdout.once("data", resolve); survivor.once("error", reject) })
  assert.equal(await processGroupGone(survivor.pid, Date.now()), false, "the recorded command group is still alive")
  await setup.store.records("setup").write(`${task.id}.json`, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, directory: task.worktree,
    commandHash: "f".repeat(64), id: "e".repeat(32), status, startedAt: Date.now(), ownerPID: dead, host: HOST, ...processMark(), processGroupPID: survivor.pid })
  const outcome = await cleanupTask(setup.store, task.id, { park: false }).then((result) => ({ status: result.status }), (error) => ({ refusal: error.message }))
  const present = { writer: await exists(task.worktree), reviewer: await exists(setup.review.directory) }
  const groupStillAlive = !await processGroupGone(survivor.pid, Date.now())
  console.log("retirement-group-proof " + JSON.stringify({ status, outcome, present, groupStillAlive }))
  assert.ok(outcome.refusal, "an empty cwd scan cannot override a known live command group")
  assert.match(outcome.refusal, /Task setup process completion is unconfirmed/)
  assert.equal(present.writer, true)
  assert.equal(present.reviewer, true)
  assert.equal(groupStillAlive, true)
})

test("an idle legacy reviewer server still needs its checkout between file reads", { timeout: 30000, skip: process.platform !== "linux" && "it reads /proc, which only Linux has" }, async (t) => {
  const { readdir, readlink } = await import("node:fs/promises")
  const { alive } = await import("../src/lock.js")
  const setup = await rebaseTask(t)
  const state = { server: null }
  t.after(async () => {
    if (!state.server || !alive(state.server.pid, HOST, state.server)) return
    process.kill(state.server.pid, "SIGKILL")
    for (let attempt = 0; attempt < 40 && alive(state.server.pid, HOST, state.server); attempt++) await new Promise((resolve) => setTimeout(resolve, 25))
  })
  const serverCode = String.raw`const http = require("node:http"); const fs = require("node:fs");
const root = process.env.OWNED_ROOT;
const server = http.createServer(async (_, response) => { try { response.end(await fs.promises.readFile(root + "/src/api/app.js")) } catch (error) { response.statusCode = 404; response.end(error.code) } });
server.listen(0, "127.0.0.1", () => { const stat = fs.readFileSync("/proc/self/stat", "utf8"); process.stdout.write(JSON.stringify({ pid: process.pid, port: server.address().port, boot: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), start: Number(stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19]) }) + "\n") });`
  const launcherCode = `const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", process.env.SERVER_CODE], { cwd: process.env.SERVER_CWD, detached: true, stdio: ["ignore", "pipe", "ignore"], env: process.env }); child.stdout.once("data", (data) => { process.stdout.write(data); child.stdout.destroy(); child.unref() });`
  const launcher = spawn(process.execPath, ["-e", launcherCode], { cwd: setup.workspace, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_OPTIONS: process.env.NODE_OPTIONS, OWNED_ROOT: setup.task.worktree, SERVER_CWD: setup.workspace, SERVER_CODE: serverCode } })
  const ownerEnded = new Promise((resolve, reject) => { launcher.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`launcher exit ${code}`))); launcher.once("error", reject) })
  const line = { text: "" }
  for await (const chunk of launcher.stdout) {
    line.text += chunk.toString()
    if (!line.text.includes(String.fromCharCode(10))) continue
    state.server = JSON.parse(line.text.trim())
    break
  }
  await ownerEnded
  assert.ok(state.server && Number.isSafeInteger(state.server.start))
  assert.equal(alive(launcher.pid, HOST), false, "the server's real creator has exited and was reaped")
  const task = await cancelled(setup, (folder, owner) => folder === "review-runners" ? unmarked({ ...owner, pid: launcher.pid, host: HOST, status: "active" }) : confirmedStop(folder, owner))
  const address = `http://127.0.0.1:${state.server.port}/`
  const first = await fetch(address)
  const firstBody = await first.text()
  assert.equal(first.status, 200)
  assert.equal(firstBody, await readFile(path.join(task.worktree, "src/api/app.js"), "utf8"))
  const cwd = await readlink(`/proc/${state.server.pid}/cwd`)
  const openFiles = await Promise.all((await readdir(`/proc/${state.server.pid}/fd`)).map((fd) => readlink(`/proc/${state.server.pid}/fd/${fd}`).catch(() => "")))
  const maps = await readFile(`/proc/${state.server.pid}/maps`, "utf8")
  assert.equal(cwd, setup.workspace)
  assert.equal(openFiles.some((file) => file.startsWith(task.worktree + "/")), false)
  assert.equal(maps.includes(task.worktree), false)
  const { workingIn } = await import("../src/processes.js")
  const snapshot = await workingIn([task.worktree, setup.review.directory])
  assert.equal(snapshot.size, 0, "even the actual wider snapshot has no current reference to either checkout")
  const outcome = await cleanupTask(setup.store, task.id, { park: false }).then((result) => ({ status: result.status }), (error) => ({ refusal: error.message }))
  const second = await fetch(address)
  const secondBody = await second.text()
  const present = { writer: await exists(task.worktree), reviewer: await exists(setup.review.directory) }
  console.log("idle-server-proof " + JSON.stringify({ outcome, present, creatorAlive: alive(launcher.pid, HOST), serverAlive: alive(state.server.pid, HOST, state.server), cwdOutside: true, projectOpenFiles: 0, projectMappings: 0, widerSnapshotEntries: snapshot.size, beforeHTTP: first.status, afterHTTP: second.status, afterBody: secondBody }))
  assert.ok(outcome.refusal, "the live detached server still needs a file it opens on a later request")
  assert.equal(second.status, 200)
  assert.equal(secondBody, firstBody)
  assert.deepEqual(present, { writer: true, reviewer: true })
})

test("a completed marked coder can leave an idle server still needing its checkout", { timeout: 30000, skip: process.platform !== "linux" && "it reads /proc, which only Linux has" }, async (t) => {
  const { readdir, readlink } = await import("node:fs/promises")
  const { alive, otherBoot } = await import("../src/lock.js")
  const setup = await rebaseTask(t)
  const state = { server: null }
  t.after(async () => {
    if (!state.server || !alive(state.server.pid, HOST, state.server)) return
    process.kill(state.server.pid, "SIGKILL")
    for (let attempt = 0; attempt < 40 && alive(state.server.pid, HOST, state.server); attempt++) await new Promise((resolve) => setTimeout(resolve, 25))
  })
  const serverCode = String.raw`const http = require("node:http"); const fs = require("node:fs");
const root = process.env.OWNED_ROOT;
const server = http.createServer(async (_, response) => { try { response.end(await fs.promises.readFile(root + "/src/api/app.js")) } catch (error) { response.statusCode = 404; response.end(error.code) } });
server.listen(0, "127.0.0.1", () => { const stat = fs.readFileSync("/proc/self/stat", "utf8"); process.stdout.write(JSON.stringify({ pid: process.pid, port: server.address().port, boot: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), start: Number(stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19]) }) + "\n") });`
  const launcherCode = `const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", process.env.SERVER_CODE], { cwd: process.env.SERVER_CWD, detached: true, stdio: ["ignore", "pipe", "ignore"], env: process.env }); child.stdout.once("data", async (data) => { const { processMark } = await import(process.env.LOCK_MODULE); const creator = { pid: process.pid, ...processMark() }; process.stdout.write(JSON.stringify({ ...JSON.parse(data.toString()), creator }) + String.fromCharCode(10)); child.stdout.destroy(); child.unref() });`
  const launcher = spawn(process.execPath, ["-e", launcherCode], { cwd: setup.workspace, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_OPTIONS: process.env.NODE_OPTIONS, OWNED_ROOT: setup.task.worktree, SERVER_CWD: setup.workspace, SERVER_CODE: serverCode, LOCK_MODULE: new URL("../src/lock.js", import.meta.url).href } })
  const ownerEnded = new Promise((resolve, reject) => { launcher.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`launcher exit ${code}`))); launcher.once("error", reject) })
  const line = { text: "" }
  for await (const chunk of launcher.stdout) {
    line.text += chunk.toString()
    if (!line.text.includes(String.fromCharCode(10))) continue
    state.server = JSON.parse(line.text.trim())
    break
  }
  await ownerEnded
  assert.ok(state.server && Number.isSafeInteger(state.server.start))
  assert.equal(alive(launcher.pid, HOST), false, "the server's real creator has exited and was reaped")
  const task = await cancelled(setup, (folder, owner) => folder === "runners" ? { ...owner, ...state.server.creator, host: HOST, status: "idle", activeAdmissionID: null, nativeStop: undefined } : confirmedStop(folder, owner))
  assert.equal(otherBoot(state.server.creator), false, "the creator mark is this boot, not an invented historical timestamp")
  const address = `http://127.0.0.1:${state.server.port}/`
  const first = await fetch(address)
  const firstBody = await first.text()
  assert.equal(first.status, 200)
  assert.equal(firstBody, await readFile(path.join(task.worktree, "src/api/app.js"), "utf8"))
  const cwd = await readlink(`/proc/${state.server.pid}/cwd`)
  const openFiles = await Promise.all((await readdir(`/proc/${state.server.pid}/fd`)).map((fd) => readlink(`/proc/${state.server.pid}/fd/${fd}`).catch(() => "")))
  const maps = await readFile(`/proc/${state.server.pid}/maps`, "utf8")
  assert.equal(cwd, setup.workspace)
  assert.equal(openFiles.some((file) => file.startsWith(task.worktree + "/")), false)
  assert.equal(maps.includes(task.worktree), false)
  const { workingIn } = await import("../src/processes.js")
  const snapshot = await workingIn([task.worktree, setup.review.directory])
  assert.equal(snapshot.size, 0, "even the actual wider snapshot has no current reference to either checkout")
  const outcome = await cleanupTask(setup.store, task.id, { park: false }).then((result) => ({ status: result.status }), (error) => ({ refusal: error.message }))
  const second = await fetch(address)
  const secondBody = await second.text()
  const present = { writer: await exists(task.worktree), reviewer: await exists(setup.review.directory) }
  console.log("marked-coder-proof " + JSON.stringify({ outcome, present, creatorAlive: alive(launcher.pid, HOST), serverAlive: alive(state.server.pid, HOST, state.server), cwdOutside: true, projectOpenFiles: 0, projectMappings: 0, widerSnapshotEntries: snapshot.size, beforeHTTP: first.status, afterHTTP: second.status, afterBody: secondBody }))
  assert.ok(outcome.refusal, "the live detached server still needs a file it opens on a later request")
  assert.equal(second.status, 200)
  assert.equal(secondBody, firstBody)
  assert.deepEqual(present, { writer: true, reviewer: true })
})

// Every file and folder of the store's team folder with its bytes, the lock files among them.
async function teamBytes(store) {
  const { readdir } = await import("node:fs/promises")
  return Object.fromEntries(await Promise.all((await readdir(store.directory, { recursive: true, withFileTypes: true })).map(async (entry) => {
    const name = path.relative(store.directory, path.join(entry.parentPath, entry.name))
    return [name, entry.isFile() ? await readFile(path.join(store.directory, name), "utf8") : entry.isDirectory() ? "folder" : "other"]
  })))
}

// A dry run changes nothing, not even a lock file: it takes no lock and reads through the store's
// lock-free reads, and the plan it reports is the one a prune then carries out.
test("team prune --dry-run plans an ended task's checkouts with no team byte written, lock files included, and prune then does what it planned", async (t) => {
  const setup = await rebaseTask(t)
  const task = await cancelled(setup, confirmedStop)
  const before = await teamBytes(setup.store)
  const dry = await cli(setup.workspace, ["team", "prune", "--dry-run", "--json"])
  assert.equal(dry.code, 0, dry.errors)
  const [plan] = JSON.parse(dry.output)
  assert.deepEqual([plan.taskID, plan.status, plan.worktrees.map((item) => [item.directory, item.action])],
    [task.id, "planned", [[task.worktree, "remove"], [setup.review.directory, "remove"]]])
  assert.deepEqual(await teamBytes(setup.store), before, "no team byte changes, lock files included")
  const done = await cli(setup.workspace, ["team", "prune", "--json"])
  assert.equal(done.code, 0, done.errors)
  assert.deepEqual(JSON.parse(done.output)[0].worktrees.map((item) => [item.directory, item.action]), plan.worktrees.map((item) => [item.directory, item.action]))
  assert.ok(!await exists(task.worktree) && !await exists(setup.review.directory))
})

test("team prune --dry-run plans a retired task and its coder's warm worktree with no team byte written, lock files included", async (t) => {
  const setup = await merged(t)
  await setup.broker.cleanup(setup.coordinator, setup.task.id)
  const task = await setup.store.task(setup.task.id)
  const warm = path.join(setup.workspace, ".nurel/warm", task.agent)
  assert.ok(await exists(warm))
  const before = await teamBytes(setup.store)
  const dry = await cli(setup.workspace, ["team", "prune", "--dry-run", "--json"])
  assert.equal(dry.code, 0, dry.errors)
  assert.deepEqual(JSON.parse(dry.output).map((item) => [item.taskID ?? item.warm, item.status]), [[task.id, "planned"], [task.agent, "planned"]])
  assert.deepEqual(await teamBytes(setup.store), before, "no team byte changes, lock files included")
  assert.ok(await exists(warm))
})
