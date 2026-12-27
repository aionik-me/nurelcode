import { randomUUID } from "node:crypto"
import { lstat, readdir, realpath, rename, rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { alive, processMark, withLock } from "./lock.js"
import { differingPath } from "./git-content.js"
import { runGit } from "./team-worktree.js"
import { logTeam } from "./team-log.js"
import { duration } from "./ssh-session.js"
import { admitExecution, dropExecution, runningExecution, runningExecutions } from "./tool-executions.js"
import { RUNTIME } from "./engine/index.js"

export const INTEGRATION_LOCK_MS = 300000
// How long one integration may hold the merge lock before its watchdog stops it. Draining, the
// coder's settlement check and the last metadata checks take seconds; a step that never settled
// once kept every main-tree tool refused for hours. A draining intent older than this is closed
// by the next tool admission too, so a holder that cannot run its own watchdog wedges nothing.
const INTEGRATION_WATCHDOG_MS = 180000
// How much longer the watchdog waits for a git change already running (read-tree, update-ref):
// git is demonstrably working, and stopping in the middle could only leave the checkout unknown.
const GIT_GRACE_MS = 600000
// How long the watchdog waits for the team records to close what it stopped. One it cannot close is
// no wedge: a draining intent past its deadline is closed by the next tool admission, and a later
// one is recovered from what git shows, as after a crash.
const WATCHDOG_STORE_MS = 5000

const RESERVED = new Set([".git", ".nurel", RUNTIME.projectFolder])
const OPEN = new Set(["draining", "intent", "tree-updated", "ref-updated", "unknown"])
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
// Repo config is shared with every worktree; a loosened stat cache (checkStat=minimal,
// trustctime=false) would let a same-size edit with a restored mtime pass as clean and
// be overwritten. These per-command settings only ever make git look closer.
const EXACT = ["-c", "core.checkStat=default", "-c", "core.trustctime=true", "-c", "core.ignoreStat=false"]
const TOKEN = /^[a-f0-9]{32}$/
const DAMAGED = "Damaged integration record current.json; inspect the repository, then run nurelcode team reconcile --resolve damaged"

// Lands a reviewed candidate on the target branch: files first, then the ref by
// compare-and-swap. Every crash window either finishes or stops as a visible unknown
// intent; nothing is ever rolled back across a change someone else made.
export async function integrate(store, request, hooks = {}) {
  const input = checkedRequest(request)
  await runGit(store.workspace, ["check-ref-format", `refs/heads/${input.target}`])
    .catch(() => { throw new Error(`Invalid integration target branch ${input.target}`) })
  const ownership = { acquired: false }
  return withLock(lockFile(store), () => {
    ownership.acquired = true
    return watched(store, hooks.watchdogMs ?? INTEGRATION_WATCHDOG_MS, (run) => integrateLocked(store, input, hooks, run))
  }, { timeoutMs: hooks.lockMs ?? INTEGRATION_LOCK_MS, operation: "integrate", taskID: input.taskID,
    onWait: (wait) => logTeam(store.directory, { type: "integration-lock", phase: "waiting", task: input.taskID,
      target: input.target, waitedMs: wait.waitedMs, timeoutMs: wait.timeoutMs, ownerPID: wait.ownerPID, ownerHost: wait.ownerHost }),
  }).catch(async (error) => {
    // Only failure to acquire this lock is harmless contention. A timeout thrown
    // by code running under it may already have opened or advanced an intent.
    if (ownership.acquired || error.code !== "NUREL_LOCK_TIMEOUT" || error.lockFile !== lockFile(store)) throw error
    await logTeam(store.directory, { type: "integration-lock", phase: "queued", task: input.taskID,
      target: input.target, waitedMs: error.waitedMs, timeoutMs: error.timeoutMs })
    return { outcome: "busy", retryable: true, detail: `Merge lock wait exceeded ${Math.round(error.waitedMs)} ms${error.heldBy ? ` (held by ${error.heldBy})` : ""}; the request remains queued for retry` }
  })
}

async function integrateLocked(store, input, hooks, run) {
  const leftover = await openIntegration(store)
  if (leftover) {
    Object.assign(run, { intent: leftover, touched: leftover.phase !== "draining" })
    const recovered = await recover(store, leftover, hooks, false, run)
    if (recovered.outcome === "unknown" || recovered.outcome === "busy") return recovered
    Object.assign(run, { intent: undefined, touched: false })
  }
  const refusal = await candidateRefusal(store.workspace, input)
  if (refusal) return refusal
  const createdAt = Date.now()
  const intent = { version: 1, id: `int-${randomUUID().replaceAll("-", "")}`, taskID: input.taskID, target: input.target,
    old: input.base, new: input.candidate, phase: "draining", detail: null, createdAt, deadlineAt: createdAt + run.limitMs }
  // Publishing the intent closes tool admission in every root Instance at once. A
  // damaged claim refuses here, before any intent exists.
  await store.withStoreLock(async () => {
    if (run.expired) throw new Error("The merge was stopped by its watchdog before it opened an intent")
    if (await openIntegration(store)) throw new Error("Another integration opened under the integration lock")
    await claimRecords(store)
    await writeCurrent(store, intent)
    run.intent = intent
  }, { operation: "integration intent", taskID: input.taskID })
  await hooks.afterPhase?.("draining")
  // The caller's last chance to withdraw: an I/O check, then a metadata check under the
  // same lock that moves the intent past draining, so nothing changes in between. Team
  // records that stay locked stop the merge here too: nothing has changed yet.
  const stopped = await drain(store, hooks.drainMs).then((running) => running.length ? { outcome: "busy", detail: stillRunning(running) } : null, (error) => storeLocked(store, error))
    ?? await Promise.resolve().then(() => hooks.verify?.()).then(() => null, (error) => ({ outcome: "refused", detail: error.message }))
    ?? await store.withStoreLock(async (transaction) => {
      await requireOpen(store, run, intent)
      const blocked = await Promise.resolve().then(() => hooks.authorize?.(transaction)).then(() => null, (error) => error.message)
      if (!blocked) await writeCurrent(store, { ...intent, phase: "intent" })
      return blocked ? { outcome: "refused", detail: blocked } : null
    }, { operation: "integration start", taskID: input.taskID }).catch((error) => storeLocked(store, error))
  if (stopped) return finish(store, run, intent, "aborted", stopped.outcome, stopped.detail)
    .catch((error) => ({ intentID: intent.id, taskID: intent.taskID, outcome: stopped.outcome, detail: `${stopped.detail}. Its intent stays draining until the next tool or merge closes it (${error.message})` }))
  const started = { ...intent, phase: "intent" }
  await hooks.afterPhase?.("intent")
  const blocked = await checkoutRefusal(store.workspace, started)
  if (blocked) return finish(store, run, started, "aborted", blocked.outcome, blocked.detail, blocked.checkout)
  // read-tree checks every path before writing any, so a refusal changes nothing.
  const failed = await mutate(store, run, [...EXACT, "read-tree", "-m", "-u", started.old.commit, started.new.commit]).then(() => undefined, failure)
  if (failed !== undefined) {
    const state = await observe(store.workspace, started)
    if (state.at === "old") return finish(store, run, started, "aborted", "dirty", `Files are in the way of the candidate: ${failed}`)
    return markUnknown(store, run, started, `Updating the files failed and the checkout no longer matches the base: ${failed}. ${describe(state, started)}`)
  }
  const applied = await advance(store, run, started, { phase: "tree-updated" })
  await hooks.afterPhase?.("tree-updated")
  // update-ref compares the old commit, but cannot detect switching to
  // another branch at that commit or editing a candidate file after read-tree.
  const state = await observe(store.workspace, applied)
  const empty = applied.old.tree === applied.new.tree && state.at === "old"
  if (state.at !== "tree" && !empty)
    return markUnknown(store, run, applied, `${applied.target} could not be advanced after checkout. ${describe(state, applied)}`)
  return advanceRef(store, applied, hooks, run)
}

// Bounds one integration under the merge lock. Past limitMs (longer only while a git change runs)
// it stops waiting for the steps, closes their intent and returns, which releases the lock: a draining
// intent, or one whose git change never started, is aborted (nothing changed); one whose git change
// started becomes unknown, for the user to inspect. Stalled steps that wake later change nothing: every
// record write checks the open intent and its phase, and no git change starts once it has expired.
async function watched(store, limitMs, body) {
  const run = { limitMs, startedAt: Date.now(), intent: undefined, touched: false, git: 0, expired: false }
  const expiry = Promise.withResolvers()
  const timer = { handle: undefined }
  const check = () => {
    if (run.git && Date.now() < run.startedAt + limitMs + GIT_GRACE_MS) return void (timer.handle = setTimeout(check, 1000))
    run.expired = true
    expiry.resolve()
  }
  timer.handle = setTimeout(check, limitMs)
  const settled = await Promise.race([Promise.resolve().then(() => body(run)).then((value) => ({ value })), expiry.promise])
    .finally(() => clearTimeout(timer.handle))
  if (settled) return settled.value
  return expire(store, run)
}

async function expire(store, run) {
  const within = `The merge did not finish within ${duration(run.limitMs)}${run.git ? ` (git was still running ${duration(GIT_GRACE_MS)} later)` : ""}`
  const released = "its watchdog stopped it and released the merge lock"
  if (!run.intent) return { outcome: "aborted", detail: `${within}, before it opened an intent; ${released}; nothing was changed` }
  const result = (outcome, detail) => ({ intentID: run.intent.id, taskID: run.intent.taskID, outcome, detail })
  await logTeam(store.directory, { type: "note", from: "root", detail: `${within}; ${released} (integration ${run.intent.id} for ${run.intent.taskID})` })
  return store.withStoreLock(async () => {
    const open = await openIntegration(store)
    if (open?.id !== run.intent.id) return result("aborted", `${within}; ${released}; its intent had already been closed`)
    if (!run.touched) {
      const detail = `${within} (stalled while ${open.phase}); ${released}; nothing was changed`
      await close(store, { ...open, phase: "aborted", outcome: "aborted", detail, finishedAt: Date.now() })
      return result("aborted", detail)
    }
    const unknown = { ...open, phase: "unknown", detail: `${within} (stalled while ${open.phase}, after git started changing the checkout); ${released}.` }
    await writeCurrent(store, unknown)
    return result("unknown", unresolved(unknown))
  }, { operation: "integration watchdog", taskID: run.intent.taskID, timeoutMs: WATCHDOG_STORE_MS })
    .catch((error) => result(run.touched ? "unknown" : "aborted", `${within}; ${released}; its intent could not be closed (${error.message}) and is recovered by the next tool or merge`))
}

// A git change to the checkout or a ref: never started once the watchdog stopped the merge, and
// waited for by the watchdog while it runs.
async function mutate(store, run, args) {
  if (run.expired) throw new Error(`Integration ${run.intent?.id} was stopped by its watchdog before git ran`)
  run.touched = true
  run.git++
  return runGit(store.workspace, args).finally(() => run.git--)
}

// A wait for the team records that timed out stops a merge that is still draining, naming who holds
// them; any other error is the step's own.
function storeLocked(store, error) {
  if (error?.code !== "NUREL_LOCK_TIMEOUT" || error.lockFile !== path.join(store.directory, "locks", "store.lock")) throw error
  return { outcome: "busy", detail: `The team records stayed locked while the merge was draining (${error.message}); nothing was changed` }
}

// The open intent, if any. At most one exists: integrations are serialized and an
// unresolved one refuses the next.
export async function openIntegration(store) {
  const record = await store.records("integrations").read("current.json").catch((error) => {
    throw /^Corrupt JSON team record/.test(error.message) ? new Error(DAMAGED, { cause: error }) : error
  })
  if (!record || record.intent === null && record.version === 1) return undefined
  const intent = record.intent
  const object = (value) => OID.test(value?.commit ?? "") && OID.test(value?.tree ?? "")
  if (record.version !== 1 || intent?.version !== 1 || !/^int-[a-f0-9]{32}$/.test(intent.id ?? "") || !/^task-[a-f0-9]{32}$/.test(intent.taskID ?? "")
    || typeof intent.target !== "string" || !object(intent.old) || !object(intent.new) || !OPEN.has(intent.phase)
    || !Number.isSafeInteger(intent.createdAt) || intent.deadlineAt !== undefined && !Number.isSafeInteger(intent.deadlineAt))
    throw new Error(DAMAGED)
  return intent
}

// Recovers a crashed integration from what the repository shows, not from the phase
// it recorded. An unknown intent is only re-examined when the user asks (explicit).
export async function recoverIntegration(store, options = {}) {
  if (!await openIntegration(store)) return undefined
  return withLock(lockFile(store), async () => {
    const intent = await openIntegration(store)
    return intent && watched(store, options.watchdogMs ?? INTEGRATION_WATCHDOG_MS, (run) => {
      Object.assign(run, { intent, touched: intent.phase !== "draining" })
      return recover(store, intent, options, options.explicit === true, run)
    })
  }, { timeoutMs: options.timeoutMs ?? 30000, operation: "integration recovery" })
}

// The user's decision after inspecting an unknown integration: it is closed as resolved
// and git is never touched. "damaged" sets an unreadable record aside instead.
export async function resolveIntegration(store, intentID) {
  return withLock(lockFile(store), () => store.withStoreLock(async () => {
    if (intentID === "damaged") return setAside(store)
    const intent = await openIntegration(store)
    if (!intent || intent.id !== intentID) throw new Error(`Integration ${intentID} is not the open integration`)
    if (intent.phase !== "unknown") throw new Error(`Integration ${intentID} is still ${intent.phase}; only an unknown integration can be resolved`)
    const record = { ...intent, phase: "resolved", outcome: "resolved", detail: `Resolved by the user after: ${intent.detail}`, finishedAt: Date.now() }
    await close(store, record)
    return { intentID: record.id, taskID: record.taskID, outcome: "resolved", detail: record.detail }
  }), { timeoutMs: 30000, operation: "integration resolve" })
}

// Admits one main-tree tool execution unless an integration is open; the check and the
// claim happen under the same lock that publishes an intent. Every execution gets its
// own token, so two executions of one call identity (a session resumed in two
// processes) never share, overwrite or release each other's claim. call.args, the
// runtime's args object for the execution, lets the tool's own execute release it.
// A claim carrying this process's pid is live only while its execution here is unreleased
// (src/tool-executions.js), so a lost release cannot block integration until the process
// exits.
export async function claimTool(store, call) {
  if (![call?.sessionID, call?.callID, call?.tool].every((value) => typeof value === "string" && value)) throw new Error("Invalid tool claim")
  const token = randomUUID().replaceAll("-", "")
  // A claim published before a failed lock release is left unheld, so it reads as stale.
  return store.withStoreLock(async () => {
    const intent = await openIntegration(store)
    if (intent && !await expireDraining(store, intent)) return { intent }
    admitExecution(token, call, { claimed: true, release: () => releaseTool(store, token) })
    await store.records("integrations/claims").publish(`${token}.json`, { version: 1, token, pid: process.pid, ...processMark(), sessionID: call.sessionID, callID: call.callID, tool: call.tool, at: Date.now() })
    return { claimed: true, token }
  }).catch((error) => { dropExecution(token); throw error })
}

// Admits one main-tree tool execution without a claim, while the team records cannot be used: no
// integration can advance on them meanwhile, and one that opens once they can be used again waits
// for it as for a live claim. Released like a claim (releaseTool).
export function admitUnclaimed(call) {
  const token = randomUUID().replaceAll("-", "")
  admitExecution(token, call, { claimed: false, release: async () => dropExecution(token) })
  return { claimed: true, token }
}

// Releases exactly one execution's claim. Ownership leaves this process even if the
// unlink fails, so the record becomes stale rather than live forever.
export async function releaseTool(store, token) {
  if (!TOKEN.test(token ?? "")) throw new Error("Invalid tool claim token")
  if (runningExecution(token)?.claimed === false) {
    dropExecution(token)
    return
  }
  await store.withStoreLock(async () => {
    const folder = path.join(store.directory, "integrations", "claims")
    if (await realpath(folder).catch(() => folder) !== folder) throw new Error("Team claim folder escaped its workspace")
    await rm(path.join(folder, `${token}.json`), { force: true })
  }).finally(() => dropExecution(token))
}

async function recover(store, intent, hooks, explicit, run) {
  const result = (outcome, detail) => ({ intentID: intent.id, taskID: intent.taskID, outcome, detail })
  if (intent.phase === "unknown" && !explicit) return result("unknown", unresolved(intent))
  // Nothing touches git before phase intent, so a stopped drain changed nothing, even
  // if a live tool elsewhere is changing files right now.
  if (intent.phase === "draining") return finish(store, run, intent, "aborted", "aborted", "The integration stopped while waiting for running tools; nothing was changed")
  const running = await drain(store, hooks.drainMs)
  if (running.length) return result("busy", stillRunning(running))
  const state = await observe(store.workspace, intent)
  if (state.at === "old") return finish(store, run, intent, "aborted", "aborted", "The integration stopped before changing anything")
  if (state.at === "tree") return advanceRef(store, intent, hooks, run)
  if (state.at === "new") return finish(store, run, intent, "done", "merged", null)
  if (intent.phase === "unknown") return result("unknown", `${unresolved(intent)} Now: ${describe(state, intent)}`)
  return markUnknown(store, run, intent, `The integration stopped part way and the checkout matches neither the base nor the candidate. ${describe(state, intent)}`)
}

async function advanceRef(store, intent, hooks, run) {
  const failed = await mutate(store, run, ["update-ref", "-m", `nurel: integrate ${intent.taskID}`, `refs/heads/${intent.target}`, intent.new.commit, intent.old.commit]).then(() => undefined, failure)
  if (failed !== undefined) return markUnknown(store, run, intent, `The candidate's files are in place, but ${intent.target} could not be advanced from the base, so it was left alone: ${failed}`)
  const advanced = await advance(store, run, intent, { phase: "ref-updated" })
  await hooks.afterPhase?.("ref-updated")
  const state = await observe(store.workspace, advanced)
  if (state.at !== "new") return markUnknown(store, run, advanced, `${intent.target} was advanced, but the checkout no longer matches the candidate. ${describe(state, advanced)}`)
  return finish(store, run, advanced, "done", "merged", null)
}

// Object-level checks need no checkout state, so they refuse without an intent.
async function candidateRefusal(workspace, input) {
  if (await revision(workspace, `${input.base.commit}^{tree}`) !== input.base.tree) throw new Error("Integration base commit and tree do not match")
  const parents = await runGit(workspace, ["rev-list", "--parents", "-n", "1", input.candidate.commit]).then((bytes) => text(bytes).split(" ").slice(1), () => [])
  if (await revision(workspace, `${input.candidate.commit}^{tree}`) !== input.candidate.tree || parents.length !== 1 || parents[0] !== input.base.commit)
    return { outcome: "not-fast-forward", detail: `The candidate must be a single-parent commit on ${input.base.commit} with tree ${input.candidate.tree}` }
  const unsafe = await unsafeChange(workspace, input.base.commit, input.candidate.commit)
  if (unsafe) return { outcome: "unsafe", detail: unsafe }
}

// A second guard after the worktree helper: reserved state compares case-insensitively
// because APFS folds case, and a symlink target is walked through the candidate tree,
// resolving each component's real spelling, refusing any path through another link.
async function unsafeChange(workspace, base, candidate) {
  const fields = names(await runGit(workspace, ["diff-tree", "-r", "-z", "--no-abbrev", "--no-renames", base, candidate]))
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, mode, , blob] = fields[index].slice(1).split(" ")
    const name = fields[index + 1]
    if (reserved(name)) return `${name} is reserved repository or runtime state`
    const escape = mode === "120000" ? await escapingLink(workspace, candidate, name, blob) : undefined
    if (escape) return `${name} is a symlink that ${escape}`
  }
}

