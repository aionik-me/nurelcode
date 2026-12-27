import { createHmac, randomUUID } from "node:crypto"
import { constants, readFileSync } from "node:fs"
import { copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { AsyncLocalStorage } from "node:async_hooks"
import { execFileSync } from "node:child_process"
import { hostname, uptime } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { processIdentityNow, processStarted } from "./processes.js"

// Cross-process lock built from numbered generations: <name>.1, <name>.2, ...
// The newest generation is the lock. Taking the lock, including from an owner
// that has exited, means creating the next generation with link(), which is
// atomic and fails if it exists, so exactly one contender wins. Owners publish
// complete records (written first, then linked into place) and release by
// marking their own generation released; nothing ever deletes the newest
// generation, so a slow contender cannot remove a lock someone else just took.
// A live owner is never displaced, however long it pauses. Every acquisition and observation judges
// the newest record the same way: a record that cannot be read, or names neither a release nor a
// holder, may still be a live holder's, so it is not free while anyone could hold the lock. Once
// nothing can (no live process holds the lock's anchor open, and no NurelCode process that could hold
// it without one runs), an acquisition takes the lock over it and sets it aside, kept (possibleOwners).
// Callers in this process wait for each lock in memory, in order, and only the first of them polls
// the generation files: a busy project's dozens of operations a second otherwise each listed and
// read the lock folder every 25 ms. The files still decide between processes.
// A waiter on another thread's or process's generation looks again after a pause that starts at 2 ms
// and doubles up to retryMs, so a lock held briefly costs a few milliseconds. It never watches the
// folder: on macOS each fs.watch() and close() of a folder in the runtime rebuilds the process's one
// FSEvents stream and waits for the thread that does it through fseventsd, so a stalled fseventsd
// holds the calling thread, every timer and reply of it, for as long as it takes to answer. The
// runtime froze for ten minutes at a time (2026-11-04) while every store read opened and closed one.
// Readers (options.shared) never take the lock: see readTurn.
const queues = new Map()
const owners = new Map()
const readers = new Map()
const queueID = randomUUID()
// The tokens of this module's writers that may hold a generation: a record of this module (its
// queueID) naming any other has ended its turn, released or not (free).
const turns = new Set()
// The locks a call holds, as its async context carries them. A call that asks again for a lock its
// own caller holds waits in line behind that caller: one the caller awaits would wait for it for
// good, so when its wait runs out with that caller still in its turn, its timeout also says so
// (error.reentered); one the caller only started (a write queued behind its own, a tool waiting out
// a merge begun in the same call chain) takes its turn after it, or times out as any waiter does.
const callers = new AsyncLocalStorage()
// How long a writer of this process lets the readers it finds reading finish before it goes on.
const READ_GRACE_MS = 250

export async function withLock(file, action, options = {}) {
  const caller = options.behindCaller ? undefined : callers.getStore()?.find((turn) => turn.active && turn.file === file)
  if (caller) return withLock(file, action, { ...options, behindCaller: true }).catch((error) => { throw error.code === "NUREL_LOCK_TIMEOUT" && caller.active ? Object.assign(error, { reentered: reentered(file, options).message }) : error })
  if (options.shared) return readTurn(file, action, options)
  const timeoutMs = options.timeoutMs ?? 3000
  const state = waiter(action, options, Date.now(), timeoutMs)
  const previous = queues.get(file) ?? Promise.resolve()
  const turn = Promise.withResolvers()
  const tail = previous.then(() => turn.promise)
  queues.set(file, tail)
  try {
    const waited = await waitInMemory(previous, file, state.started, timeoutMs, options.onWait && ((event) => options.onWait({ ...event,
      waitKind: "memory", waiter: { ...state.identity }, queueOwner: ownerRecord(owners.get(file)),
      holder: owners.get(file)?.holder ? { ...owners.get(file).holder } : null })))
    state.identity.memoryWaitMs = Math.max(0, performance.now() - state.started)
    if (!waited) throw lockTimeout(file, state, timeoutMs, owners.get(file))
    state.phase = "physical"
    state.physicalStarted = performance.now()
    owners.set(file, state)
    await readersLeft(file)
    // Counted before its generation can be published, until its release is written or given up.
    turns.add(state.identity.token)
    return await fileLock(file, action, { ...options, state, timeoutMs: Math.max(1, timeoutMs - (performance.now() - state.started)) })
  } catch (error) {
    if (options.diagnostics && error?.code === "NUREL_LOCK_TIMEOUT") void writeTimeout(file, error).catch(() => undefined)
    throw error
  } finally {
    turns.delete(state.identity.token)
    if (owners.get(file) === state) owners.delete(file)
    // The readers that waited for this turn read before the next writer goes on.
    admitReaders(file)
    turn.resolve()
    // A timed-out last waiter has finished its own turn, but its predecessor
    // may still be running. Retain that chain until the whole tail settles.
    void tail.then(() => {
      if (queues.get(file) !== tail) return
      queues.delete(file)
      admitReaders(file)
    })
  }
}

// A reader's turn (withLock's shared): a read-only transaction (src/team-store.js locked) that must
// never hold up a writer for long, nor wait in line behind one for a turn of its own. It takes no
// generation of the files, so no other process or thread ever waits on it. In this process it reads
// between writers: while none holds or waits for the lock it reads at once, holding up no writer that
// comes meanwhile; otherwise it is let in when the writer ahead of it finishes, together with every
// reader waiting then, and the next writer waits for those readers READ_GRACE_MS at most, so a reader
// that met a writer gets its read. The action gets free(): each call resolves
// { generation, free: true } once the reader is let in and no holder elsewhere has the files,
// waiting as a writer's waiter does, and throws the lock's timeout once options.timeoutMs has passed
// since the reader asked. A writer elsewhere, or one here past its grace, can take the files while
// the reader reads, so the action keeps only what it read while they stayed free at that
// generation, and calls free() again otherwise: each later call first waits a short pause.
async function readTurn(file, action, options) {
  const timeoutMs = options.timeoutMs ?? 3000
  const state = waiter(action, options, Date.now(), timeoutMs)
  // Deadlines in this process are on the monotonic clock: the wall clock jumps with a sleep or a correction.
  const limit = state.started + timeoutMs
  const reader = { group: undefined, active: false, looks: 0, pause: 2 }
  // The readers of this file in this process; forgotten once none reads or waits.
  const forget = (group) => { if (!group.active && !group.waiting.size && readers.get(file) === group) readers.delete(file) }
  const leave = () => {
    if (!reader.active) return
    reader.active = false
    if (--reader.group.active) return
    reader.group.idle?.resolve()
    reader.group.idle = undefined
    forget(reader.group)
  }
  const enter = async () => {
    // Nothing to wait for: it reads at once, and holds up no writer that comes meanwhile.
    if (!queues.has(file)) return
    const group = readers.get(file) ?? readers.set(file, { waiting: new Set(), active: 0, idle: undefined }).get(file)
    reader.group = group
    state.phase = "memory"
    const admitted = Promise.withResolvers()
    const entry = { admit: admitted.resolve }
    group.waiting.add(entry)
    const timer = setTimeout(() => {
      group.waiting.delete(entry)
      forget(group)
      admitted.resolve(false)
    }, Math.max(0, limit - performance.now()))
    // admitReaders counted this reader in before letting it in.
    reader.active = await admitted.promise.finally(() => clearTimeout(timer))
    if (!reader.active) throw lockTimeout(file, state, timeoutMs, owners.get(file))
  }
  const look = async () => {
    if (reader.looks++) {
      leave()
      await timers.setTimeout(Math.max(0, Math.min(reader.pause, limit - performance.now())))
      reader.pause = Math.min(25, reader.pause * 2)
    }
    await enter()
    state.phase = "physical"
    state.physicalStarted ??= performance.now()
    // A writer can finish during every read: each retry sees a free generation, so waiting on a
    // held generation alone cannot enforce the reader's deadline.
    if (performance.now() >= limit) throw lockTimeout(file, state, timeoutMs)
    const waiting = { pause: 2 }
    for (;;) {
      const current = await newest(path.dirname(file), path.basename(file), { strict: true }).catch((error) => ({ unknown: error }))
      if (!current?.unknown && !current?.missing && free(current)) {
        state.phase = "reading"
        state.holder = null
        return { generation: current?.generation ?? 0, free: true }
      }
      state.holder = current?.holder ? { ...lockRecord(current.holder), generation: current.generation } : null
      state.foreign = Boolean(current?.holder) && !thisMachine(current.holder)
      state.older = Boolean(current?.holder) && older(current.holder)
      if (performance.now() >= limit) throw lockTimeout(file, state, timeoutMs)
      await timers.setTimeout(Math.min(waiting.pause, Math.max(1, limit - performance.now())))
      waiting.pause = Math.min(25, waiting.pause * 2)
    }
  }
  try {
    return await action(look)
  } catch (error) {
    if (options.diagnostics && error?.code === "NUREL_LOCK_TIMEOUT") void writeTimeout(file, error).catch(() => undefined)
    throw error
  } finally {
    leave()
  }
}

// A caller's identity and wait state, for its record and its timeout.
function waiter(action, options, startedAt, timeoutMs) {
  return { identity: { ...lockRecord({ operation: options.operation || action?.name || "unlabelled", taskID: options.taskID, sessionID: options.sessionID }),
    token: randomUUID(), pid: process.pid, host: HOST, ...processMark(), queueID, requestedAt: startedAt },
  phase: "memory", started: performance.now(), physicalStarted: null, holder: null, foreign: false, older: false, timeoutMs }
}

// The readers waiting for the writer ahead of them, let in at once and counted reading before the
// next writer looks (readersLeft).
function admitReaders(file) {
  const group = readers.get(file)
  if (!group?.waiting.size) return
  for (const entry of group.waiting) {
    group.active++
    entry.admit(true)
  }
  group.waiting.clear()
}

// A writer of this process lets the readers it finds reading finish first, for READ_GRACE_MS at most:
// past that its readers read again (readTurn), so a slow read never keeps a writer waiting.
async function readersLeft(file) {
  const group = readers.get(file)
  if (!group?.active) return
  group.idle ??= Promise.withResolvers()
  const grace = Promise.withResolvers()
  const timer = setTimeout(grace.resolve, READ_GRACE_MS)
  await Promise.race([group.idle.promise, grace.promise]).finally(() => clearTimeout(timer))
}

// The lock's newest generation and whether it is free: released, or held by an owner that is gone,
// as an acquisition judges it. Every holder creates a new generation before its first write and
// marks it released after its last, so the same free generation before and after a read proves no
// holder wrote while it ran (src/team-store.js read-only transactions). Metadata it cannot list,
// read or validate throws instead: it proves nothing either way.
export async function lockState(file) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await newest(path.dirname(file), path.basename(file), { strict: true })
    if (current?.missing) continue
    if (current?.unknown) throw current.unknown
    return { generation: current?.generation ?? 0, free: free(current) }
  }
  return { generation: -1, free: false }
}

