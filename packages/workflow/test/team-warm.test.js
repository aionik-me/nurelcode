import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { SERVICE_VARIABLE, describeProcesses, serviceMarker } from "../src/services.js"
import { stopLeftovers, stopSessionLeftovers, watchLeftovers } from "../src/team-services.js"
import { processStarted } from "../src/processes.js"
import { takeWatchNotes } from "../src/team-watch.js"
import { teamStore } from "../src/team-store.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createTaskSetup } from "../src/team-setup.js"
import { createTaskWorktree, runGit } from "../src/team-worktree.js"
import { cleanupTask } from "../src/team-cleanup.js"
import { noteSetupRun, prepareTaskWorktree, pruneWarmWorktrees, setupFingerprint } from "../src/team-warm.js"
import { worktreeCache } from "../src/team-artifacts.js"
import { freezeTask, teamReport, updateTeam, validateTeam } from "../src/team-config.js"
import { teamStats, formatTeamStats } from "../src/team-stats.js"
import { readTeamLog } from "../src/team-log.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { REPOSITORY_CONFIG } from "./fixtures/repository-config.js"

const execute = promisify(execFile)
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
const lines = (bytes) => bytes.toString("utf8").split("\n").filter(Boolean)

// A project whose setup "installs" node_modules from package.json and counts its runs outside the
// checkout; each task runs as the broker runs one: checkout, setup, then the coder's work.
async function project(t, options = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-warm-")))
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-warm-outside-")))
  t.after(() => Promise.all([workspace, outside].map((folder) => rm(folder, { recursive: true, force: true }))))
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q", "-b", "main"])
  await appendFile(path.join(workspace, ".git", "config"), REPOSITORY_CONFIG)
  await mkdir(path.join(workspace, "src"))
  await writeFile(path.join(workspace, "src/app.js"), "export const app = 1\n")
  await writeFile(path.join(workspace, "package.json"), "{\"name\":\"fixture\",\"dependencies\":{\"dep\":\"1.0.0\"}}\n")
  await writeFile(path.join(workspace, ".gitignore"), "node_modules/\ndist/\ncoverage/\n")
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const runs = path.join(outside, "setup-runs")
  // npm's own marker of an install, the hidden lockfile, beside the package it installed.
  const command = options.command?.(runs) ?? `printf 'run\\n' >> ${runs}; mkdir -p node_modules/dep && cp package.json node_modules/dep/package.json && cp package.json node_modules/.package-lock.json`
  const frozen = (agent) => {
    const value = snapshot(agent)
    value.permission = { maximumPaths: null, taskPaths: null, bash: null }
    Object.assign(value.team, { setup: command, artifacts: ["node_modules", "dist", "coverage"], cache: options.cache ?? ["node_modules"] })
    return value
  }
  const commit = async (file, content) => {
    await writeFile(path.join(workspace, file), content)
    await git(["add", file])
    await git(["commit", "-qm", `change ${file}`])
  }
  const begin = async (agent = "backend") => {
    const [baseCommit, baseTree] = (await git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
    const task = await store.createTask({ coordinator, snapshot: frozen(agent), title: `Task for ${agent}`, prompt: "Work", baseCommit, baseTree })
    const runner = createTaskRunner(store)
    const held = await runner.acquire(task.id)
    await prepareTaskWorktree(store, task)
    const setup = await createTaskSetup({ store })(task)
    await runner.release(held.ticket)
    return { task, setup, record: await store.records("worktree-cache").read(`${task.id}.json`) }
  }
  // Cancelled and cleaned under today's rules, as a merged task's cleanup would.
  const end = async (task, options) => {
    await store.transition(task.id, { revision: (await store.task(task.id)).revision, state: "cancelled", phase: "ended" })
    return cleanupTask(store, task.id, options)
  }
  const setupRuns = async () => (await readFile(runs, "utf8").catch(() => "")).split("\n").filter(Boolean).length
  const warm = (agent = "backend") => path.join(workspace, ".nurel", "warm", agent)
  // The developer's own install in the main checkout, after its manifests.
  const install = async () => {
    await mkdir(path.join(workspace, "node_modules/dep"), { recursive: true })
    await writeFile(path.join(workspace, "node_modules/dep/package.json"), await readFile(path.join(workspace, "package.json")))
    await writeFile(path.join(workspace, "node_modules/.package-lock.json"), await readFile(path.join(workspace, "package.json")))
  }
  return { workspace, outside, store, git, commit, begin, end, setupRuns, warm, command, frozen, install }
}

// What git sees in a checkout beyond its tracked files: untracked and ignored entries.
const extras = async (directory) => lines(await runGit(directory, ["status", "--porcelain=v1", "--untracked-files=normal", "--ignored=matching"]))

test("a coder's next task reuses its cleaned worktree: the new base, the cache paths and nothing else, without setup", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  assert.equal(first.record.origin, "fresh")
  assert.equal(first.setup.passed, true)
  assert.equal(await setup.setupRuns(), 1)
  // The coder's leftovers: ignored output the artifacts allow.
  await mkdir(path.join(first.task.worktree, "dist"))
  await writeFile(path.join(first.task.worktree, "dist/bundle.js"), "built by task one\n")
  await mkdir(path.join(first.task.worktree, "coverage"))
  await writeFile(path.join(first.task.worktree, "coverage/lcov.info"), "TN:\n")
  const cleaned = await setup.end(first.task)
  assert.equal(cleaned.status, "done")
  assert.equal(await exists(first.task.worktree), false, "the task's own path is retired")
  const slot = await setup.store.records("warm").read("backend.json")
  assert.deepEqual([slot.status, slot.taskID, slot.kept], ["parked", first.task.id, ["node_modules"]])
  assert.equal(typeof slot.fingerprint, "string")
  assert.deepEqual(await extras(setup.warm()), ["!! node_modules/"], "only the cache stays while parked")
  assert.equal(await runGit(setup.warm(), ["symbolic-ref", "-q", "HEAD"]).then(() => "branch", () => "detached"), "detached")

  await setup.commit("src/app.js", "export const app = 2\n")
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.record.status, second.record.fromTask], ["warm", "ready", first.task.id])
  assert.equal(second.setup.skipped, true)
  assert.equal(await setup.setupRuns(), 1, "unchanged setup command and manifests: setup is not run again")
  assert.equal(second.record.setup.skipped, true)
  assert.equal(await readFile(path.join(second.task.worktree, "src/app.js"), "utf8"), "export const app = 2\n")
  assert.equal(await readFile(path.join(second.task.worktree, "node_modules/dep/package.json"), "utf8"), await readFile(path.join(setup.workspace, "package.json"), "utf8"), "the cache as its setup wrote it")
  assert.deepEqual(await extras(second.task.worktree), ["!! node_modules/"], "no earlier dist or coverage output")
  assert.equal((await runGit(second.task.worktree, ["symbolic-ref", "HEAD"])).toString().trim(), `refs/heads/${second.task.branch}`)
  assert.equal(await exists(setup.warm()), false)
  assert.equal(await setup.store.records("warm").read("backend.json"), undefined, "the slot is free again")
  assert.ok((await readTeamLog(setup.store.directory)).some((row) => /^Setup skipped: backend's warm worktree already holds node_modules/.test(row.detail ?? "")))
  const stats = await teamStats(setup.store, { days: 1 })
  assert.deepEqual(stats.totals.worktrees, { warm: 1, seeded: 0, fresh: 1 })
  assert.equal(stats.totals.setupSkips, 1)
  assert.match(formatTeamStats(stats), /worktrees 1 warm \(a coder's last one\), 0 seeded from the main checkout, 1 fresh; setup skipped 1 time/)
})

test("a manifest changed since the warm worktree's setup reruns setup there, starting from the kept cache", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  await setup.commit("package.json", "{\"name\":\"fixture\",\"dependencies\":{\"dep\":\"2.0.0\"}}\n")
  const second = await setup.begin()
  assert.equal(second.record.origin, "warm")
  assert.equal(second.setup.passed, true)
  assert.equal(await setup.setupRuns(), 2)
  assert.match(await readFile(path.join(second.task.worktree, "node_modules/dep/package.json"), "utf8"), /2\.0\.0/)
})

test("a setup the coder's own test run failed leaves the cache unknown, so the next task runs setup", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  // A workflow_task_test run whose setup failed part way through.
  await setup.store.withStoreLock(() => setup.store.records(`task-tests/${first.task.id}`).write("a".repeat(32) + ".json",
    { id: "a".repeat(32), status: "failed", setupResult: { passed: false, code: 1 } }))
  await setup.end(first.task)
  assert.equal((await setup.store.records("warm").read("backend.json")).fingerprint, null)
  const second = await setup.begin()
  assert.equal(second.record.origin, "warm")
  assert.equal(second.setup.passed, true)
  assert.equal(await setup.setupRuns(), 2)
})