async function escapingLink(workspace, commit, name, blob) {
  const target = (await runGit(workspace, ["cat-file", "blob", blob])).toString("utf8")
  if (!target || target.includes("\0") || target.startsWith("/")) return "points to an absolute or empty path"
  const parts = path.posix.dirname(name).split("/").filter((part) => part !== ".")
  for (const part of target.split("/").filter((part) => part !== "" && part !== ".")) {
    if (part === "..") {
      if (!parts.length) return "points outside the workspace"
      parts.pop()
      continue
    }
    const entry = await treeEntry(workspace, commit, parts, part)
    // A path the candidate doesn't track may still be an untracked link in the checkout.
    const link = entry ? entry.mode === "120000" : await lstat(path.join(workspace, ...parts, part)).then((info) => info.isSymbolicLink(), () => false)
    if (link) return "passes through another symlink"
    parts.push(entry?.name ?? part)
    if (reserved(parts.join("/"))) return "points into reserved state"
  }
}

// The candidate's entry for part in the folder parts, matched as APFS matches names.
async function treeEntry(workspace, commit, parts, part) {
  const listing = names(await runGit(workspace, ["--literal-pathspecs", "ls-tree", "-z", commit, ...(parts.length ? ["--", `${parts.join("/")}/`] : [])]))
  const entries = listing.map((entry) => ({ mode: entry.slice(0, entry.indexOf(" ")), name: path.posix.basename(entry.slice(entry.indexOf("\t") + 1)) }))
  return entries.find((entry) => entry.name === part) ?? entries.find((entry) => fold(entry.name) === fold(part))
}

