import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import { lstat, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { alive, HOST, isBootID, machineOf, otherBoot, processMark, provenHere, thisMachine, withLock } from "./lock.js"
import { readTaskBase } from "./team-base-record.js"
import { checkoutMatchesTree } from "./team-content-proof.js"
import { commitIdentity } from "./git-identity.js"
import { openIntegration } from "./team-integrate.js"
import { openTaskRebase, readRebaseOperation, resumableRebase } from "./team-rebase-record.js"
import { ownCheckout, rebaseGitOutcome } from "./team-conflict-git.js"
import { createReviewExecution } from "./team-review-execution.js"
import { createTaskRunner } from "./team-runner.js"
import { described, ignoredOutput, isGodotImportSidecar, matchesArtifact, validateArtifacts, verifyArtifactPaths } from "./team-artifacts.js"
import { processGroupGone, validCommandResult } from "./team-command.js"
import { reviewCheckIdentity, validateReviewCheck } from "./team-review-checks.js"
import { readGateEnvironment } from "./team-gate-environment.js"
import { readReview } from "./team-review-record.js"
import { readTaskApproval } from "./team-approval.js"
import { runGit, taskScratch, verifyPinnedCandidate, worktrees } from "./team-worktree.js"
import { parkWorktree, pruneWarmWorktrees } from "./team-warm.js"
import { setAsideCommand } from "./team-store.js"
import { markedProcesses, projectKey, readMarker } from "./services.js"
import { stopLeftovers } from "./team-services.js"
import { workingIn } from "./processes.js"
import { logTeam } from "./team-log.js"
import { ENDED } from "./task-states.js"

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const fields = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
const git = (directory, args) => runGit(directory, ["-c", "core.fileMode=true", "-c", "core.excludesFile=/dev/null", ...args])
const info = (directory) => lstat(directory).catch((error) => { if (error.code === "ENOENT") return; throw error })
// What retires a retained task once its reason is resolved: every launch retires what it can
// (retireWorktrees), and prune does at once.
const retry = (task) => `NurelCode retires it at its next launch, or run nurelcode team prune --task ${task.id}`

// Cleanup grants no execution authority. Terminal tasks cannot admit another
// input, and the receipt binds the exact actor records observed before removal.
// Integration and task-rebase locks exclude cooperating Git operations.
// retainBusy: a checkout this project's processes still run in once its agents' leftovers were
// stopped retains the task (the launch's retention), rather than being removed unparked.
// beforeRemove(resource) runs, awaited, just before a present checkout is changed (its artifacts
// cleared, then parked or removed); one answering false retains the task with the checkout as it is.
// afterRemove(resource) runs once it went.
// busyUnknown: why it cannot be told this time whether a process works in the task's checkouts
// (retireWorktrees). Every check still runs, noting each record from before boot identity it looks at
// (bootWitness), and the task is retained with that reason before anything changes.
export async function cleanupTask(store, taskID, { settled, dryRun = false, deleteBranches = false, beforeRemove, afterRemove, park = true, retainBusy = false, busyUnknown } = {}) {
  if (!/^task-[a-f0-9]{32}$/.test(taskID ?? "")) throw new Error("Invalid cleanup task ID")
  // A task whose records moved to ended/ (src/team-record-archive.js) was cleaned up long before.
  if (await store.records("ended-tasks").read(`${taskID}.json`))
    return { taskID, state: (await store.task(taskID)).state, dryRun, status: "done", detail: "cleaned up earlier; its records are archived" }
  // A dry run writes nothing, not a lock file either. It takes none of cleanup's locks, which keep a
  // merge, a private rebase or another cleanup from changing what this one is about to change, and a
  // dry run changes nothing; it reads the records through the store's lock-free reads (readOnly
  // transactions), which see them as consistently as a locked read. Its plan is a look at one moment,
  // as any status is.
  const guarded = (lock, action) => dryRun ? action() : withLock(path.join(store.directory, "locks", lock), action, { timeoutMs: 15000 })
  const read = (action) => store.withStoreLock(action, dryRun ? { readOnly: true } : {})
  return guarded("integration.lock", () => guarded(`rebase-${taskID}.lock`, async () => {
    const task = await store.task(taskID)
    if (!ENDED.has(task.state)) throw new Error(`Task ${task.id} is ${task.state}; cancel resumable work before pruning`)
    const witness = bootWitness(store, { dryRun })
    // Before any check can refuse, one look notes every record of the task from before boot identity
    // (openRebases, noteLegacy), so that a single restart retires them all. Each open private rebase is
    // closed, or keeps the task, once every other check holds.
    const rebases = await openRebases(store, task, witness)
    await noteLegacy(store, task, witness)
    await drained(store, task, witness, rebases)
    const bindings = await read(() => bindingRecords(store, task))
    const source = await cleanupSource(store, task, witness, read)
    const live = rebases.find((item) => !item.gone)
    if (live) throw new Error(live.reason)
    witness.seal()
    if (!isDeepStrictEqual(await read(async () => bindingRecords(store, await store.task(taskID))), bindings)) throw new Error(`Task cleanup sources changed during inspection; ${retry(task)}`)
    const records = store.records("cleanup")
    const previous = await records.read(`${task.id}.json`)
    if (previous) validateReceipt(previous, task, bindings)
    if (previous && !isDeepStrictEqual(previous.core.resources, source.resources)) throw new Error("Cleanup resource plans differ from frozen task/review identities")
    // A receipt keeps its stop proofs only while each still holds as cleanup judges stops now: a proof
    // an earlier version accepted and this one does not (a look at what ran, a same-boot owner that
    // ended) leaves the task's actors to be judged again, and the receipt takes their new proofs.
    const proven = previous?.core.observations.every((item) => item.mode === "original-native-final" || item.mode === proof(source.actors.find((actor) => actor.id === item.id)))
    const observations = []
    if (!proven) {
      // Native work has stopped once its harness confirmed it, or once its owner is gone (cleanupSource).
      for (const actor of source.actors) {
        const stopped = durablyStopped(actor)
        if (!stopped && !actor.gone) {
          const owner = await stillRuns(actor.owner, task, actor.completed ? "that process ends" : "it confirms the work stopped", actor.witnessed)
          if (!settled || !actor.completed) throw new Error(`${actor.id}: native work is unconfirmed; ${owner}`)
          if (actor.owner.pid !== process.pid && alive(actor.owner.pid)) throw new Error(`${actor.id}: another native owner is still live; ${owner}`)
          await settled(actor)
        }
        observations.push({ id: actor.id, directory: actor.directory, sessionID: actor.sessionID, inputID: actor.input?.id ?? null,
          inputDigest: actor.input?.digest ?? null, assistantID: actor.input?.assistantID ?? null,
          ...(actor.nativeRootID && actor.nativeRootID !== actor.input?.messageID ? { nativeUserID: actor.nativeRootID } : {}),
          mode: proof(actor) ?? "original-native-final", checkedAt: Date.now() })
      }
    }
    const resources = previous?.core.resources ?? source.resources
    // A dry run plans each open private rebase's close as a real cleanup would settle it (settleRebase),
    // and the writer checkout of one put back as such: a real cleanup puts it back before inspecting it.
    const planned = dryRun ? await Promise.all(rebases.map(async (item) => ({ operation: item.operation,
      action: (await settleRebase(store, task, item.operation, true)).action === "restore" ? "restore" : "close" }))) : []
    const restoring = planned.find((item) => item.action === "restore")?.operation
    // Inspect every checkout before removing any. Unexpected edits, hidden
    // index flags, ignored files and foreign registrations retain the whole set.
    const inspect = async () => {
      const plans = []
      for (const resource of resources) plans.push(restoring && resource.directory === task.worktree
        ? { directory: resource.directory, action: "restore", commit: restoring.core.writerBefore.commit }
        : await inspectCheckout(store, resource, previous, task))
      return { taskID, state: task.state, dryRun, status: dryRun ? "planned" : "prepared", worktrees: plans,
        branch: await branchPlan(store, task, source.writerCommit, deleteBranches) }
    }
    if (dryRun) return { ...await inspect(), ...planned.length ? { rebases: planned.map((item) => ({ id: item.operation.id, phase: item.operation.phase, action: item.action })) } : {} }
    if (busyUnknown) throw new Error(`${busyUnknown}, so they stay until a launch can tell; ${retry(task)}`)
    const core = proven ? previous.core : { version: 1, taskID, taskDigest: recordDigest(task), sourceDigest: recordDigest(bindings), resources, observations, createdAt: Date.now() }
    let receipt = previous ? { ...previous, core, digest: recordDigest(core) } : { version: 1, core, digest: recordDigest(core), status: "prepared", removed: [], removing: null, branchDeleted: false, updatedAt: Date.now() }
    const save = async (change) => store.withStoreLock(async () => {
      if (!isDeepStrictEqual(await bindingRecords(store, await store.task(taskID)), bindings)) throw new Error(`Task cleanup actor records changed; ${retry(task)}`)
      await drained(store, task, witness, rebases)
      receipt = { ...receipt, ...change, updatedAt: Date.now() }
      await records.write(`${taskID}.json`, receipt)
    })
    await save({ status: "prepared", detail: null })
    try {
      // What the task's agents left running stops before its checkouts are inspected, so nothing
      // writes into one between its check and its park; one that this project's processes still
      // run in is removed, never parked (src/team-services.js).
      const busy = await stopLeftovers(store, { ended: [task], retiring: resources.map((resource) => ({ directory: resource.directory, task, park: park && resource.branch !== null })) })
      if (retainBusy && busy.size) throw new Error(`${[...busy.values()].join("; ")} still runs in its checkouts; retained until it ends, then ${retry(task)}`)
      // Its open private rebases close before its checkouts are inspected: one still in progress, or
      // whose branch moved off its target, puts the branch back first (settleRebase).
      const closed = []
      for (const item of rebases) closed.push(await closeRebase(store, task, item.operation))
      // Persist native settlement before physical preflight. An unexpected file
      // still prevents all removal, but resolving it can then be retried offline.
      const plan = await inspect()
      for (const resource of resources) {
        const current = await inspectCheckout(store, resource, receipt, task)
        if (current.action === "absent") {
          if (receipt.removing === resource.directory) await save({ removed: [...new Set([...receipt.removed, resource.directory])], removing: null })
          continue
        }
        await save({ status: "removing", removing: resource.directory })
        // What runs on the checkout goes first, awaited, before anything in it changes: the runtime's
        // file search of its Instance watches the checkout and reads its Git status, and must stop
        // before the checkout is cleared, parked or removed (the runtime's own worktree removal
        // disposes the Instance before it removes, too).
        if (await beforeRemove?.(resource) === false) throw new Error(`${resource.directory} is still in use by the runtime; retained until it lets go, then ${retry(task)}`)
        // The writer checkout becomes its coder's warm worktree when it can (src/team-warm.js), unless
        // its branch moved on: the warm worktree is recorded at the task's commit. Otherwise only
        // frozen, verified disposable artifact paths may be cleared. Never use worktree remove --force
        // or a repository-wide clean/prune.
        const parked = park && resource.branch !== null && current.commit === resource.commit && !busy.has(resource.directory) && await parkWorktree(store, task, resource, current.artifacts).catch(() => false)
        if (!parked) {
          for (const artifact of current.artifacts) await rm(path.join(resource.directory, artifact), { recursive: true, force: true })
          await inspectCheckout(store, resource, receipt, task)
          await git(store.workspace, ["worktree", "remove", resource.directory])
        }
        await afterRemove?.(resource)
        await save({ removed: [...new Set([...receipt.removed, resource.directory])], removing: null })
      }
      // Its coder's scratch folder goes with its checkouts: nothing in it was ever its candidate.
      await rm(taskScratch(task), { recursive: true, force: true })
      const branch = deleteBranches && plan.branch.action === "delete" ? await branchPlan(store, task, source.writerCommit, true) : plan.branch
      if (branch.action === "delete") {
        await git(store.workspace, ["update-ref", "-d", branch.ref, branch.commit])
        await save({ branchDeleted: true })
      }
      await store.archiveEnded(taskID)
      await save({ status: "done", removing: null })
      return { ...plan, status: "done", branch: { ...branch, action: branch.action === "delete" ? "deleted" : branch.action }, ...closed.length ? { rebases: closed } : {} }
    } catch (error) {
      await save({ status: "retained", detail: error.message.slice(0, 2000) }).catch(() => {})
      throw error
    }
  }))
}

export async function pruneTeamTasks(store, options = {}) {
  const named = options.taskID ? await store.task(options.taskID).catch(() => undefined) : undefined
  // A named task whose record cannot be read is set aside (src/team-store.js setAsideTask): it stops
  // the team from starting, and can keep a running NurelCode from taking up agent changes.
  if (options.taskID && !named) {
    const aside = await store.setAsideTask(options.taskID, { dryRun: options.dryRun })
    return [{ taskID: options.taskID, dryRun: Boolean(options.dryRun), status: options.dryRun ? "planned" : "set aside",
      detail: `its record could not be read (${aside.reason}); ${options.dryRun ? "it would be kept" : "kept"} as ${aside.target}` }]
  }
  // Without one, every ended task that reads is pruned, and each record that cannot be read is named
  // with the command that sets it aside.
  const listed = named ? { tasks: [named], damaged: [] } : await store.taskRecords()
  // Tasks whose records are archived were cleaned up long ago: only a named one is reported.
  const archived = new Set(await store.records("ended-tasks").list({ namesOnly: true }))
  const results = []
  for (const task of named ? [named] : listed.tasks.filter((task) => ENDED.has(task.state) && !archived.has(`${task.id}.json`)))
    results.push(await cleanupTask(store, task.id, options).catch((error) => ({ taskID: task.id, state: task.state, status: "retained", detail: error.message })))
  return [...results, ...listed.damaged.map((item) => ({ taskID: item.name, status: "damaged",
    detail: `its record could not be read (${item.reason}); set it aside with ${setAsideCommand(item.name)}` }))]
}

/**
 * The launch's retention, in the background once its UI is up (src/cli.js): the runtime walks every
 * git worktree of the project at each start, so the checkouts nothing needs go. Each ended task with a
 * checkout left (its writer checkout, reviews and approval checks) is retired as nurelcode team prune
 * retires it, its writer checkout parked as its coder's warm worktree when that coder is on the team
 * (coders) and has none; the warm worktrees of agents no longer coding are removed. Every check of
 * cleanupTask and pruneWarmWorktrees holds (agents confirmed stopped, nothing in a checkout beyond what
 * its task allows, so no uncommitted work); a checkout any process works in (a terminal's shell too),
 * or one this project's processes still run in, stays for a later launch. A look at what works where
 * that cannot be had (working rejects: a process whose files cannot be read may work in any folder)
 * leaves every checkout unknown: none is retired or parked that launch, though each ended task's
 * checks still run, so the records they look at are noted (bootWitness). What was retired is a note
 * in the team log. Resolves { tasks, warm }: each task's or warm worktree's outcome, as team prune
 * reports them.
 */
export async function retireWorktrees(store, { coders, working = workingIn, marked = markedProcesses }) {
  const registered = (await worktrees(store.workspace)).map((entry) => entry.directory)
  const owners = await Promise.all(registered.map((directory) => checkoutTask(store, directory)))
  const ended = (await Promise.all([...new Set(owners.filter(Boolean))].map((id) => store.task(id).catch(() => undefined)))).filter((task) => task && ENDED.has(task.state))
  const checkouts = (task) => registered.filter((_, index) => owners[index] === task.id)
  const warm = registered.filter((directory) => path.dirname(directory) === path.join(store.workspace, ".nurel", "warm") && !coders.includes(path.basename(directory)))
  const folders = [...ended.flatMap(checkouts), ...warm]
  const linked = folders.length ? await checkoutLinks(store, ended, checkouts, warm, marked) : new Map()
  const uncertain = new Map()
  const busy = folders.length ? await working(folders, { linked, uncertain }).catch((error) => error) : new Map()
  const unknown = busy instanceof Error ? `Which processes work in its checkouts could not be told (${busy.message})` : undefined
  if (unknown) await logTeam(store.directory, { type: "note", from: "root", detail: `No checkout was retired at this launch: which processes work in them could not be told (${busy.message})` }).catch(() => undefined)
  // One task at a time: each holds the integration lock while it is retired. cleanupTask binds a
  // task's writer, review, and carry checkouts under one atomic cleanup receipt, so uncertainty on
  // any checkout of a task retains that task's checkouts together while sibling tasks and warm
  // worktrees in the batch remain eligible.
  const tasks = await ended.reduce(async (done, task) => {
    const prior = await done
    const owned = checkouts(task)
    if (!unknown && owned.some((directory) => busy.has(directory))) {
      return [...prior, { taskID: task.id, state: task.state, status: "retained", detail: `a process works in ${owned.filter((directory) => busy.has(directory)).join(", ")}` }]
    }
    const localReason = unknown ? undefined : owned.map((directory) => uncertain.get(directory)).find(Boolean)
    const localUnknown = localReason ? `Which processes work in its checkouts could not be told (${localReason})` : undefined
    if (localUnknown) await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Checkout was not retired at this launch: which processes work in it could not be told (${localReason})` }).catch(() => undefined)
    const result = await cleanupTask(store, task.id, { park: coders.includes(task.agent), retainBusy: true, busyUnknown: unknown ?? localUnknown })
      .catch((error) => ({ taskID: task.id, state: task.state, status: "retained", detail: error.message }))
    return [...prior, result]
  }, Promise.resolve([]))
  if (!unknown) await Promise.all(warm.filter((directory) => !busy.has(directory) && uncertain.has(directory)).map((directory) =>
    logTeam(store.directory, { type: "note", from: "root", detail: `Warm worktree ${path.relative(store.workspace, directory)} was not retired at this launch: which processes work in it could not be told (${uncertain.get(directory)})` }).catch(() => undefined)))
  const idle = unknown ? [] : warm.filter((directory) => !busy.has(directory) && !uncertain.has(directory)).map((directory) => path.basename(directory))
  const pruned = idle.length ? await pruneWarmWorktrees(store, { agents: idle }) : []
  const retired = [...tasks.filter((item) => item.status === "done").flatMap((item) => item.worktrees.filter((checkout) => checkout.action === "remove").map((checkout) => checkout.directory)),
    ...pruned.filter((item) => item.status === "removed").map((item) => item.directory)]
  if (retired.length) await logTeam(store.directory, { type: "note", from: "root", detail: `Retired ${retired.length} checkout${retired.length === 1 ? "" : "s"} nothing needs any more `
    + `(ended tasks', and warm worktrees of agents no longer coding; a coder keeps one warm worktree): ${retired.map((directory) => path.relative(store.workspace, directory)).join(", ")}` }).catch(() => undefined)
  return { tasks, warm: pruned }
}

// Known local NurelCode processes per checkout (proven local runners with kernel start ticks and
// this project's marked services bound to their exact checkout folder) so Linux /proc inspection
// can attribute an unreadable descendant or service to its checkout alone without tainting siblings.
async function checkoutLinks(store, ended, checkouts, warm, marked = markedProcesses) {
  const links = new Map()
  const add = (directory, identity) => {
    const list = links.get(directory) ?? []
    list.push(identity)
    links.set(directory, list)
  }
  const within = ["worktrees", "reviews", "warm"].map((folder) => path.join(store.workspace, ".nurel", folder))
  const listed = await marked(projectKey(store.workspace), { within }).catch(() => [])
  const inFolder = (cwd, folder) => Boolean(cwd) && (cwd === folder || cwd.startsWith(`${folder}${path.sep}`))
  const refOf = (item) => /^\d+$/.test(String(item.start ?? "")) ? { pid: item.pid, ticks: Number(item.start) } : undefined
  await Promise.all(ended.map(async (task) => {
    const dirs = checkouts(task)
    for (const directory of dirs) {
      const base = path.basename(directory)
      const isWorktree = directory === task.worktree
      const isReview = !isWorktree && /^review-[a-f0-9]{32}$/.test(base)
      const review = isReview ? await store.records("reviews").read(`${base}.json`).catch(() => undefined) : undefined
      const ownerSession = isWorktree ? task.sessionID : review?.sessionID
      for (const item of listed) {
        const ref = refOf(item)
        if (!ref) continue
        const cwd = (item.cwd ?? "").replace(/ \(deleted\)$/, "")
        // A readable cwd binds the marker strictly to that checkout; only an unreadable cwd falls
        // back to that checkout's own agent session.
        if (cwd ? inFolder(cwd, directory) : Boolean(ownerSession) && readMarker(item.marker)?.session === ownerSession) add(directory, ref)
      }
      const record = isWorktree ? await store.records("runners").read(`${task.id}.json`).catch(() => undefined)
        : isReview ? await store.records("review-runners").read(`${base}.json`).catch(() => undefined)
        : undefined
      if (record && provenHere(record) && alive(record.pid, record.host, record) && Number.isSafeInteger(record.start)) add(directory, { pid: record.pid, ticks: record.start })
    }
  }))
  for (const directory of warm) {
    for (const item of listed) {
      const ref = refOf(item)
      if (!ref) continue
      const cwd = (item.cwd ?? "").replace(/ \(deleted\)$/, "")
      if (inFolder(cwd, directory)) add(directory, ref)
    }
  }
  return links
}

// The task a checkout of this project is for: a writer checkout by its name, a review or an
// approval check by its record; undefined for any other worktree.
async function checkoutTask(store, directory) {
  const name = path.basename(directory)
  if (path.dirname(directory) === path.join(store.workspace, ".nurel", "worktrees")) return /^task-[a-f0-9]{32}$/.test(name) ? name : undefined
  if (path.dirname(directory) !== path.join(store.workspace, ".nurel", "reviews")) return undefined
  const folder = /^review-[a-f0-9]{32}$/.test(name) ? "reviews" : /^approval-[a-f0-9]{32}$/.test(name) ? "approval-carries" : undefined
  return folder && (await store.records(folder).read(`${name}.json`).catch(() => undefined))?.taskID
}

// Only terminal, successfully retired directories may use root-scoped history.
// Active actors retain their exact admission directory and permission boundary.
export async function terminalHistoryDirectory(store, taskID, directory) {
  const task = await store.task(taskID)
  if (!ENDED.has(task.state)) return directory
  const receipt = await store.records("cleanup").read(`${taskID}.json`)
  if (!receipt) return directory
  // Its records archived (src/team-record-archive.js), the receipt is the one the archive bound.
  const ended = await store.records("ended-tasks").read(`${taskID}.json`)
  if (ended && ended.cleanup !== recordDigest(receipt)) throw new Error("Terminal history resource bindings changed")
  if (ended && receipt.removed.includes(directory) && await info(directory)) throw new Error("Retired terminal history directory was recreated")
  if (ended) return receipt.removed.includes(directory) ? store.workspace : directory
  const bindings = await bindingRecords(store, task)
  validateReceipt(receipt, task, bindings)
  const base = await readTaskBase(store, task)
  const resources = [{ directory: task.worktree, branch: `refs/heads/${task.branch}`, commit: task.candidate?.writerCommit ?? base.commit,
    tree: task.candidate?.tree ?? base.tree, artifacts: task.snapshot.team.artifacts ?? [] }]
  for (const [, value] of bindings.reviews) {
    const { review } = await readReview(store, value.id, { active: false, deadline: false })
    resources.push({ directory: review.directory, branch: null, commit: review.candidate.commit, tree: review.candidate.tree, artifacts: review.artifacts ?? [] })
  }
  for (const subject of await carrySubjects(store, task)) resources.push({ directory: subject.directory, branch: null,
    commit: subject.candidate.commit, tree: subject.candidate.tree, artifacts: subject.artifacts })
  if (!isDeepStrictEqual(receipt.core.resources, resources)) throw new Error("Terminal history resource bindings changed")
  if (receipt.removed.includes(directory) && await info(directory)) throw new Error("Retired terminal history directory was recreated")
  return receipt.removed.includes(directory) ? store.workspace : directory
}

function validateReceipt(receipt, task, bindings) {
  // Carried approvals own command checkouts, without another native actor.
  const actors = [task.id, ...bindings.reviews.map(entry => entry[1].id)]
  if (receipt.version !== 1 || receipt.core?.version !== 1 || receipt.core.taskID !== task.id || receipt.digest !== recordDigest(receipt.core)
    || receipt.core.taskDigest !== recordDigest(task) || receipt.core.sourceDigest !== recordDigest(bindings)
    || !["prepared", "removing", "retained", "done"].includes(receipt.status) || !Array.isArray(receipt.core.resources)
    || !Number.isSafeInteger(receipt.core.createdAt) || receipt.core.createdAt < task.createdAt
    || !Number.isSafeInteger(receipt.updatedAt) || receipt.updatedAt < receipt.core.createdAt
    || !Array.isArray(receipt.core.observations) || receipt.core.observations.length !== actors.length
    || receipt.core.observations.some((item, index) => item.directory !== receipt.core.resources[index].directory
      || item.id !== actors[index] || item.id !== path.basename(item.directory)
      // owner-gone-observed: an earlier version's; cleanup judges each saved proof again on retry.
      || !["never-started", "confirmed-stop", "owner-gone", "owner-gone-witnessed", "owner-gone-observed", "original-native-final"].includes(item.mode)
      || !Number.isSafeInteger(item.checkedAt) || item.checkedAt < task.createdAt || item.checkedAt > receipt.core.createdAt)
    || !Array.isArray(receipt.removed) || receipt.removed.some((directory) => !receipt.core.resources.some((item) => item.directory === directory))
    || !(receipt.removing === null || receipt.core.resources.some((item) => item.directory === receipt.removing))
    || typeof receipt.branchDeleted !== "boolean") throw new Error("Damaged or stale terminal cleanup receipt")
}

async function carrySubjects(store, task) {
  const subjects = []
  for (const name of await store.records("approval-carries").list({ namesOnly: true })) {
    const record = await store.records("approval-carries").read(name)
    if (record?.taskID !== task.id) continue
    if (name !== `${record.id}.json`) throw new Error("Carried approval cleanup filename differs from its identity")
    const source = await readTaskApproval(store, { ...task, candidate: record.candidate, reviewID: null, approvalID: record.id },
      { active: false, tests: false, deadline: false })
    subjects.push(source.subject)
  }
  return subjects
}

// The records a cleanup receipt binds (its sourceDigest): the task's own and those of its reviews and
// carried approvals.
export async function bindingRecords(store, task) {
  const read = async (folder) => Promise.all((await store.records(folder).list({ namesOnly: true })).map(async (name) => [name, await store.records(folder).read(name)]))
  const reviews = (await read("reviews")).filter(([, review]) => review.taskID === task.id)
  const approvals = (await read("approval-carries")).filter(([, record]) => record.taskID === task.id)
  return { task, setup: await store.records("setup").read(`${task.id}.json`) ?? null,
    runner: await store.records("runners").read(`${task.id}.json`) ?? null, admissions: await read(`admissions/${task.id}`),
    ...(approvals.length ? { approvals: await Promise.all(approvals.map(async ([name, record]) => [name, record, await read(`review-checks/${record.id}`)])) } : {}),
    reviews: await Promise.all(reviews.map(async ([name, review]) => {
      const reminder = await store.records("review-verdict-reminders").read(name)
      const failure = await store.records("review-failures").read(name)
      return [name, review,
      await store.records("review-runners").read(name) ?? null, await store.records("review-inputs").read(name) ?? null,
      await store.records("review-verdicts").read(name) ?? null, await read(`review-checks/${review.id}`),
      // Preserve existing cleanup receipt hashes when no recovery exists.
      ...(reminder || failure ? [{ reminder: reminder ?? null, failure: failure ?? null }] : [])]
    })) }
}

// read: how cleanup reads the store (cleanupTask): locked, or, in a dry run, lock-free.
async function cleanupSource(store, task, witness, read) {
  const runner = createTaskRunner(store)
  const coder = await runner.inspect(task.id)
  const latest = await runner.latestAdmission(task.id)
  const execution = createReviewExecution(store)
  const reviews = []
  for (const filename of await store.records("reviews").list({ namesOnly: true })) {
    const record = await store.records("reviews").read(filename)
    if (record?.taskID !== task.id) continue
    if (filename !== `${record.id}.json`) throw new Error("Review cleanup filename differs from its identity")
    reviews.push(await read(() => execution.readState(record.id)))
  }
  const base = await readTaskBase(store, task)
  if (task.candidate) await verifyPinnedCandidate(store.workspace, task, task.candidate)
  const writerCommit = task.candidate?.writerCommit ?? base.commit
  const writerTree = task.candidate?.tree ?? base.tree
  const actors = [{ id: task.id, sessionID: task.sessionID, directory: task.worktree, owner: coder.record, input: latest ?? coder.admission,
    completed: coder.record?.status === "idle" && coder.record.activeAdmissionID === null && latest?.status === "completed"
      && latest.stage === "frozen" && (latest.payload.writeEpoch ?? 0) === task.writeEpoch
      && (!coder.record.nativeStop || coder.record.nativeStop.status === "confirmed"),
    neverStarted: !task.sessionID && !coder.record?.sessionIntent && !coder.record?.activeAdmissionID,
    agent: "nurel-writer", model: task.snapshot.model.reference }]
  const resources = [{ directory: task.worktree, branch: `refs/heads/${task.branch}`, commit: writerCommit, tree: writerTree, artifacts: task.snapshot.team.artifacts ?? [] }]
  for (const { review, record, input, reminder } of reviews) {
    actors.push({ id: review.id, sessionID: review.sessionID, directory: review.directory, owner: record, input, reminder,
      ...(reminder?.status === "bound" ? { nativeRootID: reminder.messageID } : {}),
      completed: record?.status === "idle" && !record.stopOnly && record.sessionID === review.sessionID
        && input?.status === "completed" && input.stage === "frozen" && (!record.nativeStop || record.nativeStop.status === "confirmed"),
      neverStarted: !review.sessionID && !record?.sessionID && !record?.creation && !input,
      agent: review.reviewer.agent, model: review.reviewer.snapshot.model.reference })
    resources.push({ directory: review.directory, branch: null, commit: review.candidate.commit, tree: review.candidate.tree, artifacts: review.artifacts ?? [] })
  }
  // Carries own command checkouts, but never native actors or sessions.
  for (const subject of await carrySubjects(store, task)) resources.push({ directory: subject.directory, branch: null,
    commit: subject.candidate.commit, tree: subject.candidate.tree, artifacts: subject.artifacts })
  // An owner of an earlier boot is gone, and so is everything it started: a restart of the machine ends
  // every process, detached ones too: its record's boot mark tells it (owner-gone), or, for a record
  // written before records carried one, the boot witness (owner-gone-witnessed). An owner of this boot
  // needs its confirmed stop: neither its own end nor any look at what runs now proves a detached
  // descendant (a server a tool started) finished.
  const owned = await Promise.all(actors.map(async (actor) => {
    if (durablyStopped(actor)) return { ...actor, gone: false }
    if (ranBeforeBoot(actor.owner)) return { ...actor, gone: "owner-gone" }
    const witnessed = await legacy(actor.owner, `${actor.id === task.id ? "runners" : "review-runners"}/${actor.id}`, witness)
    return { ...actor, gone: witnessed?.boot === "earlier" && "owner-gone-witnessed", witnessed }
  }))
  for (const actor of owned) {
    if (!actor.gone && (actor.owner?.status === "active" || actor.owner?.activeAdmissionID && !durablyStopped(actor) || actor.owner?.creation?.status === "unconfirmed"))
      throw new Error(`${actor.id}: native ownership or session creation is unfinished; ${await stillRuns(actor.owner, task, "it confirms the work stopped", actor.witnessed)}`)
  }
  return { actors: owned, resources, writerCommit }
}

// How an actor is proven stopped now (cleanupSource): its mode, or undefined.
const proof = (actor) => actor && (durablyStopped(actor) ? actor.neverStarted ? "never-started" : "confirmed-stop" : actor.gone || undefined)

function durablyStopped(actor) {
  if (actor.neverStarted && (!actor.owner || ["idle", "interrupted"].includes(actor.owner.status))) return true
  const stop = actor.owner?.nativeStop
  const started = Math.max(actor.owner?.claimedAt ?? 0, actor.input?.dispatchedAt ?? actor.input?.createdAt ?? 0, actor.input?.completedAt ?? 0, actor.reminder?.dispatchedAt ?? 0)
  return ["idle", "interrupted"].includes(actor.owner?.status) && stop?.status === "confirmed" && stop.at >= started
}

/**
 * Whether the process a record names ran in an earlier boot of this machine, so that it and everything
 * it started have ended: a restart ends every process. Only the record's boot mark (src/lock.js
 * processMark) tells it; no time does, since the clock can be set after boot. Never another machine's
 * (src/lock.js otherBoot).
 */
const ranBeforeBoot = (record) => otherBoot(record) === true

// Whether the process a record names has ended: no process has its pid, or the one that has it is
// another by its process mark (src/lock.js alive; without a mark any process with the pid counts).
// Another host's process never has.
const ended = (record) => Number.isSafeInteger(record?.pid) && record.pid > 0 && !alive(record.pid, record.host, record)

/**
 * The boot witness (boot-witness/witness.json in the team store): for each record of this host whose
 * own mark cannot tell its boot (legacy), the boot in which cleanup first saw it with its owner
 * (src/lock.js processMark reads the boot otherBoot compares). Seen in another boot, the record is
 * from an earlier one: nothing its owner started survives a restart. An entry is never moved to a
 * later boot; a record's new owner is a new entry. One whose witness cannot be read is noted anew in
 * this boot: an unreadable witness only delays, never proves. Once sealed (before the cleanup's
 * receipt, whose writes hold the store lock), a record not yet looked at is unknown. A dry run only
 * reads the witness: a record it finds unnoted is placed in this boot, as a real run would note it.
 * This machine's entries are its own, keyed by its host and machine (processMark's machine): a
 * machine of the same host name sharing the store notes in boots of its own, which tell nothing of
 * this one's, so an entry keyed by the host alone is not this machine's and the record is noted anew.
 * While this machine's identity cannot be read its entries are keyed by its host alone, as all were
 * before entries named their machine; a machine of the same name in that state shares them.
 */
export function bootWitness(store, { dryRun = false } = {}) {
  const looked = new Map()
  const state = { sealed: false }
  const witnesses = store.records("boot-witness")
  const entries = async () => {
    const saved = await witnesses.read("witness.json").catch(() => undefined)
    return saved?.version === 1 && saved.records && typeof saved.records === "object" && !Array.isArray(saved.records) ? saved.records : {}
  }
  const noted = (entry, digest, boot) => entry?.digest === digest && isBootID(entry.boot) ? entry.boot === boot ? "this" : "earlier" : undefined
  const note = async (key, digest) => {
    const boot = processMark().boot
    if (!boot) return { boot: "unknown", detail: "this machine's boot cannot be read" }
    if (dryRun) return { boot: noted((await entries())[key], digest, boot) ?? "this" }
    return store.withStoreLock(async () => {
      const recorded = await entries()
      const known = noted(recorded[key], digest, boot)
      if (known) return { boot: known }
      await witnesses.write("witness.json", { version: 1, records: { ...recorded, [key]: { digest, boot } } })
      return { boot: "this" }
    }, { operation: "cleanup.witness" })
  }
  return {
    seal: () => { state.sealed = true },
    place: (key, record) => {
      // The record's owner, as its fields name it: a new claim or adoption is a new owner.
      const digest = recordDigest([record.pid ?? record.ownerPID ?? null, record.token ?? record.id ?? null, record.claimedAt ?? record.at ?? record.startedAt ?? null, record.processGroupPID ?? null])
      const machine = processMark().machine
      const id = machine ? `${HOST} ${machine} ${key}` : `${HOST} ${key}`
      if (!looked.has(`${id} ${digest}`)) looked.set(`${id} ${digest}`, state.sealed ? Promise.resolve({ boot: "unknown", detail: "it appeared during this cleanup" })
        : note(id, digest).catch((error) => ({ boot: "unknown", detail: error.message })))
      return looked.get(`${id} ${digest}`)
    },
  }
}

// How the boot witness places a record of this host whose own mark cannot tell its boot: it carries
// none (written before records did, or one in another shape), or it is not proven this machine's
// (src/lock.js provenHere: an older NurelCode wrote it, naming no machine), whatever boot it names.
// One naming another boot was written in an earlier boot of this machine or by another machine
// with this host name, which nothing here tells apart; noted in this boot, it retires after this
// machine's next restart, as one naming no boot does, which may equally be the other machine's.
// { boot: "earlier", "this" or "unknown", detail }; undefined for a record whose own boot tells, one
// of another machine, or none.
const legacy = (record, key, witness) => record && typeof record === "object" && thisMachine(record)
  && (!isBootID(record.boot) || !provenHere(record)) ? witness.place(key, record) : undefined

/**
 * Who may still run what a retained task waits for, and what ends the wait: `settles` while its owner
 * runs; for a record whose mark cannot tell its boot, the first launch or prune after the next
 * restart; a recorded process group's end; otherwise a restart. Without `settles` (a private rebase's
 * Git, which nothing confirms stopped), no confirmed stop ends it.
 */
async function stillRuns(record, task, settles, witnessed) {
  if (!Number.isSafeInteger(record?.pid)) return "no record names the process that ran it, so NurelCode cannot show it stopped and keeps its checkouts; "
    + "remove them yourself (git worktree remove) once nothing runs in them"
  if (!thisMachine(record)) return `NurelCode process ${record.pid} on ${machineOf(record)} ran it; run nurelcode team prune --task ${task.id} there`
  // What the record predates: boot identity when it carries no boot, else machine identity.
  const predates = isBootID(record.boot) ? "machine identity" : "boot identity"
  const sooner = settles ? ", or sooner if its owner confirms the stop" : ""
  if (witnessed?.boot === "this") return `the record of NurelCode process ${record.pid}, which ran it, predates ${predates}; NurelCode noted it in this boot, and it retires at the first launch `
    + `(or nurelcode team prune --task ${task.id}) after this machine next restarts (a reboot; restarting NurelCode is not one)${sooner}`
  if (witnessed?.boot === "unknown") return `the record of NurelCode process ${record.pid}, which ran it, predates ${predates}, and NurelCode could not note it (${witnessed.detail}); `
    + `NurelCode notes it at its next launch or prune, and it retires at the first one after this machine next restarts (a reboot)${sooner}`
  if (!ended(record)) return `NurelCode process ${record.pid} may still run it; retained until ${settles ? `${settles} or ` : ""}the machine restarts, then ${retry(task)}`
  if (Number.isSafeInteger(record.processGroupPID) && !await processGroupGone(record.processGroupPID))
    return `NurelCode process ${record.pid}, which ran it, has ended, but its process group ${record.processGroupPID} still runs; retained until that group ends (stop it, or the machine restarts), then ${retry(task)}`
  return `NurelCode process ${record.pid}, which ran it, has ended in this boot without confirming it stopped, and what it started may outlive it; `
    + `retained until the machine restarts (a restart ends every process), then ${retry(task)}`
}

/**
 * Whether the command a setup, test or review check record shows running or unknown has stopped: its
 * owner ran in an earlier boot (its boot mark, or the boot witness); or, a command running detached in
 * a process group of its own, its owner, proven this machine's (src/lock.js provenHere), has ended and
 * so has that group (src/team-test-gates.js reconcileTestGates): pids gone here say nothing of a
 * record that may be another machine's. Nothing seen running now, or not, proves more.
 */
async function commandStopped(record, key, witness) {
  if (!["running", "unknown"].includes(record?.status)) return false
  const owner = { ...record, pid: record.ownerPID }
  if (ranBeforeBoot(owner) || (await legacy(owner, key, witness))?.boot === "earlier") return true
  return Number.isSafeInteger(record.processGroupPID) && provenHere(owner) && ended(owner) && await processGroupGone(record.processGroupPID)
}

// Why a command record keeps its checkout: its owner, as stillRuns tells it.
const commandWait = async (record, task, key, witness) => {
  const owner = { ...record, pid: record?.ownerPID }
  return stillRuns(owner, task, "the command finishes", await legacy(owner, key, witness))
}

// A tool claim, or the submission barrier, is drained once its process ran in an earlier boot (its
// boot mark, or the boot witness): a Bash call's command runs detached and can outlive the process that
// claimed it, so nothing seen running now proves it ended.
const drainedClaim = async (claim, key, witness) => ranBeforeBoot(claim) || (await legacy(claim, key, witness))?.boot === "earlier"

/**
 * The tool claims of `task` that have not drained (drainedClaim), each { name, claim, witnessed }: its
 * file name, the claim, and, for one whose own mark cannot tell its boot (legacy), where the boot
 * witness placed it. writes: only the claims of tools that write. A claim that cannot be read throws.
 */
export async function runningClaims(store, task, { witness = bootWitness(store), writes = false } = {}) {
  const claims = store.records(`tool-claims/${task.id}`)
  return (await Promise.all((await claims.list({ namesOnly: true })).map(async (name) => {
    const claim = await claims.read(name)
    const key = `tool-claims/${task.id}/${name.slice(0, -5)}`
    if (!claim || writes && claim.mutating !== true || await drainedClaim(claim, key, witness)) return []
    return [{ name, claim, witnessed: await legacy(claim, key, witness) }]
  }))).flat()
}

// judged: the task's open private rebases as cleanup judged them first (openRebases), each left to
// close (closeRebase) or keep the task; any other open one, or one changed since, keeps it.
async function drained(store, task, witness, judged) {
  if (await openIntegration(store)) throw new Error(`An open integration journal must be reconciled before cleanup; run nurelcode team reconcile, then ${retry(task)}`)
  const rebase = (await taskJournals(store, task)).find((operation) => openTaskRebase(operation) && !judged.some((item) => isDeepStrictEqual(item.operation, operation)))
  if (rebase) throw new Error(`Private rebase ${rebase.id} of this task opened or moved on (to ${rebase.phase}) while cleanup looked at it; ${retry(task)}`)
  const running = await runningClaims(store, task, { witness })
  if (running.length) throw new Error(`Native tool claims have not drained (${running.map((item) => item.claim.tool ?? "damaged claim").join(", ")}); `
    + await stillRuns(running[0].claim, task, "the call returns", running[0].witnessed))
  const gate = await store.records("tool-gates").read(`${task.id}.json`)
  if (gate && (gate.version !== 1 || gate.barrier !== null && !await drainedClaim(gate.barrier, `tool-gates/${task.id}`, witness)))
    throw new Error(`Native submission barrier has not drained; ${await stillRuns(gate.barrier, task, "the call returns", await legacy(gate.barrier, `tool-gates/${task.id}`, witness))}`)
  const setup = await store.records("setup").read(`${task.id}.json`)
  if (setup && (setup.version !== 1 || setup.taskID !== task.id || setup.snapshotDigest !== task.snapshotDigest || setup.directory !== task.worktree
    || !(["passed", "failed"].includes(setup.status)
      && (validCommandResult(setup.result) || setup.status === "failed" && setup.failureKind === "not-started" && setup.code === "NUREL_COMMAND_NOT_STARTED")
      || await commandStopped(setup, `setup/${task.id}`, witness))))
    throw new Error(`Task setup process completion is unconfirmed; ${await commandWait(setup, task, `setup/${task.id}`, witness)}`)
  // A coder's workflow_task_test command that may still be running keeps its checkout too.
  const tests = store.records(`task-tests/${task.id}`)
  for (const name of await tests.list({ namesOnly: true })) {
    const record = await tests.read(name)
    if (["running", "unknown"].includes(record?.status) && !await commandStopped(record, `task-tests/${task.id}/${name.slice(0, -5)}`, witness))
      throw new Error(`Task test process completion is unconfirmed; ${await commandWait(record, task, `task-tests/${task.id}/${name.slice(0, -5)}`, witness)}`)
  }
  const subjects = await carrySubjects(store, task)
  for (const name of await store.records("reviews").list({ namesOnly: true })) {
    if ((await store.records("reviews").read(name))?.taskID !== task.id) continue
    const { review } = await readReview(store, name.slice(0, -5), { active: false, deadline: false })
    subjects.push(review)
  }
  for (const review of subjects) {
    const environment = await readGateEnvironment(store, task, review)
    for (const file of await store.records(`review-checks/${review.id}`).list({ namesOnly: true })) {
      const check = await store.records(`review-checks/${review.id}`).read(file)
      const identity = reviewCheckIdentity(task, review, file.slice(0, -5), environment)
      if (!["setup.json", "test.json"].includes(file) || check?.identityHash !== recordDigest(identity)
        || recordDigest(Object.fromEntries(Object.keys(identity).map(key => [key, check[key]]))) !== recordDigest(identity)
        || !(["passed", "failed", "invalidated"].includes(check.status)
          && (validCommandResult(check.result) || check.status === "passed" && check.plan?.run === "skip"
            || check.status === "failed" && check.failureKind === "not-started" && check.code === "NUREL_COMMAND_NOT_STARTED"
            // An asset failure ran no command (src/team-review-checks.js assetGate).
            || check.status === "failed" && check.failureKind === "asset")
          || await commandStopped(check, `review-checks/${review.id}/${file.slice(0, -5)}`, witness)))
        throw new Error(`Review command completion is unconfirmed; ${await commandWait(check, task, `review-checks/${review.id}/${file.slice(0, -5)}`, witness)}`)
      validateReviewCheck(check, identity)
    }
  }
}

/**
 * The task's open private rebases (src/team-rebase.js), each { operation, gone, reason }: gone once the
 * process that holds its journal ran in an earlier boot of this machine (the journal's boot mark, or the
 * boot witness for one from before journals carried it), and with it the Git it ran. Any other may still
 * change the task's checkout; its reason names what ends the wait.
 */
async function openRebases(store, task, witness) {
  return Promise.all((await taskJournals(store, task)).filter(openTaskRebase).map(async (operation) => {
    const witnessed = await legacy(operation.owner, `rebase-operations/${operation.id}`, witness)
    if (ranBeforeBoot(operation.owner) || witnessed?.boot === "earlier") return { operation, gone: true }
    return { operation, gone: false, reason: `Private rebase ${operation.id} of this task is open at ${operation.phase}; ${await stillRuns(operation.owner, task, null, witnessed)}` }
  }))
}

/**
 * Notes, in one look, every record of the task from before boot identity that a check may need gone
 * (bootWitness): its coder's and reviewers' runners, its tool claims and submission barrier, and its
 * setup, test and review commands left running or unknown (its open private rebases' holders,
 * openRebases notes). Each check judges its record later in the same pass as noted here, so one restart
 * retires them all, whichever check refuses first. A record that cannot be read is left to the check
 * that reads it.
 */
async function noteLegacy(store, task, witness) {
  const one = (folder, id) => store.records(folder).read(`${id}.json`).catch(() => undefined)
  const all = async (folder) => {
    const records = store.records(folder)
    return (await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map(async (name) => [name.slice(0, -5), await records.read(name).catch(() => undefined)])))
      .filter(([, record]) => record && typeof record === "object")
  }
  const reviews = (await all("reviews")).filter(([, review]) => review.taskID === task.id).map(([id]) => id)
  const subjects = [...reviews, ...(await all("approval-carries")).filter(([, record]) => record.taskID === task.id).map(([id]) => id)]
  const gate = await one("tool-gates", task.id)
  // A command record names its owner as ownerPID (commandStopped).
  const commands = [[`setup/${task.id}`, await one("setup", task.id)], ...(await all(`task-tests/${task.id}`)).map(([name, record]) => [`task-tests/${task.id}/${name}`, record]),
    ...(await Promise.all(subjects.map(async (id) => (await all(`review-checks/${id}`)).map(([name, record]) => [`review-checks/${id}/${name}`, record])))).flat()]
    .filter(([, record]) => ["running", "unknown"].includes(record?.status)).map(([key, record]) => [key, { ...record, pid: record.ownerPID }])
  const owners = [[`runners/${task.id}`, await one("runners", task.id)], ...await Promise.all(reviews.map(async (id) => [`review-runners/${id}`, await one("review-runners", id)])),
    ...(await all(`tool-claims/${task.id}`)).map(([name, claim]) => [`tool-claims/${task.id}/${name}`, claim]),
    ...gate?.barrier ? [[`tool-gates/${task.id}`, gate.barrier]] : [], ...commands]
  await Promise.all(owners.map(([key, record]) => legacy(record, key, witness)))
}

/**
 * This task's private rebase journals, each read in full (src/team-rebase-record.js). A journal that
 * cannot be read is this task's for all cleanup knows, unless it is intact and names another task: it
 * keeps the task, named.
 */
async function taskJournals(store, task) {
  const journals = store.records("rebase-operations")
  const folder = path.join(store.directory, "rebase-operations")
  const names = await journals.list({ namesOnly: true }).catch((error) => {
    throw new Error(`The private rebase journals in ${folder} cannot be listed (${error.message}), so whether one of this task's may still change its checkouts cannot be told; `
      + `retained: put right what that names (each entry a journal file NurelCode wrote), then ${retry(task)}`, { cause: error })
  })
  const read = await Promise.all(names.map(async (name) => {
    const saved = await journals.read(name).catch(() => undefined)
    if (saved?.core && saved.digest === recordDigest(saved.core) && saved.core.taskID !== task.id) return []
    return [await readRebaseOperation(store, name.slice(0, -5)).catch((error) => {
      throw new Error(`The private rebase journal ${path.join(folder, name)} cannot be read (${error.message}), and it may be this task's, whose Git may still change its checkouts; `
        + `retained: once no rebase of it runs, move that file out of ${folder} (keeping it), then ${retry(task)}`, { cause: error })
    })]
  }))
  return read.flat().filter((operation) => operation.core.taskID === task.id)
}

/**
 * Closes an ended task's open private rebase, its writer gone (openRebases), as abandoned with outcome
 * "ended": nothing will publish it now. What happens to its branch first is settleRebase's. The journal
 * keeps what was put back and where Git's stopped result is (stopped), and the team log says it.
 * Resolves { id, phase, action, detail }.
 */
async function closeRebase(store, task, operation) {
  const settled = await settleRebase(store, task, operation)
  const before = operation.core.writerBefore.commit
  const stopped = settled.stopped
  const outcome = settled.action === "keep"
    ? `its rebase had finished, so branch ${task.branch} keeps the rebased commits (at ${settled.result}); the original, ${before}, is at refs/nurel/rebases/${operation.id}/writer-before`
    : stopped ? `its rebase had not finished onto its target, so branch ${task.branch} is back at the commit it started from, ${before}; what Git had left is kept as ${stopped.ref} `
      + `(${stopped.commit}${stopped.head ? `, a commit of what the rebase had not committed, on its HEAD ${stopped.head}` : ""})`
      : resumableRebase(operation) ? `its Git had not begun, so branch ${task.branch} is as it was`
        : `its rebase had not moved branch ${task.branch} from the commit it started from, ${before}`
  const detail = `Private rebase ${operation.id} of ${task.state} task ${task.id} closed at ${operation.phase}: ${outcome}`
  await store.withStoreLock(async () => {
    if (!isDeepStrictEqual(await readRebaseOperation(store, operation.id), operation)) throw new Error(`Private rebase ${operation.id} of this task changed while cleanup closed it; ${retry(task)}`)
    await store.records("rebase-operations").write(`${operation.id}.json`, { ...operation, phase: "abandoned", outcome: "ended", detail, ...stopped ? { stopped } : {},
      owner: { pid: process.pid, ...processMark(), token: randomUUID() }, updatedAt: Date.now() })
  }, { operation: "cleanup.rebase" })
  await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail }).catch(() => undefined)
  return { id: operation.id, phase: operation.phase, action: stopped ? "restored" : "closed", detail }
}

/**
 * What closing an ended task's open private rebase (its writer gone) does to the task branch, and,
 * unless dryRun, does it. Resolves { action }:
 * - "keep" (result: the rebased commit) where the rebase finished: verified by its journal, or visibly,
 *   with no rebase in progress and the branch moved onto the journal's target. The branch keeps the
 *   rebased commits; the original stays pinned at refs/nurel/rebases/ID/writer-before.
 * - "none" where Git had not begun, or had left the branch at the commit the rebase started from.
 * - "restore" (stopped: what was kept) where a rebase is still in progress, or the branch moved off the
 *   target: the branch goes back to the commit the rebase started from.
 * Nothing is lost by a restore: that commit is the journal's, with its recorded tree, pinned at
 * writer-before; what Git left (the branch it moved, or a rebase in progress: its HEAD, with a commit on
 * it of what it had not committed) is pinned at refs/nurel/rebases/ID/stopped before anything moves;
 * and neither the abort nor the reset that puts the checkout back writes over an untracked file or a
 * change it would not keep: Git refuses, and the task is retained. Anything else is refused.
 */
async function settleRebase(store, task, operation, dryRun = false) {
  const before = operation.core.writerBefore
  const branch = `refs/heads/${task.branch}`
  const kept = `refs/nurel/rebases/${operation.id}/stopped`
  const directory = task.worktree
  const refuse = (problem, fix) => new Error(`Private rebase ${operation.id} of this task is open at ${operation.phase}, and ${problem}; retained: ${fix}, then ${retry(task)}`)
  const yourself = `or remove the checkout yourself (git worktree remove ${directory}) once nothing in it is needed`
  // A ref already there holds the commit (an earlier attempt pinned it), or nothing moves.
  const pin = async (ref, commit) => {
    const held = await named(store, ref)
    if (held && held !== commit) throw refuse(`${ref} already holds ${held}, not ${commit}`, `keep what you need of both (git log ${held} ${commit}), ${yourself}`)
    if (!held) await git(store.workspace, ["update-ref", ref, commit, "0".repeat(commit.length)])
  }
  if (resumableRebase(operation) && !operation.writerAfter) return { action: "none" }
  if (await named(store, `${before.commit}^{tree}`) !== before.tree)
    throw refuse(`the commit it started from, ${before.commit}, is not in this repository with its recorded tree`, `put the branch where you want it yourself, ${yourself}`)
  const keep = async (result) => {
    if (!dryRun) await pin(`refs/nurel/rebases/${operation.id}/writer-before`, before.commit)
    return { action: "keep", result }
  }
  if (resumableRebase(operation)) return keep(operation.writerAfter.commit)
  const seen = await rebaseGitOutcome(store.workspace, task, operation)
  if (seen.outcome === "foreign") throw refuse(seen.problem, `${seen.fix}, ${yourself}`)
  if (seen.outcome === "unmoved") return { action: "none" }
  if (seen.outcome === "finished") return keep(seen.commit)
  if (dryRun) return { action: "restore" }
  await pin(`refs/nurel/rebases/${operation.id}/writer-before`, before.commit)
  // Without its checkout, only the branch counts.
  if (!seen.checkout) {
    await pin(kept, seen.tip)
    await git(store.workspace, ["update-ref", branch, before.commit, seen.tip])
    return { action: "restore", stopped: { commit: seen.tip, ref: kept } }
  }
  // Aborting a rebase discards what it has not committed (a conflict, a repair), so that is committed on
  // its HEAD first. A retry Git refused before finds the commit it kept of the same changes.
  const uncommitted = seen.rebasing && (await git(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=no"])).length > 0
  const stopped = uncommitted ? await (async () => {
    await git(directory, ["add", "-u"])
    const tree = text(await git(directory, ["write-tree"]))
    const prior = await named(store, kept)
    if (prior && await named(store, `${prior}^{tree}`) === tree && await named(store, `${prior}^1`) === seen.head) return prior
    return text(await git(directory, [...await commitIdentity(directory, task.agent), "commit-tree", tree, "-p", seen.head,
      "-m", `NurelCode: what private rebase ${operation.id} of ${task.id} had not committed when it stopped at ${operation.phase}`]))
  })() : seen.head
  await pin(kept, stopped)
  await git(directory, seen.rebasing ? ["rebase", "--abort"] : ["reset", "-q", "--keep", before.commit]).catch((error) => {
    throw refuse(`Git would not put ${directory} back at ${before.commit} (${(error.stderr?.toString("utf8").trim() || error.message).slice(0, 600)})`,
      `move out of the checkout what Git names (what Git had left is kept as ${kept}), ${yourself}`)
  })
  if (await git(directory, ["symbolic-ref", "-q", "HEAD"]).then(text, () => null) !== branch || text(await git(directory, ["rev-parse", "HEAD"])) !== before.commit
    || await named(store, branch) !== before.commit || await info(seen.state))
    throw refuse(`${directory} is not back on ${task.branch} at ${before.commit} once Git put it back`, `look at it (git -C ${directory} status; what Git had left is kept as ${kept}), ${yourself}`)
  return { action: "restore", stopped: { commit: stopped, ref: kept, ...uncommitted ? { head: seen.head } : {} } }
}

// What a revision names in this project's repository, or undefined where it names nothing.
const named = (store, revision) => git(store.workspace, ["rev-parse", "--verify", "--quiet", revision]).then(text, (error) => { if (error.code === 1) return undefined; throw error })

// Whether commit `from` is `to` or one of its ancestors.
const ancestor = (store, from, to) => git(store.workspace, ["merge-base", "--is-ancestor", from, to]).then(() => true, (error) => { if (error.code === 1) return false; throw error })

async function registered(store) {
  const entries = []
  for (const field of fields(await git(store.workspace, ["worktree", "list", "--porcelain", "-z"]))) {
    if (field.startsWith("worktree ")) entries.push({ directory: field.slice(9) })
    if (field.startsWith("branch ")) entries.at(-1).branch = field.slice(7)
    if (field.startsWith("HEAD ")) entries.at(-1).commit = field.slice(5)
    if (field.startsWith("locked")) entries.at(-1).locked = true
  }
  return entries
}

// commit: the checkout's HEAD, which is the resource's commit unless its task branch moved on
// (changedCheckout).
async function inspectCheckout(store, resource, receipt, task) {
  validateArtifacts(resource.artifacts)
  const directory = resource.directory
  const expected = /^task-[a-f0-9]{32}$/.test(path.basename(directory)) ? path.join(store.workspace, ".nurel/worktrees", path.basename(directory))
    : /^(?:review|approval)-[a-f0-9]{32}$/.test(path.basename(directory)) ? path.join(store.workspace, ".nurel/reviews", path.basename(directory)) : null
  if (directory !== expected) throw new Error("Cleanup path is not an owned task/review checkout")
  for (const ancestor of [path.join(store.workspace, ".nurel"), path.dirname(directory)]) {
    if (await info(ancestor) && await realpath(ancestor) !== ancestor)
      throw new Error(`Cleanup parent escaped its canonical directory: ${ancestor} is a link, which cleanup never removes through; put the folder back in its place, then ${retry(task)}`)
  }
  const entry = (await registered(store)).find((item) => item.directory === directory)
  const exists = await info(directory)
  if (receipt?.removed.includes(directory) && (entry || exists))
    throw new Error(`${directory} was retired and has been recreated since, so it is not the task's checkout; retained: remove it yourself (git worktree remove ${directory}) once nothing in it is needed`)
  if (!entry && !exists) return { directory, action: "absent", artifacts: [] }
  const change = changedCheckout(resource, entry, exists, exists?.isDirectory() && await realpath(directory))
  if (change) throw new Error(`${directory}: registration, HEAD, branch or directory changed (it ${change[0]}); retained: ${change[1]}, then ${retry(task)}`)
  // A branch that moved still holds its recorded commit if it moved forward, or if this task's own
  // private rebase moved it (rebasedFrom). Reset behind it any other way, that commit would be left on
  // no branch once its checkout goes.
  if (resource.branch && resource.commit && entry.commit !== resource.commit
    && !await ancestor(store, resource.commit, entry.commit) && !await rebasedFrom(store, task, resource.commit, entry.commit))
    throw new Error(`${directory}: registration, HEAD, branch or directory changed (its branch moved back from its recorded commit ${resource.commit} to ${entry.commit}); `
      + `retained: put the branch back at or after that commit (git -C ${directory} reset --keep ${resource.commit}), or remove the checkout yourself once that commit is not needed, then ${retry(task)}`)
  if (!await ownCheckout(store.workspace, directory))
    throw new Error(`Cleanup Git repository identity changed: ${directory} is no longer a checkout of this project's repository; remove it yourself once nothing in it is needed`)
  const branch = await git(directory, ["symbolic-ref", "-q", "HEAD"]).then(text, error => { if (error.code === 1) return null; throw error })
  if (branch !== resource.branch) throw new Error(`Cleanup checkout branch changed while it was checked; ${retry(task)}`)
  const tree = entry.commit === resource.commit ? resource.tree : text(await git(directory, ["rev-parse", `${entry.commit}^{tree}`]))
  const keep = resource.branch ? `commit what you want to keep on its branch ${resource.branch.slice(11)} and discard the rest` : "discard them (it is a checkout of its candidate only)"
  const tracked = fields(await git(directory, ["ls-files", "-v", "-z"]))
  const hidden = tracked.filter((file) => /^[a-zS] /.test(file)).map((file) => file.slice(2))
  if (hidden.length) throw new Error(`Cleanup checkout has hidden index flags on ${hidden.slice(0, 5).join(", ")}: clear them (git -C ${directory} update-index --no-assume-unchanged --no-skip-worktree -- PATH), then ${retry(task)}`)
  if (tracked.some((file) => matchesArtifact(file.slice(2), resource.artifacts)))
    throw new Error(`Cleanup checkout's frozen artifacts overlap its tracked source, so none of them is removed; remove ${directory} yourself once nothing in it is needed`)
  const status = fields(await git(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]))
  if (text(await git(directory, ["write-tree"])) !== tree || !await checkoutMatchesTree(directory, tree))
    throw new Error(`Cleanup checkout ${directory} has unexpected index or content edits (${described(status.filter((file) => !["??", "!!"].includes(file.slice(0, 2)))) || "beyond what git status shows"}); `
      + `retained: ${keep} (git -C ${directory} status), then ${retry(task)}`)
  // The kept branch or pinned candidate preserves committed content. Retirement also discards
  // declared artifacts and files ignored by the commit's tracked .gitignore. Ignore membership is
  // the disposal policy, not proof that a file is regenerable; ignored data is not saved by a branch.
  // A name holding * or ? would read as a pattern, so it stays unexpected.
  const trackedPaths = tracked.map((file) => file.slice(2))
  const trackedSet = new Set(trackedPaths)
  // Only detached review checkouts (resource.branch === null) automatically dispose generated Godot
  // import sidecars; a writer checkout retains untracked .import files because coders author them.
  const allowSidecar = resource.branch === null && task.snapshot.team.godot === true ? (name) => isGodotImportSidecar(name, trackedSet) : undefined
  const output = (await ignoredOutput(directory, status, resource.artifacts)).filter((name) => !/[*?]/.test(name))
  const allowed = [...resource.artifacts, ...output]
  const unexpected = status.filter((file) => !["??", "!!"].includes(file.slice(0, 2)) || (!matchesArtifact(file.slice(3), allowed) && !allowSidecar?.(file.slice(3))))
  if (unexpected.length) throw new Error(`Cleanup checkout ${directory} has unexpected tracked, untracked or ignored files (${described(unexpected)}); `
    + `retained: ${keep} (git -C ${directory} status --ignored), then ${retry(task)}`)
  const artifacts = status.map((file) => file.slice(3).replace(/\/$/, "")).filter((file, _, all) => !all.some((parent) => parent !== file && file.startsWith(`${parent}/`)))
  await verifyArtifactPaths(directory, artifacts, allowed, { tracked: trackedPaths, allowExtra: allowSidecar })
    .catch((error) => { throw new Error(`${directory}: ${error.message}; retained: remove what it names yourself once it is not needed, then ${retry(task)}`, { cause: error }) })
  if (text(await git(directory, ["rev-parse", "HEAD"])) !== entry.commit) throw new Error(`Cleanup HEAD changed during verification; ${retry(task)}`)
  return { directory, action: "remove", artifacts, commit: entry.commit }
}

// Whether this task's own private rebase moved its branch from commit to head: one of its journals
// started from that commit, which stays pinned there (refs/nurel/rebases/ID/writer-before), and head is
// on that rebase's target (settleRebase keeps a branch whose rebase finished there).
async function rebasedFrom(store, task, commit, head) {
  const moves = await Promise.all((await taskJournals(store, task)).map(async (operation) => operation.core.writerBefore.commit === commit
    && await named(store, `refs/nurel/rebases/${operation.id}/writer-before`) === commit && await ancestor(store, operation.core.target.commit, head)))
  return moves.includes(true)
}

/**
 * How a checkout's registration, folder, branch or HEAD differs from cleanup's record, as
 * [difference, what puts it right], or undefined. A task checkout still on its own branch may have
 * moved on with it (commits its coder made after its last submission, a rebase NurelCode made): that
 * branch holds every commit, or the rebase's journal pins the one it rebased, and cleanup keeps a
 * branch that moved, so that is no difference; one that moved back otherwise is (inspectCheckout).
 * folder: what is at the checkout's path; real: that path resolved, when it is a folder.
 */
function changedCheckout(resource, entry, folder, real) {
  const directory = resource.directory
  const yourself = `or remove it yourself (git worktree remove ${directory}) once nothing in it is needed`
  if (!entry) return ["is a folder Git no longer lists as a worktree", `move it out of ${path.dirname(directory)} if it holds anything you need, else delete it`]
  if (!folder) return ["is registered, but its folder is gone", "drop the stale registration (git worktree prune)"]
  if (real !== directory) return ["is a link or a file, not its folder", "remove that link or file yourself; cleanup never removes through it"]
  if (entry.locked) return ["is locked", `unlock it (git worktree unlock ${directory}) ${yourself}`]
  if (entry.branch !== (resource.branch ?? undefined)) return [`is on ${entry.branch ?? "a detached HEAD"}, not ${resource.branch ?? "its detached candidate"}`,
    resource.branch ? `switch it back (git -C ${directory} switch ${resource.branch.slice(11)}) ${yourself}` : `detach it at its candidate again (git -C ${directory} switch --detach ${resource.commit}) ${yourself}`]
  if (resource.branch === null && entry.commit !== resource.commit) return [`is at ${entry.commit}, not its candidate ${resource.commit}`,
    `check its candidate out again (git -C ${directory} switch --detach ${resource.commit}) ${yourself}`]
  return undefined
}

async function branchPlan(store, task, commit, remove) {
  const ref = `refs/heads/${task.branch}`
  const current = await git(store.workspace, ["rev-parse", "--verify", "--quiet", ref]).then(text, (error) => { if (error.code === 1) return null; throw error })
  if (!current) return { ref, commit, action: "absent" }
  if (!remove) return { ref, commit: current, action: "keep" }
  if (current !== commit) throw new Error(`Task branch moved from its expected candidate, so it is kept; run nurelcode team prune --task ${task.id} without --delete-branches to retire its checkouts`)
  const other = (await registered(store)).filter((item) => item.branch === ref && item.directory !== task.worktree)
  if (other.length) throw new Error(`Task branch is checked out elsewhere (${other.map((item) => item.directory).join(", ")}); retained: `
    + `switch that checkout to another branch, or run nurelcode team prune --task ${task.id} without --delete-branches to keep the branch`)
  const keep = detail => ({ ref, commit, action: "keep", detail })
  if (task.state !== "merged") return keep(`Task is ${task.state}, not merged; its branch is kept`)
  const request = await store.records("integration-queue").read(`${task.id}.json`)
  if (request?.version !== 1 || request.taskID !== task.id || request.coordinator !== task.coordinator.sessionID
    || request.status !== "merged" || request.outcome !== "merged" || request.owner !== null
    || !isDeepStrictEqual(request.candidate, task.candidate) || typeof request.target !== "string"
    || task.snapshot.team.target !== null && task.snapshot.team.target !== request.target)
    return keep("The exact merged candidate and target are unconfirmed; its branch is kept")
  const target = `refs/heads/${request.target}`
  await git(store.workspace, ["check-ref-format", target])
  const targetCommit = await git(store.workspace, ["rev-parse", "--verify", "--quiet", target]).then(text, error => { if (error.code === 1) return null; throw error })
  // Integration lands a sanitized candidate, not the writer's original history.
  // Prove that exact reviewed candidate survives on the recorded merge target.
  const reachable = targetCommit && await ancestor(store, task.candidate.commit, targetCommit)
  if (!reachable) return keep(`Merged candidate is not reachable from ${target}; its branch is kept`)
  return { ref, commit, action: "delete", target: { ref: target, commit: targetCommit } }
}