for (const [label, tamper, file] of [
  ["an untracked file outside the cache", (directory) => writeFile(path.join(directory, "notes.txt"), "left behind\n"), "notes.txt"],
  ["an edited tracked file", (directory) => writeFile(path.join(directory, "src/app.js"), "export const app = 'edited'\n"), null],
  ["a cache symlink that leaves the checkout", async (directory, setup) => symlink(path.join(setup.outside, "setup-runs"), path.join(directory, "node_modules/escape")), "node_modules/escape"],
]) test(`a warm worktree with ${label} is retained and the next task starts fresh without it`, async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  await tamper(setup.warm(), setup)
  const second = await setup.begin()
  assert.equal(second.record.origin, "fresh")
  assert.equal(second.setup.passed, true, "a fresh checkout runs setup")
  const slot = await setup.store.records("warm").read("backend.json")
  assert.equal(slot.status, "retained")
  assert.match(slot.detail, /Warm worktree|symlink escapes its checkout/)
  assert.equal(await exists(setup.warm()), true, "the changed worktree is kept for inspection")
  if (file) assert.equal(await exists(path.join(second.task.worktree, file)), false, "the new task never sees it")
  assert.equal(await readFile(path.join(second.task.worktree, "src/app.js"), "utf8"), "export const app = 1\n")
  assert.ok((await readTeamLog(setup.store.directory)).some((row) => /warm worktree failed its check/.test(row.detail ?? "")))
  // The coder's slot is taken, so its next cleanup removes the checkout as before.
  await setup.end(second.task)
  assert.equal(await exists(second.task.worktree), false)
  assert.equal((await setup.store.records("warm").read("backend.json")).taskID, first.task.id)
  const pruned = await pruneWarmWorktrees(setup.store)
  assert.deepEqual(pruned.map((result) => [result.agent, result.status]), [["backend", "retained"]])
  assert.equal(await exists(setup.warm()), true, "prune never force-removes a changed worktree")
})

test("a slot record whose worktree is gone (a crash before its move) never blocks the coder's next park", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.store.withStoreLock(() => setup.store.records("warm").write("backend.json", { version: 1, agent: "backend", directory: setup.warm(), taskID: "task-" + "0".repeat(32),
    status: "parking", commit: "0".repeat(40), tree: "0".repeat(40), branch: null, cache: ["node_modules"], kept: [], fingerprint: null, parkedAt: Date.now() }))
  await setup.end(first.task)
  const slot = await setup.store.records("warm").read("backend.json")
  assert.deepEqual([slot.status, slot.taskID], ["parked", first.task.id])
  assert.equal(await exists(path.join(setup.warm(), "node_modules/dep/package.json")), true)
})