// The main checkout may hold the user's or main's own uncommitted work. Like git's own fast-forward
// (a two-way read-tree), a merge leaves every path the candidate does not change exactly as it is,
// staged or not, and refuses only work on the candidate's paths, or an untracked file where the
// candidate adds one. Nothing here ever stashes, resets or commits that work.
async function checkoutRefusal(workspace, intent) {
  const state = await observe(workspace, intent)
  if (state.branch !== `refs/heads/${intent.target}`) return { outcome: "wrong-branch", detail: `The checkout is on ${state.branch ?? "a detached HEAD"}, not ${intent.target}` }
  if (state.ref !== intent.old.commit) return { outcome: "moved", detail: `${intent.target} is at ${state.ref}, not the reviewed base ${intent.old.commit}` }
  if (state.operation) return { outcome: "dirty", checkout: { kind: "operation", operation: state.operation, files: [], count: 0 },
    detail: `A Git ${state.operation} is in progress in the main checkout. Integration waits for the user to finish or abort it.` }
  if (state.hidden) return { outcome: "dirty", detail: "Some tracked files are marked assume-unchanged or skip-worktree (for example by a sparse checkout); integration needs every file visible" }
  if (state.unmerged) return { outcome: "dirty", detail: "The main checkout has unresolved merge conflicts; they are resolved first, then the task merges" }
  const local = await localOverlap(workspace, intent.new.commit)
  if (local.overlap.length) return { outcome: "dirty", detail: `${local.overlap.slice(0, 5).join(", ")}${local.overlap.length > 5 ? ` and ${local.overlap.length - 5} more` : ""} ${local.overlap.length === 1 ? "has" : "have"} uncommitted changes in the main checkout, and this task changes ${local.overlap.length === 1 ? "it" : "them"} too; once ${local.overlap.length === 1 ? "that change is" : "those changes are"} committed, stashed or reverted, the task merges` }
  if (state.edited) return { outcome: "dirty", detail: `${state.edited} differs from the base by content (an edit git's stat cache does not show, or a filter or line-ending conversion integration cannot prove); commit or restore it, then integrate again` }
  if (state.at !== "old") return { outcome: "dirty", detail: "The main checkout's index or files for this task's paths differ from the base; commit or restore them, then integrate again" }
  if (local.untracked.length) return { outcome: "dirty", detail: `This task adds ${local.untracked.slice(0, 5).join(", ")}${local.untracked.length > 5 ? ` and ${local.untracked.length - 5} more` : ""}, which ${local.untracked.length === 1 ? "exists" : "exist"} untracked in the main checkout and would be overwritten; once ${local.untracked.length === 1 ? "it is" : "they are"} moved or deleted, the task merges` }
}