// Read existing metadata only; no acquisition, initialization or reconciliation.
export async function readLockDiagnostics(file) {
  const current = await newest(path.dirname(file), path.basename(file))
  if (!current?.holder) return { version: 1, file, current: null, recent: [], slowest: [] }
  return { version: 1, file, current: { ...lockRecord(current.holder), generation: current.generation },
    ...lockHistory(current.holder) }
}

// Whether the earlier callers in this process finished within the time left; onWait hears of the
// wait every 10 s, as it does while the files are held.
async function waitInMemory(previous, file, startedAt, timeoutMs, onWait) {
  const finished = previous.then(() => true, () => true)
  // A caller that does not get its turn at once is reported waiting at once, as on the files.
  const free = await Promise.race([finished, new Promise((resolve) => setImmediate(resolve, false))])
  if (free) return true
  if (onWait) await onWait({ file, waitedMs: performance.now() - startedAt, timeoutMs, ownerPID: process.pid, ownerHost: HOST })
  for (;;) {
    const left = startedAt + timeoutMs - performance.now()
    if (left <= 0) return false
    const step = Promise.withResolvers()
    const timer = setTimeout(step.resolve, Math.min(left, onWait ? 10000 : left), false)
    const done = await Promise.race([finished, step.promise]).finally(() => clearTimeout(timer))
    if (done) return true
    if (onWait && performance.now() - startedAt < timeoutMs) await onWait({ file, waitedMs: performance.now() - startedAt, timeoutMs, ownerPID: process.pid, ownerHost: HOST })
  }
}