test("an install the coder ran in its worktree since setup, even one it undid, makes the next task run setup", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  // npm install --no-save rewrites npm's hidden lockfile without touching package.json.
  await writeFile(path.join(first.task.worktree, "node_modules/.package-lock.json"), "{\"extra\":true}\n")
  await setup.end(first.task)
  assert.equal(await setup.store.records("warm").read("backend.json"), undefined, "a cache changed since its setup is not kept")
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.setup.passed, await setup.setupRuns()], ["fresh", true, 2])
})

// The audit's case: a coder patched a library in its cache; kept warm, the next task would skip setup
// and test against the patched library, and the gate would reuse that pass.
test("a cache a coder changed since its setup is never carried into the next task, and one changed while parked is retained", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await writeFile(path.join(first.task.worktree, "node_modules/dep/package.json"), "{\"patched\":true}\n")
  await setup.end(first.task)
  assert.equal(await setup.store.records("warm").read("backend.json"), undefined)
  assert.ok((await readTeamLog(setup.store.directory)).some((row) => /^backend's worktree is not kept for its next task: node_modules changed since its setup wrote it/.test(row.detail ?? "")))
  const second = await setup.begin()
  assert.equal(second.record.origin, "fresh")
  assert.match(await readFile(path.join(second.task.worktree, "node_modules/dep/package.json"), "utf8"), /"dependencies"/, "the next task has the library as setup installs it")
  // Parked untouched, then changed while parked: the next reuse refuses it.
  await setup.end(second.task)
  assert.equal((await setup.store.records("warm").read("backend.json")).status, "parked")
  await writeFile(path.join(setup.warm(), "node_modules/dep/index.js"), "module.exports = 'patched'\n")
  const third = await setup.begin()
  assert.equal(third.record.origin, "fresh")
  const slot = await setup.store.records("warm").read("backend.json")
  assert.deepEqual([slot.status, slot.detail], ["retained", "Warm worktree cache changed since it was parked: node_modules"])
})

test("a coder's test run that reran setup there leaves the cache as that setup made it, so the next task still skips it", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  // workflow_task_test ran the setup again (npm ci writes its own hidden lockfile) and it passed.
  await writeFile(path.join(first.task.worktree, "node_modules/.package-lock.json"), "{\"from\":\"npm ci\"}\n")
  await noteSetupRun(setup.store, first.task)
  await setup.end(first.task)
  assert.equal(typeof (await setup.store.records("warm").read("backend.json")).fingerprint, "string")
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.setup.skipped, await setup.setupRuns()], ["warm", true, 1])
})

for (const [label, options] of [["--cache none keeps nothing", { cache: [] }], ["a setup that writes nothing into the checkout", { command: (runs) => `printf 'run\\n' >> ${runs}` }]])
  test(`with ${label}, a warm reuse still runs setup`, async (t) => {
    const setup = await project(t, options)
    const first = await setup.begin()
    await setup.end(first.task)
    const second = await setup.begin()
    assert.deepEqual([second.record.origin, second.setup.passed, await setup.setupRuns()], ["warm", true, 2])
  })

test("a glob cache pattern keeps its folder", async (t) => {
  const setup = await project(t, { cache: ["node_modules/**"] })
  const first = await setup.begin()
  await setup.end(first.task)
  assert.deepEqual((await setup.store.records("warm").read("backend.json")).kept, ["node_modules"])
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.record.kept, second.setup.skipped], ["warm", ["node_modules"], true])
})

test("a claim whose task ended before moving the checkout gives the warm worktree back to the coder's next task", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  const [baseCommit, baseTree] = (await setup.git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  const coordinator = { sessionID: "ses_main", directory: setup.workspace }
  const stuck = await setup.store.createTask({ coordinator, snapshot: setup.frozen("backend"), title: "Stuck", prompt: "Work", baseCommit, baseTree })
  const slot = await setup.store.records("warm").read("backend.json")
  await setup.store.withStoreLock(async () => {
    await setup.store.records("worktree-cache").write(`${stuck.id}.json`, { version: 1, taskID: stuck.id, directory: stuck.worktree, origin: "warm", status: "claimed",
      fromTask: slot.taskID, fingerprint: slot.fingerprint, kept: ["node_modules"], dropped: [], slot, startedAt: Date.now() })
    await setup.store.records("warm").write("backend.json", { ...slot, status: "claimed", claimedBy: stuck.id })
  })
  await setup.store.transition(stuck.id, { revision: stuck.revision, state: "cancelled", phase: "ended" })
  const next = await setup.begin()
  assert.deepEqual([next.record.origin, next.record.fromTask, next.setup.skipped], ["warm", first.task.id, true])
})

test("a warm worktree that cannot be checked now (another git holds its index) stays parked for the next task, and this one starts fresh", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  // Another git holding the parked checkout's index: git write-tree cannot run, which says nothing about the checkout.
  const admin = (await runGit(setup.warm(), ["rev-parse", "--absolute-git-dir"])).toString().trim()
  await writeFile(path.join(admin, "index.lock"), "")
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.setup.passed], ["fresh", true])
  assert.equal((await setup.store.records("warm").read("backend.json")).status, "parked")
  assert.equal(await exists(setup.warm()), true)
  assert.ok((await readTeamLog(setup.store.directory)).some((row) => /warm worktree could not be checked now/.test(row.detail ?? "")))
  await rm(path.join(admin, "index.lock"))
  await setup.end(second.task)
  const third = await setup.begin()
  assert.deepEqual([third.record.origin, third.record.fromTask], ["warm", first.task.id], "the parked checkout serves the next task once git lets go")
})