// The checkout's own uncommitted work as it meets a candidate (a single-parent commit): tracked
// paths whose index entry differs from HEAD or whose file differs from the index, which the
// candidate also changes (overlap), and paths the candidate adds that already exist untracked,
// ignored or as a file in the way (untracked). Any other local change is the user's to keep.
export async function localOverlap(workspace, candidate) {
  const fields = names(await runGit(workspace, ["diff-tree", "-r", "-z", "--no-abbrev", "--no-renames", `${candidate}^`, candidate]))
  const changes = Array.from({ length: Math.floor(fields.length / 2) }, (_, index) => ({ name: fields[index * 2 + 1], added: fields[index * 2].slice(1).startsWith("000000 "),
    deleted: fields[index * 2].split(" ")[1] === "000000" }))
  const local = new Set([...names(await runGit(workspace, [...EXACT, "--no-optional-locks", "diff", "--cached", "--name-only", "-z", "--no-renames", "--no-ext-diff", "HEAD"])),
    ...names(await runGit(workspace, [...EXACT, "--no-optional-locks", "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff"]))])
  // A case-only rename adds a path a case-folding disk finds as the one it deletes: that file is the
  // candidate's own to replace, never one in its way.
  const renamed = new Set(changes.filter((change) => change.deleted).map((change) => fold(change.name)))
  const present = await Promise.all(changes.map((change) => change.added && !local.has(change.name) && !renamed.has(fold(change.name))
    ? lstat(path.join(workspace, change.name)).then(() => true, (error) => error.code === "ENOTDIR") : false))
  return { overlap: changes.filter((change) => local.has(change.name)).map((change) => change.name).sort(),
    untracked: changes.filter((_, index) => present[index]).map((change) => change.name).sort() }
}