// overrule: { generation, token }, a record the user confirmed may be taken over (releaseLock).
async function fileLock(file, action, { retryMs = 25, timeoutMs = 3000, onWait, state, diagnostics, overrule } = {}) {
  const directory = path.dirname(file)
  const name = path.basename(file)
  const token = state.identity.token
  const startedAt = performance.now()
  const limit = startedAt + timeoutMs
  const progress = { at: null }
  // suspect, checkedAt and owners: the record that cannot be judged and who could hold it (recoverable).
  const waiting = { pause: Math.min(2, retryMs), suspect: undefined, checkedAt: 0, owners: undefined }
  for (;;) {
    // Metadata it cannot list or read, or a generation listed but gone when read, is waited on
    // like a held lock and answers with its error at the deadline. Nothing below loops back
    // without that wait: a generation that stays listed but unreadable once spun past it.
    const current = await newest(directory, name).catch((error) => ({ unknown: error }))
    // A newest record that cannot be judged is free only once nothing can hold it (recoverable).
    const recovery = current?.generation !== undefined && (current.unknown || current.missing) ? await recoverable(file, current, waiting) : undefined
    const unknown = recovery?.free ? undefined : current?.unknown ?? current?.missing
    state.holder = current?.holder ? { ...lockRecord(current.holder), generation: current.generation } : null
    state.foreign = Boolean(current?.holder) && !thisMachine(current.holder)
    state.older = Boolean(current?.holder) && older(current.holder)
    state.owners = recovery?.owners
    const overruled = overrule !== undefined && current?.generation === overrule.generation && typeof overrule.token === "string" && current.holder?.token === overrule.token
    if (!unknown && (recovery?.free || overruled || free(current))) {
      const generation = (current?.generation ?? 0) + 1
      const own = path.join(directory, `${name}.${generation}`)
      const record = { ...state.identity, at: Date.now(),
        ...(diagnostics ? { diagnostics: lockHistory(current?.holder) } : {}) }
      // Held open from before its generation is published until its release is written, so a
      // holder is found whatever its record comes to say (possibleOwners). One that cannot be
      // opened (another user's) costs only that: the lock is still taken.
      const anchor = await open(anchorOf(file), "a", 0o600).catch(() => undefined)
      // One that lost to another contender waits for it below like any other waiter. A publication
      // or clean-up that fails closes the anchor before its error goes on: Node refuses a handle
      // left for the garbage collector to close.
      const won = await publish(own, record).then(async (published) => {
        if (!published) return false
        // A contender that listed long ago can re-create an old, pruned generation; it owns the
        // lock only if its generation is still the newest, which one that can no longer list
        // cannot tell.
        if (await generations(directory, name).then((found) => Math.max(...found) === generation, () => false)) return true
        await rm(own, { force: true })
        return false
      }).catch(async (error) => {
        await anchor?.close().catch(() => undefined)
        throw error
      })
      if (won) {
        // Taken over a record nothing could hold: that record goes aside, kept, before any work;
        // one that cannot be moved stays an older generation, and the lock is taken either way.
        if (recovery?.free) await setAside(file, current).catch(() => undefined)
        // Housekeeping: a folder it cannot list or clean keeps its old generations.
        void prune(directory, name, generation).catch(() => undefined)
        const entered = performance.now()
        Object.assign(record, { enteredAt: Date.now(), physicalWaitMs: Math.max(0, entered - state.physicalStarted) })
        state.phase = "holding"
        state.foreign = false
        state.older = false
        state.holder = { ...lockRecord(record), generation }
        const completion = { outcome: "returned" }
        // The turns the action's own calls are in: this one, while it runs (withLock refuses it at once),
        // and its callers', each while it runs. Work the action leaves running carries them on.
        const turn = { file, active: true }
        return Promise.resolve().then(() => callers.run([...callers.getStore() ?? [], turn], action)).finally(() => { turn.active = false }).catch((error) => { completion.outcome = "threw"; throw error })
          .finally(() => release(own, record, { enteredAt: record.enteredAt, memoryWaitMs: record.memoryWaitMs, physicalWaitMs: record.physicalWaitMs,
            finishedAt: Date.now(), heldMs: Math.max(0, performance.now() - entered), ...completion }).finally(() => anchor?.close().catch(() => undefined)))
      }
      await anchor?.close().catch(() => undefined)
    }
    if (onWait && (progress.at === null || performance.now() - progress.at >= 10000)) {
      progress.at = performance.now()
      await onWait({ file, waitedMs: Math.max(0, progress.at - startedAt), timeoutMs,
        ownerPID: current?.holder?.pid, ownerHost: current?.holder?.host, waitKind: "physical", waiter: { ...state.identity }, holder: state.holder ? { ...state.holder } : null })
    }
    // A record that cannot be judged and that someone may hold is a lock held, by them.
    if (performance.now() > limit) {
      throw state.owners?.length || !unknown ? lockTimeout(file, state, timeoutMs) : unknown
    }
    await timers.setTimeout(Math.min(waiting.pause, Math.max(1, limit + 1 - performance.now())))
    waiting.pause = Math.min(retryMs, waiting.pause * 2)
  }
}

// The file each holder of a record keeps open while it holds it (a lock's generations, or a background
// child's runner record): named after the record, beside it. It is never written, replaced or
// removed: whatever happens to the record, the system still says who has this open.
export const anchorOf = (file) => path.join(path.dirname(file), `.${path.basename(file)}.held`)

