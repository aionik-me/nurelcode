import { loadGoal, researchActive } from "./goal.js"
import { recordDigest } from "./record-digest.js"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { MODEL, publishAssetFacts, startAssetIndex } from "./asset-index.js"
import { logTeam } from "./team-log.js"
import { lockState, withLock } from "./lock.js"
import { folderIdentity, refuseMoved, rehome } from "./team-rehome.js"
import { readReview, readReviewBase, readReviewTimeout, readReviewVerdict, reviewIdentity, timedOutVerdict } from "./team-review-record.js"
import { readReviewFailure, readVerdictReminder, hasVerdictReminderBudget } from "./team-review-recovery.js"
import { readReviewInfrastructure, readReviewRefund, refundEvidence, reviewRoundsUsed, standingVerdict } from "./team-review-refunds.js"
import { contentRejections, legacyReviewHistory, validateReviewHistory } from "./team-review-accounting.js"
import { reviewCredit } from "./extend-credit.js"
import { readTaskApproval } from "./team-approval.js"
import { informationalDeadline, NO_TIME_LIMIT_MS } from "./team-config.js"
import { chargeLedgerName, currentCapacity, requireRequestSlot, liveClaims, markClaimConsumed, newClaim, openRecoveryReceipt, recoveryScopeMatches, requestChargeID, validateChargeLedger, validFrozenRequest } from "./team-request-cap.js"
import { trackSizes } from "./memory-sizes.js"
import { ENDED, STOPS, TASK_TRANSITIONS } from "./task-states.js"

const LIMIT = 4 * 1024 * 1024
export const TASK_PHASES = Object.freeze(["admitted", "creating-worktree", "setup", "creating-session", "bound", "executing",
  "waiting-review", "reviewing", "fixing", "testing", "ready", "integrating", "interrupted", "stopped", "ended"])
const FOLDERS = ["tasks", "archive", "snapshots", "actors", "lanes", "integrations", "locks"]
const COORDINATOR_FIELDS = ["version", "role", "sessionID", "directory", "createdAt"]
// The asset index (assets, src/asset-index.js) is a lookup for briefs and angles, no team state to sweep for,
// and cleanup's boot witness (src/team-cleanup.js bootWitness) only dates records cleanup reads.
const UNSIGNED = new Set(["locks", "attached", "log", "outcomes", "learned", "assets", "boot-witness"])
// The folders whose records of an ended task move to ended/ once its retention passed (src/team-record-archive.js).
export const ENDED_FOLDERS = ["integration-queue", "integrations", "rebase-operations", "rebases", "reviews", "review-checks", "test-gate-resets"]
// The records a read-only transaction reads, wherever inside it they are read (see locked).
const observed = new AsyncLocalStorage()

// The open store of each workspace (by real path) in this thread. Every caller shares it, and so
// its caches, each checked against the files it was read from: a store opened per call (a poll, a
// hook, a tool) read, validated and hashed every task it was asked for again, and about a hundred of
// them stayed alive at a time in a team's live session until the collector caught up. An open in
// progress is joined; an opened store is held weakly, so its callers keep it alive and one nobody
// holds any more (a disposed Instance's, a removed workspace's) is collected with its caches.
const stores = new Map()
// A collected store's entry goes with it, unless the workspace has been opened again since.
const retired = new FinalizationRegistry(({ root, entry }) => { if (stores.get(root) === entry) stores.delete(root) })

// This store arbitrates cooperating Instances in one workspace. File replacement
// and intents recover process crashes; they do not claim power-loss durability.
export async function teamStore(workspace, { initialize = true } = {}) {
  const root = await realpath(workspace)
  const kept = stores.get(root)
  // A store opened without initializing is opened again, initialized, for the first caller asking that.
  const usable = kept && (kept.initialized || !initialize)
  if (usable && kept.opening) return kept.opening
  const store = usable ? kept.store.deref() : undefined
  // A kept store serves while its team folder and manifest are still the ones it opened and checked:
  // two looks, where opening a store took a dozen. A folder removed or replaced, or a manifest changed,
  // since opens the store again, as every call once did.
  if (store && await openedFiles(store).then((files) => files === kept.files, () => false)) return store
  // Another caller may have started opening it again meanwhile: that open is joined.
  if (stores.get(root) !== kept) return teamStore(workspace, { initialize })
  const entry = { initialized: initialize, opening: undefined, store: undefined, files: undefined }
  entry.opening = openStore(root, initialize).then(async (opened) => {
    entry.files = await openedFiles(opened)
    entry.store = new WeakRef(opened)
    entry.opening = undefined
    retired.register(opened, { root, entry })
    return opened
  })
  stores.set(root, entry)
  entry.opening.catch(() => { if (stores.get(root) === entry) stores.delete(root) })
  return entry.opening
}

/**
 * Brings the team records in `workspace` here from the folder they were made in, on the user's word
 * (nurelcode team rehome), where nothing proves they moved (src/team-rehome.js). Resolves that folder,
 * or undefined when they were made here.
 */
export async function rehomeTeam(workspace) {
  const root = await realpath(workspace)
  const before = await readFile(path.join(root, ".nurel/team/manifest.json"), "utf8").then(JSON.parse).catch(() => undefined)
  await openStore(root, false, true)
  return before?.workspace === root ? undefined : before?.workspace
}

// The team folder by its identity alone (its own lock files come and go in it) and the manifest whole.
async function openedFiles(store) {
  const [folder, manifest] = await Promise.all([lstat(store.directory), lstat(path.join(store.directory, "manifest.json"))])
  return `${folder.dev}:${folder.ino}|${recordIdentity(manifest)}`
}

