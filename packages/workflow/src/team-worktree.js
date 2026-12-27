import { execFile } from "node:child_process"
import { lstat, mkdir, mkdtemp, readlink, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"
import { checkoutMatchesTree, unprovableContent } from "./team-content-proof.js"
import { effectiveTaskBase } from "./team-base.js"
import { readTaskBase } from "./team-base-record.js"
import { teamStore } from "./team-store.js"
import { gitBinary } from "./git-binary.js"
import { commitIdentity } from "./git-identity.js"
import { localGit } from "./git-reads.js"
import { RUNTIME } from "./engine/index.js"
import { taskPaths } from "./team-config.js"
import { matchesArtifact, matchesTaskPattern } from "./team-artifacts.js"
import { heldFromWip } from "./team-submission.js"

const execute = promisify(execFile)
const RESERVED = new Set([".git", ".nurel", RUNTIME.projectFolder])
// The longest message a coder's workflow_task_commit takes, subject, body, footers and trailers
// included: coders write long structured bodies, and each refusal costs a whole model request.
// git gets it as one argument of at most 60 KB in UTF-8, well within Linux's 128 KiB per argument.
export const COMMIT_MESSAGE_LIMIT = 20000

// Git operations use argv, never shell interpolation, and ignore ambient GIT_*
// routing/index overrides. Hooks and signing cannot run as a side effect of a
// broker worktree/commit operation; configured setup/tests are separate actions.
// The most frequent read-only questions get git's exact answer without starting
// git (src/git-reads.js); everything else, and every write, runs git. A git that hangs (a stuck
// filesystem, a lock another process never lets go) is killed after timeoutMs, GIT_TIMEOUT_MS unless
// the caller knows its operation takes longer (a large checkout): one hung git otherwise stalled a
// worktree's preparation, or the serial integration chain behind it, for good.
export async function runGit(directory, args, { timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const local = await localGit(directory, args)
  if (local) return local
  return (await execute(gitBinary(), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", ...args], {
    cwd: directory, encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL",
    // No optional locks: a status or diff the harness runs in a worktree must never hold the index
    // lock a coder's own commit there needs.
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  }).catch((error) => {
    if (error.killed && error.signal === "SIGKILL") error.message = `git ${args[0]} did not finish within ${Math.ceil(timeoutMs / 1000)} s, so NurelCode stopped it (${error.message.split("\n")[0]})`
    throw error
  })).stdout
}
export const GIT_TIMEOUT_MS = 10 * 60000

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const names = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)

function taskIdentity(workspace, task) {
  if (!/^task-[a-f0-9]{32}$/.test(task.id) || task.branch !== `nurel-${task.id.slice(5)}`
    || task.worktree !== path.join(workspace, ".nurel", "worktrees", task.id)
    || !/^[a-f0-9]{40,64}$/.test(task.baseCommit) || !/^[a-f0-9]{40,64}$/.test(task.baseTree))
    throw new Error("Invalid immutable task worktree identity")
}

// The repository's registered worktrees: directory, HEAD commit, branch ref (none when detached), locked.
export async function worktrees(workspace) {
  const result = []
  for (const field of names(await runGit(workspace, ["worktree", "list", "--porcelain", "-z"]))) {
    if (field.startsWith("worktree ")) result.push({ directory: field.slice(9) })
    if (field.startsWith("branch ")) result.at(-1).branch = field.slice(7)
    if (field.startsWith("HEAD ")) result.at(-1).commit = field.slice(5)
    if (field.startsWith("locked")) result.at(-1).locked = true
  }
  return result
}