// A newest record that cannot be judged (or a generation listed that never opens) may be a live
// holder's. Met a second time in a row (the first may be one pruned as it was read), NurelCode looks
// for whoever could hold the lock (possibleOwners), at most once a second while it waits: with
// nobody, the lock is free and the record is set aside once the lock is taken over it; with someone,
// it waits for them, who are named if it times out, and recovers once they are gone. An earlier
// record of the lock that names another machine is evidence that nurelcode there may hold it.
async function recoverable(file, current, waiting) {
  const again = waiting.suspect === current.generation
  waiting.suspect = current.generation
  if (!again) return { free: false }
  if (waiting.owners && performance.now() - waiting.checkedAt < 1000) return { free: !waiting.owners.length, owners: waiting.owners }
  waiting.checkedAt = performance.now()
  const directory = path.dirname(file)
  const name = path.basename(file)
  waiting.owners = await Promise.all((await generations(directory, name)).filter((generation) => generation !== current.generation)
    .map((generation) => readFile(path.join(directory, `${name}.${generation}`), "utf8").then(parse, () => undefined)))
    .then((earlier) => possibleOwners({ anchor: anchorOf(file), record: path.join(directory, `${name}.${current.generation}`), holds: "which has the lock open",
      hosts: earlier.filter((record) => typeof record?.host === "string" && record.host !== "" && !thisMachine(record)).map(machineOf) }))
    .catch((error) => [`a process NurelCode could not look for (${error.message})`])
  return { free: !waiting.owners.length, owners: waiting.owners }
}

/**
 * Who could hold a record that cannot be read (`record`), from evidence of processes rather than of
 * the record: a live process other than this one with its anchor open (`anchor`: every holder since
 * anchors keeps it open; `holds` says what that means); a NurelCode runtime of the record's workspace
 * too early to keep one, and the live launchers it ends with (src/signals.js launcherEnded); another
 * user's process, when the record is another user's and was written since this machine started
 * (their processes cannot be seen); nurelcode on each other machine `hosts` names (machineOf). Never
 * this process: it asks only about what it does not hold. Each is named; none means nothing can hold
 * the record.
 */
export async function possibleOwners({ anchor, record, holds, hosts = [] }) {
  const { openedBy, workspaceRuntimes } = await import("./processes.js")
  const { launcherEnded } = await import("./signals.js")
  const holders = (await openedBy(anchor)).filter((pid) => pid !== process.pid)
  const workspace = workspaceOf(path.dirname(record))
  const runtimes = workspace ? (await workspaceRuntimes(workspace)).filter((runtime) => !runtime.anchors && runtime.pid !== process.pid) : []
  const launchers = (await Promise.all([...new Set(runtimes.flatMap((runtime) => runtime.launchers))].filter((launcher) => !launcher.startsWith(`${process.pid}:`))
    .map(async (launcher) => await launcherEnded(launcher) ? [] : [launcher.split(":")[0]]))).flat()
  const info = await lstat(record).catch(() => undefined)
  const foreign = info && info.uid !== process.getuid?.() && info.mtimeMs > Date.now() - uptime() * 1000
  return [...holders.map((pid) => `process ${pid}, ${holds}`), ...runtimes.map((runtime) => `NurelCode process ${runtime.pid} of this workspace`),
    ...launchers.map((pid) => `the NurelCode launcher ${pid} of this workspace`), ...foreign ? [`a process of another user (uid ${info.uid}), whose record it is`] : [],
    ...[...new Set(hosts)].map((host) => `nurelcode on ${host}`)]
}

// The folder holding the .nurel a record is in, if it is in one: whose NurelCode runtimes can hold it.
function workspaceOf(directory) {
  const parts = directory.split(path.sep)
  const index = parts.lastIndexOf(".nurel")
  return index > 0 ? parts.slice(0, index).join(path.sep) : undefined
}

/**
 * Moves a record, with its bytes, into the `damaged` folder (as the team's other damaged records go,
 * src/team-store.js setAsideRecord) and, given the team's folder (`team`), says so in its log with
 * `note(kept)`: kept is where it went, relative to `root`. Resolves that, or undefined when it could
 * not be moved: it then stays where it is. With `replace`, the record is kept there as a link (or a
 * copy) and stays in place for the caller to replace atomically, so a reader that does not take the
 * record's lock never finds it missing in between.
 */
export async function setAsideRecord(source, damaged, { team, root, note, replace = false }) {
  const target = path.join(damaged, `${Date.now()}-${path.basename(source)}`)
  const keep = () => replace ? link(source, target).catch(() => copyFile(source, target, constants.COPYFILE_EXCL)) : rename(source, target)
  const moved = await mkdir(damaged, { recursive: true, mode: 0o700 }).then(keep).then(() => true, () => false)
  if (!moved) return undefined
  const kept = path.relative(root, target)
  if (team) await import("./team-log.js").then((module) => module.logTeam(team, { type: "note", from: "root", detail: note(kept) }))
  return kept
}

// A lock's record taken over goes into .nurel/team/damaged for the team's locks, else into a damaged
// folder beside the lock; `note(name, kept)` is what the team's log says of it. The lock is taken
// either way.
function setAside(file, current, note = (name, kept) => `Set aside the lock record ${name}, which could not be judged (${current.reason ?? "it is listed but cannot be opened"}) `
  + `while no NurelCode process could hold it; its bytes are kept as ${kept}`) {
  const directory = path.dirname(file)
  const team = path.basename(directory) === "locks" ? path.dirname(directory) : directory
  const name = `${path.basename(file)}.${current.generation}`
  const teamed = path.basename(team) === "team" && path.basename(path.dirname(team)) === ".nurel"
  return setAsideRecord(path.join(directory, name), path.join(team, "damaged"), { team: teamed ? team : undefined,
    root: teamed ? path.dirname(path.dirname(team)) : directory, note: (kept) => note(name, kept) })
}

/**
 * Releases a lock nurelcode on another machine holds, which NurelCode never takes over by itself (the
 * holder cannot be seen from here), for `nurelcode lock release LOCK --host HOST`. It says which host
 * and pid hold it and asks `confirm(question)`; on yes, the lock is taken over exactly that record
 * (one that changed hands meanwhile is not), the record is set aside with its bytes kept, a team's
 * lock says so in the team's log, and the lock is released. A free lock, one held on this machine by
 * a record naming it (NurelCode judges those itself) or one held from a host other than `host` is
 * refused with why. One held by a record of this host an older NurelCode wrote, naming no machine, is
 * released as one of another machine, the question saying so: nothing here can show it this
 * machine's, so no such lock stays held for good.
 * Resolves { released, line }.
 */