test("a reused checkout that fails its proof after the switch goes back retained, and the task starts fresh", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  // With core.symlinks off, the switch writes a committed link as a plain file, which no tree can prove.
  await symlink("README.md", path.join(setup.workspace, "link"))
  await setup.git(["add", "link"])
  await setup.git(["commit", "-qm", "link"])
  await setup.git(["config", "core.symlinks", "false"])
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.setup.passed], ["fresh", true])
  assert.equal((await runGit(second.task.worktree, ["symbolic-ref", "HEAD"])).toString().trim(), `refs/heads/${second.task.branch}`)
  const slot = await setup.store.records("warm").read("backend.json")
  assert.equal(slot.status, "retained")
  assert.match(slot.detail, /differ from the task base/)
  assert.equal(await runGit(setup.warm(), ["symbolic-ref", "-q", "HEAD"]).then(() => "branch", () => "detached"), "detached", "the task branch is free for the fresh checkout")
  assert.ok((await readTeamLog(setup.store.directory)).some((row) => /warm worktree failed after its move/.test(row.detail ?? "")))
})

test("prune removes warm worktrees after the same check, and a dry run or park: false keeps today's behaviour", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  assert.deepEqual((await pruneWarmWorktrees(setup.store, { dryRun: true })).map((result) => result.status), ["planned"])
  assert.equal(await exists(setup.warm()), true)
  assert.deepEqual((await pruneWarmWorktrees(setup.store)).map((result) => result.status), ["removed"])
  assert.equal(await exists(setup.warm()), false)
  assert.equal(await setup.store.records("warm").read("backend.json"), undefined)
  assert.ok(!(await setup.git(["worktree", "list", "--porcelain"])).includes(setup.warm()))
  const second = await setup.begin()
  assert.equal(second.record.origin, "fresh")
  await setup.end(second.task, { park: false })
  assert.equal(await exists(second.task.worktree), false)
  assert.equal(await exists(setup.warm()), false, "park: false removes the checkout as before")
})

// A tiny HTTP server sent to the background as an agent's Bash call sends one (its shell exits at
// once, so nothing waits for it), with `marker` in its environment; answers its pid and port.
async function background(t, cwd, marker) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-left-"))
  const file = path.join(folder, "server")
  const script = "require('http').createServer((q, s) => s.end('ok')).listen(0, '127.0.0.1', function () { console.log(process.pid, this.address().port) })"
  await execute("/bin/sh", ["-c", "\"$0\" -e \"$1\" > \"$2\" 2>&1 < /dev/null &", process.execPath, script, file], { cwd, env: { ...process.env, [SERVICE_VARIABLE]: marker } })
  const started = await until(async () => /^(\d+) (\d+)\n/.exec(await readFile(file, "utf8").catch(() => "")))
  t.after(async () => {
    if (running(Number(started[1]))) process.kill(Number(started[1]), "SIGKILL")
    await rm(folder, { recursive: true, force: true })
  })
  return { pid: Number(started[1]), port: Number(started[2]) }
}

async function until(read) {
  for (let tries = 0; tries < 100; tries++) {
    const value = await read()
    if (value) return value
    await setTimeout(50)
  }
  throw new Error("Timed out waiting")
}

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

const SERVERS = { skip: !["darwin", "linux"].includes(process.platform) }
const notes = async (store) => (await readTeamLog(store.directory)).map((row) => row.detail ?? "")

test("what an agent left running in a task's worktree stops before it is parked, the next task reuses it, and main's server in the main checkout keeps running", SERVERS, async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  const main = serviceMarker({ project: setup.workspace, kind: "agent", session: "ses_main", call: "call_1" })
  const left = await background(t, `${first.task.worktree}/src`, main)
  const kept = await background(t, setup.workspace, main)
  assert.equal((await setup.end(first.task)).status, "done")
  assert.deepEqual([running(left.pid), running(kept.pid)], [false, true])
  assert.equal((await setup.store.records("warm").read("backend.json")).status, "parked")
  assert.ok((await notes(setup.store)).some((detail) => new RegExp(`^Stopped main's server on :${left.port} \\(.+\\) in backend's worktree when that task was cancelled$`).test(detail)), (await notes(setup.store)).join("\n"))
  const second = await setup.begin()
  assert.deepEqual([second.record.origin, second.record.fromTask], ["warm", first.task.id])
  assert.equal(running(kept.pid), true)
})

test("a terminal's process in a task's worktree is never stopped, and keeps the worktree from being parked: it is removed as before", SERVERS, async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  const shell = await background(t, first.task.worktree, serviceMarker({ project: setup.workspace, kind: "terminal" }))
  assert.equal((await setup.end(first.task)).status, "done")
  assert.equal(running(shell.pid), true)
  assert.equal(await setup.store.records("warm").read("backend.json"), undefined)
  assert.equal(await exists(first.task.worktree), false)
  assert.equal(await exists(setup.warm()), false)
  assert.ok((await notes(setup.store)).some((detail) => /^backend's worktree is removed rather than parked: node \(pid \d+\) of this project still runs in it$/.test(detail)))
})

test("a terminal still running as NurelCode's child also keeps its task worktree from being parked", SERVERS, async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
    cwd: first.task.worktree,
    env: { ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: setup.workspace, kind: "terminal" }) },
    stdio: ["ignore", "pipe", "ignore"],
  })
  const closed = once(child, "close")
  t.after(async () => { child.kill("SIGKILL"); await closed })
  await once(child.stdout, "data")
  assert.equal((await setup.end(first.task)).status, "done")
  assert.equal(child.exitCode, null, "the terminal is kept running")
  assert.equal(child.signalCode, null)
  assert.equal(await setup.store.records("warm").read("backend.json"), undefined)
  assert.equal(await exists(first.task.worktree), false)
  assert.equal(await exists(setup.warm()), false)
  assert.ok((await notes(setup.store)).some((detail) => detail === `backend's worktree is removed rather than parked: node (pid ${child.pid}) of this project still runs in it`))
})