// adopt: bring records made in another folder here on the user's word (rehomeTeam).
async function openStore(root, initialize, adopt = false) {
  const archives = new Map()
  const actives = new Map()
  // The last result of each named read-only transaction (a coder's ownership read holds its task and
  // frozen admission), for the 32 named most recently: an ended coder's is never asked for again.
  const reused = new Map()
  const evidence = new Map()
  const state = path.join(root, ".nurel")
  if (initialize) await mkdir(state, { recursive: true, mode: 0o700 })
  contained(root, await realpath(state))
  if (initialize) await writeFile(path.join(state, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 })
    .catch((error) => { if (error.code !== "EEXIST") throw error })
  const directory = path.join(state, "team")
  if (initialize) await mkdir(directory, { recursive: true, mode: 0o700 })
  contained(root, await realpath(directory))
  for (const name of FOLDERS) {
    if (initialize) await mkdir(path.join(directory, name), { recursive: true, mode: 0o700 })
    contained(directory, await realpath(path.join(directory, name)))
  }
  // A read-only transaction: its reads are those of a locked one, and any write is refused.
  const refuse = async () => { throw new Error("Team read-only transaction cannot write") }
  const reading = { task: (id) => task(id), readRecord: async (relative, { optional = false } = {}) => json(recordPath(relative), optional),
    transition: refuse, expireReview: refuse, failReview: refuse, refundReview: refuse, observeReviewInfrastructure: refuse, writeRecord: refuse }
  const locked = async (action, context = {}) => {
    // Checked together: one at a time, under load, the folder checks alone kept every caller of
    // this hot lock waiting long enough for provider turns to time out.
    const [own, ...folders] = await Promise.allSettled([directory, ...FOLDERS.map((name) => path.join(directory, name))].map((folder) => realpath(folder)))
    if (own.status === "rejected") throw own.reason
    if (own.value !== directory) throw new Error("Team state directory changed or escaped its workspace")
    for (const folder of folders) {
      if (folder.status === "rejected") throw folder.reason
      contained(directory, folder.value)
    }
    const options = { timeoutMs: context.timeoutMs ?? 15000, diagnostics: true, operation: context.operation || action.name
      || (new Error().stack?.split("\n")[2]?.match(/([^/\\() ]+\.(?:js|jsx|mjs):\d+:\d+)/)?.[1]) || "store",
      taskID: context.taskID, sessionID: context.sessionID }
    // A read-only transaction the caller names (reuse) answers from its last result while every record
    // that read is unchanged and the caller's own checks of what no record shows (time, processes)
    // still pass: one look at its records instead of reading and validating them again.
    const kept = context.readOnly && context.reuse && reused.get(context.reuse.key)
    if (kept && await unchangedReads(kept.reads) && await context.reuse.still(kept.value)) {
      rememberCached(kept.reads)
      return structuredClone(kept.value)
    }
    if (kept) reused.delete(context.reuse.key)
    // A read-only caller never takes the lock (src/lock.js readTurn): no writer, here or in another
    // process, ever waits on a read, where one read under the lock held main's tools behind it. It
    // reads while no writer holds the lock, between this process's writers, and keeps what it read only
    // if the lock was still free at the same generation afterwards and every record it read is still
    // the one it read: no writer then started, was midway or finished during the read (a writer that
    // changed one record before the read and another after it changes neither during it), and the
    // store replaces records whole. A read that met a writer reads again; a read that failed is judged
    // the same way: under a consistent state its error stands. The action must only read: it can run
    // more than once. Lock metadata that cannot be listed, read or validated proves nothing about a
    // writer, so it counts as held: the read waits, as every acquisition, a writer's too, waits on such
    // a record (src/lock.js), so no reader ever reads beside its holder.
    const lockFile = path.join(directory, "locks/store.lock")
    if (context.readOnly) return withLock(lockFile, async (free) => {
      for (;;) {
        const before = await free()
        const reads = readDependencies()
        const outcome = await observed.run(reads, () => Promise.resolve().then(() => action(reading)))
          .then((value) => ({ value }), (error) => ({ failed: true, error }))
        const [unchanged, after] = await Promise.all([unchangedReads(reads), lockState(lockFile).catch(() => ({ generation: -1, free: false }))])
        if (!unchanged || !after.free || after.generation !== before.generation) continue
        if (outcome.failed) throw outcome.error
        if (context.reuse && !reads.changed) {
          reused.set(context.reuse.key, { reads, value: structuredClone(outcome.value) })
          if (reused.size > 32) reused.delete(reused.keys().next().value)
        }
        return outcome.value
      }
    }, { ...options, shared: true })
    return withLock(lockFile, async () => {
      const ownership = { active: true }
      try { return await action(transactionFor(ownership)) } finally { ownership.active = false }
    }, options)
  }
  // The manifest names the folder the records were made in and the team folder's identity on its
  // disk, which proves a later move (src/team-rehome.js).
  const manifest = async () => {
    const manifest = await json(path.join(directory, "manifest.json"), true)
    if (!manifest && initialize) return atomic(path.join(directory, "manifest.json"), { version: 1, workspace: root, folder: await folderIdentity(directory) })
    if (manifest?.version !== 1 || typeof manifest.workspace !== "string" || !path.isAbsolute(manifest.workspace))
      throw new Error("Invalid team manifest version or workspace identity")
    return manifest
  }
  // The manifest is written once: only a missing one takes the lock, to create it. Every store an
  // Instance or tool opens used to take it just to read the manifest.
  const created = initialize && !await json(path.join(directory, "manifest.json"), true)
  if (created) await locked(manifest)
  const recorded = await manifest()

  const snapshotFile = (id) => path.join(directory, "snapshots", `${taskID(id)}.json`)
  const grantsFile = (id) => path.join(directory, "path-grants", `${taskID(id)}.json`)
  const taskFile = (id) => path.join(directory, "tasks", `${taskID(id)}.json`)
  const archiveFile = (id) => path.join(directory, "archive", `${taskID(id)}.json`)
  const actorFile = (id) => path.join(directory, "actors", `${digest(sessionID(id))}.json`)
  const reviewFile = (id) => path.join(directory, "reviews", `${id}.json`)
  const rawTask = async (id, reads) => {
    const record = await json(taskFile(id), true, reads) ?? await json(archiveFile(id), false, reads)
    if (record.version !== 1 || record.id !== id || !Number.isSafeInteger(record.revision) || record.revision < 1
      || !Object.hasOwn(TASK_TRANSITIONS, record.state) || !/^[a-z][a-z0-9-]{0,47}$/.test(record.agent ?? ""))
      throw new Error(`Invalid task record ${id}`)
    if (record.worktree !== path.join(state, "worktrees", id) || record.branch !== `nurel-${id.slice(5)}`)
      throw new Error(`Invalid immutable task paths ${id}`)
    if (!record.coordinator || record.coordinator.directory !== root || !/^[\w-]{1,200}$/.test(record.coordinator.sessionID ?? "")
      || !/^[a-f0-9]{64}$/.test(record.snapshotDigest ?? "") || !TASK_PHASES.includes(record.phase)
      || !record.counters || ["modelRequests", "toolCalls", "reviewRounds"].some((key) => !Number.isSafeInteger(record.counters[key]) || record.counters[key] < 0)
      || record.writeEpoch !== undefined && (!Number.isSafeInteger(record.writeEpoch) || record.writeEpoch < 0)
      || record.reviewTimeoutID !== undefined && !/^review-[a-f0-9]{32}$/.test(record.reviewTimeoutID)
      || record.reviewFailureID !== undefined && !/^review-[a-f0-9]{32}$/.test(record.reviewFailureID)
      || record.approvalID !== undefined && record.approvalID !== null && !/^approval-[a-f0-9]{32}$/.test(record.approvalID)
      || record.approvalID && record.reviewID !== null
      || (record.sessionID !== null && !/^[\w-]{1,200}$/.test(record.sessionID ?? "")))
      throw new Error(`Invalid task identity or counters ${id}`)
    reviewRoundsUsed(record)
    validateReviewHistory(record.reviewHistory, record.counters.reviewRounds)
    return { ...record, writeEpoch: record.writeEpoch ?? 0 }
  }
  const task = async (id, checks = readChecks()) => {
    const archived = archives.get(taskID(id))
    if (archived) {
      const active = await recordInfo(taskFile(id), true, checks)
      if (!active && recordIdentity(await recordInfo(archiveFile(id), false, checks)) === archived.identity
        && await unchangedReads(archived.recordReads, checks) && await unchangedReads(archived.evidenceReads, checks)) {
        rememberCached(archived.recordReads, archived.evidenceReads)
        return structuredClone(archived.value)
      }
      archives.delete(id)
      evidence.delete(id)
    }
    // An active task whose record, snapshot and evidence are still the files it was read from is the
    // task read then: those files are looked at, not read, validated and hashed again. A coder's step
    // loads its task about a dozen times, several of them under the store lock. Callers get a copy.
    const known = actives.get(id)
    if (known && await unchangedReads(known.reads, checks)) {
      rememberCached(known.reads)
      return structuredClone(known.value)
    }
    actives.delete(id)
    const reads = readDependencies()
    const record = await rawTask(id, reads)
    const frozen = await json(snapshotFile(id), false, reads)
    if (frozen.version !== 1 || frozen.digest !== record.snapshotDigest || recordDigest(frozen.snapshot) !== record.snapshotDigest
      || frozen.snapshot?.agent !== record.agent || frozen.snapshot?.version !== 1)
      throw new Error(`Corrupt snapshot for task ${id}`)
    // Main's additions to its paths (src/team-paths.js), read with it, so every check of a write sees them.
    const loaded = { ...record, snapshot: frozen.snapshot, pathGrants: validGrants(await json(grantsFile(id), true, reads), id) }
    const key = recordDigest(record)
    const cached = evidence.get(id)
    const hit = cached?.key === key && await unchangedReads(cached.reads, checks)
    if (hit) rememberCached(cached.reads)
    const validated = hit ? cached : await taskEvidence(loaded)
    loaded.reviewHistory = [...validated.history]
    loaded.reviewRejections = [...validated.rejections]
    if (!hit && await unchangedReads(validated.reads)) evidence.set(id, { ...validated, key })
    // An archive cache also depends on its snapshot and historical evidence.
    // A new active record, replaced file, missing receipt or escaped parent still
    // takes the ordinary validation/refusal path. Cached observations are never shared: callers may
    // change what they get, so each read is a copy.
    if (reads.files.has(archiveFile(id)) && await unchangedReads(reads) && await unchangedReads(validated.reads))
      archives.set(id, { identity: reads.files.get(archiveFile(id)).identity, recordReads: reads,
        evidenceReads: validated.reads, value: structuredClone(loaded) })
    // Identities are taken before each read, so a file replaced meanwhile is only ever a later miss.
    if (!reads.files.has(archiveFile(id)) && !reads.changed && !validated.reads.changed)
      actives.set(id, { reads: joinedReads(reads, validated.reads), value: structuredClone(loaded) })
    return loaded
  }
  const taskEvidence = async (loaded) => {
    const reads = readDependencies()
    const view = { workspace: root, records: (folder) => records(folder, reads), task: async (target) => {
      if (target !== loaded.id) throw new Error("Review evidence belongs to a different task")
      return loaded
    } }
    try {
      loaded.reviewHistory = [...(loaded.reviewHistory
        ?? (loaded.counters.reviewRounds === 0 ? [] : await legacyReviewHistory(view, loaded)))]
      loaded.reviewRejections = await contentRejections(view, loaded)
      if (loaded.reviewRefunds?.length) {
        // The index is only a lookup hint. Budget credit requires every immutable
        // receipt; use this loaded task to avoid recursively re-reading its index.
        for (const reviewID of loaded.reviewRefunds) {
          const refund = await readReviewRefund(view, reviewID)
          if (!refund || refund.taskID !== loaded.id) throw new Error("Task review refund has no matching immutable receipt")
        }
      }
      return { history: [...loaded.reviewHistory], rejections: [...loaded.reviewRejections], reads }
    } catch (error) {
      // A skipped task can become readable when its evidence alone is repaired. Keep just the
      // implicated record folders, so that lookup need not scan all tasks or all review folders.
      error.taskEvidenceFolders = [...new Set([...reads.files.keys()].map((file) => path.dirname(file)).concat([...reads.folders.keys()],
        typeof error.path === "string" ? [error.syscall === "realpath" ? error.path : path.dirname(error.path)] : [])
        .map((folder) => path.relative(directory, folder).split(path.sep).join("/"))
        .filter((folder) => folder && !path.posix.isAbsolute(folder) && !folder.split("/").includes("..")))].sort()
      throw error
    }
  }
  const taskNames = async (folder) => {
    const target = path.join(directory, folder)
    if (await realpath(target) !== target) throw new Error("Task record directory escaped its workspace path")
    const names = await readdir(target)
    if (names.some((name) => name.endsWith(".json") && !/^task-[a-f0-9]{32}\.json$/.test(name))) throw new Error("Invalid task record filename")
    return names.filter((name) => /^task-[a-f0-9]{32}\.json$/.test(name)).sort().map((name) => name.slice(0, -5))
  }
  // tasks/ and archive/ are read one after the other, so a task archived in between (an atomic rename
  // from one to the other) shows in both listings: of the names listed in both (file names, or IDs with
  // ext ""), those whose tasks/ record is gone by now moved, and are listed once, as archived; one still
  // in both folders is a real duplicate. A gate run once saw a parallel team's read refuse that move.
  const moved = async (active, archived, ext = "") => new Set((await Promise.all(active.filter((name) => archived.includes(name)).map((name) =>
    lstat(path.join(directory, "tasks", ext ? name : `${name}.json`)).then(() => [], (error) => { if (error.code === "ENOENT") return [name]; throw error })))).flat())
  const archiveTask = async (id) => {
    const target = path.join(directory, "archive", `${taskID(id)}.json`)
    if (await realpath(path.dirname(target)) !== path.dirname(target)) throw new Error("Task archive escaped its workspace")
    const exists = await lstat(target).catch((error) => { if (error.code === "ENOENT") return; throw error })
    if (exists) throw new Error(`Ambiguous duplicate task archive ${id}`)
    await rename(taskFile(id), target)
  }
  // readable: the tasks that can be read, leaving out a record that cannot (taskRecords), for a sweep
  // that carries on for the rest; otherwise one such record refuses the whole read.
  const tasks = async ({ activeOnly = false, readable = false } = {}) => {
    if (readable) return (await taskRecords({ activeOnly })).tasks
    const listed = await taskNames("tasks")
    const archived = activeOnly ? [] : await taskNames("archive")
    const gone = await moved(listed, archived)
    const ids = [...listed.filter((id) => !gone.has(id)), ...archived]
    if (new Set(ids).size !== ids.length) throw new Error("Ambiguous duplicate active/archived task")
    const checks = readChecks()
    if (!activeOnly) return Promise.all(ids.sort().map((id) => task(id, checks)))
    const active = (await Promise.all(ids.sort().map((id) => rawTask(id)))).filter((record) => !ENDED.has(record.state))
    return Promise.all(active.map((record) => task(record.id, checks)))
  }
  // Every task (activeOnly: the unfinished ones in tasks/), each read on its own and in full, as
  // { tasks, damaged }: a record that cannot be read is listed in damaged instead of failing the whole
  // read, by the name nurelcode team prune --task takes for it and why, with its state where the record
  // itself reads and only its snapshot or review evidence does not. tasks() refuses on one, since a
  // damaged record may hide a merge; this is for callers that must decide what to do meanwhile
  // (src/live-config.js), carry on for the tasks that read (the root's sweeps) or name the record.
  const taskRecords = async ({ activeOnly = false, withDependencies = false } = {}) => {
    const checks = readChecks()
    const listing = async (folder) => {
      const target = path.join(directory, folder)
      if (await realpath(target) !== target) throw new Error("Task record directory escaped its workspace path")
      return (await readdir(target)).filter((name) => name.endsWith(".json"))
    }
    const active = await listing("tasks")
    const archived = activeOnly ? [] : await listing("archive")
    const gone = await moved(active, archived, ".json")
    const names = new Set(active.filter((name) => !gone.has(name)))
    const duplicates = new Set()
    for (const name of archived) {
      if (names.has(name)) duplicates.add(name)
      names.add(name)
    }
    const read = await Promise.all([...names].sort().map(async (name) => {
      if (!/^task-[a-f0-9]{32}\.json$/.test(name)) return { damaged: { name, reason: "Invalid task record filename" } }
      const id = name.slice(0, -5)
      if (duplicates.has(name)) return { damaged: { name: id, reason: "Ambiguous duplicate active/archived task" } }
      const kept = (state) => !activeOnly || !ENDED.has(state)
      return task(id, checks).then((loaded) => kept(loaded.state) ? { task: loaded } : {}, (error) => rawTask(id)
        .then((record) => kept(record.state) ? { damaged: { name: id, reason: error.message, state: record.state,
          ...withDependencies ? { evidence: error.taskEvidenceFolders ?? [] } : {} } } : {}, () => ({ damaged: { name: id, reason: error.message,
          ...withDependencies ? { evidence: error.taskEvidenceFolders ?? [] } : {} } })))
    }))
    return { tasks: read.flatMap((item) => item.task ? [item.task] : []), damaged: read.flatMap((item) => item.damaged ? [item.damaged] : []) }
  }
  // A team record that cannot be read can stop everything that must read it: a task record the broker's
  // start and a running NurelCode's reload, a lane record every request on its server. The user sets it
  // aside by name: under the store lock, while judge (given the transaction and the record's path) still
  // finds it damaged, it moves into damaged/ with its bytes kept, and the team log says where. judge
  // resolves why it cannot be read, or throws why it stays. A read that failed for a reason that does not
  // show the record damaged (no file handle free just then, no access to another file) leaves it too.
  // setAsideTask and src/team-lane-command.js setAsideLane judge.
  const setAsideRecord = (folder, file, judge, { dryRun = false, label, task: id } = {}) => locked(async (transaction) => {
    if (!["tasks", "archive", "lanes"].includes(folder) || typeof file !== "string" || !file.endsWith(".json") || path.basename(file) !== file)
      throw new Error(`Name the ${label} to set aside by its file name in ${path.join(directory, String(folder))}`)
    const source = path.join(directory, folder, file)
    if (!await lstat(source).catch((error) => { if (error.code === "ENOENT") return; throw error })) throw new Error(`No ${label} ${file} in ${path.dirname(source)}`)
    const failure = await judge(transaction, source)
    // Content and shape, a file it needs that is gone, or the record's own permissions.
    if (failure.syscall && failure.code !== "ENOENT" && !(["EACCES", "EPERM"].includes(failure.code) && failure.path === source))
      throw new Error(`The ${label} ${file} could not be read (${failure.message.slice(0, 300)}), which does not show the record is damaged; fix that or try again`)
    const aside = path.join(directory, "damaged")
    const target = path.join(aside, `${Date.now()}-${file}`)
    if (dryRun) return { record: file, reason: failure.message, target }
    await mkdir(aside, { recursive: true, mode: 0o700 })
    if (await realpath(aside) !== aside) throw new Error("Team damaged-record folder escaped its workspace")
    await rename(source, target)
    await logTeam(directory, { type: "note", ...(id ? { task: id } : {}), from: "user",
      detail: `Set aside the ${label} ${file}, which could not be read (${failure.message.slice(0, 300)}); its bytes are kept as ${path.relative(root, target)}` })
    return { record: file, reason: failure.message, target }
  }, { operation: "record.setAside", readOnly: dryRun })
  // A task record, by its task ID or file name (nurelcode team prune --task NAME), in tasks/ or the
  // archive (an archived one stops the broker's start as well), set aside while a full read of it fails.
  // Work on a task set aside reads its record at its next step and stops there, as it would have on the
  // damaged record.
  const setAsideTask = async (name, options = {}) => {
    const file = /^task-[a-f0-9]{32}$/.test(name ?? "") ? `${name}.json` : name
    if (typeof file !== "string" || !file.endsWith(".json") || path.basename(file) !== file)
      throw new Error("Name the task record to set aside by its task ID or its file name in the team's tasks folder")
    const archived = await lstat(path.join(directory, "archive", file)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
    const active = await lstat(path.join(directory, "tasks", file)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
    if (!active && !archived) throw new Error(`No task record ${file} in ${path.join(directory, "tasks")}`)
    const id = /^task-[a-f0-9]{32}\.json$/.test(file) ? file.slice(0, -5) : undefined
    // Reads take the active copy of a task that is in both folders, so the archived copy is set aside.
    const folder = archived ? "archive" : "tasks"
    return setAsideRecord(folder, file, async () => {
      const duplicate = folder === "archive" && await lstat(path.join(directory, "tasks", file)).then(() => true, () => false)
      const failure = duplicate ? new Error("Ambiguous duplicate active/archived task") : id ? await task(id).then(() => undefined, (error) => error) : new Error("Invalid task record filename")
      if (!failure) throw new Error(`Task record ${file} can be read, so it stays; only a record that cannot be read is set aside`)
      // Preserve a damaged task's request-cap charge before moving its record aside, even if a
      // prior post-publication ledger write had failed. Validate any snapshot or recovery charge
      // identity before writing so a damaged snapshot never corrupts the confirmed charge ledger.
      if (id && !options.dryRun) {
        const snap = await json(snapshotFile(id), true).catch(() => undefined)
        const authenticated = Boolean(snap && typeof snap.digest === "string" && snap.snapshot && snap.digest === recordDigest(snap.snapshot))
        const recoveryRecord = await json(recordPath(`history-recovery/${id}.json`), true).catch(() => undefined)
        const parentRecovery = /^task-[a-f0-9]{32}$/.test(recoveryRecord?.from ?? "")
          ? await json(recordPath(`history-recovery/${recoveryRecord.from}.json`), true).catch(() => undefined) : undefined
        const linkedParent = parentRecovery?.to === id ? await task(recoveryRecord.from).catch(() => undefined) : undefined
        const request = authenticated && validFrozenRequest(snap.snapshot.request) ? snap.snapshot.request
          : validFrozenRequest(linkedParent?.snapshot?.request) ? linkedParent.snapshot.request : undefined
        const rawCharge = authenticated ? snap.snapshot.recovery?.chargeID : undefined
        const verifiedCharge = rawCharge !== undefined
          ? (/^task-[a-f0-9]{32}$/.test(rawCharge) ? rawCharge : undefined)
          : linkedParent ? requestChargeID(linkedParent) : authenticated ? id : undefined
        if (request && verifiedCharge) {
          const ledgerPath = `request-charges/${chargeLedgerName(request.batchID)}`
          const ledger = await json(recordPath(ledgerPath), true).catch(() => undefined)
          const admitted = new Set([...(ledger?.admitted ?? []), verifiedCharge])
          await writeRecord(ledgerPath, { version: 1, requestID: request.requestID, batchID: request.batchID, limit: request.limit,
            admitted: [...admitted].sort(), claims: liveClaims(ledger?.claims) })
        }
      }
      return failure
    }, { ...options, label: folder === "archive" ? "archived task record" : "task record", task: id })
  }
  // What changed in the team's records, for a sweep to skip a pass that would find what the last one
  // found: the identity of each top-level entry, and of each mailbox (mail lands one level down, and
  // unread urgent mail wakes its owner). Creating, replacing or removing a record changes its
  // folder's identity. The lock's generations, the terminal UIs' heartbeats (attached), the log's
  // appends and the outcomes of ended tasks with the team's record of them (src/team-outcomes.js),
  // which a sweep itself writes, change nothing a sweep reads, and are left out.
  const signature = async () => {
    const mailboxes = (await readdir(path.join(directory, "mail")).catch(() => [])).map((name) => path.join("mail", name))
    const names = [...(await readdir(directory)).filter((name) => !UNSIGNED.has(name)), ...mailboxes].sort()
    const infos = await Promise.all(names.map((name) => lstat(path.join(directory, name)).catch(() => null)))
    return names.map((name, index) => `${name}:${recordIdentity(infos[index])}`).join("|")
  }
  const archiveEnded = (id) => locked(async () => {
    const current = await task(id)
    if (!ENDED.has(current.state)) throw new Error("Only ended tasks may be archived")
    if (await lstat(taskFile(id)).catch((error) => { if (error.code === "ENOENT") return; throw error })) await archiveTask(id)
    return current
  })
  // Admission reads only active snapshots. A terminal record published just
  // before a crash remains terminal and is moved on the next locked admission.
  const admissionTasks = async () => {
    const active = []
    for (const id of await taskNames("tasks")) {
      const record = await rawTask(id)
      if (ENDED.has(record.state)) await archiveTask(id)
      if (!ENDED.has(record.state)) active.push(await task(id))
    }
    return active
  }
  // Every model request reads its session's actor record about five times (its pause check, its
  // native evidence and its lane admission, src/team-transport.js). A record is only ever replaced
  // whole, so while its file keeps the identity it had when read, its text is the one read then.
  const actorTexts = new Map()
  trackSizes("team-store", { archives, actives, reused, evidence, actorTexts })
  const actor = async (identity) => {
    const id = sessionID(identity.sessionID)
    const currentDirectory = await realpath(identity.directory)
    const indexed = unmixed(await json(actorFile(id), true, undefined, actorTexts))
    if (indexed?.role === "coordinator") {
      if (indexed.version !== 1 || indexed.sessionID !== id || indexed.directory !== root || currentDirectory !== root)
        throw new Error("Coordinator identity/directory mismatch")
      return { ...indexed, agent: "nurel" }
    }
    if (indexed?.role === "reviewer") {
      const reviewer = checkedReviewer(indexed, id)
      if (currentDirectory !== reviewer.directory) throw new Error("Reviewer identity/directory mismatch")
      return reviewer
    }
    if (indexed?.role === "council") {
      const member = checkedCouncil(indexed, id, root)
      if (currentDirectory !== root) throw new Error("Council identity/directory mismatch")
      return member
    }
    if (indexed && (indexed.version !== 1 || indexed.sessionID !== id || indexed.role !== "coder"))
      throw new Error("Invalid actor identity record")
    // A binding is authoritative in the task. An interrupted derived-index write
    // may leave no index, so recover by scanning rather than creating a new child.
    const matches = indexed ? [await task(indexed.taskID)] : (await tasks()).filter((item) => item.sessionID === id)
    if (matches.length !== 1 || matches[0].sessionID !== id) throw new Error("Unknown or ambiguous actor identity")
    const selected = matches[0]
    if (currentDirectory !== selected.worktree || await realpath(selected.worktree) !== selected.worktree)
      throw new Error("Task actor identity/directory mismatch")
    return { role: "coder", agent: selected.agent, taskID: selected.id, sessionID: id,
      directory: selected.worktree, coordinatorSessionID: selected.coordinator.sessionID, snapshot: selected.snapshot, state: selected.state }
  }
  // A reviewer session runs at the workspace root (legacy reviewers) or in a detached
  // review worktree whose admission the review runner published first; the latter's
  // frozen reviewer always comes from that admission.
  const registerReviewer = (identity) => locked(async () => {
    const id = sessionID(identity.sessionID)
    const directory = await realpath(identity.directory)
    const reviewID = directory === root ? null : path.basename(directory)
    if (reviewID !== null && (!/^review-[a-f0-9]{32}$/.test(reviewID) || directory !== path.join(state, "reviews", reviewID)))
      throw new Error("A reviewer runs at the workspace root or its review worktree")
    const review = reviewID && await json(reviewFile(reviewID), true)
    if (reviewID && (!review || ![1, 2].includes(review.version) || review.id !== reviewID || review.directory !== directory || review.reviewer?.agent !== identity.agent
      || recordDigest(review.reviewer.snapshot) !== review.reviewer.snapshotDigest || (identity.snapshot && recordDigest(identity.snapshot) !== review.reviewer.snapshotDigest)))
      throw new Error(`No matching review admission for ${identity.agent} in ${directory}`)
    if (review) await activeReview(review, ["waiting-review", "reviewing"])
    const snapshot = review ? review.reviewer.snapshot : identity.snapshot
    if (snapshot?.version !== 1 || snapshot.role !== "reviewer" || snapshot.agent !== identity.agent || typeof snapshot.model?.lane !== "string"
      || !Number.isSafeInteger(snapshot.bounds?.modelRequests) || snapshot.bounds.modelRequests < 1 || !Number.isSafeInteger(snapshot.bounds?.timeoutMs) || snapshot.bounds.timeoutMs < 1)
      throw new Error("Invalid frozen reviewer snapshot")
    const existing = await json(actorFile(id), true)
    if (existing) {
      if (existing.role !== "reviewer" || existing.agent !== identity.agent || existing.directory !== directory || existing.snapshotDigest !== recordDigest(snapshot))
        throw new Error("Session already has a different actor identity")
      return checkedReviewer(existing, id)
    }
    if ((await tasks()).some((item) => item.sessionID === id)) throw new Error("Session already belongs to a task")
    if (review && review.sessionID !== null && review.sessionID !== id) throw new Error(`Review ${reviewID} is already bound to another session`)
    const record = { version: 1, role: "reviewer", sessionID: id, directory, agent: identity.agent, reviewID,
      parentSessionID: typeof identity.parentSessionID === "string" ? sessionID(identity.parentSessionID) : null,
      snapshotDigest: recordDigest(snapshot), snapshot, createdAt: Date.now() }
    if (review) await atomic(reviewFile(reviewID), { ...review, sessionID: id })
    await atomic(actorFile(id), record)
    return checkedReviewer(record, id)
  })
  // A council member's session runs at the workspace root, as main's own agent (a fork) or the
  // council agent (cold). It is registered before its first prompt, so no hook can take it for
  // a coordinator, and its frozen snapshot fixes its model, lane, rank and per-turn budget.
  const registerCouncil = (identity) => locked(async () => {
    const id = sessionID(identity.sessionID)
    if (await realpath(identity.directory) !== root) throw new Error("A council member runs at the workspace root")
    const snapshot = identity.snapshot
    if (!councilSnapshotShape(snapshot)) throw new Error("Invalid frozen council snapshot")
    const existing = await json(actorFile(id), true)
    if (existing) {
      if (existing.role !== "council" || existing.snapshotDigest !== recordDigest(snapshot)) throw new Error("Session already has a different actor identity")
      return checkedCouncil(existing, id, root)
    }
    if ((await tasks()).some((item) => item.sessionID === id)) throw new Error("Session already belongs to a task")
    const record = { version: 1, role: "council", sessionID: id, directory: root, member: snapshot.member, consultation: snapshot.consultation,
      snapshotDigest: recordDigest(snapshot), snapshot, createdAt: Date.now() }
    await atomic(actorFile(id), record)
    return checkedCouncil(record, id, root)
  })
  // A council record that fails its checks throws rather than reading as "not a member", so a
  // damaged member session is never registered as a coordinator.
  const isCouncil = async (value) => {
    const id = sessionID(value)
    const record = unmixed(await json(actorFile(id), true, undefined, actorTexts))
    if (record?.role !== "council") return false
    checkedCouncil(record, id, root)
    return true
  }
  // One admitted user message of a council session is one turn's job: its budget is the member's
  // steps per turn, its deadline the turn's, never later than the member's turn time.
  const admitCouncilJob = (identity) => locked(async () => {
    const id = sessionID(identity.sessionID)
    if (typeof identity.messageID !== "string" || !/^[\w-]{1,200}$/.test(identity.messageID)) throw new Error("Invalid council job message")
    const indexed = await json(actorFile(id), true)
    if (indexed?.role !== "council") throw new Error(`${id} is not a registered council member`)
    const member = checkedCouncil(indexed, id, root)
    const relative = `council-jobs/${digest(id)}/${digest(identity.messageID)}.json`
    const existing = await json(recordPath(relative), true)
    if (existing) return existing
    const admittedAt = Date.now()
    if (!Number.isSafeInteger(identity.deadlineAt) || identity.deadlineAt <= admittedAt || identity.deadlineAt > admittedAt + member.snapshot.bounds.timeoutMs)
      throw new Error("A council job deadline must be in the future and not beyond the member's turn time")
    const job = { version: 1, sessionID: id, messageID: identity.messageID, limit: member.snapshot.bounds.modelRequests, counters: { modelRequests: 0 }, admittedAt, deadlineAt: identity.deadlineAt }
    await writeRecord(relative, job, { exclusive: true })
    return job
  })
  // The admitted turn users of one council session, for strict compaction lineage.
  const councilJobs = async (value) => {
    const id = sessionID(value)
    const jobs = records(`council-jobs/${digest(id)}`)
    const found = new Set()
    for (const name of await jobs.list({ namesOnly: true })) {
      const job = await jobs.read(name)
      if (job?.version !== 1 || job.sessionID !== id || name !== `${digest(job.messageID)}.json`) throw new Error(`Damaged council job ${name}`)
      found.add(job.messageID)
    }
    return found
  }
  // A detached reviewer acts only while its review is its task's current one. Its session
  // may bind once the review is admitted; its jobs (and generations) need it reviewing.
  const activeReview = async (review, states = ["reviewing"]) => {
    const current = await task(review.taskID).catch(() => undefined)
    if (current?.reviewID !== review.id || !states.includes(current.state)) throw new Error(`Review ${review.id} is not its task's active review`)
    await readReviewBase({ workspace: root, records, task }, current, review)
  }
  // One admitted user message is one reviewer job: its budget and deadline start there,
  // so a reused session never inherits an earlier job's counters or time. A detached
  // reviewer's one job is its review's bound input, with the deadline its dispatch fixed;
  // revocation refuses even an exact retry.
  const admitReviewerJob = (identity) => locked(async () => {
    const id = sessionID(identity.sessionID)
    if (typeof identity.messageID !== "string" || !/^[\w-]{1,200}$/.test(identity.messageID)) throw new Error("Invalid reviewer job message")
    const indexed = await json(actorFile(id), true)
    if (indexed?.role !== "reviewer") throw new Error(`${id} is not a registered reviewer`)
    const reviewer = checkedReviewer(indexed, id)
    const review = reviewer.reviewID && await json(reviewFile(reviewer.reviewID))
    if (review) await activeReview(review)
    const fixed = review ? reviewInputDeadline(review, await json(path.join(directory, "review-inputs", `${review.id}.json`), true), identity.messageID) : undefined
    if (identity.deadlineAt !== undefined && identity.deadlineAt !== fixed)
      throw new Error("A reviewer job deadline is its detached review's fixed input deadline, never the caller's")
    const relative = `reviewer-jobs/${digest(id)}/${digest(identity.messageID)}.json`
    const existing = await json(recordPath(relative), true)
    if (existing && (existing.version !== 1 || existing.sessionID !== id || existing.messageID !== identity.messageID || existing.limit !== reviewer.snapshot.bounds.modelRequests
      || !Number.isSafeInteger(existing.counters?.modelRequests) || existing.counters.modelRequests < 0 || existing.counters.modelRequests > existing.limit
      || !Number.isSafeInteger(existing.admittedAt) || !Number.isSafeInteger(existing.deadlineAt) || existing.deadlineAt > existing.admittedAt + reviewer.snapshot.bounds.timeoutMs))
      throw new Error(`Damaged reviewer job for ${identity.messageID}`)
    if (existing && fixed !== undefined && existing.deadlineAt !== fixed) throw new Error(`Reviewer job ${identity.messageID} conflicts with its review's fixed input deadline`)
    if (existing) return existing
    const admittedAt = Date.now()
    const job = { version: 1, sessionID: id, messageID: identity.messageID, limit: reviewer.snapshot.bounds.modelRequests, counters: { modelRequests: 0 }, admittedAt,
      deadlineAt: fixed ?? admittedAt + reviewer.snapshot.bounds.timeoutMs }
    await writeRecord(relative, job, { exclusive: true })
    return job
  })
  // The admitted job users of one reviewer session, for strict compaction lineage.
  const reviewerJobs = async (sessionIDValue) => {
    const id = sessionID(sessionIDValue)
    const jobs = records(`reviewer-jobs/${digest(id)}`)
    const found = new Set()
    for (const name of await jobs.list({ namesOnly: true })) {
      const job = await jobs.read(name)
      if (job?.version !== 1 || job.sessionID !== id || name !== `${digest(job.messageID)}.json`) throw new Error(`Damaged reviewer job ${name}`)
      found.add(job.messageID)
    }
    return found
  }
  const registerCoordinator = (identity) => locked(async () => {
    const id = sessionID(identity.sessionID)
    if (await realpath(identity.directory) !== root) throw new Error("Coordinator directory must equal the team workspace")
    const existing = unmixed(await json(actorFile(id), true))
    if (existing) {
      if (existing.version !== 1 || existing.role !== "coordinator" || existing.directory !== root || existing.sessionID !== id)
        throw new Error("Session already has a different actor identity")
      return existing
    }
    if ((await tasks()).some((item) => item.sessionID === id)) throw new Error("Session already belongs to a task")
    const registered = { version: 1, role: "coordinator", sessionID: id, directory: root, createdAt: Date.now() }
    await atomic(actorFile(id), registered)
    return registered
  })
  const createTask = (input) => locked(async () => {
    const coordinator = await actor(input.coordinator)
    if (coordinator.role !== "coordinator") throw new Error("Only a registered coordinator can admit tasks")
    const frozen = structuredClone(input.snapshot)
    if (frozen?.version !== 1 || frozen.role !== "coder" || !/^[a-z][a-z0-9-]{0,47}$/.test(frozen.agent ?? ""))
      throw new Error("Invalid frozen coder snapshot")
    if (!input.title?.trim() || input.title.length > 1000 || !input.prompt?.trim() || input.prompt.length > 100000
      || !/^[a-f0-9]{40,64}$/.test(input.baseCommit ?? "") || !/^[a-f0-9]{40,64}$/.test(input.baseTree ?? ""))
      throw new Error("Invalid task title, prompt or git base")
    for (const field of ["modelRequests", "toolCalls", "timeoutMs", "setupTimeoutMs"])
      if (!Number.isSafeInteger(frozen.bounds?.[field]) || frozen.bounds[field] <= 0
        || (field.endsWith("Ms") && frozen.bounds[field] > 2147483647)) throw new Error(`Invalid frozen task bound ${field}`)
    if (!Number.isSafeInteger(frozen.team?.queueLimit) || frozen.team.queueLimit < 1) throw new Error("Invalid frozen queue limit")
    if (frozen.recovery !== undefined && (!/^task-[a-f0-9]{32}$/.test(frozen.recovery?.from ?? "") || typeof frozen.recovery.token !== "string" || !frozen.recovery.token
      || frozen.recovery.chargeID !== undefined && !/^task-[a-f0-9]{32}$/.test(frozen.recovery.chargeID)))
      throw new Error("Invalid frozen recovery binding")
    if (frozen.request !== undefined && !validFrozenRequest(frozen.request))
      throw new Error("Invalid frozen request binding")
    // A history recovery has one successor, ended or not: the task bound to its token.
    const bound = frozen.recovery ? (await taskRecords()).tasks.find((item) => item.snapshot.recovery?.token === frozen.recovery.token) : undefined
    if (bound) {
      const error = new Error(`Task ${frozen.recovery.from} already continues in a fresh session as task ${bound.id}; follow that task with workflow_task_status`)
      error.code = "NUREL_RECOVERY_BOUND"
      error.taskID = bound.id
      throw error
    }
    const active = await admissionTasks()
    // One active task per follow-up line (src/team-submission.js), checked here under the lock that
    // creates the task, so two starts for different coders, in any process, never both get it.
    const running = frozen.lineage ? active.find((item) => item.snapshot.lineage?.key === frozen.lineage.key) : undefined
    if (running) {
      const error = new Error(`Task ${frozen.lineage.parent}'s follow-up already runs as task ${running.id} (${running.agent}, ${running.state}); follow that task with workflow_task_status`)
      error.code = "NUREL_FOLLOWUP_RUNNING"
      error.taskID = running.id
      throw error
    }
    // Enforce the per-request task cap atomically under the admission lock (src/team-request-cap.js),
    // counting distinct admitted charge identities across active, archived and charge-ledger records.
    // A harness-verified recovery successor reuses its parent's original batch and charge identity.
    const requestCharge = frozen.request ? await (async () => {
      const ledgerPath = `request-charges/${chargeLedgerName(frozen.request.batchID)}`
      const [allTasks, ledger] = await Promise.all([tasks(), json(recordPath(ledgerPath), true)])
      validateChargeLedger(ledger, frozen.request.batchID)
      const capacity = await currentCapacity(root, frozen.request, allTasks, ledger, input.requestClaim)
      const admitted = capacity.admitted
      const claims = capacity.claims
      if (frozen.recovery?.chargeID !== undefined) {
        const receipt = await json(recordPath(`history-recovery/${frozen.recovery.from}.json`), true)
        const parent = allTasks.find((item) => item.id === frozen.recovery.from)
        const verified = openRecoveryReceipt(receipt, frozen.recovery.from)
          && receipt.token === frozen.recovery.token
          && parent && validFrozenRequest(parent.snapshot?.request)
          && frozen.request.requestID === parent.snapshot.request.requestID
          && frozen.request.batchID === parent.snapshot.request.batchID
          && frozen.recovery.chargeID === requestChargeID(parent)
          && admitted.has(frozen.recovery.chargeID)
          && recoveryScopeMatches(parent, { agent: frozen.agent, title: input.title, prompt: input.prompt,
            paths: frozen.permission?.taskPaths ?? null, kind: frozen.work?.kind, lineageKey: frozen.lineage?.key ?? null,
            frozenAssets: frozen.assets ?? null,
            manifest: frozen.permission?.manifest ?? null,
            frozenChallenge: frozen.team?.challenge ?? null })
        if (!verified) throw new Error("Invalid verified replacement charge binding: recovery receipt, batch, or scope does not match parent")
        return { ledgerPath, admitted, claims, chargeID: frozen.recovery.chargeID }
      }
      const repair = requireRequestSlot(capacity, frozen.goal?.priority === "main" ? {
        continue_from: input.continueFrom, serves: frozen.goal.serves,
      } : undefined)
      if (repair && frozen.goal.goal !== allTasks.find((task) => task.id === repair.continue_from).snapshot.goal.goal)
        throw new Error("The repair goal changed. Check workflow_task_status before continuing.")
      return { ledgerPath, admitted, claims, chargeID: null, repair }
    })() : undefined
    if (!frozen.request && frozen.recovery?.chargeID !== undefined) throw new Error("Invalid verified replacement charge binding without a frozen request")
    const busy = active.find((item) => item.agent === frozen.agent)
    if (busy) {
      const error = new Error(`An active task already exists for ${frozen.agent} (${busy.id}, ${busy.state})${busy.coordinator.sessionID === coordinator.sessionID ? ""
        : ": an earlier main session holds it; if it is interrupted, workflow_task_cancel releases the coder once that session is quiet, and its work stays on its branch"}`)
      error.code = "NUREL_CODER_BUSY"
      error.agent = frozen.agent
      throw error
    }
    if (active.filter((item) => item.state === "queued").length >= frozen.team.queueLimit) throw new Error("Team task queue limit reached")
    const id = `task-${randomUUID().replaceAll("-", "")}`
    const snapshotDigest = recordDigest(frozen)
    const record = { version: 1, revision: 1, id, operation: randomUUID(), agent: frozen.agent,
      ...(requestCharge?.repair ? { requestRepair: requestCharge.repair.continue_from } : {}),
      state: "queued", phase: "admitted", title: input.title, prompt: input.prompt,
      coordinator: { sessionID: coordinator.sessionID, directory: root },
      worktree: path.join(state, "worktrees", id), branch: `nurel-${id.slice(5)}`,
      baseCommit: input.baseCommit, baseTree: input.baseTree, sessionID: null, snapshotDigest,
      counters: { modelRequests: 0, toolCalls: 0, reviewRounds: 0 }, createdAt: Date.now(),
      startedAt: null, deadlineAt: null, candidate: null, reviewID: null, approvalID: null, reviewHistory: [], writeEpoch: 0, lastError: null }
    // An orphan snapshot is harmless; only the atomic task record admits work.
    const publish = async () => {
      await atomic(snapshotFile(id), { version: 1, digest: snapshotDigest, snapshot: frozen }, true)
      await atomic(taskFile(id), record, true)
    }
    if (frozen.goal?.swarm) {
      const { publishSwarm } = await import("./team-swarm.js")
      await publishSwarm({ workspace: root, records }, frozen, coordinator.sessionID, await tasks(), publish)
    } else {
      // controlRun also holds this store lock. Cover manual starts and
      // continuations admitted while a research run is switching on.
      if (researchActive((await loadGoal(root)).goal))
        throw new Error("Research accepts only its own read-only investigations. Check workflow_goal_status before assigning work.")
      await publish()
    }
    if (requestCharge) {
      requestCharge.admitted.add(requestCharge.chargeID ?? id)
      // The durable task record above is the charge: if this ledger write fails after publication,
      // preserve and return the admitted task ID, record any consumed claim locally, log the
      // failure, and let the next admission's union write reconcile the ledger (S33/L19).
      await writeRecord(requestCharge.ledgerPath, {
        version: 1,
        requestID: frozen.request.requestID,
        batchID: frozen.request.batchID,
        limit: frozen.request.limit,
        admitted: [...requestCharge.admitted].sort(),
        claims: requestCharge.claims,
      }).catch(async (error) => {
        if (input.requestClaim) markClaimConsumed(input.requestClaim)
        await logTeam(directory, { type: "note", task: id, from: "root",
          detail: `Request cap charge ledger update failed after admitting ${id} (${error.message.slice(0, 200)}); charge stays preserved from the task record and reconciles on the next admission` }).catch(() => undefined)
      })
    }
    await logTeam(directory, { type: "task", task: id, agent: frozen.agent, from: null, to: "queued", detail: input.title })
    return { ...record, snapshot: frozen, reviewRejections: [], pathGrants: [] }
  })
  const claimRequestSlot = (request, start) => locked(async () => {
    if (!validFrozenRequest(request)) throw new Error("Invalid frozen request binding")
    const ledgerPath = `request-charges/${chargeLedgerName(request.batchID)}`
    const [allTasks, ledger] = await Promise.all([tasks(), json(recordPath(ledgerPath), true)])
    validateChargeLedger(ledger, request.batchID)
    const capacity = await currentCapacity(root, request, allTasks, ledger)
    const repair = requireRequestSlot(capacity, start)
    const claim = { ...newClaim(), ...(repair ? { repair: repair.serves } : {}) }
    await writeRecord(ledgerPath, {
      version: 1,
      requestID: request.requestID,
      batchID: request.batchID,
      limit: request.limit,
      admitted: [...capacity.admitted].sort(),
      claims: [...capacity.claims, claim],
    })
    return claim.token
  }, { operation: "request.claim" })
  const releaseRequestSlot = (batchID, token) => locked(async () => {
    if (typeof batchID !== "string" || typeof token !== "string") return
    const ledgerPath = `request-charges/${chargeLedgerName(batchID)}`
    const ledger = await json(recordPath(ledgerPath), true)
    if (!ledger) return
    validateChargeLedger(ledger, batchID)
    await writeRecord(ledgerPath, { ...ledger, claims: liveClaims(ledger.claims, token) })
  }, { operation: "request.release" })
  const bindSession = (id, binding) => locked(async () => {
    const record = await task(id)
    expected(record, binding.revision)
    if (record.state !== "queued" || record.sessionID) throw new Error("Task session is already bound or no longer queued")
    const nativeID = sessionID(binding.sessionID)
    if (await realpath(record.worktree) !== record.worktree) throw new Error("Task worktree directory escaped its recorded identity")
    contained(root, record.worktree)
    if (await json(actorFile(nativeID), true) || (await tasks()).some((item) => item.sessionID === nativeID))
      throw new Error("Native session already has an actor identity")
    const updated = { ...withoutSnapshot(record), revision: record.revision + 1, sessionID: nativeID, phase: "bound" }
    await atomic(taskFile(id), updated)
    await atomic(actorFile(nativeID), { version: 1, role: "coder", taskID: id, sessionID: nativeID })
    return { ...updated, snapshot: record.snapshot, reviewRejections: record.reviewRejections, pathGrants: record.pathGrants }
  })
  const transitionTask = async (id, change, expiredReview = null, failedReview = null, refundedReview = null) => {
    const record = await task(id)
    expected(record, change.revision)
    const allowed = ["revision", "state", "phase", "candidate", "reviewID", "approvalID", "lastError", "counters", "disposition"]
    for (const field of Object.keys(change)) if (!allowed.includes(field)) throw new Error(`Immutable or unknown task field ${field}`)
    // Why an interrupted coder cannot simply be resumed (src/team-broker.js): history-blocked, with the
    // fresh-session recoveries NurelCode already started in a row for its work.
    if (change.disposition !== undefined && change.disposition !== null && (change.disposition.kind !== "history-blocked"
      || !Number.isSafeInteger(change.disposition.recovered) || change.disposition.recovered < 0 || Object.keys(change.disposition).length !== 2))
      throw new Error("Invalid task disposition")
    if (ENDED.has(record.state)) throw new Error("Terminal task cannot transition or resume")
    if (change.state !== record.state && !(TASK_TRANSITIONS[record.state].includes(change.state) || STOPS.includes(change.state)
      || (expiredReview || failedReview || refundedReview) && record.state === "reviewing" && change.state === "waiting-review"
      || ["integrating", "waiting-review"].includes(record.state) && change.state === "approved" && change.approvalID))
      throw new Error(`Illegal task transition ${record.state} -> ${change.state}`)
    // Once its merge is past draining, a task ends only with that merge's outcome, so a
    // cancel or deadline cannot race git changing the main checkout.
    if (STOPS.includes(change.state) && record.state === "integrating") {
      const merging = (await json(recordPath("integrations/current.json"), true))?.intent
      if (merging?.taskID === id && merging.phase !== "draining") throw new Error(`Task ${id} is being merged into ${merging.target}; it ends only with that merge's outcome`)
    }
    if (change.state === "running" && !record.sessionID) throw new Error("Running task requires a bound session")
    if (change.phase !== undefined && !TASK_PHASES.includes(change.phase))
      throw new Error("Invalid task phase")
    if (change.counters) for (const [name, value] of Object.entries(change.counters))
      if (!Object.hasOwn(record.counters, name) || !Number.isSafeInteger(value) || value < record.counters[name]) throw new Error("Task counters cannot decrease or change identity")
    const nextRound = change.counters?.reviewRounds ?? record.counters.reviewRounds
    if (nextRound !== record.counters.reviewRounds) {
      const admitted = await records("reviews").read(`${change.reviewID}.json`)
      if (nextRound !== record.counters.reviewRounds + 1 || record.state !== "waiting-review" || change.state !== record.state
        || !/^review-[a-f0-9]{32}$/.test(change.reviewID ?? "") || admitted?.id !== change.reviewID || admitted.round !== nextRound
        || admitted.taskID !== record.id || admitted.identityHash !== reviewIdentity(admitted) || admitted.taskSnapshotDigest !== record.snapshotDigest
        || admitted.taskDeadlineAt !== record.deadlineAt || !isDeepStrictEqual(admitted.candidate, record.candidate)
        || record.reviewHistory.includes(admitted.id)) throw new Error("Review attempt history requires the next exact admission")
    }
    const startedAt = record.startedAt ?? (change.state === "running" ? Date.now() : null)
    // Editing reopens without the old candidate. A fresh review cycle or any
    // candidate movement also invalidates the old review, even when a caller
    // passes its pointer again. Binding a new review on an unchanged waiting
    // candidate remains a separate, idempotent admission operation.
    const changedCandidate = Object.hasOwn(change, "candidate") && !isDeepStrictEqual(change.candidate, record.candidate)
    const reopened = change.state === "fixing" && record.state !== "fixing"
      || change.state === "running" && !["queued", "running", "fixing"].includes(record.state)
    const approving = change.approvalID && change.approvalID !== record.approvalID
    if (approving && (!["integrating", "waiting-review"].includes(record.state) || change.state !== "approved" || change.reviewID !== null))
      throw new Error("Carried approval requires exact clean rebase publication")
    const cycle = reopened || change.state === "fixing" ? { candidate: null, reviewID: null, approvalID: null }
      : approving ? { reviewID: null, approvalID: change.approvalID }
        : changedCandidate || change.state === "waiting-review" && record.state !== "waiting-review" ? { reviewID: null, approvalID: null } : {}
    const writeEpoch = record.writeEpoch + (reopened ? 1 : 0)
    if (!Number.isSafeInteger(writeEpoch)) throw new Error("Task write epoch overflow")
    const updated = { ...withoutSnapshot(record), ...change, ...cycle, ...(expiredReview ? { reviewTimeoutID: expiredReview } : {}),
      ...(failedReview ? { reviewFailureID: failedReview } : {}),
      ...(refundedReview ? { reviewRefunds: [...record.reviewRefunds ?? [], refundedReview] } : {}), writeEpoch, revision: record.revision + 1,
      reviewHistory: nextRound === record.counters.reviewRounds ? record.reviewHistory : [...record.reviewHistory, change.reviewID],
      counters: { ...record.counters, ...change.counters }, startedAt,
      // A deadline the old default froze only informs: such a task starts without a time limit.
      deadlineAt: record.deadlineAt ?? (startedAt === null ? null : startedAt + (informationalDeadline(record.snapshot) ? NO_TIME_LIMIT_MS : record.snapshot.bounds.timeoutMs)) }
    if (approving) {
      const loaded = await readTaskApproval({ workspace: root, records, task }, { ...updated, snapshot: record.snapshot }, { active: false, tests: false })
      const expected = record.state === "integrating" ? "carry" : "direct"
      if (loaded.approval?.kind !== expected) throw new Error(`Approval kind ${loaded.approval?.kind ?? "unknown"} cannot publish from ${record.state}`)
    }
    // Invalidate the derived index before committing a new model candidate, then publish its facts:
    // a failure or exit between the two leaves history to rebuild, never a valid but stale index.
    // The previous candidate may be the last copy of a fact after an interrupted index publication.
    // Preserve it before a replacement or a reopen clears the authoritative record that held it.
    const models = !isDeepStrictEqual(updated.candidate, record.candidate)
      ? [...record.candidate?.files ?? [], ...updated.candidate?.files ?? []].filter((file) => MODEL.test(file)) : []
    await (models.length ? publishAssetFacts(records("assets"), { models: Object.fromEntries(models.map((file) => [file, [id]])) }, () => atomic(taskFile(id), updated))
      : atomic(taskFile(id), updated))
    if (updated.state !== record.state) await logTeam(directory, { type: "task", task: id, agent: record.agent, from: record.state, to: updated.state,
      ...(transitionDetail(change, updated) ? { detail: transitionDetail(change, updated) } : {}) })
    if (ENDED.has(updated.state)) await archiveTask(id)
    return { ...updated, snapshot: record.snapshot, reviewRejections: record.reviewRejections, pathGrants: record.pathGrants }
  }
  const transition = (id, change) => locked(() => transitionTask(id, change))
  // A team pause gives a coder's first pass the time the pause took (src/team-pause.js). Reviews,
  // carried approvals and private rebases record the deadline they were admitted under and are
  // checked against it whenever the task is read, so a task that has had any of them keeps its own.
  // A coder's first pass whose deadline the old 30-minute default froze, not the user, works on
  // without it (team-config.js informationalDeadline). A task that had a review, a carried approval
  // or a private rebase keeps the deadline those were admitted under, as for creditPause.
  const liftDeadline = (id, { revision }) => locked(async () => {
    const record = await task(id)
    expected(record, revision)
    if (!informationalDeadline(record.snapshot) || !["running", "fixing"].includes(record.state) || !Number.isSafeInteger(record.deadlineAt)) throw new Error("Only a coder's default deadline is lifted")
    if (record.counters.reviewRounds || record.reviewHistory.length || record.reviewRefunds?.length || record.reviewTimeoutID || record.reviewFailureID
      || record.reviewID || record.approvalID || record.candidate) throw new Error("A reviewed task keeps the deadline its reviews were admitted under")
    const operations = records("rebase-operations")
    for (const name of await operations.list({ namesOnly: true }))
      if ((await operations.read(name).catch(() => undefined))?.core?.taskID === id) throw new Error("A task with a private rebase keeps the deadline it was admitted under")
    const deadlineAt = (record.startedAt ?? record.createdAt) + NO_TIME_LIMIT_MS
    if (record.deadlineAt >= deadlineAt) return { ...record }
    const updated = { ...withoutSnapshot(record), revision: record.revision + 1, deadlineAt }
    await atomic(taskFile(id), updated)
    await logTeam(directory, { type: "note", task: id, from: "root", detail: "Its deadline came from the old 30-minute default, not from a limit the user set, so it no longer applies: time alone never stops a coder" })
    return { ...updated, snapshot: record.snapshot, reviewRejections: record.reviewRejections, pathGrants: record.pathGrants }
  })
  // pause: the pause's id. The task keeps the pauses that gave it time back, so a resume retried after a
  // crash between its credit and its own mark of it gives none again.
  const creditPause = (id, { revision, ms, pause }) => locked(async () => {
    const record = await task(id)
    if (pause !== undefined && record.pausesCredited?.includes(pause)) return record
    expected(record, revision)
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 365 * 86400000) throw new Error("Invalid paused time")
    if (!["running", "fixing"].includes(record.state) || !Number.isSafeInteger(record.deadlineAt)) throw new Error("Only a coder at work gets paused time back")
    if (record.counters.reviewRounds || record.reviewHistory.length || record.reviewRefunds?.length || record.reviewTimeoutID || record.reviewFailureID
      || record.reviewID || record.approvalID || record.candidate) throw new Error("A reviewed task keeps the deadline its reviews were admitted under")
    const operations = records("rebase-operations")
    for (const name of await operations.list({ namesOnly: true }))
      if ((await operations.read(name).catch(() => undefined))?.core?.taskID === id) throw new Error("A task with a private rebase keeps the deadline it was admitted under")
    const updated = { ...withoutSnapshot(record), revision: record.revision + 1, deadlineAt: record.deadlineAt + ms,
      ...(pause === undefined ? {} : { pausesCredited: [...(record.pausesCredited ?? []).slice(-9), pause] }) }
    await atomic(taskFile(id), updated)
    await logTeam(directory, { type: "note", task: id, from: "root", detail: `The team pause did not count against this task's time: its deadline moved ${Math.round(ms / 60000)} min later` })
    return { ...updated, snapshot: record.snapshot, reviewRejections: record.reviewRejections, pathGrants: record.pathGrants }
  })
  const recordPath = (relative) => {
    if (typeof relative !== "string" || path.isAbsolute(relative) || relative.split("/").some((part) => !/^[\w.-]+$/.test(part) || part === "." || part === ".."))
      throw new Error("Invalid relative team record path")
    return path.join(directory, relative)
  }
  // Check each ancestor before descending; recursive mkdir could create a
  // child through a symlink before a later containment check rejects it.
  // An existing ancestor is only resolved; a missing one is made, then resolved.
  const makeParents = async (file) => {
    const parents = path.relative(directory, path.dirname(file)).split(path.sep).filter(Boolean)
    for (const [index] of parents.entries()) {
      const parent = path.join(directory, ...parents.slice(0, index + 1))
      const resolved = await realpath(parent).catch((error) => { if (error.code !== "ENOENT") throw error })
        ?? await mkdir(parent, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error }).then(() => realpath(parent))
      if (resolved !== parent) throw new Error("Team record path escaped its workspace")
    }
  }
  const writeRecord = async (relative, value, { exclusive = false } = {}) => {
    const file = recordPath(relative)
    await makeParents(file)
    return atomic(file, value, exclusive)
  }
  const records = (folder, reads) => {
    const target = recordPath(folder)
    const filename = (name) => {
      if (typeof name !== "string" || !/^[\w.-]+$/.test(name) || name === "." || name === "..") throw new Error("Invalid team record name")
      return `${folder}/${name}`
    }
    // An ended task's records of these folders move to ended/ (src/team-record-archive.js): a read by
    // name finds one there once the open folder has none, and listings, the hot paths' reads, leave it out.
    const ended = ENDED_FOLDERS.includes(folder.split("/")[0])
    return {
      async read(name) {
        return await json(recordPath(filename(name)), true, reads) ?? (ended ? json(recordPath(`ended/${filename(name)}`), true, reads) : undefined)
      },
      async list({ namesOnly = false } = {}) {
        const info = await recordFolderInfo(target)
        rememberRead(reads, "folders", target, info, true)
        if (!info) return []
        const names = (await readdir(target)).filter((name) => name.endsWith(".json")).sort()
        // Normal enumeration validates full records. Hot-path mailbox callers
        // can request names only and validate selected payloads through read().
        // A record moved away since the folder was read (to ended/) is left out, as if listed after.
        const listed = await Promise.all(names.map(async (name) => {
          const file = recordPath(filename(name))
          if (!namesOnly) return await json(file, true, reads) && name
          const info = await lstat(file).catch((error) => { if (error.code !== "ENOENT") throw error })
          if (!info) return
          if (!info.isFile() || info.size > LIMIT) throw new Error(`Invalid team record ${name}`)
          rememberRead(reads, "files", file, info, false)
          return name
        }))
        return listed.filter(Boolean)
      },
      // Moves the record (a file, or a folder of them) to ended/, where read still finds it.
      async end(name) {
        if (!ended) throw new Error(`Team records in ${folder} are never moved to ended/`)
        const file = recordPath(filename(name))
        const next = recordPath(`ended/${filename(name)}`)
        if (await realpath(path.dirname(file)) !== path.dirname(file)) throw new Error("Team record directory escaped its recorded workspace path")
        const info = await lstat(file).catch((error) => { if (error.code !== "ENOENT") throw error })
        if (!info) return false
        if (!info.isFile() && !info.isDirectory()) throw new Error(`Invalid team record ${name}`)
        await makeParents(next)
        await rename(file, next)
        return true
      },
      async publish(name, value) { return writeRecord(filename(name), value, { exclusive: true }) },
      async write(name, value) { return writeRecord(filename(name), value) },
      async move(name, destination) {
        const file = recordPath(filename(name))
        const next = recordPath(filename(destination))
        if (await realpath(path.dirname(file)) !== path.dirname(file)) throw new Error("Team record directory escaped its recorded workspace path")
        await rename(file, next)
      },
      async remove(name) {
        const file = recordPath(filename(name))
        const parent = await realpath(path.dirname(file)).catch((error) => { if (error.code === "ENOENT") return; throw error })
        if (parent && parent !== path.dirname(file)) throw new Error("Team record directory escaped its recorded workspace path")
        if (parent) await rm(file, { force: true })
      },
    }
  }
  // at, here and in the three settlements below: the time by the review driver's clock, which its
  // deadlines and its native stop are read on (src/team-review-execution.js).
  const expireReview = async (ticket, at = Date.now()) => {
    const view = { workspace: root, records, task }
    const { review, task: current } = await readReview(view, ticket?.reviewID, { active: false, deadline: false })
    const owner = await records("review-runners").read(`${review.id}.json`)
    const input = await records("review-inputs").read(`${review.id}.json`)
    const dispatchedAt = input?.dispatchedAt === undefined ? input?.createdAt : input.dispatchedAt
    if (owner?.identityHash !== review.identityHash || owner.status !== "active" || owner.pid !== process.pid || owner.token !== ticket.token
      || owner.nativeStop?.status !== "confirmed" || !Number.isSafeInteger(owner.nativeStop.at)
      || input?.identityHash !== review.identityHash || input.id !== `input-${review.id}` || input.reviewID !== review.id
      || input.stage !== "frozen" || !["admitted", "bound"].includes(input.status) || input.digest !== recordDigest(input.payload)
      || !Number.isSafeInteger(dispatchedAt) || input.deadlineAt !== Math.min(review.taskDeadlineAt, dispatchedAt + review.reviewer.snapshot.bounds.timeoutMs))
      throw new Error("Review timeout requires its owned expired input and freshly confirmed native stop")
    // Expired once due: the frozen deadline plus the credit its healthy extend replies earned and its
    // fresh time windows (src/extend-credit.js), all of which the receipt records as its credit.
    const credit = await reviewCredit(records, review, input)
    if (at < credit.due || owner.nativeStop.at < credit.due) throw new Error("Review timeout requires its owned expired input and freshly confirmed native stop")
    const prior = await readReviewTimeout(view, review.id)
    const verdict = await readReviewVerdict(view, review)
    if (verdict && (verdict.userID !== input.messageID || verdict.createdAt > owner.nativeStop.at)) throw new Error("Timed-out verdict differs from the stopped input")
    if (!prior) {
      // Publish before changing the task pointer. Recovery can adopt this exact
      // outcome after a crash without spending another round or resetting input.
      const outcome = { version: 2, status: "timed-out", reviewID: review.id, taskID: current.id, identityHash: review.identityHash,
        round: review.round, candidate: review.candidate, nativeSessionID: review.sessionID, inputID: input.id, inputDigest: input.digest,
        dispatchedAt, deadlineAt: input.deadlineAt, credit: credit.extended, stopAt: owner.nativeStop.at, createdAt: at, voidedVerdict: timedOutVerdict(verdict, credit.due) }
      await records("review-timeouts").publish(`${review.id}.json`, { ...outcome, digest: recordDigest(outcome) })
      await readReviewTimeout(view, review.id)
    }
    if (ENDED.has(current.state) || current.reviewID !== review.id || current.counters.reviewRounds !== review.round) return current
    await readReview(view, review.id, { deadline: false, states: ["reviewing", "waiting-review"] })
    // With or without a verdict, the round is refunded: a verdict the timeout voided is NurelCode's
    // verification failing, not the reviewer's (standingVerdict), and the receipt keeps the void.
    const evidence = { reason: "timeout", source: "timeout", userID: input.messageID, assistantID: null, errorName: null, status: null }
    await observeReviewInfrastructure(ticket, evidence, at)
    return refundReview(ticket, evidence, at)
  }
  const failReview = async (ticket, evidence, reason, at = Date.now()) => {
    const view = { workspace: root, records, task }
    const { review, task: current } = await readReview(view, ticket.reviewID, { states: ["reviewing", "waiting-review"], deadline: false })
    const owner = await records("review-runners").read(`${review.id}.json`)
    const input = await records("review-inputs").read(`${review.id}.json`)
    const reminder = input && await readVerdictReminder(view, review, input)
    let prior = await readReviewFailure(view, review.id)
    const budgetExhausted = reason === "missing-verdict-request-budget-exhausted"
    if (owner?.status !== "active" || owner.pid !== process.pid || owner.token !== ticket.token || owner.nativeStop?.status !== "confirmed"
      || !["missing-verdict-after-reminder", "missing-verdict-request-budget-exhausted"].includes(reason)
      || !reminder || input.status !== "bound" || input.digest !== recordDigest(input.payload)
      || evidence.userID !== input.messageID || !/^[\w-]{1,200}$/.test(evidence.assistantID ?? "")
      || (budgetExhausted ? reminder.status !== "prepared" || evidence.assistantID !== reminder.payload.sourceAssistantID
        || await hasVerdictReminderBudget(view, review, input)
        : reminder.status !== "bound" || evidence.assistantID === reminder.payload.sourceAssistantID)
      || owner.nativeStop.at < (reminder.dispatchedAt ?? reminder.createdAt)
      || !prior && (owner.stopOnly || at >= (await reviewCredit(records, review, input)).due) || await readReviewVerdict(view, review))
      throw new Error("Review failure requires its second verified final, confirmed idle owner and unchanged frozen review")
    if (!prior) {
      const outcome = { version: 1, status: "failed", reason, reviewID: review.id, taskID: current.id,
        identityHash: review.identityHash, round: review.round, candidate: review.candidate, sessionID: review.sessionID,
        inputID: input.id, inputDigest: input.digest, deadlineAt: input.deadlineAt, reminderDigest: reminder.digest,
        nativeUserID: budgetExhausted ? input.messageID : reminder.messageID, assistantID: evidence.assistantID, stopAt: owner.nativeStop.at, createdAt: at }
      await records("review-failures").publish(`${review.id}.json`, { ...outcome, digest: recordDigest(outcome) })
      prior = await readReviewFailure(view, review.id)
    }
    if (prior.failure.assistantID !== evidence.assistantID || prior.failure.reason !== reason) throw new Error("Failed review has a different immutable final or reason")
    const expired = at >= current.deadlineAt
    return transitionTask(current.id, { revision: current.revision, state: expired ? "timed-out" : "waiting-review", reviewID: null, phase: expired ? "ended" : "waiting-review",
      lastError: `Review ${review.id} is blocked: ${budgetExhausted ? "the original request budget cannot fit a verdict call and closing generation" : "the reviewer finished without recording workflow_review_verdict even after its one reminder"}. The candidate remains frozen. Request a new review explicitly within the remaining round budget, or cancel the task.` }, null, review.id)
  }
  const observeReviewInfrastructure = async (ticket, evidence, at = Date.now()) => {
    const view = { workspace: root, records, task }
    const { review, task: current } = await readReview(view, ticket.reviewID, { states: ["waiting-review", "reviewing"], deadline: false })
    const owner = await records("review-runners").read(`${review.id}.json`)
    const input = await records("review-inputs").read(`${review.id}.json`)
    const proof = refundEvidence(evidence)
    if (owner?.status !== "active" || owner.pid !== process.pid || owner.token !== ticket.token
      || proof.userID !== (input?.messageID ?? null) || input?.status === "completed"
      || await standingVerdict(view, review) || await readReviewFailure(view, review.id))
      throw new Error("Infrastructure observation requires its unfinished owned review without a verdict")
    if (owner.creation?.status === "unconfirmed")
      throw new Error("Infrastructure observation cannot be recorded while native review creation is unconfirmed; reconcile creation first")
    const prior = await readReviewInfrastructure(view, review.id)
    if (prior) {
      if (!isDeepStrictEqual(prior.evidence, proof)) throw new Error("Review already has a different infrastructure failure")
      return prior
    }
    const outcome = { version: 1, status: "infrastructure-failed", reviewID: review.id, taskID: current.id, identityHash: review.identityHash,
      round: review.round, candidate: review.candidate, sessionID: review.sessionID, inputID: input?.id ?? null,
      inputDigest: input?.digest ?? null, evidence: proof, createdAt: at }
    await records("review-infrastructure").publish(`${review.id}.json`, { ...outcome, digest: recordDigest(outcome) })
    return readReviewInfrastructure(view, review.id)
  }
  const refundReview = async (ticket, evidence, at = Date.now()) => {
    const view = { workspace: root, records, task }
    const { review, task: current } = await readReview(view, ticket.reviewID, { active: false, deadline: false })
    const prior = await readReviewRefund(view, review.id)
    if (current.reviewRefunds?.includes(review.id)) return current
    const owner = await records("review-runners").read(`${review.id}.json`)
    const input = await records("review-inputs").read(`${review.id}.json`)
    const dispatchedAt = input?.dispatchedAt === undefined ? input?.createdAt : input.dispatchedAt
    const noDispatch = !input || dispatchedAt === null
    const proof = refundEvidence(evidence)
    const failure = await readReviewInfrastructure(view, review.id)
    if (ENDED.has(current.state) || current.reviewID !== review.id || current.counters.reviewRounds !== review.round
      || !["waiting-review", "reviewing"].includes(current.state) || !isDeepStrictEqual(current.candidate, review.candidate)
      || owner?.status !== "active" || owner.pid !== process.pid || owner.token !== ticket.token
      || owner.creation?.status === "unconfirmed" || !noDispatch && input.status === "completed"
      || (!noDispatch || review.sessionID !== null) && owner.nativeStop?.status !== "confirmed"
      || !failure || !isDeepStrictEqual(failure.evidence, proof)
      || proof.userID !== (input?.messageID ?? null) || await standingVerdict(view, review) || await readReviewFailure(view, review.id))
      throw new Error("Review refund requires its stopped owned infrastructure failure without a verdict")
    const ordinal = (current.reviewRefunds?.length ?? 0) + 1
    if (prior && (prior.ordinal !== ordinal || !isDeepStrictEqual(prior.evidence, proof)))
      throw new Error("Infrastructure review refund belongs to a different outcome")
    if (!prior) {
      const outcome = { version: 1, status: "refunded", reviewID: review.id, taskID: current.id, identityHash: review.identityHash,
        round: review.round, candidate: review.candidate, sessionID: review.sessionID, inputID: input?.id ?? null, inputDigest: input?.digest ?? null,
        reason: proof.reason, evidence: proof, infrastructureDigest: failure.digest, noDispatch, ordinal, stopAt: owner.nativeStop?.at ?? null, createdAt: at }
      await records("review-refunds").publish(`${review.id}.json`, { ...outcome, digest: recordDigest(outcome) })
      await readReviewRefund(view, review.id)
    }
    const expired = at >= current.deadlineAt
    // A verdict here is one the timeout voided (standingVerdict).
    const voided = await readReviewVerdict(view, review)
    // A reviewer without a time per review of its own (--timeout-ms) times out only at its task's limit.
    const taskLimit = proof.reason === "timeout" && review.reviewer.snapshot.bounds.timeoutMs >= NO_TIME_LIMIT_MS
    const ended = proof.reason !== "timeout" ? `ended because of infrastructure (${proof.reason})`
      : `reached ${taskLimit ? "its task's time limit (team maxTaskMinutes when it started)" : `its deadline (${span(review.reviewer.snapshot.bounds.timeoutMs)}, the reviewer's --timeout-ms)`}${voided ? ` and its ${voided.approved ? "approved" : "rejected"} verdict was voided because its native final was not verified before the deadline` : ""}`
    const next = !expired ? "Next: request a fresh review of the unchanged candidate with workflow_task_review."
      : `${taskLimit ? "Start" : "The task's time limit passed too (team maxTaskMinutes when it started); start"} a new task with workflow_task_start continue_from: "${current.id}" to go on.`
    return transitionTask(current.id, { revision: current.revision, state: expired ? "timed-out" : "waiting-review", reviewID: null,
      phase: expired ? "ended" : "waiting-review", lastError: `Review ${review.id} ${ended}; its round was refunded. ${next}` }, proof.reason === "timeout" ? review.id : null, null, review.id)
  }
  function transactionFor(ownership) {
    const requireLock = () => { if (!ownership.active) throw new Error("Team transaction used outside its metadata lock") }
    return {
      async task(id) { requireLock(); return task(id) },
      async transition(id, change) { requireLock(); return transitionTask(id, change) },
      async expireReview(ticket, at) { requireLock(); return expireReview(ticket, at) },
      async failReview(ticket, evidence, reason, at) { requireLock(); return failReview(ticket, evidence, reason, at) },
      async refundReview(ticket, evidence, at) { requireLock(); return refundReview(ticket, evidence, at) },
      async observeReviewInfrastructure(ticket, evidence, at) { requireLock(); return observeReviewInfrastructure(ticket, evidence, at) },
      async readRecord(relative, { optional = false } = {}) { requireLock(); return json(recordPath(relative), optional) },
      async writeRecord(relative, value, options) { requireLock(); return writeRecord(relative, value, options) },
    }
  }
  // Records made in another folder come here once their move is proven, or on the user's word (adopt),
  // and are refused otherwise (src/team-rehome.js), by an open that writes (initialize, or adopt). An open
  // that only reads writes nothing, not even a lock generation: it refuses them, with how to bring them
  // here. Another opener that writes waits for a move under way.
  if (recorded.workspace !== root && !initialize && !adopt) await refuseMoved({ workspace: root, directory }, recorded)
  if (recorded.workspace !== root) await locked(async () => {
    const current = await manifest()
    if (current.workspace === root) return
    await rehome({ workspace: root, directory, records, task: (id) => task(id), atomic }, current, { adopt })
  }, { operation: "store.rehome", timeoutMs: 120000 })
  // A store made before manifests named their folder's identity records it at an open that writes, where
  // it can: until then a move of it is not proven, and only the user's word brings it along.
  if (initialize && recorded.workspace === root && recorded.folder === undefined) await locked(async () => {
    const current = await manifest()
    if (current.workspace === root && current.folder === undefined) await atomic(path.join(directory, "manifest.json"), { ...current, folder: await folderIdentity(directory) })
  }, { operation: "store.identity" }).catch(() => undefined)
  // A store created now starts its asset index complete (src/asset-index.js), so no lookup ever scans
  // its history. One that already holds task records (a lost manifest written again, or tasks another
  // process admitted meanwhile) keeps the one-time backfill instead, as does one whose start failed.
  if (created) await locked(async () => {
    const names = (await Promise.all(["tasks", "archive"].map((folder) => readdir(path.join(directory, folder))))).flat()
    if (!names.some((name) => name.endsWith(".json"))) await startAssetIndex(root, records("assets"))
  }).catch(() => undefined)
  // Facades deliberately do not lock: mailbox read/modify/write sequences use
  // one explicit withStoreLock around them, including across separate Instances.
  return { workspace: root, directory, withStoreLock: locked, records, registerCoordinator, registerReviewer, admitReviewerJob, reviewerJobs,
    registerCouncil, isCouncil, admitCouncilJob, councilJobs, createTask, claimRequestSlot, releaseRequestSlot, task: (id) => task(id), tasks, taskRecords, setAsideRecord, setAsideTask, signature, archiveEnded, bindSession, actor, transition, creditPause, liftDeadline }
}

// A detached reviewer's job must be its review's frozen input, bound to that native user,
// with the deadline the runner's first dispatch fixed: min(task deadline, dispatch +
// reviewer timeout). A legacy input without the field began at creation; an explicit
// null was never dispatched.
export function reviewInputDeadline(review, input, messageID) {
  const dispatchedAt = input?.dispatchedAt === undefined ? input?.createdAt : input.dispatchedAt
  if (input?.version !== 1 || input.id !== `input-${review.id}` || input.reviewID !== review.id || input.identityHash !== review.identityHash || input.stage !== "frozen"
    || !["bound", "completed"].includes(input.status) || input.messageID !== messageID || !Number.isSafeInteger(dispatchedAt)
    || input.deadlineAt !== Math.min(review.taskDeadlineAt, dispatchedAt + review.reviewer.snapshot.bounds.timeoutMs))
    throw new Error(`Reviewer job ${messageID} is not its review's dispatched bound input`)
  return input.deadlineAt
}

// What the user needs to follow a state change: its error, candidate or review.
function transitionDetail(change, task) {
  if (change.lastError) return change.lastError
  if (task.state === "waiting-review" && task.candidate) return `candidate ${task.candidate.commit.slice(0, 10)} (${task.candidate.files?.length ?? 0} files)`
  if (task.state === "reviewing" && task.reviewID) return `review ${task.reviewID}`
  return undefined
}

function taskID(value) {
  if (typeof value !== "string" || !/^task-[a-f0-9]{32}$/.test(value)) throw new Error("Invalid task ID")
  return value
}

function sessionID(value) {
  if (typeof value !== "string" || !/^[\w-]{1,200}$/.test(value)) throw new Error("Invalid native session ID")
  return value
}

// The role decides how an actor record is read, so a record mixing roles is refused before that:
// a council record whose role was changed to coordinator keeps its snapshot fields and is never
// taken for a coordinator.
function unmixed(record) {
  if (record?.role === "coordinator" && Object.keys(record).some((key) => !COORDINATOR_FIELDS.includes(key))) throw new Error("Invalid actor identity record")
  return record
}

function checkedReviewer(record, id) {
  if (record.version !== 1 || record.role !== "reviewer" || record.sessionID !== id || typeof record.agent !== "string" || typeof record.directory !== "string"
    || record.snapshot?.role !== "reviewer" || record.snapshot.agent !== record.agent || recordDigest(record.snapshot) !== record.snapshotDigest)
    throw new Error("Invalid reviewer identity record")
  return { role: "reviewer", agent: record.agent, sessionID: id, directory: record.directory, reviewID: record.reviewID, parentSessionID: record.parentSessionID, snapshot: record.snapshot }
}

// The member and consultation are duplicated beside the snapshot for lookups; they must
// still equal the digest-checked snapshot, which must keep the shape registration enforced.
export function checkedCouncil(record, id, root) {
  if (record.version !== 1 || record.role !== "council" || record.sessionID !== id || record.directory !== root
    || !councilSnapshotShape(record.snapshot) || record.member !== record.snapshot.member || record.consultation !== record.snapshot.consultation
    || recordDigest(record.snapshot) !== record.snapshotDigest)
    throw new Error("Invalid council identity record")
  return { ...record, agent: record.snapshot.agent }
}

function councilSnapshotShape(snapshot) {
  return snapshot?.version === 1 && snapshot.role === "council" && /^[a-z][a-z0-9-]{0,31}$/.test(snapshot.member ?? "")
    && /^(council|btw)-[a-f0-9]{8}$/.test(snapshot.consultation ?? "") && ["fork", "cold"].includes(snapshot.start)
    // A fork runs as main's agent (nurel or a chat agent); a cold session as council.
    && (snapshot.start === "fork" ? snapshot.agent !== "council" && /^[a-z][a-z0-9-]{0,47}$/.test(snapshot.agent ?? "") : snapshot.agent === "council")
    && typeof snapshot.owner === "string" && [0, 1, 2].includes(snapshot.rank)
    && typeof snapshot.model?.lane === "string" && typeof snapshot.model?.reference === "string"
    && Number.isSafeInteger(snapshot.bounds?.modelRequests) && snapshot.bounds.modelRequests >= 1
    && Number.isSafeInteger(snapshot.bounds?.timeoutMs) && snapshot.bounds.timeoutMs >= 1
}

// The team records of `workspace` (its real path) cannot be used at all, as opposed to a refusal or
// one damaged record: the file system refuses the team folder (no access, a full or read-only disk, a
// folder gone), or the folder belongs to another workspace or leads outside this one. No team work
// can advance on them then, so main goes on without the team (src/team-plugin.js) and its tools
// without a merge gate (src/integrate-plugin.js). A damaged record is never this: it may hide a merge.
export function unusableStore(error, workspace) {
  if (/^(Invalid team manifest|Team state (directory changed|path escapes))/.test(error?.message ?? "")) return true
  if (typeof error?.syscall !== "string" || typeof error.path !== "string") return false
  const relative = path.relative(path.join(workspace, ".nurel"), error.path)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// The command that sets aside the unreadable task record `name` (setAsideTask), as the user types it.
export function setAsideCommand(name) {
  return `nurelcode team prune ${commandOption("--task", name)}`
}

// An option of a command with its value, as the user types it: quoted where a shell would split the
// value or the option parser read it as an option. A control character, which no tool or user puts in
// a name by accident and which could steer a terminal or a prompt the command is shown in, is shown as "?".
export function commandOption(option, value) {
  const shown = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
  return /^[\w.][\w.:-]*$/.test(shown) ? `${option} ${shown}` : `${option}='${shown.replaceAll("'", "'\\''")}'`
}

// A length of time as a stop says it: seconds under a minute, else minutes.
function span(ms) {
  return ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex")
}

function contained(root, target) {
  const relative = path.relative(root, target)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error("Team state path escapes its workspace")
}

function expected(record, revision) {
  if (record.revision !== revision) throw new Error(`Stale task revision: expected ${revision}, found ${record.revision}`)
}

function withoutSnapshot(record) {
  const { snapshot, reviewRejections, pathGrants, ...stored } = record
  return stored
}

// A task's path grants as src/team-paths.js writes them: none when it has no record.
function validGrants(record, id) {
  if (record === undefined) return []
  if (record.version !== 1 || record.taskID !== id || !Array.isArray(record.grants) || record.grants.some((grant) => !Array.isArray(grant?.paths) || !grant.paths.length
    || grant.paths.some((item) => typeof item !== "string" || !item) || typeof grant.reason !== "string" || !Number.isSafeInteger(grant.at)))
    throw new Error(`Damaged path grants of task ${id}`)
  return record.grants
}

// kept: the text of records read before, by file, reused while the file has the identity it had then.
async function json(file, optional = false, reads, kept) {
  const info = await recordInfo(file, optional)
  rememberRead(reads, "files", file, info, optional)
  if (!info) return
  const identity = recordIdentity(info)
  // A record archived between its stat and its read (an atomic rename to archive/) is gone, as a
  // missing optional record is, and the reads that saw it change.
  const text = kept?.get(file)?.identity === identity ? kept.get(file).text
    : await readFile(file, "utf8").catch((error) => { if (optional && error.code === "ENOENT") return undefined; throw error })
  if (text === undefined) {
    rememberRead(reads, "files", file, undefined, optional)
    return
  }
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a record object")
    if (kept) {
      kept.delete(file)
      kept.set(file, { identity, text })
      if (kept.size > 256) kept.delete(kept.keys().next().value)
    }
    return value
  } catch (cause) { throw new Error(`Corrupt JSON team record ${path.basename(file)}`, { cause }) }
}

// Read checks live for one task/tasks call. Sharing them across a full listing
// avoids re-statting the same immutable review evidence for multiple archives.
function readChecks() {
  return { files: new Map(), folders: new Map(), parents: new Map() }
}

function readDependencies() {
  return { files: new Map(), folders: new Map(), changed: false }
}

function recordIdentity(info) {
  return info ? [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode].join(":") : null
}

// Into the caller's dependencies, and into those of the read-only transaction this read is part of.
function rememberRead(reads, kind, file, info, optional) {
  const identity = recordIdentity(info)
  remember(reads, kind, file, identity, optional)
  const transaction = observed.getStore()
  if (transaction !== reads) remember(transaction, kind, file, identity, optional)
}

function remember(target, kind, file, identity, optional) {
  if (!target) return
  const prior = target[kind].get(file)
  if (prior && prior.identity !== identity) target.changed = true
  target[kind].set(file, { identity, optional: prior ? prior.optional && optional : optional })
}

function joinedReads(...sets) {
  const joined = readDependencies()
  for (const reads of sets) for (const kind of ["files", "folders"]) for (const [file, prior] of reads[kind]) joined[kind].set(file, prior)
  return joined
}

// A cached read is a read too: its dependencies, just found unchanged, join the transaction's.
function rememberCached(...sets) {
  const target = observed.getStore()
  if (!target) return
  for (const reads of sets) for (const kind of ["files", "folders"]) for (const [file, prior] of reads[kind]) remember(target, kind, file, prior.identity, prior.optional)
}

async function recordInfo(file, optional = false, checks) {
  const key = `${optional}:${file}`
  if (checks?.files.has(key)) return checks.files.get(key)
  const operation = Promise.resolve().then(async () => {
    const folder = path.dirname(file)
    if (checks && !checks.parents.has(folder)) checks.parents.set(folder, realpath(folder))
    // Both looks at once (a stat follows no symlink and reads nothing), judged in the order they were
    // made one after the other: under load every await of these hot reads cost the whole team. A
    // record the stat missed is looked at again once its folder resolved, as the second look always
    // was: it may have been created between the two.
    const [parent, early] = await Promise.allSettled([checks?.parents.get(folder) ?? realpath(folder), lstat(file)])
    if (parent.status === "rejected" && !(optional && parent.reason?.code === "ENOENT")) throw parent.reason
    if (parent.status === "rejected") return
    if (parent.value !== folder) throw new Error("Team record directory escaped its recorded workspace path")
    const info = early.status === "rejected" && early.reason?.code === "ENOENT"
      ? await lstat(file).then((value) => ({ status: "fulfilled", value }), (reason) => ({ status: "rejected", reason })) : early
    if (info.status === "rejected" && !(optional && info.reason?.code === "ENOENT")) throw info.reason
    if (info.status === "rejected") return
    if (!info.value.isFile() || info.value.size > LIMIT) throw new Error(`Invalid team record ${path.basename(file)}`)
    return info.value
  })
  checks?.files.set(key, operation)
  return operation
}

async function recordFolderInfo(folder, checks) {
  if (checks?.folders.has(folder)) return checks.folders.get(folder)
  const operation = Promise.resolve().then(async () => {
    const [resolved, info] = await Promise.allSettled([realpath(folder), lstat(folder)])
    if (resolved.status === "rejected" && resolved.reason?.code !== "ENOENT") throw resolved.reason
    if (resolved.status === "rejected") return
    if (resolved.value !== folder) throw new Error("Team record folder escaped its workspace")
    // Created between the two looks: looked at again, as the second look always was.
    if (info.status === "rejected" && info.reason?.code === "ENOENT") return lstat(folder)
    if (info.status === "rejected") throw info.reason
    return info.value
  })
  checks?.folders.set(folder, operation)
  return operation
}

async function unchangedReads(reads, checks = readChecks()) {
  if (reads.changed) return false
  // A changed catalog must be rescanned before touching obsolete dependencies;
  // a removed unadopted legacy review is not a missing required current receipt.
  if (!(await Promise.all([...reads.folders].map(async ([folder, prior]) =>
    recordIdentity(await recordFolderInfo(folder, checks)) === prior.identity))).every(Boolean)) return false
  return (await Promise.all([...reads.files].map(async ([file, prior]) =>
    recordIdentity(await recordInfo(file, prior.optional, checks)) === prior.identity))).every(Boolean)
}

async function atomic(file, value, exclusive = false) {
  if (await realpath(path.dirname(file)) !== path.dirname(file)) throw new Error("Team record directory escaped its recorded workspace path")
  const text = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(text) > LIMIT) throw new Error("Team record exceeds storage limit")
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { flag: "wx", mode: 0o600 })
  // A renamed temporary file is gone; a linked one, or one that failed, is removed.
  try {
    if (exclusive) await link(temporary, file)
    if (!exclusive) await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  if (exclusive) await rm(temporary, { force: true })
}