// The facts recovery decides from: branch, target ref, and the index entries and files of the
// paths the candidate changes, at the base or at the candidate. Other paths may hold the user's
// uncommitted work, which every phase leaves alone. assume-unchanged and skip-worktree entries
// hide edits from diff, so any such flag means the files cannot be verified. Every file the
// candidate changes is also proven by content, so a stat-hidden edit is never overwritten or
// mistaken for a finished step.
async function observe(workspace, intent) {
  const ref = await revision(workspace, `refs/heads/${intent.target}^{commit}`)
  const hidden = names(await runGit(workspace, [...EXACT, "ls-files", "-v", "-z"])).some((entry) => /^[a-zS] /.test(entry))
  const unmerged = names(await runGit(workspace, ["ls-files", "-u", "-z"])).length > 0
  const changes = await changedEntries(workspace, intent)
  const paths = new Set(changes.map((change) => change.name))
  const touched = (bytes) => names(bytes).some((name) => paths.has(name))
  const diff = (args) => runGit(workspace, [...EXACT, "--no-optional-locks", "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", ...args]).then(touched)
  const unstaged = await diff([])
  const branch = await runGit(workspace, ["symbolic-ref", "-q", "HEAD"]).then(text, () => null)
  const on = branch === `refs/heads/${intent.target}` && !hidden && !unmerged && !unstaged
  const at = !on ? null
    : ref === intent.old.commit && !await diff(["--cached", intent.old.commit]) ? "old"
    : ref === intent.old.commit && !await diff(["--cached", intent.new.commit]) ? "tree"
    : ref === intent.new.commit && !await diff(["--cached", intent.new.commit]) ? "new" : null
  // Before the update, files the candidate adds may legitimately be absent or untracked
  // (read-tree refuses to overwrite those); after it, deletions must really be gone.
  const side = at === "old" ? "old" : at === null ? null : "new"
  const edited = side ? await differingPath(workspace, changes.filter((change) => side === "new" || change.old.mode !== "000000").map((change) => ({ name: change.name, ...change[side] }))) : undefined
  const operation = await checkoutOperation(workspace)
  return { branch, ref, hidden, unmerged, unstaged, edited, operation, at: edited || operation ? null : at }
}