export async function releaseLock(file, host, { confirm }) {
  const name = path.basename(file)
  const current = await newest(path.dirname(file), name).catch((error) => ({ unknown: error }))
  const holder = current?.holder
  if (current?.unknown || current?.missing) return { released: false, line: `Nothing released: ${name}'s newest record cannot be judged (${(current.unknown ?? current.missing).message}). `
    + "NurelCode sets such a record aside by itself once nothing can hold it, and names who may hold it while something can.\n" }
  if (!holder || holder.released === true) return { released: false, line: `Nothing released: ${file} is free.\n` }
  if (provenHere(holder)) return { released: false, line: `Nothing released: ${file} is held by process ${holder.pid} on this machine, `
    + "which NurelCode judges by itself: the lock is free as soon as that process has ended.\n" }
  if ((holder.host ?? HOST) !== host) return { released: false, line: `Nothing released: ${file} is held by nurelcode on ${holder.host ?? HOST}, not on ${host}.\n` }
  const where = older(holder) ? HOST : machineOf(holder)
  const since = Number.isSafeInteger(holder.at) ? ` since ${new Date(holder.at).toISOString()}` : ""
  const doing = typeof holder.operation === "string" && holder.operation ? ` for ${lockRecord(holder).operation}` : ""
  const found = older(holder) ? "; its record, from an older NurelCode, names no machine, so it may be this machine's or another's with this host name" : ""
  const question = `${file} is held by nurelcode on ${where} (pid ${holder.pid})${since}${doing}${found}. Release it only if that session has ended: `
    + "two holders at once could damage what the lock protects."
  if (!await confirm(question)) return { released: false, line: "Nothing released.\n" }
  const note = (record, kept) => `The user released the lock ${name} from nurelcode on ${where} (pid ${holder.pid}) with nurelcode lock release; its record ${record} is kept as ${kept}`
  const kept = await withLock(file, () => setAside(file, current, note), { timeoutMs: 2000, operation: "lock release", overrule: { generation: current.generation, token: holder.token } })
    .catch((error) => { if (error.code === "NUREL_LOCK_TIMEOUT") return error; throw error })
  if (kept instanceof Error) return { released: false, line: `Nothing released: ${name} changed hands meanwhile (${kept.message}).\n` }
  return { released: true, line: `Released ${name} from nurelcode on ${where} (pid ${holder.pid}); its record ${name}.${current.generation} ${kept ? `is kept as ${kept}` : "could not be moved and stays as an older generation"}.\n` }
}