// checkout(branchExists), when given, may put the task's checkout in place itself (a coder's warm
// worktree, src/team-warm.js) after every identity check here; it answers true when it did.
export async function createTaskWorktree(workspace, task, { checkout } = {}) {
  const root = await realpath(workspace)
  if (root !== workspace) throw new Error("Task workspace must be canonical")
  taskIdentity(root, task)
  if (await realpath(text(await runGit(root, ["rev-parse", "--show-toplevel"]))) !== root) throw new Error("Task workspace must be the git project root")
  if (text(await runGit(root, ["rev-parse", `${task.baseCommit}^{tree}`])) !== task.baseTree) throw new Error("Task base commit/tree identity mismatch")
  const base = await effectiveTaskBase(root, task)
  const state = path.join(root, ".nurel")
  if (await realpath(state) !== state) throw new Error("Task state escaped its workspace")
  const folder = path.join(state, "worktrees")
  await mkdir(folder, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  if (await realpath(folder) !== folder) throw new Error("Task worktree parent escaped its workspace")
  const listed = await worktrees(root)
  const registered = listed.find((item) => item.directory === task.worktree)
  const exists = await lstat(task.worktree).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (registered || exists) {
    if (!registered || !exists?.isDirectory()) throw new Error("Task directory is not its registered worktree; reconcile its creation intent")
    return verifyTaskWorktree(root, task)
  }
  if (base.receiptID !== null) throw new Error("Rebased task worktree requires explicit recovery; cannot recreate its assignment base")
  if (listed.some((item) => item.branch === `refs/heads/${task.branch}`)) throw new Error("Task branch already belongs to another worktree")
  const branch = await runGit(root, ["show-ref", "--verify", "--quiet", `refs/heads/${task.branch}`])
    .then(() => true, (error) => { if (error.code === 1) return false; throw error })
  if (branch && text(await runGit(root, ["rev-parse", `refs/heads/${task.branch}`])) !== task.baseCommit) throw new Error("Existing task branch does not match its creation base")
  // Said once, here, rather than by every commit and review of a checkout that can never pass.
  const unprovable = await unprovableContent(root, task.baseTree)
  if (unprovable) throw new Error(`This task cannot start: ${unprovable}.`)
  // A large repository's checkout can outlast the default bound.
  if (!await checkout?.(branch)) await runGit(root, ["worktree", "add", ...(branch ? [] : ["-b", task.branch]), task.worktree, branch ? task.branch : task.baseCommit], { timeoutMs: 3 * GIT_TIMEOUT_MS })
  return verifyTaskWorktree(root, task)
}

export async function verifyTaskWorktree(workspace, task) {
  taskIdentity(workspace, task)
  const base = await effectiveTaskBase(workspace, task)
  const result = await verifyWriter(workspace, task, base)
  await requireTaskBase(workspace, task, base)
  return result
}

async function requireTaskBase(workspace, task, base) {
  if (!isDeepStrictEqual(await readTaskBase(await teamStore(workspace), task), base))
    throw new Error("Task effective base changed during writer operation")
}

async function verifyWriter(workspace, task, base) {
  taskIdentity(workspace, task)
  if (await realpath(task.worktree) !== task.worktree) throw new Error("Task worktree escaped its recorded workspace identity")
  const registered = (await worktrees(workspace)).find((item) => item.directory === task.worktree)
  if (registered?.branch !== `refs/heads/${task.branch}`) throw new Error("Task branch/worktree identity changed")
  const rootCommon = await realpath(path.resolve(workspace, text(await runGit(workspace, ["rev-parse", "--git-common-dir"]))))
  const childCommon = await realpath(path.resolve(task.worktree, text(await runGit(task.worktree, ["rev-parse", "--git-common-dir"]))))
  if (rootCommon !== childCommon || await realpath(text(await runGit(task.worktree, ["rev-parse", "--show-toplevel"]))) !== task.worktree)
    throw new Error("Task git repository identity changed")
  const branch = text(await runGit(task.worktree, ["symbolic-ref", "HEAD"]))
  if (branch !== `refs/heads/${task.branch}`) throw new Error("Task checked-out branch identity changed")
  const commit = text(await runGit(task.worktree, ["rev-parse", "HEAD"]))
  await runGit(task.worktree, ["merge-base", "--is-ancestor", base.commit, commit])
    .catch((error) => { if (error.code === 1) throw new Error("Task branch no longer descends from its base"); throw error })
  return { commit, tree: text(await runGit(task.worktree, ["rev-parse", `${commit}^{tree}`])) }
}

// matchesTaskPattern lives with the artifact patterns (src/team-artifacts.js), which the team's
// settings read without loading this module and the team store with it.
export { matchesTaskPattern }

// The .uid or .import file Godot writes beside a file it loads (scripts/player.gd.uid,
// art/hero.png.import), named by that file and its extension.
const GODOT_SIDECAR = /^(.*[^/\\]\.[^./\\]+)\.(?:uid|import)$/s

// A file path a task may change: a folder named without wildcards (src/ui or src/ui/) grants
// everything under it. A file's Godot sidecar goes with it: Godot keeps the file's id or import
// settings there, and coders are told to commit what it made (src/plugins/godot/run.js madeFiles).
// Only that one file widens, never a sidecar's own sidecar. Command patterns use matchesTaskPattern alone.
export function matchesTaskPath(file, pattern) {
  const folder = !/[*?]/.test(pattern) && pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
  const matches = (name) => Boolean(folder) && name.replaceAll("\\", "/").startsWith(`${folder}/`) || matchesTaskPattern(name, pattern)
  const source = GODOT_SIDECAR.exec(file)?.[1]
  return matches(file) || source !== undefined && matches(source)
}

// taskPaths lives with the team's settings (src/team-config.js), which must not load this module and
// the team store with it; it stays importable from here, beside the worktree's other path checks.
export { taskPaths }

// A task's scratch folder: its coder's one place for temporary work outside its worktree, beside the
// worktrees in NurelCode's own folder, so nothing in it is ever part of the candidate. The coder's
// Instance makes it as it starts (src/team-plugin.js), its permission and taskPath let the coder read
// and write it, and cleanupTask removes it with the task's checkouts (src/team-cleanup.js).
export function taskScratch(task) {
  return path.join(path.dirname(path.dirname(task.worktree)), "scratch", task.id)
}

// What a coder hears when a path it names is outside its worktree: the path, and where to work.
export function outsideWorktree(task, target) {
  return `${target} is outside your worktree: work in ${task.worktree}, or for temporary files in your scratch folder ${taskScratch(task)}`
}

function permittedPath(task, target, write) {
  const relative = path.relative(task.worktree, target)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(outsideWorktree(task, target))
  if (write) {
    if (RESERVED.has(relative.split(path.sep)[0].normalize("NFC").toLowerCase())) throw new Error("Task cannot change reserved git/runtime state")
    // The asset manifest is main's requirements (src/assets.js): a candidate that changes it would change what judges it.
    const manifest = task.snapshot.permission.manifest
    if (manifest && relative.split(path.sep).join("/").normalize("NFC").toLowerCase() === manifest.normalize("NFC").toLowerCase())
      throw new Error(`Task cannot change the asset manifest ${manifest}: it holds main's requirements, which judge this task. Ask main to change a requirement with workflow_asset_plan`)
    const outside = (patterns) => patterns !== null && !patterns.some((pattern) => matchesTaskPath(relative, pattern))
    const listed = (patterns) => `${patterns.slice(0, 8).join(", ")}${patterns.length > 8 ? ", …" : ""}`
    const maximum = task.snapshot.permission.maximumPaths
    if (outside(maximum)) throw new Error(`Task path is outside its permission scope: ${relative} (this coder's own paths, which the user sets: ${listed(maximum)}). Main cannot add to those: if the work needs it, tell main with an urgent workflow_message, so another coder makes that change`)
    const own = taskPaths(task)
    if (outside(own)) throw new Error(`Task path is outside its permission scope: ${relative} (this task's paths: ${listed(own)}). Do not work around it: if the work needs it, send main an urgent workflow_message naming the file and why; main can add it to this task's paths (workflow_task_paths)`)
  }
  return relative
}

export async function taskPath(task, filename, { write = false } = {}) {
  if (typeof filename !== "string" || !filename || filename.includes("\0") || filename.includes("\\")) throw new Error("Invalid task file path")
  if (await realpath(task.worktree) !== task.worktree) throw new Error("Task worktree escaped its recorded identity")
  if (within(taskScratch(task), path.resolve(task.worktree, filename))) return scratchPath(task, path.resolve(task.worktree, filename), write)
  const relative = permittedPath(task, path.resolve(task.worktree, filename), write)
  const raw = path.isAbsolute(filename) ? filename.slice(task.worktree.length + 1) : filename
  if (path.isAbsolute(filename) && filename !== task.worktree && !filename.startsWith(`${task.worktree}${path.sep}`)) throw new Error(outsideWorktree(task, filename))
  let pending = raw.split(path.sep)
  const parts = []
  let links = 0
  while (pending.length) {
    const component = pending.shift()
    if (!component || component === ".") continue
    if (component === "..") {
      if (!parts.length) throw new Error(outsideWorktree(task, path.resolve(task.worktree, filename)))
      parts.pop()
      continue
    }
    parts.push(component)
    const current = path.join(task.worktree, ...parts)
    if (write && RESERVED.has(parts[0].normalize("NFC").toLowerCase())) throw new Error("Task cannot change reserved git/runtime state")
    const entry = await lstat(current).catch((error) => {
      if (error.code === "ENOENT") return
      if (error.code === "ENOTDIR") throw new Error("Task path parent is not a directory")
      throw error
    })
    if (!entry?.isSymbolicLink()) continue
    if (++links > 40) throw new Error("Task path has too many symbolic links")
    const link = await readlink(current)
    permittedPath(task, path.resolve(path.dirname(current), link), write)
    parts.pop()
    if (path.isAbsolute(link)) {
      if (link !== task.worktree && !link.startsWith(`${task.worktree}${path.sep}`)) throw new Error(outsideWorktree(task, link))
      parts.length = 0
      pending = [...link.slice(task.worktree.length).split(path.sep), ...pending]
    } else pending = [...link.split(path.sep), ...pending]
  }
  permittedPath(task, path.join(task.worktree, ...parts), write)
  return relative
}

const within = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`)

// A path in the task's scratch folder, relative to its worktree. The nearest folder of it that exists
// must resolve inside the scratch folder (or, while that is not made yet, be its own real path above
// it), and a write never follows a link there: a link made in it cannot reach the main checkout.
async function scratchPath(task, target, write) {
  const scratch = taskScratch(task)
  const entry = await lstat(target).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (write && entry?.isSymbolicLink()) throw new Error(`${target} is a link in your scratch folder; write the file it names in your worktree or the scratch folder itself`)
  const existing = await nearestFolder(entry?.isDirectory() ? target : path.dirname(target))
  const real = await realpath(existing)
  if (!(within(scratch, existing) ? within(await realpath(scratch), real) : real === existing)) throw new Error(outsideWorktree(task, target))
  return path.relative(task.worktree, target)
}

// The deepest folder of `folder` that exists.
async function nearestFolder(folder) {
  if (await lstat(folder).then(() => true, () => false)) return folder
  return nearestFolder(path.dirname(folder))
}

async function changedFiles(task, base) {
  // A staged rename is a deletion plus an addition. Check both paths for scope,
  // but git add cannot name the old path once it is gone from the index.
  const status = names(await runGit(task.worktree, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]))
  const working = new Set()
  const stage = new Set()
  for (const entry of status) {
    const code = entry.slice(0, 2)
    if (["UU", "AA", "DD", "AU", "UA", "DU", "UD"].includes(code)) throw new Error("Task has unresolved git conflicts")
    working.add(entry.slice(3))
    if (code !== "D ") stage.add(entry.slice(3))
  }
  const committed = names(await runGit(task.worktree, ["diff", "--name-only", "--no-renames", "-z", base.commit, "HEAD", "--"]))
  return { working: [...working], stage, committed, all: [...new Set([...working, ...committed])] }
}

export async function commitTask(workspace, task, message) {
  requireCommitMessage(message)
  taskIdentity(workspace, task)
  const base = await effectiveTaskBase(workspace, task)
  const before = await verifyWriter(workspace, task, base)
  const changed = await changedFiles(task, base)
  // What a commit leaves out (heldReason) stays in the worktree, named to the coder; it neither goes
  // into the commit nor stops it, even outside the task's paths (a setup's node_modules).
  const reasons = await Promise.all(changed.working.map((name) => heldReason(task, name)))
  const held = changed.working.flatMap((file, index) => reasons[index] ? [{ file, reason: reasons[index] }] : [])
  const working = changed.working.filter((_, index) => !reasons[index])
  await Promise.all(changed.all.filter((name) => !held.some((item) => item.file === name)).map((name) => taskPath(task, name, { write: true })))
  if (!changed.working.length) throw new Error("Nothing to commit: every change is already committed (NurelCode may have saved it as a WIP checkpoint). If the work is done, submit it now; otherwise change task files before calling workflow_task_commit")
  await requireTaskBase(workspace, task, base)
  const add = working.filter((name) => changed.stage.has(name))
  if (add.length) await runGit(task.worktree, ["--literal-pathspecs", "add", "--all", "--", ...add])
  // A held file the coder staged itself is taken out of the index again; its removal from the branch
  // (git rm --cached) stays staged.
  const unstage = held.length ? names(await runGit(task.worktree, ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=d", "-z"])).filter((name) => held.some((item) => item.file === name)) : []
  if (unstage.length) await runGit(task.worktree, ["--literal-pathspecs", "reset", "-q", "--", ...unstage])
  const leftOut = held.length ? { held: held.slice(0, HELD_LISTED), ...(held.length > HELD_LISTED ? { heldCount: held.length } : {}), heldNote: heldNote(held) } : {}
  const staged = names(await runGit(task.worktree, ["diff", "--cached", "--name-only", "--no-renames", "-z"]))
  await Promise.all(staged.map((name) => taskPath(task, name, { write: true })))
  if (text(await runGit(task.worktree, ["rev-parse", "HEAD"])) !== before.commit) throw new Error("Task HEAD changed while staging; review the index before retrying")
  await requireTaskBase(workspace, task, base)
  if (!staged.length) throw new Error(held.length ? `Nothing to commit: ${heldNote(held)}` : "Nothing to commit after staging the permitted task changes")
  // whitespace is git's own default for -m, pinned: a user's commit.cleanup=strip would silently
  // drop every line of the message that starts with #, such as a body's markdown headings.
  await runGit(task.worktree, [...await commitIdentity(task.worktree, task.agent), "commit", "--cleanup=whitespace", "-m", message])
  // The commit is made: a check after it that fails is reported with it, never as a failed commit,
  // which the coder would repeat into "Nothing to commit".
  const result = await writerCandidate(workspace, task, base).then(async (value) => {
    await requireTaskBase(workspace, task, base)
    return value
  }, (error) => error)
  if (!(result instanceof Error)) return { ...result, ...leftOut }
  const [commit, tree] = text(await runGit(task.worktree, ["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  return { commit, tree, files: changed.all, problem: `Committed as ${commit}, but this commit cannot be submitted as it stands: ${result.message}`, ...leftOut }
}

// A file over this size stays out of a coder's commit, unless its task names it.
const COMMIT_FILE_BYTES = 10 * 1024 * 1024
// The held files a commit's result names, past which it gives their count.
const HELD_LISTED = 20

// Why a changed file stays out of a coder's commit and its candidate, as a WIP save leaves it out
// (src/team-submission.js heldFromWip): one of the task's setup artifacts (team.worktreeArtifacts and
// the dependency folders a setup fills, frozen with the task), a dependency folder, a file named like
// or holding a credential, or one over COMMIT_FILE_BYTES. Undefined when it may be committed: a file
// gone from the worktree (its deletion is committed), and one the task names exactly, among its paths
// (main adds one with workflow_task_paths), its brief or its 3D assets.
async function heldReason(task, file) {
  const info = await lstat(path.join(task.worktree, file)).catch(() => undefined)
  if (!info || taskPaths(task)?.includes(file) || task.prompt.includes(file) || Object.values(task.snapshot.assets?.files ?? {}).includes(file)) return
  if (matchesArtifact(file, task.snapshot.team.artifacts ?? [])) return "a setup artifact of the task"
  if (await heldFromWip(task.worktree, file).catch(() => true)) return "a dependency folder, or a file that may hold a credential"
  if (info.isFile() && info.size > COMMIT_FILE_BYTES) return `over ${COMMIT_FILE_BYTES / 1024 / 1024} MB`
}

function heldNote(held) {
  return `${held.length} changed file${held.length === 1 ? " was" : "s were"} left out, as every commit leaves them out: ${held.slice(0, HELD_LISTED).map((item) => `${item.file} (${item.reason})`).join("; ")}${held.length > HELD_LISTED ? `; and ${held.length - HELD_LISTED} more` : ""}. They stay in your worktree, uncommitted, and never reach review. If the task needs one in the repository, tell main with workflow_message: a file the task's paths name exactly (workflow_task_paths) is committed.`
}