test("at a root's start, what an agent left in a parked worktree or in a task checkout that is gone stops; the warm worktree is reused after", SERVERS, async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  const main = serviceMarker({ project: setup.workspace, kind: "agent", session: "ses_main", call: "call_1" })
  const parked = await background(t, setup.warm(), main)
  const vanished = path.join(setup.workspace, ".nurel/worktrees", `task-${"a".repeat(32)}`)
  await mkdir(vanished, { recursive: true })
  const gone = await background(t, vanished, main)
  await rm(vanished, { recursive: true })
  const kept = await background(t, setup.workspace, main)
  await watchLeftovers(setup.store)()
  assert.deepEqual([running(parked.pid), running(gone.pid), running(kept.pid)], [false, false, true])
  const written = await notes(setup.store)
  assert.ok(written.some((detail) => new RegExp(`^Stopped main's server on :${parked.port} \\(.+\\) left running in the parked worktree \\.nurel/warm/backend$`).test(detail)), written.join("\n"))
  assert.ok(written.some((detail) => new RegExp(`^Stopped main's server on :${gone.port} \\(.+\\) left running in \\.nurel/worktrees/task-a{32}, a checkout that is gone$`).test(detail)))
  assert.equal((await setup.begin()).record.origin, "warm")
})

test("what the coder of an ended task started stops wherever it runs, once however many ask; another agent's process outside the task stays", SERVERS, async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  const coder = await background(t, setup.outside, serviceMarker({ project: setup.workspace, kind: "agent", session: "ses_coder", call: "call_9" }))
  const helper = await background(t, setup.outside, serviceMarker({ project: setup.workspace, kind: "agent", session: "ses_helper", call: "call_2" }))
  const ended = { ...first.task, sessionID: "ses_coder", state: "merged" }
  const results = await Promise.all([stopLeftovers(setup.store, { ended: [ended] }), stopLeftovers(setup.store, { ended: [ended] })])
  assert.deepEqual(results.map((busy) => busy.size), [0, 0])
  assert.deepEqual([running(coder.pid), running(helper.pid)], [false, true])
  assert.deepEqual((await notes(setup.store)).filter((detail) => detail.startsWith("Stopped")).map((detail) => detail.replace(/\(.+\)/, "(…)")), [`Stopped backend's server on :${coder.port} (…) when its task merged`])
})

// Programs sent to the background by a shell that leads a process group of its own and ends at
// once, as an agent's Bash call sends them; answers their pids. macOS shows no other program the
// environment of its own programs (sleep, yes), as it shows none of Google Chrome's.
async function detached(t, cwd, commands, env = process.env) {
  const shell = spawn("/bin/sh", ["-c", commands.map((command) => `${command} < /dev/null > /dev/null 2>&1 & echo $!`).join("; ")], { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"], env })
  const chunks = []
  shell.stdout.on("data", (chunk) => chunks.push(chunk))
  await once(shell, "close")
  const pids = Buffer.concat(chunks).toString().trim().split("\n").map(Number)
  t.after(() => pids.filter(running).forEach((pid) => process.kill(pid, "SIGKILL")))
  return pids
}

const HIDDEN = { skip: process.platform !== "darwin" && "only macOS hides its own programs' environment from ps, as it hides Google Chrome's" }
const marked = (setup, owner) => ({ ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: setup.workspace, kind: "agent", session: "ses_main", call: "call_1", owner }) })
// The stop notes, their commands left out.
const stops = async (store) => (await notes(store)).filter((detail) => detail.startsWith("Stopped")).map((detail) => detail.replace(/ \(.+\) /, " (…) ")).sort()
// A Node program that runs until it is stopped, as a dev server does.
async function serverScript(setup) {
  const file = path.join(setup.outside, "dev-server.js")
  await writeFile(file, "setInterval(() => {}, 60000)\n")
  return `"${process.execPath}" "${file}"`
}

test("what an agent left running whose environment macOS hides stops once its task times out, though its worktree is kept; in a task still worked on, or under a command still running, it stays", HIDDEN, async (t) => {
  const setup = await project(t)
  const first = await setup.begin("backend")
  const second = await setup.begin("frontend")
  const [left] = await detached(t, path.join(first.task.worktree, "src"), ["/bin/sleep 120"])
  const [working] = await detached(t, second.task.worktree, ["/bin/sleep 120"])
  // A command still running in the worktree: its shell waits for it.
  const shell = spawn("/bin/sh", ["-c", "/bin/sleep 120 & wait"], { cwd: first.task.worktree, detached: true, stdio: "ignore" })
  t.after(() => { if (running(shell.pid)) process.kill(-shell.pid, "SIGKILL") })
  // ps counts whole seconds: only what surely started before its task ended is the coder's.
  await setTimeout(2500)
  const ended = { ...await setup.store.task(first.task.id), state: "timed-out" }
  assert.deepEqual((await stopLeftovers(setup.store, { ended: [ended] })).size, 0)
  assert.deepEqual([running(left), running(working), running(shell.pid)], [false, true, true])
  assert.equal(await exists(first.task.worktree), true, "the worktree is kept for a resume")
  assert.deepEqual((await notes(setup.store)).filter((detail) => detail.startsWith("Stopped")), [`Stopped backend's process ${left} (/bin/sleep 120) when its task timed out`])
})

test("when the user quits, what this session's agents left running stops anywhere, with the rest of its Bash call's group, and one line says so; another launch's, a task still worked on and what no agent is known to have started keep running", HIDDEN, async (t) => {
  const setup = await project(t)
  const begun = await setup.begin()
  const server = await serverScript(setup)
  // This session's launch, which has just ended, and another still running: this test's process.
  const session = "4100:1761300000000"
  const live = `${process.pid}:${await processStarted(process.pid)}`
  const mine = await detached(t, setup.workspace, [server, "/bin/sleep 120"], marked(setup, session))
  const [theirs] = await detached(t, setup.workspace, [server], marked(setup, live))
  const [coder] = await detached(t, begun.task.worktree, ["/bin/sleep 120"])
  const [unknown] = await detached(t, setup.workspace, ["/bin/sleep 120"])
  const line = await stopSessionLeftovers(setup.workspace, `4000:1761200000000 ${session}`)
  assert.deepEqual([...mine, theirs, coder, unknown].map(running), [false, false, true, true, true])
  assert.match(line, /^Stopped 2 processes your agents left running: .+\.$/)
  assert.deepEqual(line.slice(line.indexOf(": ") + 2, -1).split(", ").sort(), [`dev-server.js (pid ${mine[0]})`, `sleep (pid ${mine[1]})`].sort())
  // One Bash call's two programs, its shell gone: one tree, so one note, while the line names both.
  assert.deepEqual(await stops(setup.store), [`Stopped main's process ${Math.min(...mine)} (…) when NurelCode exited`])
  assert.match((await notes(setup.store)).find((detail) => detail.startsWith("Stopped")), /, 2 processes\) when NurelCode exited$/)
  assert.equal(await stopSessionLeftovers(setup.workspace, session), undefined, "nothing of this session is left")
})

