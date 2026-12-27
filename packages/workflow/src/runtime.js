import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { access, chmod, constants, copyFile, link, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { withLock } from "./lock.js"
import { privateEnvironment } from "./privacy.js"
import { brandRuntime } from "./runtime-brand.js"
import { RUNTIME, RUNTIME_FILES, RUNTIME_STORAGE, cli, runtimeDatabase, runtimeFolders, runtimeMigrations, runtimeProfile, snapshotStore, storedMigrations } from "./engine/index.js"
import { openedBy, processTable } from "./processes.js"

// This checkout's private runtime, which setup installs and launches keep at RUNTIME.version.
export const PRIVATE_RUNTIME = fileURLToPath(new URL("../../../.nurel/runtime", import.meta.url))

// The binary of the private runtime in `folder`.
export function privateBinary(folder = PRIVATE_RUNTIME) {
  return path.join(folder, "node_modules", ".bin", `${RUNTIME.binary}${process.platform === "win32" ? ".cmd" : ""}`)
}

// The private runtime under the name a session's process shows (ps, top, Activity Monitor):
// .nurel/runtime/bin/nurelcode, a hard link to the installed binary, which stays untouched. A
// runtime elsewhere (on PATH, a candidate) starts as it is; so does one this cannot link.
export async function namedRuntime(executable, folder = PRIVATE_RUNTIME) {
  const real = await realpath(executable).catch(() => undefined)
  const root = await realpath(folder).catch(() => undefined)
  if (!real || !root || !real.startsWith(`${root}${path.sep}`)) return executable
  const named = path.join(root, "bin", process.platform === "win32" ? "nurelcode.exe" : "nurelcode")
  const [binary, current] = await Promise.all([stat(real), stat(named).catch(() => undefined)])
  if (current?.ino === binary.ino && current.dev === binary.dev) return named
  // A link under a temporary name, renamed into place: a concurrent launch never sees no file.
  await mkdir(path.dirname(named), { recursive: true })
  const temporary = `${named}.${process.pid}.tmp`
  await rm(temporary, { force: true })
  return link(real, temporary).then(() => rename(temporary, named)).then(() => named, () => rm(temporary, { force: true }).then(() => executable))
}

// The runtime a session starts: an explicit --runtime, the launcher's choice, this
// checkout's private runtime from setup, then one on PATH. Setup and doctor resolve it
// exactly as a session does, so they never check a different runtime than the one used.
export function runtimeExecutable(explicit, env = process.env) {
  const own = privateBinary()
  return explicit ?? env.NURELCODE_RUNTIME ?? env.NURELCODE_OPENCODE ?? (existsSync(own) ? own : RUNTIME.binary)
}

// The version of the runtime `executable`, read once per build of it and kept in `cacheFile`;
// undefined when it cannot be read. The launcher selects the runtime's profile with it (useRuntime).
export function runtimeVersion(executable, cacheFile) {
  return cachedVersion(executable, cacheFile).catch(() => undefined)
}

// What a launch, doctor or setup says, in one line, about running the runtime at `version`:
// nothing for the pinned runtime. The private runtime (in `folder`) is upgraded by the next launch.
export function runtimeNotice(version, executable, folder = PRIVATE_RUNTIME) {
  if (version === RUNTIME.version) return undefined
  const selected = runtimeProfile(version)
  const problem = launchProblem(selected)
  if (problem) return problem
  if (inside(executable, folder)) return `The private runtime is ${version}, not NurelCode's pinned ${RUNTIME.version}; it still runs, and the next launch or ./setup.sh upgrades it.`
  if (!selected.known) return `Runtime ${version} is not a version NurelCode was tested with; it runs as runtime ${selected.profile}${selected.newer ? ", the newest NurelCode knows" : ""}, so background agents, task failure checks, exit branding and compaction summaries may misbehave. Check it with nurelcode runtime verify --candidate ${executable}, or re-run ./setup.sh to use the private runtime ${RUNTIME.version}.`
  return `Runtime ${version} at ${executable} is not NurelCode's pinned ${RUNTIME.version}; it still runs. ./setup.sh without --runtime installs the pinned runtime and makes nurelcode use it.`
}

// A fallback profile can inspect an unknown runtime, but cannot authorize a different major or
// a retired minor to open the session database. Candidate verification has a private home of its own.
export function requireRuntimeLaunch(version) {
  const problem = launchProblem(runtimeProfile(version))
  if (problem) throw new Error(problem)
}

function launchProblem(profile) {
  const actual = profile.version?.split(".")
  const supported = profile.profile.split(".")
  if (actual && actual[0] === supported[0] && Number(actual[1]) >= Number(supported[1])) return
  return `${profile.version ? `Runtime ${profile.version} has no compatible NurelCode backend profile.` : "Cannot read the runtime version."} Run ./setup.sh to install runtime ${RUNTIME.version}, or test a candidate in isolation with nurelcode runtime verify --candidate PATH.`
}

/**
 * Upgrade/notice check without starting a child. Actual launches use withRuntimeLaunch so another
 * installer cannot change the selected runtime during preparation or before the child starts.
 */
export async function upgradeForLaunch(executable, cacheFile, { folder = PRIVATE_RUNTIME, npm, log = () => {} } = {}) {
  return withRuntimeLaunch(executable, cacheFile, (notice) => notice, { folder, npm, log })
}

/**
 * Selects/upgrades the private runtime under its installation lock, then calls
 * launch(notice, selectedExecutable, database, folders, admit) once the lock is released, so
 * concurrent launches wait only for one another's selection and spawn, never for one another's
 * preparation. Aliases of the private installation share that lock and select its managed binary
 * after a swap, rather than an old physical target named before it. Selection alone is not
 * admission: before it starts its child, the launch awaits admit(), which takes the lock again, then
 * the home's database lock (withDatabaseLock), and, while the selection is as it was (the binary, its
 * version, and where the runtime's data and sessions live), guards the database for the runtime's
 * version (guardDatabase) and resolves to a function the launch calls with its child once it has
 * emitted spawn/error; both locks are held until that child has the database open (or ended). A
 * runtime elsewhere (--runtime) is admitted the same way under the database lock alone. Another installer that swapped the runtime, or a launch that moved
 * its data, meanwhile makes admit resolve undefined: the launch then gives back what it prepared,
 * starts nothing and returns, and is called again on the runtime as it is now. A runtime elsewhere
 * is left as it is.
 * With `data` (the launch's environment), the private runtime's sessions also get their own
 * database under the lock (moveRuntimeDatabase), and launch's third argument says, in one line, why
 * they stay in the shared one when they do; its data and cache get folders of their own
 * (moveRuntimeData) at the first launch while no NurelCode session runs on this home, from any
 * checkout, and the fourth argument says why a move that was tried failed. A launch whose shared data
 * folder lacks what a move that did not finish left staged, or whose staging cannot be read, rejects,
 * saying what to do (strandedData), and starts no runtime.
 */
export async function withRuntimeLaunch(executable, cacheFile, launch, { folder = PRIVATE_RUNTIME, npm, log = () => {}, data } = {}) {
  // Admission holds the home's database lock (withDatabaseLock) from the guard until the runtime it
  // starts has the database open: admitted(child) once spawned. A prune or compaction, a guard's
  // snapshot, or another launch's guard, from any checkout, never runs while a runtime is opening it.
  // `outer` takes the locks taken before it; `before` resolves false when the launch is not admitted.
  const opening = (runtime, { outer = (work) => work(), before = async () => true } = {}) => () => new Promise((resolve, reject) => void outer(() => withDatabaseLock(data, async () => {
    if (!await before()) return resolve(undefined)
    if (data) await guardDatabase(data, await runtime(), log)
    const spawned = Promise.withResolvers()
    resolve(spawned.resolve)
    await databaseOpened(data, await spawned.promise)
  }, { operation: "runtime launch", log })).catch(reject))
  if (!await ownsRuntime(executable, folder)) {
    const version = await runtimeVersion(executable, cacheFile)
    requireRuntimeLaunch(version)
    return launch(undefined, executable, undefined, undefined, opening(async () => ({ version, executable })))
  }
  await mkdir(path.dirname(folder), { recursive: true })
  const waiting = { reported: false }
  const locked = (work) => withLock(`${folder}.lock`, work, { timeoutMs: 20 * 60000, operation: "runtime launch", onWait: () => {
    if (waiting.reported) return
    waiting.reported = true
    log("Waiting for another launch or setup to finish preparing the runtime…")
  } })
  // What a launch is prepared for: the binary it runs, its version, and where its data and sessions live.
  const identity = async () => JSON.stringify([await runtimeVersion(privateBinary(folder), cacheFile), (await stat(privateBinary(folder)).catch(() => undefined))?.ino,
    data && runtimeFolders(data), data && runtimeDatabase(data)])
  const selection = await locked(async () => ({ ...await selectRuntime(folder, cacheFile, npm, log, data), identity: await identity() }))
  const state = { changed: false }
  // The install lock, then the database lock: the order every holder of both takes them in.
  const admit = opening(async () => ({ version: await runtimeVersion(privateBinary(folder), cacheFile), executable: privateBinary(folder) }), { outer: locked, before: async () => {
    if (await identity() === selection.identity) return true
    state.changed = true
    return false
  } })
  const result = await launch(selection.notice, selection.selected, selection.database, selection.folders, admit)
  return state.changed ? withRuntimeLaunch(executable, cacheFile, launch, { folder, npm, log, data }) : result
}

// withRuntimeLaunch's selection, under the install lock: the private runtime upgraded or repaired
// when it can be, its sessions' database and data moved when due, and why not when they stay.
async function selectRuntime(folder, cacheFile, npm, log, data) {
  const selected = privateBinary(folder)
  const version = await runtimeVersion(selected, cacheFile)
  const deferred = () => `NurelCode sessions still run on runtime ${version ?? "unknown"} here, so this launch runs it too; the first launch after they end upgrades it to the pinned ${RUNTIME.version} (./setup.sh upgrades it now).`
  const notice = await matchesPin(folder, version) ? undefined : version !== RUNTIME.version && await runtimeInUse(folder) ? deferred()
    : await pinLocked(folder, npm, log, true).then((result) => result?.deferred ? deferred() : undefined, (error) => version
      ? version === RUNTIME.version ? `The runtime repair failed (${error.message}); this launch keeps the installed runtime, and the next launch or ./setup.sh tries the repair again.`
        : `The runtime upgrade to ${RUNTIME.version} failed (${error.message}); this launch runs ${version}, which NurelCode still supports, and the next one tries again.`
      : `The private runtime does not run and installing ${RUNTIME.version} failed (${error.message}); re-run ./setup.sh once npm can reach its registry.`)
  // A runtime installed or replaced outside pinLocked (npm, a copy) is reworded here; one already
  // reworded costs a stat (src/runtime-brand.js).
  await brandRuntime(folder, log)
  // Check the version selected after an upgrade, before any session data or child is touched.
  requireRuntimeLaunch(await runtimeVersion(selected, cacheFile))
  const database = data && await moveRuntimeDatabase(data, log)
    .catch((error) => `NurelCode could not copy its sessions to a database of its own (${error.message}); this launch keeps them in the runtime's shared one, and the next launch tries again.`)
  // A running runtime keeps the data folder it started on, and its log is not held open between
  // writes, so no open file tells it is there: moved under it, its snapshots would go and its undo
  // for earlier steps with them. The move waits for a launch with no NurelCode session running on this
  // home, from this checkout or another; until then the shared folders serve as they did, and doctor
  // says so. Looked for only while a move is due.
  const pending = data && runtimeFolders(data)
  const idle = pending && pending.data.active !== pending.data.own && !await runtimeInUse(folder) && !await sessionDatabaseOpen(data)
  const failed = idle ? await moveRuntimeData(data, log).then(() => undefined, (error) => error.code === "EXDEV" ? "the runtime's shared folder is on another disk" : error.message) : undefined
  const stranded = data && await strandedData(data, idle ? failed : false)
  if (stranded) throw new Error(stranded)
  const folders = failed && `NurelCode could not move the runtime's data to a folder of its own (${failed}); this launch keeps it in the shared one as it was, and the next launch tries again.`
  // Optional: a log that stays large only takes space.
  if (data) await rotateRuntimeLog(data).catch(() => {})
  return { notice, selected, database, folders }
}

/**
 * Gives NurelCode's runtime its own session database (runtimeDatabase in src/engine/index.js)
 * before a launch starts it, for the home `env` names. The first launch after NurelCode stopped
 * sharing the runtime's database copies the shared one there, with its write-ahead log, and leaves
 * it as it was: sessions go on, and the shared file stays as a fallback. The copy is taken only while
 * no process has the shared database open, and dropped if one wrote to it meanwhile; otherwise this
 * launch keeps the shared database and the line it resolves to says why (undefined when it does not).
 * One launch at a time, from any checkout: a launch holding the runtime's install lock takes this
 * one inside it. `log` hears of a copy before it starts.
 * @param {Record<string, string | undefined>} env
 * @param {(line: string) => void} [log]
 */
export async function moveRuntimeDatabase(env, log = () => {}) {
  const database = runtimeDatabase(env)
  if (!database || database.active === database.own) return undefined
  await mkdir(path.dirname(database.own), { recursive: true, mode: 0o700 })
  return withLock(databaseLock(database), async () => {
    // Another launch may have copied it while this one waited.
    if (runtimeDatabase(env).active === database.own) return undefined
    const holders = await openedBy(database.shared).catch(() => undefined)
    if (holders?.length !== 0) return keptShared(holders)
    const files = () => RUNTIME_STORAGE.databaseFiles.filter((suffix) => existsSync(`${database.shared}${suffix}`))
    const parts = files()
    const moving = `${database.own}.moving`
    // A copy that stopped part way left its pieces, and a log beside a database it does not belong
    // to would be replayed into it.
    await Promise.all(RUNTIME_STORAGE.databaseFiles.flatMap((suffix) => [rm(`${moving}${suffix}`, { force: true }), ...suffix ? [rm(`${database.own}${suffix}`, { force: true })] : []]))
    const before = await Promise.all(parts.map((suffix) => stat(`${database.shared}${suffix}`)))
    log("Copying NurelCode's sessions to a database of their own (once; the runtime's shared one stays as it is)…")
    await Promise.all(parts.map((suffix) => copyFile(`${database.shared}${suffix}`, `${moving}${suffix}`, constants.COPYFILE_FICLONE)))
    const after = await Promise.all(parts.map((suffix) => stat(`${database.shared}${suffix}`).catch(() => undefined)))
    const again = await openedBy(database.shared).catch(() => undefined)
    const changed = String(files()) !== String(parts) || after.some((info, index) => !info || info.ino !== before[index].ino || info.size !== before[index].size || info.mtimeMs !== before[index].mtimeMs)
    if (changed || again?.length !== 0) {
      await Promise.all(parts.map((suffix) => rm(`${moving}${suffix}`, { force: true })))
      return keptShared(again?.length ? again : undefined, changed)
    }
    // The database itself last: its name is what says the copy is complete.
    for (const suffix of parts.toReversed()) await rename(`${moving}${suffix}`, `${database.own}${suffix}`)
    return undefined
  }, { timeoutMs: 10 * 60000, operation: "runtime database move" })
}

// The lock of a home's session database: one per home, beside NurelCode's runtime data folder, whichever
// checkout or runtime takes it (the install lock is one checkout's).
const databaseLock = (database) => `${path.dirname(database.own)}.lock`

/**
 * Runs `work` holding the session database lock of the home `env` names: a launch from before its guard
 * (guardDatabase) until its runtime has the database open, a prune and a compaction throughout, a
 * runtime's guard alone. One at a time on a home, from any checkout, worktree or runtime; a holder of
 * a checkout's install lock as well takes that first. Without a home, `work` runs as it is. `log`
 * hears once that it waits.
 * @param {Record<string, string | undefined> | undefined} env
 * @param {() => Promise<any>} work
 * @param {{ operation: string, log?: (line: string) => void, timeoutMs?: number }} options
 */
export async function withDatabaseLock(env, work, { operation, log = () => {}, timeoutMs = 60 * 60000 }) {
  const database = env && runtimeDatabase(env)
  if (!database) return work()
  await mkdir(path.dirname(path.dirname(database.own)), { recursive: true, mode: 0o700 })
  const waiting = { reported: false }
  return withLock(databaseLock(database), work, { timeoutMs, operation, onWait: () => {
    if (waiting.reported) return
    waiting.reported = true
    log("Waiting for another launch, or a session prune or compaction, to finish with the session database…")
  } })
}

// How long a launch keeps others from the session database while its runtime has not opened it yet.
const OPENING_MS = 120000

// Resolves once the runtime `child` (or a process it started) has the session database of the home
// `env` names open, it ended, or OPENING_MS passed.
async function databaseOpened(env, child) {
  const file = env && runtimeDatabase(env)?.active
  if (!file || !child?.pid) return
  const until = Date.now() + OPENING_MS
  while (Date.now() < until && child.exitCode === null && child.signalCode === null) {
    const holders = await openedBy(file).catch(() => [])
    if (holders.includes(child.pid)) return
    // The runtime's npm launcher is a Node.js script that starts its binary.
    const parents = holders.length ? new Map((await processTable().catch(() => [])).map((row) => [row.pid, row.parentPID])) : new Map()
    const descends = (pid, depth = 0) => pid === child.pid || depth < 16 && parents.has(pid) && pid > 1 && descends(parents.get(pid), depth + 1)
    if (holders.some((pid) => descends(pid))) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

// Set to 1, a launch runs a runtime older than the session database's schema (guardDatabase), at its risk;
// the launch's --allow-older-runtime sets it.
export const ALLOW_OLDER_VARIABLE = "NURELCODE_ALLOW_OLDER_RUNTIME"

/**
 * Before the runtime `runtime.executable`, at `runtime.version`, opens the session database of the home
 * `env` names (runtimeDatabase's active one), when another version opened it last; the database is
 * per home and runtimes per checkout, so a home sees each checkout's. What decides is the database's
 * schema, not the version: the runtime migrates the database as it opens it, one way, and records each
 * migration in it (storedMigrations); the binary names the migrations it ships (runtimeMigrations).
 * - The database has a migration the runtime does not ship: refused, saying how to go on (a newer
 *   checkout, or the snapshot taken before that schema came, which is named only while it is there),
 *   unless ALLOW_OLDER_VARIABLE is 1, which runs it with a warning. Without the runtime's list, an
 *   older version than the database's last is refused the same way.
 * - The runtime ships a migration the database lacks (it will change the schema), or its list cannot be
 *   read: the database is snapshotted first (snapshotStore, one snapshot kept, replacing the last), which
 *   needs no other process to have it open.
 * - The same schema: nothing is copied; an older patch of it runs, with a warning.
 * The version is recorded either way. A database with none recorded yet (opened before NurelCode
 * recorded them) is taken to be the running version's. Its caller holds the database lock
 * (withDatabaseLock). `log` hears of a snapshot, its progress, and warnings. Resolves the snapshot
 * taken, if one was.
 * @param {Record<string, string | undefined>} env
 * @param {{ version: string | undefined, executable: string }} runtime
 * @param {(line: string) => void} [log]
 */
export async function guardDatabase(env, runtime, log = () => {}) {
  // A shared database (one NurelCode has not copied to its own yet) is every runtime's: no record of NurelCode's goes beside it.
  const database = runtimeDatabase(env)?.own
  const version = runtime.version
  if (!database || runtimeDatabase(env).active !== database || !version) return undefined
  const target = `${database}.snapshot`
  // What a snapshot stopped part way left (an interrupted launch): never a snapshot, and maybe gigabytes.
  await rm(`${target}.partial`, { force: true })
  const file = path.join(path.dirname(database), "database-runtime.json")
  const recorded = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  if (recorded?.version === version) return undefined
  // The snapshot kept, while it is there.
  const kept = recorded?.snapshot && existsSync(recorded.snapshot.file) ? recorded.snapshot : undefined
  const record = (snapshot) => mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    .then(() => writeFile(file, `${JSON.stringify({ version, at: Date.now(), ...snapshot ? { snapshot } : {} })}\n`, { mode: 0o600 }))
  if (!recorded?.version || !existsSync(database)) return record(kept)
  const [applied, shipped] = await Promise.all([storedMigrations(database), runtimeMigrations(runtime.executable)])
  const unknown = shipped && applied.filter((name) => !shipped.includes(name))
  const older = newerVersion(recorded.version, version)
  if (unknown?.length || !shipped && older) {
    const why = unknown ? `the session database ${database} has ${unknown.length} schema change${unknown.length === 1 ? "" : "s"} runtime ${version} does not know (${unknown.slice(-3).join(", ")}), from runtime ${recorded.version}, which opened it last`
      : `the session database ${database} was last opened by runtime ${recorded.version}, which is newer, and NurelCode cannot read which schema changes runtime ${version} knows`
    const restore = kept ? ` To go back to the database as it was before runtime ${kept.from} was left behind (${new Date(kept.at).toISOString().slice(0, 16).replace("T", " ")}), losing every session change since: quit every NurelCode session, remove ${database}-wal and ${database}-shm, and copy ${kept.file} over ${database}.` : ""
    if (env[ALLOW_OLDER_VARIABLE] !== "1") throw new Error(`NurelCode did not start runtime ${version}: ${why}; an older runtime may misread what the newer one wrote, or damage it. Launch from a checkout that runs runtime ${recorded.version} or later, or update this one (nurelcode update). To run it anyway, at that risk, launch with --allow-older-runtime (or ${ALLOW_OLDER_VARIABLE}=1).${restore}`)
    log(`Runtime ${version} runs on a session database it may not fully understand (${why}), as --allow-older-runtime asked: sessions it writes may confuse a newer runtime, or be damaged.${restore}`)
    return record(kept)
  }
  if (shipped?.every((name) => applied.includes(name))) {
    if (older) log(`Runtime ${version} is older than runtime ${recorded.version}, which opened the session database last; both use the same schema, so it runs.`)
    return record(kept)
  }
  const holders = await Promise.all(RUNTIME_STORAGE.busyDatabaseFiles.map((suffix) => `${database}${suffix}`).filter((part) => existsSync(part)).map((part) => openedBy(part).catch(() => undefined)))
  if (holders.some((pids) => pids?.length !== 0)) throw new Error(`NurelCode did not start runtime ${version}: it changes the session database's schema, which runtime ${recorded.version} opened last, and NurelCode snapshots it first, which needs it closed, but ${holders.some((pids) => pids === undefined) ? "it cannot tell whether a process has it open" : `process ${[...new Set(holders.flat())].join(", ")} has it open`}. Quit the NurelCode sessions running here and launch again.`)
  log(`Keeping a snapshot of the session database (${Math.round((await stat(database)).size / 1048576)} MiB) before runtime ${version} changes its schema (runtime ${recorded.version} opened it last): once per schema change, and a copy can take minutes…`)
  await snapshotStore(database, target, { log }).catch((error) => {
    throw new Error(`NurelCode did not start runtime ${version}: it keeps a snapshot of the session database before a runtime changes its schema, and could not take one: ${error.message}. ${/free beside/.test(error.message) ? "Free some space" : "Quit the NurelCode sessions running here"} and launch again.`)
  })
  await record({ file: target, from: recorded.version, at: Date.now() })
  return target
}

// Whether runtime version `a` is newer than `b` (major.minor.patch).
function newerVersion(a, b) {
  const [left, right] = [a, b].map((version) => version.split(/[.+-]/).slice(0, 3).map(Number))
  const index = left.findIndex((part, at) => part !== right[at])
  return index >= 0 && left[index] > right[index]
}

/**
 * Gives NurelCode's runtime data and cache folders of its own (runtimeFolders in
 * src/engine/index.js) before a launch starts it, for the home `env` names. The first launch after
 * NurelCode stopped sharing them renames what a session needs again (RUNTIME_STORAGE) into
 * them, instantly on one disk, and copies the runtime's logins. Its caller runs it only while no
 * NurelCode session runs; a stock runtime that has the shared log or database open keeps the shared
 * folders for this launch too. A move that stopped part way (the launch ended) is finished by the
 * next, and one that fails or cannot go ahead puts every piece back, those staged earlier too, before
 * this resolves or rejects. One launch at a time, from any checkout.
 * `log` hears of a move before it starts.
 * @param {Record<string, string | undefined>} env
 * @param {(line: string) => void} [log]
 */
export async function moveRuntimeData(env, log = () => {}) {
  const folders = runtimeFolders(env)
  if (!folders || folders.data.active === folders.data.own) return undefined
  await mkdir(path.dirname(folders.data.own), { recursive: true, mode: 0o700 })
  return withLock(`${folders.data.own}.lock`, async () => {
    // Another launch may have moved it while this one waited.
    if (runtimeFolders(env).data.active === folders.data.own) return undefined
    // Assembled beside NurelCode's data folder, whose name is what says the move is complete. Every
    // piece is this move's, those a launch that stopped part way left staged (and in NurelCode's own
    // cache folder) too: it completes them with the rest, or puts them all back.
    const staging = `${folders.data.own}.moving`
    const pieces = [...RUNTIME_STORAGE.moveData.map((name) => [path.join(folders.data.shared, name), path.join(staging, name)]),
      ...RUNTIME_STORAGE.moveCache.map((name) => [path.join(folders.cache.shared, name), path.join(folders.cache.own, name)])]
    const open = await Promise.all([path.join(folders.data.shared, RUNTIME_FILES.log), runtimeDatabase(env).shared].filter((file) => existsSync(file)).map((file) => openedBy(file).catch(() => undefined)))
    if (open.some((pids) => pids?.length !== 0)) return putBack(staging, pieces)
    // A folder the shared one has again beside one already moved (another runtime made it since) stays.
    const moves = pieces.filter(([from, to]) => existsSync(from) && !existsSync(to))
    if (moves.length) log("Moving the runtime's data to NurelCode's own folder (once; its logins are copied and stay as they are)…")
    return placeData(folders, staging, moves).catch((error) => putBack(staging, pieces).then(() => { throw error }))
  }, { timeoutMs: 10 * 60000, operation: "runtime data move" })
}

async function placeData(folders, staging, moves) {
  await Promise.all([mkdir(staging, { recursive: true, mode: 0o700 }), mkdir(folders.cache.own, { recursive: true, mode: 0o700 })])
  for (const [from, to] of moves) await rename(from, to)
  for (const name of RUNTIME_STORAGE.copyData.filter((name) => existsSync(path.join(folders.data.shared, name)))) {
    await copyFile(path.join(folders.data.shared, name), path.join(staging, name))
    await chmod(path.join(staging, name), 0o600)
  }
  await rename(staging, folders.data.own)
}

// Puts each piece of the data move back where it came from, unless the shared folder has one of that
// name again, and drops the copied logins. Staging is removed only once empty: whatever could not go
// back stays there for the next launch, which strandedData keeps from starting without it.
async function putBack(staging, pieces) {
  for (const [from, to] of pieces.toReversed()) if (existsSync(to) && !existsSync(from)) await rename(to, from).catch(() => {})
  await Promise.all(RUNTIME_STORAGE.copyData.map((name) => rm(path.join(staging, name), { force: true })))
  await rmdir(staging).catch(() => {})
}

// Why a launch must not start the runtime, in one line: what a data move that did not finish left in
// staging is missing from the shared data folder the runtime would start on, and with its snapshots
// its undo for earlier steps. `failed` is why the move failed, undefined when it was not needed or
// had to wait for a runtime to close the shared folder, and false when NurelCode sessions still run.
// Undefined when nothing is missing.
async function strandedData(env, failed) {
  const folders = runtimeFolders(env)
  if (!folders || folders.data.active === folders.data.own) return undefined
  const staging = `${folders.data.own}.moving`
  // Only a staging folder that is not there holds nothing; one that cannot be read may hold the snapshots.
  const listed = await readdir(staging).catch((error) => error.code === "ENOENT" ? [] : error)
  if (listed instanceof Error) return `NurelCode did not start the runtime: it cannot read ${staging} (${listed.code ?? listed.message}), where a move of the runtime's data to NurelCode's own folder that did not finish leaves what it took from ${folders.data.shared}, and the runtime would start without whatever waits there (its snapshots hold each session's undo for earlier steps). Make it readable (chmod u+rwx ${staging}) and launch again.`
  const names = listed.filter((name) => !RUNTIME_STORAGE.copyData.includes(name))
  if (!names.length) return undefined
  const again = names.filter((name) => existsSync(path.join(folders.data.shared, name)))
  const finish = failed === false ? "End the NurelCode sessions still running and launch again: that launch finishes the move"
    : failed ? `The move failed (${failed}): launch again once that is fixed to finish it`
    : "A runtime has the shared folder's log or database open: launch again once it ends to finish the move"
  return `NurelCode did not start the runtime: ${names.join(", ")} from ${folders.data.shared} wait in ${staging}, left by a move to NurelCode's own data folder that did not finish, and the runtime would start without them (its snapshots hold each session's undo for earlier steps). ${finish}; or put them back yourself (${names.map((name) => `mv ${path.join(staging, name)} ${path.join(folders.data.shared, name)}`).join("; ")})${again.length ? `, after moving aside ${again.map((name) => path.join(folders.data.shared, name)).join(", ")}, which a runtime made again since` : ""}.`
}

// Whether a session has its backend's declared lifetime files open, from any checkout on this home.
// The adapter owns which database pieces establish that observation. True when NurelCode cannot tell.
async function sessionDatabaseOpen(env) {
  const own = runtimeDatabase(env).own
  // A sidecar may disappear as its last connection closes; one gone meanwhile counts as cannot tell.
  const open = await Promise.all(RUNTIME_STORAGE.busyDatabaseFiles.map((suffix) => `${own}${suffix}`).filter((file) => existsSync(file)).map((file) => openedBy(file).catch(() => undefined)))
  return open.some((pids) => pids?.length !== 0)
}

// The runtime appends to one log file for good (tens of MB a day). A launch finding NurelCode's over
// this size starts it afresh, keeping the last one beside it (opencode.log.1).
const LOG_LIMIT = 64 * 1048576

/**
 * Starts the log of NurelCode's runtime afresh when it has grown past LOG_LIMIT, for the home `env`
 * names, before a launch starts the runtime. A shared log is another runtime's, and stays as it is.
 * @param {Record<string, string | undefined>} env
 */
export async function rotateRuntimeLog(env) {
  const folders = runtimeFolders(env)
  if (!folders || folders.data.active !== folders.data.own) return
  const file = path.join(folders.data.own, RUNTIME_FILES.log)
  if (((await stat(file).catch(() => undefined))?.size ?? 0) > LOG_LIMIT) await rename(file, `${file}.1`)
}

// What a launch that keeps the shared database says, in one line: the processes that have it open,
// or that one wrote to it during the copy, or that NurelCode cannot tell.
function keptShared(holders, changed = false) {
  const why = holders ? `is open in process ${holders.join(", ")}` : changed ? "changed while NurelCode copied it" : "may be open in another runtime (NurelCode cannot tell)"
  return `The runtime's shared session database ${why}, so this launch keeps NurelCode's sessions there; the first launch after it closes copies them to NurelCode's own database and leaves the shared one as it is.`
}

/**
 * Makes `folder` the private runtime at RUNTIME.version, with its plugin API and SDK at the same
 * version: installs it where there is none, and replaces an install of another version. npm
 * installs into a folder beside it first, which takes the old install's place only once its binary
 * answers --version with the pin; any failure (npm missing, no network, a broken download) leaves
 * the old install as it was and rejects with why, in NurelCode's words, naming the file beside the
 * folder (runtime-install.log) that keeps npm's own output. One caller at a time; one that finds the
 * pin installed meanwhile changes nothing. Old installs are removed once no process runs from them.
 */
export async function pinRuntime({ folder = PRIVATE_RUNTIME, npm, log = () => {} } = {}) {
  await mkdir(path.dirname(folder), { recursive: true })
  // A swap under running sessions would leave them on a runtime folder that changed under them, and the
  // database open in two versions at once: an upgrade waits for them to end.
  return withLock(`${folder}.lock`, async () => {
    const current = await readRuntimeVersion(privateBinary(folder)).catch(() => undefined)
    const result = current && current !== RUNTIME.version && await runtimeInUse(folder) ? { deferred: true } : await pinLocked(folder, npm, log, true)
    if (result?.deferred) log(`NurelCode sessions still run on runtime ${current} here, so it stays until they end; the first launch after that (or setup then) upgrades it to ${RUNTIME.version}.`)
    return result
  }, { timeoutMs: 20 * 60000, operation: "runtime install" })
}

async function pinLocked(folder, npm, log, onlyWhenIdle = false) {
  const current = await readRuntimeVersion(privateBinary(folder)).catch(() => undefined)
  if (!await matchesPin(folder, current)) {
    const result = await replaceRuntime(folder, current, npm ?? await locate("npm"), log, onlyWhenIdle)
    if (result?.deferred) return result
  }
  const kept = await removeRetired(folder)
  if (kept && current && current !== RUNTIME.version) log(`Sessions already running keep runtime ${current} until they end; restart them to run ${RUNTIME.version}.`)
  // The runtime's own text says NurelCode; never fails the install (src/runtime-brand.js).
  await brandRuntime(folder, log)
}

async function matchesPin(folder, version) {
  if (version !== RUNTIME.version) return false
  const manifest = await readFile(path.join(folder, "package.json"), "utf8").then(JSON.parse).catch(() => undefined)
  return (await Promise.all([RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage].map(async (name) => {
    if (manifest?.dependencies?.[name] !== RUNTIME.version) return false
    return await readFile(path.join(folder, "node_modules", name, "package.json"), "utf8").then(JSON.parse).then((item) => item?.version === RUNTIME.version, () => false)
  }))).every(Boolean)
}

async function replaceRuntime(folder, current, npm, log, onlyWhenIdle) {
  if (!npm) throw new Error("npm is required to install the runtime. On Arch Linux install npm with pacman -S npm, then rerun ./install.")
  log(current === RUNTIME.version ? `Repairing the private runtime (${RUNTIME.version})…`
    : current ? `Upgrading the private runtime from ${current} to ${RUNTIME.version}…` : `Installing the runtime (${RUNTIME.version}) privately…`)
  const next = `${folder}.next`
  const discard = (error) => rm(next, { recursive: true, force: true }).then(() => { throw error })
  await rm(next, { recursive: true, force: true })
  await mkdir(next)
  // npm 12 requires explicit permission for the pinned runtime to place its platform binary.
  const manifest = { name: "nurelcode-runtime", private: true, allowScripts: { [`${RUNTIME.package}@${RUNTIME.version}`]: true } }
  await writeFile(path.join(next, "package.json"), `${JSON.stringify(manifest)}\n`)
  const packages = [RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage].map((name) => `${name}@${RUNTIME.version}`)
  const args = ["install", "--prefix", next, "--save-exact", "--no-audit", "--no-fund", "--no-update-notifier", "--loglevel=error", ...packages]
  // npm's own output names the runtime's packages and paths: it is kept in a file, and said in NurelCode's words.
  const output = `${folder}-install.log`
  const keep = (lines) => writeFile(output, `${lines.join("\n").trimEnd()}\n`, { mode: 0o600 }).catch(() => {})
  // npm says nothing until it is done, which can take minutes on a slow network: how long it has
  // taken is said every 20 s meanwhile, in setup and on a launch's loading screen alike.
  const begun = Date.now()
  const ticker = setInterval(() => log(`Still installing the runtime: ${Math.round((Date.now() - begun) / 1000)} s so far…`), 20000)
  ticker.unref()
  await promisify(execFile)(npm, args, { env: privateEnvironment(), timeout: 15 * 60000, maxBuffer: 16 * 1024 * 1024 })
    .finally(() => clearInterval(ticker))
    .then(() => rm(output, { force: true }), async (error) => {
      await keep([`${npm} ${args.join(" ")}`, error.killed ? "stopped after 15 minutes" : `exited ${error.code ?? error.signal}`, "", error.stdout ?? "", error.stderr || error.message])
      return discard(new Error(`npm install failed: ${npmProblem(error)}; npm's output is in ${output}`))
    })
  const installed = await readRuntimeVersion(privateBinary(next)).catch(async (error) => {
    await keep([`${privateBinary(next)} --version`, error.cause?.message ?? error.message, error.cause?.stderr ?? ""])
    if (/postinstall script was not run/i.test(error.cause?.stderr ?? ""))
      return discard(new Error(`npm skipped the runtime setup script. Check npm's script settings and rerun ./install. Details in ${output}`))
    return discard(new Error(`the new runtime does not run (${error.message}); its output is in ${output}`))
  })
  if (installed !== RUNTIME.version) await discard(new Error(`npm installed runtime ${installed}, not ${RUNTIME.version}`))
  if (!await matchesPin(next, installed)) await discard(new Error(`the new runtime's supporting files do not match the pinned ${RUNTIME.version}`))
  // A direct, uncoordinated old-runtime launch may have appeared while npm was working.
  if (onlyWhenIdle && current !== RUNTIME.version && await runtimeInUse(folder)) {
    await rm(next, { recursive: true, force: true })
    return { deferred: true }
  }
  // A session started before the swap keeps running its binary from the retired folder.
  const retired = `${folder}.retired-${Date.now()}`
  const kept = await rename(folder, retired).then(() => true, (error) => error.code === "ENOENT" ? false : discard(error))
  await rename(next, folder).catch((error) => (kept ? rename(retired, folder) : Promise.resolve()).then(() => discard(error)))
}

// Why npm could not install the runtime, from the code npm's output names (npm error code E404).
function npmProblem(error) {
  const code = /^npm (?:error|ERR!) code (\S+)/m.exec(error.stderr ?? "")?.[1] ?? (typeof error.code === "string" ? error.code : undefined)
  if (error.killed) return "npm did not finish within 15 minutes"
  if (["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH"].includes(code)) return `npm could not reach its registry (${code})`
  if (code === "E404") return `npm's registry has no runtime ${RUNTIME.version} (E404)`
  if (["EACCES", "EPERM"].includes(code)) return `npm was not allowed to write the files (${code})`
  if (code === "ENOSPC") return "the disk is full (ENOSPC)"
  if (code === "ENOENT" && !error.stderr) return "npm could not be started (ENOENT)"
  return code ? `npm stopped with ${code}` : `npm exited ${error.code ?? error.signal}`
}

// Removes the installs a swap retired once no process runs from the runtime folder; true when
// some stay for a process still running.
async function removeRetired(folder) {
  const parent = path.dirname(folder)
  const retired = (await readdir(parent)).filter((name) => name.startsWith(`${path.basename(folder)}.retired-`))
  if (!retired.length) return false
  if (await runtimeInUse(folder)) return true
  await Promise.all(retired.map((name) => rm(path.join(parent, name), { recursive: true, force: true })))
  return false
}

// Whether a process runs from the runtime folder (or a folder retired from it): a session's command
// line names the private runtime's path, whichever install it started from, as its binary or as the
// script a runtime's Node.js wrapper runs (-ww: never cut to a terminal's width). True when ps
// cannot tell.
async function runtimeInUse(folder) {
  const parent = path.dirname(folder)
  const retired = await readdir(parent).then((names) => names.filter((name) => name.startsWith(`${path.basename(folder)}.retired-`)).map((name) => path.join(parent, name)), () => undefined)
  if (!retired) return true
  const roots = await Promise.all([folder, ...retired].map((file) => runtimeRoots(file)))
  if (roots.some((root) => root === undefined)) return true
  return promisify(execFile)("ps", ["-A", "-ww", "-o", "pid=,args="], { maxBuffer: 64 * 1024 * 1024 })
    .then((result) => {
      // Direct CLI/setup callers may name this runtime in their own argv without running it yet.
      // Keep unparsed rows conservative; only this known invoking PID is excluded.
      const others = result.stdout.split("\n").filter((line) => Number(/^\s*(\d+)\s/.exec(line)?.[1]) !== process.pid).join("\n")
      return roots.flat().some((root) => others.includes(root))
    }, () => true)
}

// A session can name any written target in a chain, including links in the folder's parents.
// realpath alone skips those spellings (for example macOS's /var versus /private/var).
async function runtimeRoots(file) {
  const roots = new Set([path.resolve(file)])
  for (const root of roots) {
    if (roots.size > 64) return undefined
    const physical = await runtimePath(root)
    if (!physical) return undefined
    roots.add(physical)
    const parts = root.slice(path.parse(root).root.length).split(path.sep).filter(Boolean)
    const written = await Promise.all(parts.map(async (_, index) => {
      const prefix = path.join(path.parse(root).root, ...parts.slice(0, index + 1))
      const target = await readlink(prefix).catch((error) => ["EINVAL", "ENOENT", "ENOTDIR"].includes(error.code) ? undefined : null)
      if (target === null) return null
      return target ? path.resolve(path.dirname(prefix), target, ...parts.slice(index + 1)) : undefined
    }))
    if (written.includes(null)) return undefined
    written.filter(Boolean).forEach((alias) => roots.add(alias))
  }
  return [...roots]
}

async function ownsRuntime(executable, folder) {
  if (inside(executable, folder)) return true
  const [root, file] = await Promise.all([runtimePath(folder), runtimePath(await locate(executable) ?? executable)])
  return Boolean(root && file && (inside(file, root) || inside(file, path.resolve(folder))))
}

// Like realpath, retaining a missing tail: the two rename steps of a swap must not make a
// private executable alias look external for an instant. Parent-directory links count too.
async function runtimePath(file, seen = new Set()) {
  const absolute = path.resolve(file)
  if (seen.has(absolute) || seen.size >= 64) return undefined
  seen.add(absolute)
  const real = await realpath(absolute).catch(() => undefined)
  if (real) return real
  const target = await readlink(absolute).catch(() => undefined)
  if (target) return runtimePath(path.resolve(path.dirname(absolute), target), seen)
  if (path.dirname(absolute) === absolute) return absolute
  const parent = await runtimePath(path.dirname(absolute), seen)
  return parent && path.join(parent, path.basename(absolute))
}

function inside(executable, folder) {
  return path.resolve(executable).startsWith(`${folder}${path.sep}`)
}

export async function runtimeWarning(executable, cacheFile) {
  return runtimeNotice(await runtimeVersion(executable, cacheFile), executable)
}

// The version `executable` prints. It rejects saying why in NurelCode's words, without the path (a
// caller names the runtime as the user knows it); the cause keeps what the runtime said.
export async function readRuntimeVersion(executable) {
  const { stdout } = await promisify(execFile)(executable, cli.version(), { env: privateEnvironment(), timeout: 15000 }).catch((error) => {
    throw new Error(error.killed ? "it did not answer within 15 s" : typeof error.code === "string" ? `it could not start (${error.code})` : `it exited ${error.code ?? error.signal}`, { cause: error })
  })
  const version = stdout.match(/\d+\.\d+\.\d+[^\s]*/)?.[0]
  if (!version) throw new Error("it printed no version")
  return version
}

// The executable `command` names: a path as it is, else the first on `searched` (a PATH).
export async function locate(command, searched = process.env.PATH) {
  for (const filename of command.includes(path.sep) ? [path.resolve(command)] : (searched ?? "").split(path.delimiter).map((directory) => path.join(directory, command))) {
    if (await access(filename, constants.X_OK).then(() => true, () => false) && (await stat(filename)).isFile()) return filename
  }
}

// `opencode --version` takes about a second, so reuse the result per executable build.
async function cachedVersion(executable, cacheFile) {
  const filename = await realpath(await locate(executable) ?? executable)
  const info = await stat(filename)
  // An atomic upgrade can preserve size and package timestamps while replacing the file.
  const key = `${filename}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
  const cached = await readFile(cacheFile, "utf8").then(JSON.parse).catch(() => undefined)
  if (cached?.key === key && typeof cached.version === "string") return cached.version
  const version = await readRuntimeVersion(filename)
  await writeFile(cacheFile, `${JSON.stringify({ key, version })}\n`, { mode: 0o600 }).catch(() => {})
  return version
}