function requireCommitMessage(message) {
  const length = typeof message === "string" ? message.length : 0
  const problem = typeof message !== "string" ? "is not text" : !message.trim() ? "is blank" : message.includes("\0") ? "has a NUL character, which git cannot store"
    : length > COMMIT_MESSAGE_LIMIT ? "is too long" : undefined
  if (problem) throw new Error(`Invalid task commit message: it ${problem} (${length} characters given; a commit message, body and trailers included, holds 1 to ${COMMIT_MESSAGE_LIMIT} characters)`)
}

/**
 * NurelCode's own commit of a stopped coder's uncommitted work on its task branch, so nothing is
 * left stranded in its worktree: every changed file the task may write, never one outside its
 * paths (those stay uncommitted and are named). hold(worktree, file), when given, keeps more files
 * out (src/team-submission.js heldFromWip: dependency folders and credentials), named as held.
 * Resolves { commit, files, outside, held }; commit is undefined when there was nothing to save, and
 * held is left out when nothing was. The caller makes sure the coder and its tools stopped.
 */
export async function commitWork(workspace, task, message, { hold } = {}) {
  const base = await effectiveTaskBase(workspace, task)
  const before = await verifyWriter(workspace, task, base)
  const changed = await changedFiles(task, base)
  const permitted = await Promise.all(changed.working.map((name) => taskPath(task, name, { write: true }).then(() => true, () => false)))
  const scoped = changed.working.filter((_, index) => permitted[index])
  const outside = changed.working.filter((_, index) => !permitted[index])
  // A file the guard cannot judge stays out: a WIP save never risks committing a credential.
  const kept = hold ? await Promise.all(scoped.map((name) => Promise.resolve().then(() => hold(task.worktree, name)).catch(() => true))) : []
  const files = scoped.filter((_, index) => !kept[index])
  const held = scoped.filter((_, index) => kept[index])
  const extra = held.length ? { held } : {}
  if (!files.length) return { files: [], outside, ...extra }
  await requireTaskBase(workspace, task, base)
  const add = files.filter((name) => changed.stage.has(name))
  if (add.length) await runGit(task.worktree, ["--literal-pathspecs", "add", "--all", "--", ...add])
  // A held file the coder staged itself is taken out of the index again; it stays in the worktree.
  const unstage = held.length ? names(await runGit(task.worktree, ["diff", "--cached", "--name-only", "--no-renames", "-z"])).filter((name) => held.includes(name)) : []
  if (unstage.length) await runGit(task.worktree, ["--literal-pathspecs", "reset", "-q", "--", ...unstage])
  const staged = names(await runGit(task.worktree, ["diff", "--cached", "--name-only", "--no-renames", "-z"]))
  await Promise.all(staged.map((name) => taskPath(task, name, { write: true })))
  if (text(await runGit(task.worktree, ["rev-parse", "HEAD"])) !== before.commit) throw new Error("Task HEAD changed while staging its work")
  if (!staged.length) return { files: [], outside, ...extra }
  // The coder's work, under the user's git identity where git has one (src/git-identity.js).
  await runGit(task.worktree, [...await commitIdentity(task.worktree, task.agent), "commit", "-m", message])
  return { commit: text(await runGit(task.worktree, ["rev-parse", "HEAD"])), files: staged, outside, ...extra }
}