// Staging the last conflict clears ls-files -u while the Git operation still
// owns the checkout. Linked worktrees each have a different Git directory.
const OPERATIONS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"],
  ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["sequencer", "sequence"]]

export async function checkoutOperation(workspace) {
  const markers = await readdir(text(await runGit(workspace, ["rev-parse", "--absolute-git-dir"])))
  return OPERATIONS.find(([marker]) => markers.includes(marker))?.[1]
}

async function changedEntries(workspace, intent) {
  const fields = names(await runGit(workspace, ["diff-tree", "-r", "-z", "--no-abbrev", "--no-renames", intent.old.commit, intent.new.commit]))
  const changes = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode, newMode, oldBlob, newBlob] = fields[index].slice(1).split(" ")
    changes.push({ name: fields[index + 1], old: { mode: oldMode, blob: oldBlob }, new: { mode: newMode, blob: newBlob } })
  }
  return changes
}

async function drain(store, limitMs = 30000) {
  const deadline = Date.now() + limitMs
  for (;;) {
    const running = [...await liveClaims(store), ...runningExecutions().filter((execution) => !execution.claimed)]
    if (!running.length || Date.now() >= deadline) return running
    await delay(50)
  }
}

// Claims whose tool may still be running. A claim is reclaimed only on evidence that its tool
// stopped: its process exited, or this process released the execution and lost only the unlink
// (or the pid was reused). Unclaimed executions here are released only by their tools.
async function liveClaims(store) {
  const { live, reclaimed } = await store.withStoreLock(async () => {
    const live = []
    const reclaimed = []
    for (const claim of await claimRecords(store)) {
      if (claim.pid === process.pid ? runningExecution(claim.token) : alive(claim.pid, undefined, claim)) {
        live.push(claim)
        continue
      }
      await rm(path.join(store.directory, "integrations", "claims", `${claim.token}.json`), { force: true })
      reclaimed.push(claim)
    }
    return { live, reclaimed }
  })
  for (const claim of reclaimed)
    await logTeam(store.directory, { type: "note", from: "root", detail: `Released the main-tree claim of ${claim.tool} (${claim.sessionID}): ${claim.pid === process.pid ? "no execution in this NurelCode process holds it (a lost release, or the reused pid of a process that exited)" : `NurelCode process ${claim.pid}, which held it, has exited`}` })
  return live
}