test("at a root's start, what the agents of a launch that has ended left stops anywhere, and so does what hides its environment in the checkout of an ended task or of one no live process works on; a running launch's stays", HIDDEN, async (t) => {
  const setup = await project(t)
  const ended = await setup.begin("backend")
  const [inEnded] = await detached(t, ended.task.worktree, ["/bin/sleep 120"])
  // ps counts whole seconds: only what surely started before its task ended is the coder's.
  await setTimeout(2500)
  await setup.store.transition(ended.task.id, { revision: (await setup.store.task(ended.task.id)).revision, state: "cancelled", phase: "ended" })
  // NurelCode ended while this task's coder ran a turn: its runner names a process that is gone.
  const stalled = await setup.begin("frontend")
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(gone, "close")
  await setup.store.records("runners").write(`${stalled.task.id}.json`, { ...await setup.store.records("runners").read(`${stalled.task.id}.json`), pid: gone.pid, status: "active" })
  const server = await serverScript(setup)
  const [earlier] = await detached(t, setup.workspace, [server], marked(setup, `${gone.pid}:${Date.now() - 60000}`))
  const [current] = await detached(t, setup.workspace, [server], marked(setup, `${process.pid}:${await processStarted(process.pid)}`))
  const [inStalled] = await detached(t, stalled.task.worktree, ["/bin/sleep 120"])
  await watchLeftovers(setup.store)()
  assert.deepEqual([earlier, current, inEnded, inStalled].map(running), [false, true, false, false])
  assert.deepEqual(await stops(setup.store), [
    `Stopped backend's process ${inEnded} (…) when its task was cancelled`,
    `Stopped frontend's process ${inStalled} (…) left running by a NurelCode session that has ended`,
    `Stopped main's process ${earlier} (…) left running by a NurelCode session that has ended`,
  ].sort())
})

test("a leftover that outlives TERM is not killed once its task is worked on again: what it was stopped for is asked again before KILL", HIDDEN, async (t) => {
  const setup = await project(t)
  const stalled = await setup.begin("frontend")
  // NurelCode ended while this task's coder ran a turn: its runner names a process that is gone.
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(gone, "close")
  const runner = await setup.store.records("runners").read(`${stalled.task.id}.json`)
  await setup.store.records("runners").write(`${stalled.task.id}.json`, { ...runner, pid: gone.pid, status: "active" })
  // A program that outlives TERM, and says when it got it.
  const termed = path.join(setup.outside, "termed")
  const [stubborn] = await detached(t, stalled.task.worktree, [`/bin/sh -c 'trap "echo > ${termed}" TERM; while :; do /bin/sleep 1; done'`])
  const stopping = stopLeftovers(setup.store, { sweep: true })
  await until(() => exists(termed))
  // The task is resumed before KILL is due: a live process takes up its runner.
  await setup.store.records("runners").write(`${stalled.task.id}.json`, { ...runner, pid: process.pid, status: "active" })
  await stopping
  assert.equal(running(stubborn), true)
  assert.ok((await notes(setup.store)).some((detail) => detail.startsWith(`Could not stop frontend's process ${stubborn} (`) && detail.endsWith("left running by a NurelCode session that has ended: it outlived TERM and was then no longer what it was stopped for, so it was not killed")),
    (await notes(setup.store)).join("\n"))
})

test("a coder's server left by a launch that has ended gets TERM, and is not killed once its task resumes during the grace: its runner is read again before KILL", SERVERS, async (t) => {
  const setup = await project(t)
  const [baseCommit, baseTree] = (await setup.git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  const created = await setup.store.createTask({ coordinator: { sessionID: "ses_main", directory: setup.workspace }, snapshot: setup.frozen("backend"), title: "Task for backend", prompt: "Work", baseCommit, baseTree })
  await mkdir(created.worktree, { recursive: true })
  const bound = await setup.store.bindSession(created.id, { revision: created.revision, sessionID: "ses_coder" })
  const task = await setup.store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
  // The launch that ran its coder has ended, its runner let go after a turn by a process that is gone.
  const runner = createTaskRunner(setup.store)
  await runner.release((await runner.acquire(task.id)).ticket)
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(gone, "close")
  await setup.store.records("runners").write(`${task.id}.json`, { ...await setup.store.records("runners").read(`${task.id}.json`), pid: gone.pid })
  // The coder's server, marked with that launch: it outlives TERM and says when it got it.
  const termed = path.join(setup.outside, "termed")
  const ready = path.join(setup.outside, "handler-ready")
  const server = path.join(setup.outside, "stubborn-server.js")
  await writeFile(server, `process.on("SIGTERM", () => require("fs").writeFileSync(${JSON.stringify(termed)}, "term")); require("fs").writeFileSync(${JSON.stringify(ready)}, "ready"); setInterval(() => {}, 1000)\n`)
  const [left] = await detached(t, task.worktree, [`"${process.execPath}" "${server}"`],
    { ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: setup.workspace, kind: "agent", session: "ses_coder", call: "call_1", owner: `${gone.pid}:${Date.now() - 60000}` }) })
  // The shell can exit before Node installs its TERM handler.
  await until(() => exists(ready))
  const stopping = stopLeftovers(setup.store, { sweep: true })
  await until(() => exists(termed))
  // The task resumes before KILL is due: this process takes up its runner.
  assert.equal((await runner.acquire(task.id)).acquired, true)
  await stopping
  assert.equal(running(left), true)
  assert.ok((await notes(setup.store)).some((detail) => detail.startsWith(`Could not stop backend's process ${left} (`) && detail.endsWith("left running by a NurelCode session that has ended: it outlived TERM and was then no longer what it was stopped for, so it was not killed")),
    (await notes(setup.store)).join("\n"))
})

