import { recordDigest } from "./record-digest.js"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rm, stat } from "node:fs/promises"
import { availableParallelism } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { withLock } from "./lock.js"
import { matchesArtifact, verifyArtifactPaths } from "./team-artifacts.js"
import { checkoutMatchesTree, treeEntries } from "./team-content-proof.js"
import { logTeam } from "./team-log.js"
import { stopLeftovers } from "./team-services.js"
import { createTaskWorktree, runGit, worktrees } from "./team-worktree.js"
import { ENDED } from "./task-states.js"

// Warm task worktrees. A coder's merged (or otherwise cleaned) task leaves its checkout parked at
// .nurel/warm/<coder> instead of removed; the coder's next task moves it to its own path, switches
// it to the new branch and base, and keeps only the cache paths (team.worktreeCache: dependency
// folders) beyond the files git tracks. A fresh checkout may start from a clone of the main
// checkout's cache paths instead. Setup is skipped where the cache holds this same setup's output.
// Every reused or seeded checkout is proven to hold exactly the task's base tree plus cache paths.

const execute = promisify(execFile)
const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const fields = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
const hash = (value) => typeof value === "string" ? createHash("sha256").update(value).digest("hex") : recordDigest(value)
const check = (directory, args) => runGit(directory, ["-c", "core.fileMode=true", "-c", "core.excludesFile=/dev/null", ...args])
const info = (file) => lstat(file).catch((error) => { if (error.code === "ENOENT") return; throw error })
const within = (file, entries) => entries.some((entry) => file === entry || file.startsWith(`${entry}/`))
// A status entry for a folder, as a pattern such as node_modules/** sees it.
const matches = (entry, patterns) => matchesArtifact(entry, patterns) || matchesArtifact(`${entry}/`, patterns)
// A check that could not finish (a deadline, a busy or failing git, the file system) says nothing
// about the parked checkout; only a difference it found retains it.
const definite = (error) => error.code === undefined && !/deadline exceeded/.test(error.message)
// The files a setup's result follows from, by name: dependency manifests, lockfiles and toolchain pins.
const MANIFEST = /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|bun\.lockb?|\.npmrc|\.yarnrc(?:\.yml)?|\.nvmrc|\.node-version|\.tool-versions|\.python-version|requirements[\w.-]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|setup\.(?:py|cfg)|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|go\.(?:mod|sum)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties|pom\.xml|mix\.(?:exs|lock)|deno\.(?:json|lock))$/
// Files a package manager rewrites inside its folder on every install (npm's hidden lockfile,
// pnpm's and yarn's state): their content stamps what the folder holds, and their age whether
// the main checkout installed after its manifests last changed.
const MARKERS = [".package-lock.json", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"]
// Platform copy that shares blocks with its source where the filesystem can (APFS clones, Linux reflinks).
const CLONE = { darwin: ["-c", "-R"], linux: ["--reflink=auto", "-R"] }

// What a setup's result depends on: its command, the commit's manifest and lockfiles (and any file
// the command names), the platform and the Node.js module ABI. null for no setup.
export async function setupFingerprint(workspace, commit, command) {
  if (typeof command !== "string") return null
  return hash({ version: 1, command, platform: process.platform, arch: process.arch, node: process.versions.modules,
    manifests: await manifests(workspace, commit, command) })
}

// The broker's way to a task's checkout: its coder's warm worktree when one verifies, else a fresh
// worktree, seeded from the main checkout's cache paths when they match. A reuse or seed that a
// crash interrupted is finished, or undone, first.
export async function prepareTaskWorktree(store, task) {
  const started = Date.now()
  const journal = await store.records("worktree-cache").read(`${task.id}.json`)
  if (journal?.status === "claimed") await switchWarm(store, task, journal, { recovering: true })
    .catch((error) => giveBack(store, task, journal, { error, branchMade: true }))
  if (journal?.status === "seeding") await dropSeed(store, task, journal)
  const created = { fresh: false }
  const result = await createTaskWorktree(store.workspace, task, { checkout: async (branch) => {
    if (await reuseWarm(store, task, branch, started)) return true
    created.fresh = true
    return false
  } })
  if (created.fresh) await seedCheckout(store, task, started)
  return result
}

// The setup a warm or seeded checkout no longer needs: its cache came from this same setup (command,
// manifests, platform), and the kept paths hold everything that setup was last seen to write. A
// setup seen to write nothing, or a checkout that keeps nothing, always runs. The skip is journalled
// on the checkout's record, so a retried preparation skips it again.
export async function cachedSetup(store, task) {
  const records = store.records("worktree-cache")
  const journal = await records.read(`${task.id}.json`)
  if (journal?.status !== "ready" || !["warm", "seeded"].includes(journal.origin) || typeof journal.fingerprint !== "string" || !journal.kept?.length) return
  if (journal.setup?.skipped) return { skipped: true, origin: journal.origin, fingerprint: journal.fingerprint }
  if (!journal.outputs?.length || !journal.outputs.every((entry) => within(entry, journal.kept))
    || await setupFingerprint(store.workspace, task.baseCommit, task.snapshot.team.setup) !== journal.fingerprint) return
  await store.withStoreLock(async () => {
    const current = await records.read(`${task.id}.json`)
    if (current?.status !== "ready" || current.fingerprint !== journal.fingerprint) throw new Error("Task worktree cache record changed before its setup skip")
    await records.write(`${task.id}.json`, { ...current, setup: { skipped: true, fingerprint: journal.fingerprint, at: Date.now() } })
  })
  await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Setup skipped: ${task.agent}'s ${journal.origin === "warm" ? "warm worktree" : "worktree, seeded from the main checkout,"} already holds ${journal.kept.join(", ")} from the same setup command and manifests` }).catch(() => undefined)
  return { skipped: true, origin: journal.origin, fingerprint: journal.fingerprint }
}

// What a passing setup left in the checkout beyond tracked files, kept per setup command (a seed
// must cover all of it), and on the checkout's record with the install markers it wrote, so its
// next park can tell whether anything reinstalled there since.
export async function noteSetupOutputs(store, task) {
  const outputs = collapse(fields(await check(task.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"])))
  const command = task.snapshot.team.setup
  const stamp = await cacheStamp(task.worktree, outputs)
  const contents = await cacheContents(task.worktree, outputs)
  await store.withStoreLock(async () => {
    await store.records("setup-outputs").write(`${hash(command)}.json`, { version: 1, commandHash: hash(command), taskID: task.id, outputs, at: Date.now() })
    const journal = await store.records("worktree-cache").read(`${task.id}.json`)
    if (journal) await store.records("worktree-cache").write(`${task.id}.json`, { ...journal, outputs, stamp, contents })
  })
}

// A coder's workflow_task_test ran the setup again in the task's checkout, and it passed: the cache
// now holds that setup's output, so its install markers are the ones a later park compares.
export async function noteSetupRun(store, task) {
  const records = store.records("worktree-cache")
  const outputs = (await records.read(`${task.id}.json`))?.outputs
  if (!outputs?.length) return
  const stamp = await cacheStamp(task.worktree, outputs)
  const contents = await cacheContents(task.worktree, outputs)
  await store.withStoreLock(async () => {
    const journal = await records.read(`${task.id}.json`)
    if (journal) await records.write(`${task.id}.json`, { ...journal, stamp, contents })
  })
}

// Cleanup proved this writer checkout holds exactly its candidate and allowed artifacts; instead of
// being removed it becomes its coder's warm worktree: the artifacts outside the cache paths go, the
// cache paths stay, and HEAD leaves the task branch. A coder has one; while it has one, or the move
// fails, this answers false and cleanup removes the checkout as before.
export async function parkWorktree(store, task, resource, artifacts) {
  const directory = warmDirectory(store, task.agent)
  return withLock(lockFile(store, task.agent), async () => {
    if (await freeSlot(store, task.agent) || await info(directory)) return false
    await mkdir(path.dirname(directory), { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    if (await realpath(path.dirname(directory)) !== path.dirname(directory)) throw new Error("Warm worktree folder escaped its workspace")
    const cache = task.snapshot.team.cache ?? []
    const kept = artifacts.filter((entry) => matches(entry, cache))
    const journal = await store.records("worktree-cache").read(`${task.id}.json`)
    // A cache whose files changed since its setup wrote them (a coder's patch to a dependency) would
    // carry that change into the next task, which skips setup: the checkout is not kept.
    const contents = await cacheContents(resource.directory, kept)
    const changed = kept.filter((entry) => journal?.contents?.[entry] !== contents[entry])
    if (changed.length) {
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${task.agent}'s worktree is not kept for its next task: ${changed.join(", ")} changed since its setup wrote ${changed.length === 1 ? "it" : "them"}, or was never recorded` }).catch(() => undefined)
      return false
    }
    const slot = { version: 1, agent: task.agent, directory, taskID: task.id, status: "parking", commit: resource.commit, tree: resource.tree,
      branch: resource.branch, cache, kept, fingerprint: await warmFingerprint(store, task, resource, journal).catch(() => null),
      outputs: journal?.outputs ?? null, stamp: journal?.stamp ?? null, contents, parkedAt: Date.now() }
    await store.withStoreLock(() => store.records("warm").write(`${task.agent}.json`, slot))
    for (const entry of artifacts.filter((item) => !kept.includes(item))) await rm(path.join(resource.directory, entry), { recursive: true, force: true })
    const moved = await check(store.workspace, ["worktree", "move", resource.directory, directory]).then(() => true, (error) => ({ error }))
    if (moved.error) {
      // A move that left something at the warm path is kept on record for prune to report.
      const left = await info(directory)
      await store.withStoreLock(() => left ? store.records("warm").write(`${task.agent}.json`, { ...slot, status: "retained", detail: moved.error.message.slice(0, 2000) })
        : store.records("warm").remove(`${task.agent}.json`))
      return false
    }
    // Left on the task branch, the parked checkout still reuses: its next task switches branch anyway.
    const status = await check(directory, ["switch", "--detach"]).then(() => "parked", () => "parking")
    await store.withStoreLock(() => store.records("warm").write(`${task.agent}.json`, { ...slot, status }))
    return true
  }, { timeoutMs: 15000 })
}

// nurelcode team prune: every warm worktree not being taken by a task is removed after the same
// check as a reuse; one that fails it is retained and reported. agents: only theirs.
export async function pruneWarmWorktrees(store, { dryRun = false, agents } = {}) {
  const results = []
  for (const name of (await store.records("warm").list({ namesOnly: true })).filter((name) => !agents || agents.includes(name.slice(0, -5)))) {
    const agent = name.slice(0, -5)
    // A dry run takes no lock: it changes nothing a reuse could see half done (cleanupTask).
    const guarded = (action) => dryRun ? action() : withLock(lockFile(store, agent), action, { timeoutMs: 15000 })
    results.push(await guarded(async () => {
      const slot = dryRun ? await store.records("warm").read(name) : await freeSlot(store, agent)
      if (!slot || !await info(warmDirectory(store, agent))) return { agent, directory: warmDirectory(store, agent), status: "absent" }
      if (slot.status === "claimed") return { agent, directory: slot.directory, status: "in use" }
      // What an agent left running in it stops before it is checked and removed (src/team-services.js).
      if (!dryRun) await stopLeftovers(store, { retiring: [{ directory: slot.directory }] })
      const entries = await inspectWarm(store, slot).catch((error) => ({ error }))
      if (entries.error) return { agent, directory: slot.directory, status: "retained", detail: entries.error.message }
      if (dryRun) return { agent, directory: slot.directory, status: "planned" }
      for (const entry of entries) await rm(path.join(slot.directory, entry), { recursive: true, force: true })
      await check(store.workspace, ["worktree", "remove", slot.directory])
      await store.withStoreLock(() => store.records("warm").remove(name))
      return { agent, directory: slot.directory, status: "removed" }
    }).catch((error) => ({ agent, directory: warmDirectory(store, agent), status: "retained", detail: error.message })))
  }
  return results
}

// The coder's parked worktree, checked and moved to the task's path, then switched to its branch.
// Anything that fails before the switch leaves the checkout parked (or retained, when its check
// found a difference) and the task starts fresh; a failed switch or proof gives it back retained.
async function reuseWarm(store, task, branch, started) {
  const directory = warmDirectory(store, task.agent)
  const claimed = await withLock(lockFile(store, task.agent), async () => {
    const slot = await freeSlot(store, task.agent)
    if (!slot || !["parked", "parking"].includes(slot.status)) return
    const entries = await inspectWarm(store, slot).catch(async (error) => {
      if (definite(error)) await store.withStoreLock(() => store.records("warm").write(`${task.agent}.json`, { ...slot, status: "retained", detail: error.message.slice(0, 2000), retainedAt: Date.now() }))
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: definite(error)
        ? `${task.agent}'s warm worktree failed its check, so the task starts in a fresh worktree; it stays at ${directory} until nurelcode team prune: ${error.message}`
        : `${task.agent}'s warm worktree could not be checked now, so the task starts in a fresh worktree and the warm one waits for the next: ${error.message}` }).catch(() => undefined)
    })
    if (!entries) return
    // A path the new base tracks is never kept, nor one the new task does not allow.
    const tracked = await Promise.all(entries.map(async (entry) => (await check(store.workspace, ["--literal-pathspecs", "ls-tree", "--name-only", task.baseCommit, "--", entry])).length > 0))
    const kept = entries.filter((entry, index) => !tracked[index] && matches(entry, task.snapshot.team.cache ?? []) && matches(entry, task.snapshot.team.artifacts ?? []))
    const journal = { version: 1, taskID: task.id, directory: task.worktree, origin: "warm", status: "claimed", fromTask: slot.taskID, fingerprint: slot.fingerprint,
      outputs: slot.outputs, stamp: slot.stamp, contents: slot.contents, kept, dropped: entries.filter((entry) => !kept.includes(entry)), slot, startedAt: started }
    await store.withStoreLock(async () => {
      await store.records("worktree-cache").write(`${task.id}.json`, journal)
      await store.records("warm").write(`${task.agent}.json`, { ...slot, status: "claimed", claimedBy: task.id })
    })
    const moved = await moveWarm(store, task, journal).then(() => true, (error) => ({ error }))
    if (moved === true) return journal
    if (await info(task.worktree)) throw moved.error
    // Nothing reached the task's path: the claim is withdrawn and the next task tries again.
    await store.withStoreLock(async () => {
      await store.records("worktree-cache").remove(`${task.id}.json`)
      await store.records("warm").write(`${task.agent}.json`, slot)
    })
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${task.agent}'s warm worktree could not be moved, so the task starts in a fresh worktree: ${moved.error.message}` }).catch(() => undefined)
  }, { timeoutMs: 15000 })
  if (!claimed) return false
  const switched = await switchWarm(store, task, claimed, { branch }).then(() => true, (error) => ({ error }))
  if (switched === true) return true
  await giveBack(store, task, claimed, { error: switched.error, branchMade: !branch })
  return false
}

// The coder's slot record, as a reuse or park may act on it. One whose worktree is gone (a crash
// before a park's move or after a reuse's) holds nothing and is dropped; a claim whose task never
// moved the checkout (it failed or ended) gives the checkout back as parked, to be checked again.
async function freeSlot(store, agent) {
  const slot = await store.records("warm").read(`${agent}.json`)
  if (!slot) return
  if (!await info(warmDirectory(store, agent))) {
    await store.withStoreLock(() => store.records("warm").remove(`${agent}.json`))
    return
  }
  if (slot.status !== "claimed") return slot
  const journal = await store.records("worktree-cache").read(`${slot.claimedBy}.json`).catch(() => undefined)
  const task = await store.task(slot.claimedBy).catch(() => undefined)
  if (journal?.status === "claimed" && task && !ENDED.has(task.state)) return slot
  const parked = { ...slot, status: "parked", claimedBy: null }
  await store.withStoreLock(() => store.records("warm").write(`${agent}.json`, parked))
  return parked
}

async function moveWarm(store, task, journal) {
  const directory = warmDirectory(store, task.agent)
  for (const entry of journal.dropped) await rm(path.join(directory, entry), { recursive: true, force: true })
  await check(store.workspace, ["worktree", "move", directory, task.worktree])
  await store.withStoreLock(() => store.records("warm").remove(`${task.agent}.json`))
}

// Switches the moved checkout to the task's branch at its base, then proves it holds exactly that
// tree and the kept cache paths. Repeatable after a crash at any point; recovering, the cache paths
// are walked again, since their check before the move may be long past.
async function switchWarm(store, task, journal, { branch, recovering = false }) {
  if (!await info(task.worktree)) {
    if (!await info(warmDirectory(store, task.agent))) {
      // Nothing was moved and nothing is left to move: the task starts fresh.
      await store.withStoreLock(() => store.records("worktree-cache").remove(`${task.id}.json`))
      return
    }
    await withLock(lockFile(store, task.agent), () => moveWarm(store, task, journal), { timeoutMs: 15000 })
  }
  const head = await check(task.worktree, ["symbolic-ref", "-q", "HEAD"]).then(text, (error) => { if (error.code === 1) return null; throw error })
  if (head !== `refs/heads/${task.branch}`) {
    const exists = branch ?? await check(store.workspace, ["show-ref", "--verify", "--quiet", `refs/heads/${task.branch}`]).then(() => true, (error) => { if (error.code === 1) return false; throw error })
    if (exists && text(await check(store.workspace, ["rev-parse", `refs/heads/${task.branch}`])) !== task.baseCommit) throw new Error("Existing task branch does not match its creation base")
    await check(task.worktree, ["-c", "advice.detachedHead=false", "switch", "--no-guess", ...(exists ? [task.branch] : ["-c", task.branch, task.baseCommit])])
  }
  await proveBase(task, journal.kept, recovering)
  await store.withStoreLock(() => store.records("worktree-cache").write(`${task.id}.json`, { ...journal, status: "ready", finishedAt: Date.now() }))
}

// A reused checkout that failed its switch or proof goes back to the warm folder, retained for
// prune to report, and the task starts in a fresh worktree. A task branch the switch made, still at
// the task base, goes too, so the fresh checkout can make it again. When the checkout cannot leave
// the task branch or its path, the original failure stands and the task stops with it.
async function giveBack(store, task, journal, { error, branchMade }) {
  const directory = warmDirectory(store, task.agent)
  await withLock(lockFile(store, task.agent), async () => {
    if (await info(task.worktree)) {
      const head = await check(task.worktree, ["symbolic-ref", "-q", "HEAD"]).then(text, () => null)
      const detached = head !== `refs/heads/${task.branch}` || await check(task.worktree, ["switch", "--detach"]).then(() => true, () => false)
      if (!detached || await info(directory)) throw error
      await check(store.workspace, ["worktree", "move", task.worktree, directory]).catch(() => { throw error })
    }
    if (branchMade) await check(store.workspace, ["update-ref", "-d", `refs/heads/${task.branch}`, task.baseCommit]).catch(() => undefined)
    await store.withStoreLock(async () => {
      await store.records("worktree-cache").remove(`${task.id}.json`)
      if (await info(directory)) await store.records("warm").write(`${task.agent}.json`, { ...journal.slot, status: "retained", detail: error.message.slice(0, 2000), retainedAt: Date.now() })
    })
  }, { timeoutMs: 15000 })
  await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${task.agent}'s warm worktree failed after its move (${error.message}), so the task starts in a fresh worktree; the warm one stays at ${directory} until you remove it` }).catch(() => undefined)
}

// The task's checkout holds its base tree exactly, in the index and on disk, and nothing else but
// the kept cache paths: no earlier task's tracked edits, untracked files or ignored output.
async function proveBase(task, kept, walk) {
  if (text(await check(task.worktree, ["write-tree"])) !== task.baseTree) throw new Error("Reused task worktree's index differs from the task base")
  const tracked = fields(await check(task.worktree, ["ls-files", "-v", "-z"]))
  if (tracked.some((entry) => /^[a-zS] /.test(entry))) throw new Error("Reused task worktree has hidden index flags")
  const status = fields(await check(task.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]))
  const extra = status.filter((entry) => !["??", "!!"].includes(entry.slice(0, 2)) || !within(entry.slice(3).replace(/\/$/, ""), kept))
  if (extra.length) throw new Error(`Reused task worktree holds files beyond its base and cache paths: ${extra.slice(0, 5).map((entry) => entry.slice(3)).join(", ")}`)
  if (!await checkoutMatchesTree(task.worktree, task.baseTree)) throw new Error("Reused task worktree's files differ from the task base")
  if (walk) await verifyArtifactPaths(task.worktree, kept, task.snapshot.team.artifacts ?? [], { tracked: tracked.map((entry) => entry.slice(2)) })
}

// A parked worktree as it was parked: registered at its commit with its tree in the index, no
// tracked file changed as Git sees it, and beyond it only its cache paths, which resolve inside it.
// Answers those paths. The byte-for-byte proof comes after the switch, against the task's base.
async function inspectWarm(store, slot) {
  const directory = warmDirectory(store, slot.agent)
  if (slot.version !== 1 || slot.directory !== directory || !/^[a-f0-9]{40,64}$/.test(slot.commit ?? "") || !/^[a-f0-9]{40,64}$/.test(slot.tree ?? "") || !Array.isArray(slot.cache))
    throw new Error("Damaged warm worktree record")
  if (await realpath(directory) !== directory) throw new Error("Warm worktree escaped its folder")
  const entry = (await worktrees(store.workspace)).find((item) => item.directory === directory)
  // Parking detaches HEAD; one a crash left on the task branch is still the parked commit.
  if (!entry || entry.commit !== slot.commit || entry.locked || entry.branch !== undefined && entry.branch !== slot.branch)
    throw new Error("Warm worktree registration or HEAD changed")
  const common = async (folder) => realpath(path.resolve(folder, text(await check(folder, ["rev-parse", "--git-common-dir"]))))
  if (await common(directory) !== await common(store.workspace) || text(await check(directory, ["rev-parse", "--show-toplevel"])) !== directory)
    throw new Error("Warm worktree Git repository identity changed")
  const tracked = fields(await check(directory, ["ls-files", "-v", "-z"]))
  if (tracked.some((file) => /^[a-zS] /.test(file) || matchesArtifact(file.slice(2), slot.cache))) throw new Error("Warm worktree has hidden index flags, or its cache paths overlap tracked files")
  if (text(await check(directory, ["write-tree"])) !== slot.tree) throw new Error("Warm worktree index changed since it was parked")
  const status = fields(await check(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]))
  const extra = status.filter((file) => !["??", "!!"].includes(file.slice(0, 2)) || !matchesArtifact(file.slice(3), slot.cache))
  if (extra.length) throw new Error(`Warm worktree has changed files or files outside its cache paths: ${extra.slice(0, 5).map((file) => file.slice(3)).join(", ")}`)
  const entries = collapse(status)
  await verifyArtifactPaths(directory, entries, slot.cache, { tracked: tracked.map((file) => file.slice(2)) })
  const contents = await cacheContents(directory, slot.kept ?? [])
  const changed = (slot.kept ?? []).filter((entry) => slot.contents?.[entry] !== contents[entry])
  if (changed.length) throw new Error(`Warm worktree cache changed since it was parked: ${changed.join(", ")}`)
  if (text(await check(directory, ["rev-parse", "HEAD"])) !== slot.commit) throw new Error("Warm worktree HEAD changed during its check")
  return entries
}

// The fingerprint of the setup whose output the parked cache holds, or null when unknown: a setup
// that passed (or was skipped) here on the task base, whose install markers nothing rewrote since
// (a coder's own install, even one it undid in the manifests), no coder test run whose setup failed
// or may have stopped part way, and manifests the candidate left as they were.
async function warmFingerprint(store, task, resource, journal) {
  const command = task.snapshot.team.setup
  if (command === null || !journal?.outputs?.length || typeof journal.stamp !== "string") return null
  const fingerprint = await setupFingerprint(store.workspace, task.baseCommit, command)
  const setup = await store.records("setup").read(`${task.id}.json`)
  const ran = setup?.status === "passed" && setup.directory === task.worktree && setup.commandHash === hash(command)
  const skipped = journal.setup?.skipped === true && journal.setup.fingerprint === fingerprint
  const tests = store.records(`task-tests/${task.id}`)
  const runs = await Promise.all((await tests.list({ namesOnly: true })).map((name) => tests.read(name)))
  const settled = runs.every((run) => run?.setupResult === null || run?.setupResult?.passed === true
    || run?.setupResult === undefined && run.status === "failed" && run.failureKind === "not-started")
  if (!(ran || skipped) || !settled || await cacheStamp(resource.directory, journal.outputs) !== journal.stamp) return null
  return await setupFingerprint(store.workspace, resource.commit, command) === fingerprint ? fingerprint : null
}

// A fresh checkout's cache paths cloned from the main checkout, when its manifests are the task
// base's, unchanged on disk and older than the main checkout's last install, each path is a real
// folder git does not track, and together they hold everything this setup command was last seen to
// write (so the clone replaces the setup run). The clone is journalled first and checked like any
// artifact; anything unusual leaves the checkout fresh.
async function seedCheckout(store, task, started) {
  const records = store.records("worktree-cache")
  const record = { version: 1, taskID: task.id, directory: task.worktree, origin: "fresh", status: "ready", kept: [], fingerprint: null, startedAt: started }
  const seed = await seedSources(store, task).catch(() => undefined)
  if (!seed) return store.withStoreLock(() => records.write(`${task.id}.json`, { ...record, finishedAt: Date.now() }))
  await store.withStoreLock(() => records.write(`${task.id}.json`, { ...record, origin: "seeded", status: "seeding", kept: seed.sources }))
  const timeout = Math.min(Math.floor(task.snapshot.bounds.setupTimeoutMs / 2), 300000)
  const seeded = []
  for (const entry of seed.sources) {
    const cloned = await clone(path.join(store.workspace, entry), path.join(task.worktree, entry), timeout).then(() => true, () => false)
    if (cloned) seeded.push(entry)
    if (!cloned) await rm(path.join(task.worktree, entry), { recursive: true, force: true })
  }
  const tracked = fields(await check(task.worktree, ["ls-files", "-z"]))
  const safe = await verifyArtifactPaths(task.worktree, seeded, task.snapshot.team.artifacts ?? [], { tracked }).then(() => true, () => false)
  if (!safe) for (const entry of seeded) await rm(path.join(task.worktree, entry), { recursive: true, force: true })
  const kept = safe ? seeded : []
  const fingerprint = kept.length ? await setupFingerprint(store.workspace, task.baseCommit, task.snapshot.team.setup) : null
  const stamp = kept.length ? await cacheStamp(task.worktree, seed.outputs) : null
  const contents = kept.length ? await cacheContents(task.worktree, seed.outputs) : null
  await store.withStoreLock(() => records.write(`${task.id}.json`, { ...record, origin: kept.length ? "seeded" : "fresh", kept, fingerprint,
    ...(kept.length ? { outputs: seed.outputs, stamp, contents } : {}), finishedAt: Date.now() }))
}

// The main checkout's cache paths a fresh checkout may start from, with the setup outputs they cover.
async function seedSources(store, task) {
  const command = task.snapshot.team.setup
  const artifacts = task.snapshot.team.artifacts ?? []
  const literal = (task.snapshot.team.cache ?? []).filter((pattern) => !/[*?]/.test(pattern)).map((pattern) => pattern.replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((entry) => matches(entry, artifacts))
  const outputs = command === null ? undefined : (await store.records("setup-outputs").read(`${hash(command)}.json`))?.outputs
  if (!CLONE[process.platform] || !literal.length || !Array.isArray(outputs) || !outputs.length || !outputs.every((entry) => within(entry, literal))) return
  const head = text(await check(store.workspace, ["rev-parse", "HEAD"]))
  const listed = await manifests(store.workspace, task.baseCommit, command)
  if (head !== task.baseCommit && hash(await manifests(store.workspace, head, command)) !== hash(listed)) return
  if (listed.length && fields(await check(store.workspace, ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...listed.map((item) => item[0])])).length) return
  // An install older than a manifest (the developer pulled, but has not installed since) is stale;
  // npm writes its hidden lockfile a few milliseconds after package-lock.json.
  const changed = Math.max(0, ...await Promise.all(listed.map((item) => stat(path.join(store.workspace, item[0])).then((found) => found.mtimeMs, () => 0)))) - 5000
  const usable = await Promise.all(literal.map(async (entry) => {
    const source = path.join(store.workspace, entry)
    const target = path.join(task.worktree, entry)
    const installed = await Promise.all(MARKERS.map((marker) => stat(path.join(source, marker)).then((found) => found.mtimeMs, () => -1)))
    return (await info(source))?.isDirectory() && await realpath(source) === source && Math.max(...installed) >= changed && !await info(target)
      && await realpath(path.dirname(target)).catch(() => undefined) === path.dirname(target)
      && !(await check(store.workspace, ["--literal-pathspecs", "ls-tree", "--name-only", task.baseCommit, "--", entry])).length
  }))
  const sources = literal.filter((_, index) => usable[index])
  return outputs.every((entry) => within(entry, sources)) ? { sources, outputs } : undefined
}

// A folder cloned by several cp processes at once, each taking a share of its entries: cp clones
// file by file, and one cp took twice as long on a dependency folder of 19,000 files. Every cp has
// finished before a failure is reported, so its cleanup never races a copy still writing.
async function clone(source, target, timeout) {
  const names = await readdir(source)
  await mkdir(target, { mode: (await lstat(source)).mode & 0o7777 })
  const count = Math.min(8, availableParallelism(), names.length)
  const copies = await Promise.allSettled(Array.from({ length: count }, (_, group) => names.filter((_, index) => index % count === group)).map((group) =>
    execute("/bin/cp", [...CLONE[process.platform], ...group.map((name) => path.join(source, name)), target], { timeout, killSignal: "SIGKILL" })))
  const failed = copies.find((copy) => copy.status === "rejected")
  if (failed) throw failed.reason
}

// A seed a crash interrupted part way is removed; the checkout then counts as fresh.
async function dropSeed(store, task, journal) {
  for (const entry of journal.kept) await rm(path.join(task.worktree, entry), { recursive: true, force: true })
  await store.withStoreLock(() => store.records("worktree-cache").write(`${task.id}.json`, { ...journal, origin: "fresh", status: "ready", kept: [], fingerprint: null, finishedAt: Date.now() }))
}

// The install markers inside these top-level entries, by content.
async function cacheStamp(directory, entries) {
  const found = await Promise.all(entries.flatMap((entry) => MARKERS.map(async (marker) => [`${entry}/${marker}`,
    await readFile(path.join(directory, entry, marker)).then((bytes) => createHash("sha256").update(bytes).digest("hex"), () => null)])))
  return hash(found.filter((item) => item[1] !== null))
}

// A cheap digest of each cache path's files, by path: every file's name, size and modification time.
// A change to a file in it since (a coder's patch to node_modules/lib) changes its digest.
async function cacheContents(directory, entries) {
  return Object.fromEntries(await Promise.all(entries.map(async (entry) => {
    const names = await readdir(path.join(directory, entry), { recursive: true }).catch(() => [])
    const files = await Promise.all(names.map(async (name) => {
      const info = await lstat(path.join(directory, entry, name)).catch(() => undefined)
      return info && !info.isDirectory() ? `${name}\0${info.size}\0${info.mtimeMs}` : ""
    }))
    return [entry, hash(files.filter(Boolean).sort().join("\n"))]
  })))
}

async function manifests(workspace, commit, command) {
  const named = new Set(command.split(/[\s;&|<>()'"`=]+/).map((word) => word.replace(/^\.\//, "")).filter(Boolean))
  const listed = []
  for await (const entry of treeEntries(workspace, commit))
    if (entry.mode !== "040000" && (MANIFEST.test(path.posix.basename(entry.name)) || named.has(entry.name))) listed.push([entry.name, entry.mode, entry.blob])
  return listed
}

// Top-level entries of a porcelain status listing: a folder stands for everything under it.
function collapse(status) {
  const names = status.map((file) => file.slice(3).replace(/\/$/, ""))
  return names.filter((file) => !names.some((parent) => parent !== file && file.startsWith(`${parent}/`)))
}

const warmDirectory = (store, agent) => path.join(store.workspace, ".nurel", "warm", agent)
const lockFile = (store, agent) => path.join(store.directory, "locks", `warm-${agent}.lock`)