// Every claim is validated before any is judged stale: a damaged record stops the
// integration and stays for the user to inspect, never read as a dead process.
async function claimRecords(store) {
  const claims = store.records("integrations/claims")
  const found = []
  for (const name of await claims.list({ namesOnly: true })) {
    const claim = await claims.read(name)
    if (!claim) continue
    if (claim.version !== 1 || !TOKEN.test(claim.token ?? "") || name !== `${claim.token}.json` || !Number.isSafeInteger(claim.pid) || claim.pid <= 0
      || ![claim.sessionID, claim.callID, claim.tool].every((value) => typeof value === "string" && value) || !Number.isFinite(claim.at))
      throw new Error(`Damaged tool claim ${path.join(store.directory, "integrations", "claims", name)}; if no tool is running, remove it, then integrate again`)
    found.push(claim)
  }
  return found
}

async function advance(store, run, intent, change) {
  const next = { ...intent, ...change }
  await store.withStoreLock(async () => {
    await requireOpen(store, run, intent)
    await writeCurrent(store, next)
  }, { operation: `integration ${change.phase}`, taskID: intent.taskID })
  return next
}

async function markUnknown(store, run, intent, detail) {
  await advance(store, run, intent, { phase: "unknown", detail })
  return { intentID: intent.id, taskID: intent.taskID, outcome: "unknown", detail }
}

// The final record is published before the open intent clears, so a broker that
// crashed mid-integration can still learn how its task ended.
async function finish(store, run, intent, phase, outcome, detail, checkout) {
  const record = { ...intent, phase, outcome, detail, finishedAt: Date.now(), ...(checkout ? { checkout } : {}) }
  await store.withStoreLock(async () => {
    await requireOpen(store, run, intent)
    await close(store, record)
  }, { operation: "integration finish", taskID: intent.taskID })
  return { intentID: record.id, taskID: record.taskID, outcome, detail, ...(checkout ? { checkout } : {}) }
}

// Only a step its watchdog has not stopped, that still owns the open intent in the phase it last wrote,
// may move or close it: a watchdog or a tool admission may have closed it, or marked it unknown, while
// that step stalled.
async function requireOpen(store, run, intent) {
  if (run.expired) throw new Error(`Integration ${intent.id} was stopped by its watchdog`)
  const open = await openIntegration(store)
  if (open?.id !== intent.id || open.phase !== intent.phase) throw new Error(`Integration ${intent.id} is no longer the open intent in phase ${intent.phase}`)
}

// Publishes the final record, then clears the open intent, under the store lock the caller holds.
async function close(store, record) {
  const records = store.records("integrations")
  if (!await records.read(`${record.id}.json`)) await records.publish(`${record.id}.json`, record)
  await writeCurrent(store, null)
}

// When a draining intent stops itself: its own deadline, or, for an intent written before intents
// carried one, its age past the watchdog's bound.
export function drainingDeadline(intent) {
  return intent.deadlineAt ?? intent.createdAt + INTEGRATION_WATCHDOG_MS
}

// A draining intent past its deadline belongs to a merge whose holder stalled where even its own
// watchdog could not close it. Draining changes nothing in git, and the holder moves past draining only
// under the store lock the caller holds, after checking the intent is still open, so closing it here
// is safe; the holder's next step then finds it closed. Resolves whether it closed it.
async function expireDraining(store, intent, now = Date.now()) {
  if (intent.phase !== "draining" || !(now >= drainingDeadline(intent))) return false
  const detail = `Stopped after draining for ${duration(now - intent.createdAt)}, past its deadline ${new Date(drainingDeadline(intent)).toISOString()}: the merge stalled before changing anything; nothing was changed`
  await close(store, { ...intent, phase: "aborted", outcome: "aborted", detail, finishedAt: now })
  await logTeam(store.directory, { type: "note", from: "root", detail: `Closed integration ${intent.id} for ${intent.taskID}: ${detail}` })
  return true
}