test("a program the agent of a task still worked on left running in the background that keeps the processor busy is named to main once; it keeps running", HIDDEN, async (t) => {
  const setup = await project(t)
  const begun = await setup.begin()
  const [busy] = await detached(t, begun.task.worktree, ["/usr/bin/yes"])
  // A loaded machine gives the program a sliver of a core, not the third of one an idle one gives
  // it: the share it is held to is half of what it got here, now, never more than 0.3. Sampled a
  // second apart until main is told (a dip starts its stretch again), so that each sample spans
  // processor time ps can count.
  const before = { at: Date.now(), cpu: (await describeProcesses([busy])).get(busy).cpu }
  await setTimeout(3000)
  const got = ((await describeProcesses([busy])).get(busy).cpu - before.cpu) / ((Date.now() - before.at) / 1000)
  const check = watchLeftovers(setup.store, { runaway: { share: Math.min(0.3, got / 2), minutes: 0.02, sampleMs: 0 } })
  const deadline = Date.now() + 120000
  const notes = { told: undefined }
  while (!notes.told && Date.now() < deadline) {
    await setTimeout(1000)
    await check()
    notes.told = await takeWatchNotes(setup.store, "ses_main")
  }
  assert.equal(running(busy), true)
  assert.match(notes.told, new RegExp(`^\\[Team watch\\] backend task ${begun.task.id} \\(Task for backend\\): a process it left running keeps the processor busy\\. yes \\(pid ${busy}: /usr/bin/yes\\), which it left running in the background, has kept \\d+\\.\\d cores busy for a minute;`))
  await setTimeout(500)
  await check()
  assert.equal(await takeWatchNotes(setup.store, "ses_main"), undefined, "once")
})

test("a fresh worktree is seeded from the main checkout's cache when its manifests match, and setup is skipped", async (t) => {
  const setup = await project(t)
  await setup.install()
  await writeFile(path.join(setup.workspace, "node_modules/dep/main-install.js"), "from the main checkout\n")
  // Before any setup has been seen to pass, a clone could not replace it: nothing is seeded.
  const first = await setup.begin("backend")
  assert.equal(first.record.origin, "fresh")
  assert.equal(await setup.setupRuns(), 1)
  const second = await setup.begin("frontend")
  assert.deepEqual([second.record.origin, second.record.kept], ["seeded", ["node_modules"]])
  assert.equal(second.setup.skipped, true)
  assert.equal(await setup.setupRuns(), 1)
  assert.equal(await readFile(path.join(second.task.worktree, "node_modules/dep/main-install.js"), "utf8"), "from the main checkout\n")
  assert.deepEqual(await extras(second.task.worktree), ["!! node_modules/"])
  // An install older than the manifests (the developer pulled and has not installed since): no seed.
  const hour = new Date(Date.now() - 3600000)
  await utimes(path.join(setup.workspace, "node_modules/.package-lock.json"), hour, hour)
  const stale = await setup.begin("tests")
  assert.equal(stale.record.origin, "fresh")
  assert.equal(await setup.setupRuns(), 2)
  // An uncommitted manifest edit in the main checkout means its cache may not match: no seed.
  await writeFile(path.join(setup.workspace, "package.json"), "{\"name\":\"fixture\",\"dependencies\":{\"dep\":\"3.0.0\"}}\n")
  await setup.install()
  await writeFile(path.join(setup.workspace, "package.json"), "{\"name\":\"fixture\",\"dependencies\":{\"dep\":\"3.0.0\"}}\n")
  const third = await setup.begin("docs")
  assert.equal(third.record.origin, "fresh")
  assert.equal(await setup.setupRuns(), 3)
})

test("a seed that would escape the checkout is removed and the task starts fresh", async (t) => {
  const setup = await project(t)
  await setup.install()
  const first = await setup.begin("backend")
  assert.equal(first.record.origin, "fresh")
  await symlink(path.join(setup.outside, "setup-runs"), path.join(setup.workspace, "node_modules/escape"))
  const second = await setup.begin("frontend")
  assert.equal(second.record.origin, "fresh")
  assert.equal(await readlink(path.join(second.task.worktree, "node_modules/escape")).catch((error) => error.code), "ENOENT")
  assert.equal(await setup.setupRuns(), 2)
})

test("a main checkout cache that cannot be cloned leaves the task fresh", { skip: process.getuid?.() === 0 }, async (t) => {
  const setup = await project(t)
  await setup.install()
  await writeFile(path.join(setup.workspace, "node_modules/dep/locked.js"), "unreadable\n")
  await setup.begin("backend")
  await chmod(path.join(setup.workspace, "node_modules/dep/locked.js"), 0)
  const second = await setup.begin("frontend")
  assert.equal(second.record.origin, "fresh")
  assert.equal(second.setup.passed, true)
  assert.equal(await exists(path.join(second.task.worktree, "node_modules/dep/locked.js")), false)
})