/**
 * The committed work of an ended task (from: its changes from its effective base to its branch's
 * tip, the WIP NurelCode saved included) brought into a new task's fresh worktree as uncommitted
 * changes, for its coder to finish: only the files the new task may write. Work that does not apply
 * as a whole comes in file by file, so a file that no longer applies (the new task's base changed it,
 * or its setup did) leaves the rest: git refuses that one without writing over it, and it is named in
 * rejected ({ file, reason }, git's reason). Resolves { files (those that came in), outside, rejected,
 * commit }; { error } when the ended task's branch is gone.
 */
export async function salvageWork(workspace, from, task) {
  taskIdentity(workspace, from)
  const base = await effectiveTaskBase(workspace, from)
  const commit = text(await runGit(workspace, ["rev-parse", "--verify", `refs/heads/${from.branch}^{commit}`]).catch(() => Buffer.from("")))
  if (!commit) return { files: [], outside: [], rejected: [], error: `its branch ${from.branch} no longer exists` }
  const changed = names(await runGit(workspace, ["diff", "--name-only", "--no-renames", "-z", base.commit, commit]))
  const permitted = await Promise.all(changed.map((name) => taskPath(task, name, { write: true }).then(() => true, () => false)))
  const files = changed.filter((_, index) => permitted[index])
  const outside = changed.filter((_, index) => !permitted[index])
  if (!files.length) return { files, outside, rejected: [], commit }
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-salvage-"))
  // Git writes each patch itself: binary assets make it larger than any output buffer should hold.
  // Literal pathspecs: a file named like a glob must not bring in the files it would match.
  const patch = async (name, paths) => {
    const file = path.join(folder, name)
    await runGit(workspace, ["--literal-pathspecs", "diff", "--binary", "--no-renames", `--output=${file}`, base.commit, commit, "--", ...paths])
    return file
  }
  try {
    const whole = await patch("work.patch", files)
    if (await runGit(task.worktree, ["apply", "--check", whole]).then(() => true, () => false)) {
      await runGit(task.worktree, ["apply", whole])
      return { files, outside, rejected: [], commit }
    }
    // One at a time, in git's order: git checks a file's whole patch before writing any of it.
    const results = []
    for (const [index, file] of files.entries())
      results.push(await runGit(task.worktree, ["apply", await patch(`${index}.patch`, [file])]).then(() => ({ file }),
        (error) => ({ file, reason: (error.stderr?.toString("utf8").trim() || error.message).replace(/^error: /gm, "").split("\n").join("; ").slice(0, 400) })))
    return { files: results.filter((result) => !result.reason).map((result) => result.file), outside, rejected: results.filter((result) => result.reason), commit }
  } finally { await rm(folder, { recursive: true, force: true }) }
}