// Why main-tree tools wait: which merge, for which task, in which phase and for how long, when it stops
// by itself, and what holds the merge lock (lockError: the last wait for it that timed out).
export function integrationBusy(intent, lockError, now = Date.now()) {
  const ends = intent.phase === "draining" ? `it cancels itself at ${new Date(drainingDeadline(intent)).toISOString()}`
    : "git is changing the checkout; its watchdog marks it for inspection if git stalls"
  const holder = lockError?.code === "NUREL_LOCK_TIMEOUT" && lockError.heldBy ? ` The merge lock is held by ${lockError.heldBy}${lockError.operation ? ` (${lockError.operation})` : ""}`
    + `${Number.isSafeInteger(lockError.heldSince) ? ` since ${new Date(lockError.heldSince).toISOString()} (${duration(now - lockError.heldSince)})` : ""}.` : ""
  return `A coder's work is being merged into the main checkout: integration ${intent.id} for ${intent.taskID} has been ${intent.phase} for ${duration(now - intent.createdAt)}; ${ends}.${holder} Try again in a moment.`
}

async function setAside(store) {
  if (await openIntegration(store).then(() => true, () => false)) throw new Error("The integration record is not damaged; resolve an unknown integration by its id")
  const folder = path.join(store.directory, "integrations")
  if (await realpath(folder) !== folder) throw new Error("Team integration folder escaped its workspace")
  const kept = `current.json.damaged-${Date.now()}`
  await rename(path.join(folder, "current.json"), path.join(folder, kept))
  await writeCurrent(store, null)
  return { outcome: "resolved", detail: `The damaged record was kept as ${path.join(folder, kept)}` }
}

function writeCurrent(store, intent) {
  return store.records("integrations").write("current.json", { version: 1, intent })
}

function checkedRequest(request) {
  const object = (value) => ({ commit: value?.commit, tree: value?.tree })
  const input = { taskID: request?.taskID, target: request?.target, base: object(request?.base), candidate: object(request?.candidate) }
  if (!/^task-[a-f0-9]{32}$/.test(input.taskID ?? "") || typeof input.target !== "string" || !input.target || input.target.startsWith("-")
    || ![input.base, input.candidate].every((value) => typeof value.commit === "string" && OID.test(value.commit) && typeof value.tree === "string" && OID.test(value.tree)))
    throw new Error("Invalid integration request")
  return input
}

function reserved(name) {
  return RESERVED.has(fold(name.split("/")[0]))
}

function fold(name) {
  return name.normalize("NFC").toLowerCase()
}

// Each running tool with its session and age, and what lets the merge go ahead. A claim of another
// process is that process's to judge; it is released when its tool finishes or the process exits.
function stillRunning(claims, now = Date.now()) {
  return `Main-tree tools are still running: ${claims.map((claim) => `${claim.tool} (${claim.sessionID}, ${progress(claim, now)})`).join("; ")}`
}

function progress(claim, now) {
  const started = `started ${duration(now - claim.at)} ago`
  if (claim.pid !== undefined && claim.pid !== process.pid) return `${started} in NurelCode process ${claim.pid}; released once that tool finishes or that process exits`
  const interruptedAt = runningExecution(claim.token)?.interruptedAt
  if (interruptedAt === undefined) return `${started}; the merge goes ahead once it finishes`
  return `${started}, interrupted ${duration(now - interruptedAt)} ago: an interrupted ${claim.tool} may still be running; its claim frees when it finishes, or when NurelCode restarts (/restart keeps the session)`
}

export function unresolved(intent) {
  return `Integration ${intent.id} for ${intent.taskID} is unresolved: ${intent.detail} Inspect the repository, then run nurelcode team reconcile (or nurelcode team reconcile --resolve ${intent.id} to abandon it).`
}

function describe(state, intent) {
  if (state.operation) return `A Git ${state.operation} is in progress in the main checkout. Leave it to the user and reconcile after it ends.`
  return `Found branch ${state.branch ?? "detached HEAD"}, ${intent.target} at ${state.ref}, ${state.unstaged ? "modified" : "unmodified"} files on the candidate's paths${state.unmerged ? " (unresolved conflicts)" : ""}${state.hidden ? " (some hidden by assume-unchanged or skip-worktree)" : ""}${state.edited ? ` (${state.edited} differs by content)` : ""}; base ${intent.old.commit} (tree ${intent.old.tree}), candidate ${intent.new.commit} (tree ${intent.new.tree}).`
}

function failure(error) {
  return (error.stderr?.toString() || error.message).trim().slice(0, 500)
}

function revision(workspace, spec) {
  return runGit(workspace, ["rev-parse", "--verify", "-q", spec]).then(text, () => null)
}

function lockFile(store) {
  return path.join(store.directory, "locks", "integration.lock")
}

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const names = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