// A value as a shell word: as it is when it needs no quoting.
const shellWord = (value) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`

// A pid only means something on the machine that wrote it. Owner records name their host, so a
// project shared by several machines (a network folder used over SSH) never judges another
// machine's process by a local pid. Records without a host are from this machine.
export const HOST = hostname()

/**
 * Whether a record may have been written on this machine, as liveness judges it: its host must be this
 * one's (a record naming none is from here), and so must the machine its process mark names
 * (processMark's machine), since two machines can share a host name, and a store with them (a folder
 * both sync). A record naming no machine is judged by its host alone, as every record was before
 * records named their machine, but proves nothing of its boot (provenHere). Any other is another
 * machine's unless it names this machine's identity: nothing here shows that one naming a machine in
 * another shape (damaged, or written by something else), or any while this machine's identity cannot
 * be read, is this one, and taken as this one's, its pid would name a process here, this one's too.
 * On macOS one naming this machine's identity is this one's whatever host it names: a Mac's host name
 * follows its network, so a record a crashed holder left under the old name would otherwise hold its
 * lock for good, and its hardware's identity is its own. Elsewhere the host must match too: a
 * machine-id is copied with the image a container or VM starts from.
 */
export function thisMachine(record) {
  const here = machineID()
  const named = isMachineID(record?.machine) && Boolean(here) && record.machine === here
  if (named && process.platform === "darwin") return true
  if ((record?.host ?? HOST) !== HOST) return false
  return record?.machine === undefined || named
}

/**
 * Whether a record's own mark proves it this machine's, so that its boot (and, on Linux, its start
 * ticks) are this machine kernel's word: the one place that decides it. It names this machine's
 * identity, or, while that cannot be read, it names no machine and this host, which is all there is
 * to go by, as this machine's own records then do. A record of this host naming no machine (an older
 * NurelCode wrote it) while this machine names its own, or one naming a machine in another shape, may
 * be another machine's with this host name: alive() counts any process with its pid, and its boot
 * proves neither an earlier boot nor this one (otherBoot), so nothing it says shows its process stopped.
 */
export function provenHere(record) {
  if (!thisMachine(record)) return false
  const here = machineID()
  return here ? record?.machine === here : record?.machine === undefined
}

// How a record of another machine (not thisMachine) names it: its host, unless that is this one's too.
export const machineOf = (record) => (record?.host ?? HOST) === HOST ? `another machine named ${HOST}` : record.host

// This process's own record: the same pid on another machine is a different process.
export const isLocal = (record) => record?.pid === process.pid && thisMachine(record)

// The other NurelCode process a record names (its pid and host), while it still runs, by name;
// nothing for this process or one that has ended. One on another machine counts as running.
export function otherProcess(record) {
  if (!record || isLocal(record) || !alive(record.pid, record.host, record)) return
  return `NurelCode process ${record.pid}${thisMachine(record) ? "" : ` on ${machineOf(record)}`}`
}

// A process on another machine (thisMachine: another host, or this host name on another machine)
// cannot be checked from here, so it counts as alive: it is never displaced or declared dead by this
// machine. mark: the record that names the process, with the processMark() its writer put there. Pids
// are reused (from the start after a reboot, soon in a busy container): a record written in another
// boot of this machine names a process that has ended, and so does one, in this boot, whose pid's
// process started at other clock ticks since the boot (Linux) or at another time (macOS, the start the
// kernel recorded for it, as ps reads it). Both come from the kernel, never the
// wall clock, which can jump while a holder lives. Without a mark, with anything that cannot be read,
// or with a mark not proven this machine's (provenHere: an older NurelCode's, naming no machine), any
// process with the pid counts.
export function alive(pid, host, mark) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  // host, as the caller gives it, says where the process runs; the mark tells which one it is there.
  const record = { ...mark, host }
  if (!thisMachine(record)) return true
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code !== "EPERM") return false
  }
  const other = otherBoot(record)
  if (other !== false) return !other
  // macOS: a pid whose process started at another time than the record's (started) is another process.
  if (Number.isSafeInteger(record.started)
    && Math.abs(((pid === process.pid ? processMark().started : startedAt(pid)) ?? record.started) - record.started) > START_SLACK_MS) return false
  const ticks = startTicks(pid)
  return !Number.isSafeInteger(record.start) || ticks === undefined || ticks === record.start
}

/**
 * Whether a record's processMark names another boot of this machine than this one, so that every
 * process of it has ended (a restart ends them all, detached ones too); undefined when that cannot be
 * told: no boot in the mark, or none here to read, or a mark not proven this machine's (provenHere),
 * whether another machine's, whose boots are its own, or one naming no machine, which may be.
 */
export function otherBoot(mark) {
  const boot = machineBoot()
  if (!isBootID(mark?.boot) || !boot || !provenHere(mark)) return undefined
  return mark.boot !== boot
}

// A boot id in the shape this machine's kernel gives one. A saved value of any other shape (damaged,
// or written by something else) tells nothing about which boot it came from.
export const isBootID = (value) => typeof value === "string" && /^[\w-]{8,64}$/.test(value)

/**
 * What names this process beyond its pid, for the records it writes so that alive() can tell it from
 * a later process that took the pid, and from a process of another machine with the same host name:
 * { boot, start, started, machine }, this machine's boot, (on Linux) the clock ticks after it at which
 * this process started, (on macOS) when it started as src/processes.js reads it, and this machine's
 * identity (readMachineID); each only where it can be read, once per process.
 */
export function processMark() {
  if (own.mark) return own.mark
  const boot = machineBoot()
  const start = boot ? startTicks(process.pid) : undefined
  const started = boot ? processIdentityNow(process.pid)?.start : undefined
  const machine = machineID()
  own.mark = Object.freeze({ ...boot ? { boot } : {}, ...start !== undefined ? { start } : {}, ...started !== undefined ? { started } : {}, ...machine ? { machine } : {} })
  return own.mark
}
const own = { mark: undefined }

// macOS: when the processes alive() is asked about started (src/processes.js processStarted), each
// read in the background so that alive() stays synchronous and never waits on ps: a pid not read yet
// counts as the record's process, as before. A pid is read again once its last reading is a second
// old, since another process can take it meanwhile.
const starts = new Map()
// Two readings of one process's start differ by up to a second (src/processes.js, src/signals.js).
const START_SLACK_MS = 2000
function startedAt(pid) {
  const known = starts.get(pid)
  if (known?.reading || known && performance.now() - known.at < 1000) return known.start
  starts.set(pid, { ...known, reading: true })
  void processStarted(pid).catch(() => undefined).then((start) => starts.set(pid, { start, at: performance.now(), reading: false }))
  return known?.start
}

// A machine identity as readMachineID gives one. A saved value of any other shape (damaged, or
// written by something else) names no machine NurelCode can place: its record is another machine's
// (thisMachine).
const isMachineID = (value) => typeof value === "string" && /^[a-f0-9]{32}$/.test(value)

/**
 * This machine's identity for the records it writes: a hash, for NurelCode alone, of the system's own
 * machine id (the id itself, which the system asks programs to keep to themselves, is never written):
 * macOS's IOPlatformUUID (ioreg), Linux's /etc/machine-id or, without one, D-Bus's copy of it.
 * Undefined where none can be read in the shape the system gives one (another system, a container
 * without one, a machine-id not yet initialised). run reads ioreg's listing and read a file, for tests.
 */
export function readMachineID({ platform = process.platform, run = ioreg, read = (file) => readFileSync(file, "utf8") } = {}) {
  const text = (source) => {
    try {
      return String(source())
    } catch {
      return ""
    }
  }
  const id = platform === "darwin" ? /"IOPlatformUUID" = "([0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})"/.exec(text(run))?.[1]
    : platform === "linux" ? ["/etc/machine-id", "/var/lib/dbus/machine-id"].map((file) => text(() => read(file)).trim()).find((value) => /^[0-9a-f]{32}$/.test(value))
      : undefined
  // An id of zeros (unset firmware, an image's placeholder) names no one machine.
  return id && /[1-9a-f]/i.test(id) ? createHmac("sha256", id.toLowerCase()).update("NurelCode machine identity").digest("hex").slice(0, 32) : undefined
}
const ioreg = () => execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })

// This machine's identity (readMachineID), read once per process when first needed.
const identified = { read: false, id: undefined }
function machineID() {
  if (!identified.read) Object.assign(identified, { read: true, id: readMachineID() })
  return identified.id
}

// This machine's boot, read once per process when first needed: Linux's boot id, macOS's boot session.
const booted = { read: false, id: undefined }
function machineBoot() {
  if (booted.read) return booted.id
  booted.read = true
  try {
    const id = process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
      : process.platform === "darwin" ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }) : ""
    booted.id = isBootID(id.trim()) ? id.trim() : undefined
  } catch {
    booted.id = undefined
  }
  return booted.id
}

// When a process started, as clock ticks after the boot (field 22 of /proc/PID/stat, after the command
// name in parentheses, which may hold spaces); undefined elsewhere or when it cannot be read.
function startTicks(pid) {
  if (process.platform !== "linux") return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19])
    return Number.isSafeInteger(ticks) ? ticks : undefined
  } catch {
    return undefined
  }
}

// A lock taken on another machine is never taken over from here: age alone cannot tell a gone
// holder from a paused or slow one, and two writers in the critical section would be worse
// than waiting. The timeout names that machine so the user can end its session. On this machine a
// record is held while the process that wrote it lives, not one that took its pid later (alive's mark).
// A record of this host an older NurelCode wrote names no machine (older): a lock judges it as that
// NurelCode did, its boot and start ticks taken as this machine's, so one a crash left before a
// restart is free whoever has its pid now (pids start low again after a restart). A machine with
// this host name sharing the lock folder is far rarer than that, and a lock is taken over by the same
// atomic protocol as ever. What removes or retires work never takes an older record's boot
// (provenHere); a record naming another machine is never free from here.
function holding(holder) {
  return alive(holder.pid, holder.host, older(holder) ? { ...holder, machine: machineID() } : holder)
}

// Whether a record of this host was written by an older NurelCode, naming no machine, while this
// machine names its own: this machine's, or another's with this host name.
const older = (record) => thisMachine(record) && !provenHere(record)

// Only a missing folder holds no generations. One that cannot be listed hides the newest: taken as
// empty, an acquisition published generations that never won and looped hot past its timeout.
async function generations(directory, name, { strict = false } = {}) {
  return (await readdir(directory).catch((error) => { if (strict || error.code !== "ENOENT") throw error; return [] }))
    .filter((entry) => entry.startsWith(`${name}.`) && /^\d+$/.test(entry.slice(name.length + 1)))
    .map((entry) => Number(entry.slice(name.length + 1)))
}

// The newest generation with its record (holder), undefined when there is none. Records are linked
// into place complete, so one that cannot be read or names neither a release nor a holder's pid is
// foreign or damaged, and unknown: it is answered with why, never as a holder. One listed but gone
// when read was pruned meanwhile (missing), unless it never opens (a dangling link).
async function newest(directory, name, options = {}) {
  const found = await generations(directory, name, options)
  if (!found.length) return undefined
  const generation = Math.max(...found)
  const file = path.join(directory, `${name}.${generation}`)
  const text = await readFile(file, "utf8").catch((error) => error)
  if (text?.code === "ENOENT") return { generation, missing: text }
  const holder = text instanceof Error ? undefined : parse(text)
  if (holder?.released === true || Number.isSafeInteger(holder?.pid) && holder.pid > 0 && (holder.host === undefined || typeof holder.host === "string" && holder.host !== ""))
    return { generation, holder }
  const reason = text instanceof Error ? `it cannot be read (${text.message})` : "it names no holder"
  return { generation, reason, unknown: Object.assign(new Error(`Cannot judge lock generation ${file}: ${reason}`), { code: text instanceof Error ? text.code : "NUREL_LOCK_STATE_UNKNOWN" }) }
}

// Whether the lock is free: no generation, a released one, or one whose holder is gone. An unknown
// or missing generation is not. A record of this module whose turn has ended is free too: its release
// could not be written (release), and its pid, this process's, is alive for as long as it runs. A
// record of another module in this process (another thread's) is judged by its pid as ever.
function free(current) {
  if (!current) return true
  if (!current.holder) return false
  return current.holder.released === true || !holding(current.holder) || current.holder.queueID === queueID && !turns.has(current.holder.token)
}

async function publish(file, record) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
  return link(temporary, file).then(() => true, (error) => { if (error.code !== "EEXIST") throw error; return false })
    .finally(() => rm(temporary, { force: true }))
}

// Only this owner's generation is touched; while it holds the lock, no newer
// generation can exist, so the marker cannot overwrite anyone else's record.
// The owner knows its record (record, as it published it): a generation it cannot read back (EMFILE
// under load, EIO, EACCES) is still its own and is marked released; only one gone (set aside or pruned
// once a newer generation was taken over it) or naming another token is left alone. A marker that
// cannot be written is tried again after each of RELEASE_PAUSES_MS, then reported (the team's log, for
// its locks), never thrown: the action's work is done, and a caller that retried it would apply it
// twice. This module then takes its own record whose turn has ended as free (free), and its next turn
// over it releases the lock for every other process too.
async function release(file, record, details) {
  const failures = []
  for (const pause of [...RELEASE_PAUSES_MS, undefined]) {
    const text = await readFile(file, "utf8").catch((error) => error)
    if (text?.code === "ENOENT" || !(text instanceof Error) && parse(text)?.token !== record.token) return
    const temporary = `${file}.${randomUUID()}.tmp`
    // releasedAt is the release-marker creation time; rename publishes it just
    // afterwards. heldMs measures the action, excluding publication/release I/O.
    const failed = await writeFile(temporary, JSON.stringify({ ...record, ...details, released: true, releasedAt: Date.now() }), { mode: 0o600 })
      .then(() => rename(temporary, file)).then(() => undefined, (error) => error)
    if (!failed) return
    await rm(temporary, { force: true }).catch(() => undefined)
    failures.push(failed)
    if (pause !== undefined) await timers.setTimeout(pause)
  }
  // A team's lock (.nurel/team/locks) says so in the team's log.
  const team = path.dirname(path.dirname(file))
  if (path.basename(path.dirname(file)) === "locks" && path.basename(team) === "team" && path.basename(path.dirname(team)) === ".nurel") await import("./team-log.js").then((module) => module.logTeam(team, { type: "note", from: "root", detail: `Could not mark the lock `
    + `${path.basename(file)} released (${failures.at(-1).message}); this NurelCode process takes it as free, and every other once this process takes it again or ends` }))
    .catch(() => undefined)
}
// The pauses before a release marker that could not be written is tried again (half a second in all).
const RELEASE_PAUSES_MS = [25, 100, 400]

function reentered(file, options) {
  return Object.assign(new Error(`${options.operation ?? "An operation"} asked for ${path.basename(file)} while its own caller holds it; `
    + "it would wait for that caller, which waits for it. Do its work in the caller's turn instead (the store's *InTransaction functions)"), { lockFile: file })
}

function ownerRecord(state) {
  return state ? { ...state.identity, phase: state.phase } : null
}

function lockTimeout(file, state, phaseTimeoutMs, queuedOwner) {
  const memory = state.phase === "memory"
  // A queue head that is itself waiting for the files holds nothing: what holds them is named, as the
  // head's own wait would name it, and the head too.
  const ahead = memory && queuedOwner?.phase === "physical" && queuedOwner.holder ? queuedOwner : undefined
  const queued = memory && !ahead
  const waiting = ahead ?? state
  const observed = queued ? queuedOwner?.holder : waiting.holder
  const holder = observed ? { ...observed } : null
  const queueOwner = memory ? ownerRecord(queuedOwner) : null
  const foreign = queued ? queuedOwner?.foreign : waiting.foreign
  // A holder of this host whose record an older NurelCode wrote: `nurelcode lock release` frees it.
  const olderHolder = (queued ? queuedOwner?.older : waiting.older) && holder?.pid !== process.pid
  // When the holder took the lock; in memory, only once the queue head holds the files itself.
  const heldSince = (!queued || queuedOwner?.phase === "holding") && Number.isSafeInteger(holder?.at) ? holder.at : undefined
  const since = heldSince === undefined ? "an unknown time" : new Date(heldSince).toISOString()
  // What holds it, in a few words for a caller's own answer (an update already running, a merge busy).
  const heldBy = queued ? "another operation of this NurelCode process"
    : foreign ? `nurelcode on ${machineOf(holder)}`
      : holder?.pid ? (holder.pid === process.pid ? "another operation of this NurelCode process" : `process ${holder.pid} on this machine`)
        : waiting.owners?.length ? waiting.owners.join(", ") : undefined
  const description = queued ? `Timed out waiting for ${path.basename(file)}, held by ${heldBy}${heldSince === undefined ? "" : ` since ${since}`}`
    : foreign ? `Timed out waiting for ${path.basename(file)}, held by ${heldBy} since ${since}; if that session has ended, close it there, `
      + `or release the lock here with: nurelcode lock release ${shellWord(file)} --host ${shellWord(holder.host)}`
      : holder?.pid ? `Timed out waiting for ${path.basename(file)}, held since ${since} by ${heldBy}${!olderHolder ? ""
        : `; its record, from an older NurelCode, names no machine: if that session has ended, release the lock with: nurelcode lock release ${shellWord(file)} --host ${shellWord(holder.host ?? HOST)}`}`
        : waiting.owners?.length ? `Timed out waiting for ${path.basename(file)}, whose newest record cannot be judged: it may be held by ${heldBy}. `
          + "The record is set aside by itself once nothing can hold it"
          : `Timed out waiting for ${path.basename(file)}`
  const named = queued ? queueOwner : holder
  const identity = [named?.operation, named?.taskID && `task ${named.taskID}`, named?.queueID && `queue ${named.queueID}`].filter(Boolean).join(", ")
  const behind = ahead && queueOwner.operation ? `; ${queueOwner.operation} of this process waits for it first` : ""
  return Object.assign(new Error(`${description}${identity ? ` (${identity})` : ""}${behind}`),
    { code: "NUREL_LOCK_TIMEOUT", lockFile: file, waitKind: memory ? "memory" : "physical", waiter: { ...state.identity }, queueOwner, holder, heldBy, heldSince, operation: named?.operation,
      waitedMs: Math.max(0, performance.now() - state.started), memoryWaitMs: state.identity.memoryWaitMs,
      physicalWaitMs: state.physicalStarted === null ? 0 : Math.max(0, performance.now() - state.physicalStarted), timeoutMs: state.timeoutMs, phaseTimeoutMs })
}

// Diagnostic fields never grant ownership. Copy bounded primitives only, so an
// older or damaged writer cannot grow the history or inject arbitrary payloads.
function lockRecord(record) {
  if (!record || typeof record !== "object") return {}
  const strings = { token: 64, host: 255, queueID: 64, operation: 160, taskID: 200, sessionID: 200, outcome: 24 }
  const numbers = ["pid", "requestedAt", "at", "enteredAt", "finishedAt", "releasedAt", "memoryWaitMs", "physicalWaitMs", "heldMs"]
  return { ...Object.fromEntries(Object.entries(strings).flatMap(([key, limit]) => typeof record[key] === "string"
    ? [[key, record[key].replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, limit)]] : [])),
    ...Object.fromEntries(numbers.flatMap((key) => typeof record[key] === "number" && Number.isFinite(record[key]) && record[key] >= 0 ? [[key, record[key]]] : [])),
    ...(typeof record.released === "boolean" ? { released: record.released } : {}) }
}

function lockHistory(holder) {
  const previous = holder?.diagnostics
  const current = lockRecord(holder)
  const bounded = (values) => Array.isArray(values) ? values.slice(-8).map(lockRecord).filter((record) => record.token) : []
  const recent = [...bounded(previous?.recent), ...(current.token ? [current] : [])].slice(-8)
  const slowest = [...new Map([...bounded(previous?.slowest), current].filter((record) => record.token && record.released === true && Number.isFinite(record.heldMs))
    .map((record) => [record.token, record])).values()].sort((a, b) => b.heldMs - a.heldMs || b.at - a.at).slice(0, 8)
  return { recent, slowest }
}

async function writeTimeout(file, error) {
  const directory = path.dirname(file)
  if (await realpath(directory) !== directory) return
  const temporary = `${file}.timeout.${randomUUID()}.tmp`
  const handle = await open(temporary, "wx", 0o600)
  await handle.writeFile(JSON.stringify({ version: 1, at: Date.now(), code: error.code, waitKind: error.waitKind,
    waiter: error.waiter, queueOwner: error.queueOwner, holder: error.holder, waitedMs: error.waitedMs,
    memoryWaitMs: error.memoryWaitMs, physicalWaitMs: error.physicalWaitMs, timeoutMs: error.timeoutMs, phaseTimeoutMs: error.phaseTimeoutMs }))
    .finally(() => handle.close()).then(() => rename(temporary, `${file}.timeout.json`)).finally(() => rm(temporary, { force: true }))
}

// Housekeeping once a turn is taken: generations before keep-1, and the temporaries of this lock's
// records (published, released, or a timeout's) a crash left behind, once they are an hour old: a
// writer's own lasts only while it writes and links it.
async function prune(directory, name, keep) {
  const entries = await readdir(directory)
  const stale = entries.filter((entry) => entry.startsWith(`${name}.`) && /^\d+$/.test(entry.slice(name.length + 1)) && Number(entry.slice(name.length + 1)) < keep - 1)
  const left = await Promise.all(entries.filter((entry) => entry.startsWith(`${name}.`) && entry.endsWith(".tmp"))
    .map((entry) => lstat(path.join(directory, entry)).then((info) => Date.now() - info.mtimeMs > 3600000 ? [entry] : [], () => [])))
  await Promise.all([...stale, ...left.flat()].map((entry) => rm(path.join(directory, entry), { force: true })))
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