export async function taskCandidate(workspace, task) {
  taskIdentity(workspace, task)
  const base = await effectiveTaskBase(workspace, task)
  const result = await writerCandidate(workspace, task, base)
  await requireTaskBase(workspace, task, base)
  return result
}

async function writerCandidate(workspace, task, base) {
  const identity = await verifyWriter(workspace, task, base)
  const changed = await changedFiles(task, base)
  // Files a commit leaves out may stay beside the candidate, uncommitted (heldReason).
  const left = await Promise.all(changed.working.map((name) => heldReason(task, name)))
  if (left.some((reason) => !reason)) throw new Error("Task candidate requires a clean index and worktree")
  await Promise.all(changed.committed.map((name) => taskPath(task, name, { write: true })))
  await committedLinks(task, identity.commit, changed.committed)
  // Submission represents the complete committed tree, including unchanged
  // tracked files. A sparse/missing checkout cannot establish that claim.
  if (!await checkoutMatchesTree(task.worktree, identity.tree)) throw new Error("Task candidate requires clean committed content; Git's real index may hide local edits")
  if (text(await runGit(task.worktree, ["rev-parse", "HEAD"])) !== identity.commit) throw new Error("Task HEAD changed during candidate validation")
  // Nothing a commit leaves out reaches review. Its files are read in the worktree, which matches the
  // commit but for held files beside it.
  const reasons = await Promise.all(changed.committed.map((name) => heldReason(task, name)))
  const refused = changed.committed.flatMap((file, index) => reasons[index] ? [`${file} (${reasons[index]})`] : [])
  if (refused.length) throw new Error(`Task candidate holds files no commit may hold: ${refused.slice(0, HELD_LISTED).join("; ")}${refused.length > HELD_LISTED ? `; and ${refused.length - HELD_LISTED} more` : ""}. Remove them from the branch (delete them, or git rm -r --cached to keep them in the worktree), then commit with workflow_task_commit`)
  return { ...identity, files: changed.committed }
}