test("a reuse or seed a crash interrupted is finished or undone on the next preparation", async (t) => {
  const setup = await project(t)
  const first = await setup.begin()
  await setup.end(first.task)
  const [baseCommit, baseTree] = (await setup.git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  const coordinator = { sessionID: "ses_main", directory: setup.workspace }
  const claimed = await setup.store.createTask({ coordinator, snapshot: setup.frozen("backend"), title: "Claimed", prompt: "Work", baseCommit, baseTree })
  // Journalled and claimed, then the process died before moving the parked checkout.
  const slot = await setup.store.records("warm").read("backend.json")
  await setup.store.withStoreLock(async () => {
    await setup.store.records("worktree-cache").write(`${claimed.id}.json`, { version: 1, taskID: claimed.id, directory: claimed.worktree, origin: "warm", status: "claimed",
      fromTask: slot.taskID, fingerprint: slot.fingerprint, kept: ["node_modules"], dropped: [], startedAt: Date.now() })
    await setup.store.records("warm").write("backend.json", { ...slot, status: "claimed", claimedBy: claimed.id })
  })
  await prepareTaskWorktree(setup.store, claimed)
  assert.equal((await setup.store.records("worktree-cache").read(`${claimed.id}.json`)).status, "ready")
  assert.equal(await exists(path.join(claimed.worktree, "node_modules/dep/package.json")), true)
  assert.equal(await exists(setup.warm()), false)
  // A clone cut short is removed and the checkout counts as fresh.
  const seeded = await setup.store.createTask({ coordinator, snapshot: setup.frozen("frontend"), title: "Seeding", prompt: "Work", baseCommit, baseTree })
  await createTaskWorktree(setup.workspace, seeded)
  await mkdir(path.join(seeded.worktree, "node_modules/half"), { recursive: true })
  await setup.store.withStoreLock(() => setup.store.records("worktree-cache").write(`${seeded.id}.json`, { version: 1, taskID: seeded.id, directory: seeded.worktree,
    origin: "seeded", status: "seeding", kept: ["node_modules"], fingerprint: null, startedAt: Date.now() }))
  await prepareTaskWorktree(setup.store, seeded)
  assert.equal(await exists(path.join(seeded.worktree, "node_modules")), false)
  const undone = await setup.store.records("worktree-cache").read(`${seeded.id}.json`)
  assert.deepEqual([undone.origin, undone.status, undone.kept], ["fresh", "ready", []])
})

test("the setup fingerprint follows the command, manifests, lockfiles and files the command names, not other source", async (t) => {
  const setup = await project(t)
  const at = async () => (await setup.git(["rev-parse", "HEAD"]))
  const base = await setupFingerprint(setup.workspace, await at(), setup.command)
  assert.equal(await setupFingerprint(setup.workspace, await at(), null), null)
  assert.notEqual(await setupFingerprint(setup.workspace, await at(), `${setup.command} --again`), base)
  await setup.commit("src/app.js", "export const app = 3\n")
  assert.equal(await setupFingerprint(setup.workspace, await at(), setup.command), base, "a source change keeps it")
  await mkdir(path.join(setup.workspace, "packages/web"), { recursive: true })
  await setup.commit("packages/web/package-lock.json", "{}\n")
  const locked = await setupFingerprint(setup.workspace, await at(), setup.command)
  assert.notEqual(locked, base, "a nested lockfile changes it")
  await setup.commit("scripts.sh", "echo one\n")
  assert.equal(await setupFingerprint(setup.workspace, await at(), "sh ./scripts.sh"), await setupFingerprint(setup.workspace, await at(), "sh ./scripts.sh"))
  const named = await setupFingerprint(setup.workspace, await at(), "sh ./scripts.sh")
  await setup.commit("scripts.sh", "echo two\n")
  assert.notEqual(await setupFingerprint(setup.workspace, await at(), "sh ./scripts.sh"), named, "a script the command names changes it")
})

test("worktree cache paths come from the dependency-folder artifacts or team.worktreeCache, and freeze per task", () => {
  // Only node_modules by default: a virtualenv records its absolute path, a target folder keeps stale classes.
  assert.deepEqual(worktreeCache({ worktreeArtifacts: ["node_modules", "dist", "packages/*/node_modules", ".venv/", "target", "coverage"] }), ["node_modules", "packages/*/node_modules"])
  assert.deepEqual(worktreeCache({ worktreeArtifacts: [".venv", "target"], worktreeCache: [".venv", "target"] }), [".venv", "target"])
  assert.deepEqual(worktreeCache({ worktreeArtifacts: ["node_modules"], worktreeCache: [] }), [])
  assert.deepEqual(worktreeCache({}), [])
  const registry = teamRegistry()
  registry.specialists["glm-coder"].enabled = true
  assert.equal(Object.hasOwn(freezeTask(registry, "glm-coder").team, "cache"), false, "no artifacts, no cache: the snapshot is as before")
  registry.team = { worktreeArtifacts: ["node_modules", "dist"] }
  assert.deepEqual(freezeTask(registry, "glm-coder").team.cache, ["node_modules"])
  assert.match(teamReport(registry), /Worktree cache: node_modules \(the artifacts that name node_modules; kept in a coder's worktree/)
  const kept = updateTeam(registry, { cache: ["node_modules", "target"] })
  assert.deepEqual(kept.team.worktreeCache, ["node_modules", "target"])
  assert.deepEqual(updateTeam(kept, { cache: ["none"] }).team.worktreeCache, [])
  assert.match(teamReport(updateTeam(kept, { cache: ["none"] })), /Worktree cache: none \(kept in a coder's worktree/)
  assert.equal(Object.hasOwn(updateTeam(kept, { cache: ["default"] }).team, "worktreeCache"), false)
  assert.throws(() => updateTeam(kept, { cache: ["none", "node_modules"] }), /--cache none or --cache default alone/)
  assert.throws(() => validateTeam({ ...registry, team: { worktreeCache: ["../outside"] } }), /Invalid team\.worktreeCache/)
  assert.throws(() => validateTeam({ ...registry, team: { worktreeCache: [".git/objects"] } }), /Invalid team\.worktreeCache/)
})