// Review and merge this single-parent commit, never the writer's intermediate
// history: files added then deleted there must not enter the target repository.
// The caller publishes this result once under its durable review admission. scope, when given, is
// the submission's manifest (src/team-submission.js): it travels inside the candidate, so the review,
// its verdict and approval, the gate and every rebase or carry of the candidate are bound to it.
export async function prepareTaskCandidate(workspace, task, { scope, checkVideo } = {}) {
  taskIdentity(workspace, task)
  const base = await effectiveTaskBase(workspace, task)
  const candidate = await writerCandidate(workspace, task, base)
  if (!candidate.files.length || candidate.tree === base.tree) throw new Error("Empty task candidate: no changes from the effective task base")
  const videos = candidate.files.filter((file) => /\.(?:mp4|mov|m4v|webm|ogv|mkv)$/i.test(file))
  if (videos.length) {
    const { checkVideoCandidate } = await import("./continuity.js")
    await checkVideoCandidate(workspace, task, videos, checkVideo)
  }
  await requireTaskBase(workspace, task, base)
  const commit = text(await runGit(task.worktree, [...await commitIdentity(task.worktree, task.agent), "commit-tree", candidate.tree, "-p", base.commit, "-m", `nurel: ${task.title}`]))
  if (text(await runGit(task.worktree, ["rev-parse", "HEAD"])) !== candidate.commit) throw new Error("Task HEAD changed while preparing its review candidate")
  await requireTaskBase(workspace, task, base)
  // A review may outlive Git's unreachable-object grace period. Pin the exact
  // immutable candidate before publishing it; never move an existing pin.
  const ref = `refs/nurel/candidates/${task.id}/${commit}`
  const present = await runGit(workspace, ["rev-parse", "--verify", "--quiet", ref]).then(text, (error) => {
    if (error.code === 1) return undefined
    throw error
  })
  if (present !== undefined && present !== commit) throw new Error("Task candidate pin differs from its immutable commit")
  if (present === undefined) await runGit(workspace, ["update-ref", ref, commit, "0".repeat(commit.length)]).catch(async (error) => {
    // Concurrent preparation can produce the same commit in one second. The
    // loser of expected-zero CAS adopts only the exact immutable pin.
    if (text(await runGit(workspace, ["rev-parse", "--verify", "--quiet", ref]).catch(() => Buffer.from(""))) !== commit) throw error
  })
  await requireTaskBase(workspace, task, base)
  return { ...candidate, writerCommit: candidate.commit, commit, ref, ...scope ? { scope } : {} }
}

// Inspect Git's stored mode/blob too: core.symlinks=false can check a link out as
// a regular file, for which filesystem-only validation would miss the referent.
async function committedLinks(task, commit, files) {
  if (!files.length) return
  const folders = new Map()
  const entries = async (parts) => {
    const directory = parts.join("/")
    if (!folders.has(directory)) folders.set(directory, names(await runGit(task.worktree, ["--literal-pathspecs", "ls-tree", "-z", commit, ...(directory ? ["--", `${directory}/`] : [])]))
      .map((entry) => ({ mode: entry.slice(0, 6), name: path.posix.basename(entry.slice(entry.indexOf("\t") + 1)) })))
    return folders.get(directory)
  }
  for (const entry of names(await runGit(task.worktree, ["--literal-pathspecs", "ls-tree", "-r", "-z", commit, "--", ...files]))) {
    const tab = entry.indexOf("\t")
    const [mode, , blob] = entry.slice(0, tab).split(" ")
    if (mode !== "120000") continue
    const name = entry.slice(tab + 1)
    const link = (await runGit(task.worktree, ["cat-file", "blob", blob])).toString("utf8")
    if (!link || link.includes("\0") || link.includes("\\")) throw new Error("Invalid committed task symlink target")
    if (path.posix.isAbsolute(link)) throw new Error("Committed task symlink points outside portable worktree state")
    // Git's tree is authoritative even if core.symlinks=false materializes links
    // as ordinary files. Refuse chains before resolving '..' through them.
    const parts = path.posix.dirname(name).split("/").filter((part) => part !== ".")
    for (const component of link.split("/")) {
      if (!component || component === ".") continue
      if (component === "..") {
        if (!parts.length) throw new Error("Committed task symlink escapes its worktree")
        parts.pop()
        continue
      }
      const listing = await entries(parts)
      const matching = listing.filter((entry) => entry.name.normalize("NFC").toLowerCase() === component.normalize("NFC").toLowerCase())
      if (matching.some((entry) => entry.mode === "120000")) throw new Error("Committed task symlink passes through another symlink")
      const selected = matching.find((entry) => entry.name === component) ?? matching[0]
      parts.push(selected?.name ?? component)
      if (RESERVED.has(parts[0].normalize("NFC").toLowerCase())) throw new Error("Committed task symlink points into reserved state")
      const disk = await lstat(path.join(task.worktree, ...parts)).catch((error) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return; throw error })
      if (disk?.isSymbolicLink()) throw new Error("Committed task symlink passes through another filesystem symlink")
    }
    const target = path.join(task.worktree, ...parts)
    permittedPath(task, target, true)
    await taskPath(task, target, { write: true })
  }
}


// Every consumer checks both reachability and immutable object identity. Allowed
// Bash shares Git refs with the coordinator, so a pin alone is not an authority.
export async function verifyPinnedCandidate(workspace, task, candidate) {
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
  if (!/^task-[a-f0-9]{32}$/.test(task.id) || !oid.test(candidate?.commit ?? "") || !oid.test(candidate?.tree ?? "")
    || candidate.ref !== `refs/nurel/candidates/${task.id}/${candidate.commit}`) throw new Error("Invalid immutable candidate pin identity")
  const commit = text(await runGit(workspace, ["rev-parse", "--verify", "--quiet", candidate.ref]).catch(() => Buffer.from("")))
  const tree = text(await runGit(workspace, ["rev-parse", "--verify", "--quiet", `${candidate.commit}^{tree}`]).catch(() => Buffer.from("")))
  if (commit !== candidate.commit || tree !== candidate.tree) throw new Error("Review candidate pin or object changed; prepare a fresh candidate and repeat review/tests")
  return candidate
}
