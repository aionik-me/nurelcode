import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, readdir, rename, stat, statfs, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { RUNTIME_STORAGE, compactStore, runtimeDatabase, runtimeEnv, servedDatabase, serverAuthorization, storedPages, storedTree } from "./engine/index.js"
import { privateEnvironment } from "./privacy.js"
import { guardDatabase, readRuntimeVersion, runtimeExecutable, withDatabaseLock } from "./runtime.js"
import { openedBy } from "./processes.js"
import { removeSidecars, sidecarSizes, sidecarWorkspace, sweepSidecars } from "./session-sidecars.js"
import { ENDED } from "./task-states.js"

// nurelcode sessions: what NurelCode's sessions take on this machine (sizes), and deleting those
// nothing needs any more (prune). The runtime keeps every session of every project in one SQLite file
// (runtimeDatabase), and never deletes one by itself; NurelCode keeps a few files per session beside it
// in each project's .nurel folder (src/session-sidecars.js). A prune deletes through the runtime's own
// session deletion, which takes a session's child sessions, messages, parts and event history with it,
// then removes the sessions' sidecar files and compacts the database to give the space back.

const DAY = 24 * 3600000
// The task states that end a task (src/team-store.js).
// --dead: what nothing can open or use any more, and the selection of a first cleanup.
const DEAD = ["gone", "temp", "team"]
const REASONS = { gone: "project folder gone", temp: "temporary folder", team: "ended team task", older: "not updated lately", named: "named" }
// How long the runtime may take to open a large database and answer, and to delete one session.
const READY_MS = 120000
const DELETE_MS = 300000
// Room kept free beyond the compacted copy's own size.
const SPARE_BYTES = 256 * 1048576
const ACTIONS = {
  sizes: { top: { type: "string" } },
  prune: { dead: { type: "boolean" }, gone: { type: "boolean" }, temp: { type: "boolean" }, team: { type: "boolean" }, "older-than": { type: "string" },
    session: { type: "string", multiple: true }, apply: { type: "boolean" } },
  compact: {},
  log: { limit: { type: "string" } },
}
// Beside the session database: what each launch's tidying and each prune deleted (one JSON line each,
// the newest LOG_KEPT kept), and whether the one-time notice of the automatic tidying was given.
const DELETIONS_LOG = "session-deletions.jsonl"
const TIDY_NOTICE = "session-tidy-notice.json"
const LOG_KEPT = 500

/** nurelcode sessions sizes|prune|compact|log with their own options, for the home `env` names. */
// `temporary`: the folders --temp takes, by default this system's temporary folders (temporaryRoots).
export async function sessionsCommand(args, { env = process.env, executable, temporary, write = (text) => process.stdout.write(text) } = {}) {
  const { commandHelp } = await import("./help.js")
  if (!args.length || ["-h", "--help", "help"].some((flag) => args.includes(flag))) return void write(commandHelp(["sessions"]))
  if (!Object.hasOwn(ACTIONS, args[0])) throw new Error("Use nurelcode sessions sizes, sessions prune, sessions compact or sessions log; see nurelcode sessions -h")
  const values = parseArgs({ args: args.slice(1), options: ACTIONS[args[0]] }).values
  const log = (line) => write(`${line}\n`)
  if (args[0] === "log") return void write(await deletionsText(runtimeDatabase(env)?.active, count(values.limit ?? "20", "--limit")))
  // Sizes and a prune's plan read every row: on a database of gigabytes the wait is said first, and
  // how far along it is every few seconds.
  const size = (await stat(runtimeDatabase(env)?.active ?? "").catch(() => undefined))?.size ?? 0
  if (size > 1e9 && args[0] !== "compact") process.stderr.write(`Reading every session in ${shown(runtimeDatabase(env).active)} (${bytes(size)}), read only: a few minutes…\n`)
  const said = { at: Date.now() }
  const progress = (done, total) => {
    if (Date.now() - said.at < 5000) return
    said.at = Date.now()
    process.stderr.write(`  measured ${done.toLocaleString("en-US")} of ${plural(total, "session")}…\n`)
  }
  if (args[0] === "sizes") return void write(sizesText(await sessionSizes(env, { top: count(values.top ?? "10", "--top"), temporary, progress })))
  if (args[0] === "compact") return void log(compactedLine(await compactSessions(env, { log })))
  const plan = await planPrune(env, { ...pruneRules(values), temporary, progress })
  write(planText(plan, values.apply))
  if (!values.apply || !plan.units.length) return
  log(appliedLine(await applyPrune(env, plan, { executable: executable ?? runtimeExecutable(undefined, env), log })))
}

// The rules a prune's options name; at least one, so a prune never deletes what the user did not ask for.
function pruneRules(values) {
  const named = values.session ?? []
  const rules = { ...Object.fromEntries(DEAD.map((rule) => [rule, Boolean(values.dead || values[rule])])),
    olderThan: values["older-than"] === undefined ? undefined : count(values["older-than"], "--older-than"), named }
  if (!DEAD.some((rule) => rules[rule]) && rules.olderThan === undefined && !named.length)
    throw new Error("Name what to prune: --dead (sessions whose project folder is gone, those in temporary folders and ended team tasks' agents), or --gone, --temp, --team, --older-than DAYS, --session ID; see nurelcode sessions -h")
  return rules
}

const count = (text, option) => {
  if (!/^\d+$/.test(text) || Number(text) < 1) throw new Error(`${option} takes a whole number from 1`)
  return Number(text)
}

/**
 * What a prune would delete from the session database of the home `env` names (runtimeDatabase's active
 * one), by its rules: gone, sessions whose project folder no longer exists; temp, those working in a
 * temporary folder; team, the coders' and reviewers' sessions of a project's ended tasks (merged,
 * cancelled, failed…); olderThan, those whose session and child sessions were all last updated more
 * than that many days ago; named, the session ids given. A session goes with its child sessions (the
 * runtime deletes them with it). Never deleted: a session any of whose child sessions works in the
 * project of a running host, or was updated in the last day unless named, or, unless named, works in a
 * folder that may only be out of reach, on a volume that is not mounted (folderReach, under `mounts`,
 * by default MOUNTS). Resolves { database, files,
 * total, units: [{ id, title, directory, updated, reasons, sessions, bytes }], kept: [{ ..., hold }],
 * unknown: [ids named that are not there] }; each unit is one deletion, `sessions` and `bytes` its
 * whole tree's.
 */
export async function planPrune(env, { gone = false, temp = false, team = false, olderThan, named = [], now = Date.now(), temporary, mounts = MOUNTS, progress } = {}) {
  const database = runtimeDatabase(env)?.active
  const sessions = database && existsSync(database) ? await storedTree(database, { sizes: true, progress }) : []
  const ids = new Set(sessions.map((session) => session.id))
  const children = Map.groupBy(sessions.filter((session) => ids.has(session.parentID)), (session) => session.parentID)
  const tree = (session) => [session, ...(children.get(session.id) ?? []).flatMap(tree)]
  const hosts = (await import("./host.js").then((module) => module.runningHosts(env))).map((record) => record.workspace)
  const roots = temporary ?? await temporaryRoots()
  const reach = await reachOf(sessions.map((session) => sidecarWorkspace(session.directory)), mounts)
  const ended = team ? await endedTaskSessions([...reach].filter(([, state]) => state.here).map(([folder]) => folder)) : new Set()
  const reasons = (session) => [
    gone && !reach.get(sidecarWorkspace(session.directory)).here && REASONS.gone,
    temp && roots.some((root) => inside(session.directory, root)) && REASONS.temp,
    team && session.parentID && ended.has(session.id) && REASONS.team,
    olderThan !== undefined && Math.max(...tree(session).map((node) => node.updated)) < now - olderThan * DAY && REASONS.older,
    named.includes(session.id) && REASONS.named,
  ].filter(Boolean)
  const hold = (session) => tree(session).map((node) => hosts.some((workspace) => inside(node.directory, workspace)) ? `a running host serves ${shown(hosts.find((workspace) => inside(node.directory, workspace)))}`
    : named.includes(session.id) ? undefined
    : node.updated > now - DAY ? "updated in the last day"
    : reach.get(sidecarWorkspace(node.directory)).unmounted ? `volume not mounted: ${shown(reach.get(sidecarWorkspace(node.directory)).unmounted)}` : undefined).find(Boolean)
  const measured = (session) => ({ id: session.id, title: session.title, directory: session.directory, updated: session.updated, parentID: session.parentID,
    sessions: tree(session).length, bytes: tree(session).reduce((total, node) => total + node.bytes, 0), tree: tree(session).map((node) => ({ id: node.id, directory: node.directory })) })
  // A session that goes takes its child sessions; one kept is looked into, as a child may go alone.
  const visit = (session) => {
    const why = reasons(session)
    const held = why.length ? hold(session) : undefined
    if (why.length && !held) return [{ unit: { ...measured(session), reasons: why } }]
    return [...why.length ? [{ kept: { ...measured(session), reasons: why, hold: held } }] : [], ...(children.get(session.id) ?? []).flatMap(visit)]
  }
  const visited = sessions.filter((session) => !ids.has(session.parentID)).flatMap(visit)
  return { database, files: database ? await databaseFiles(database) : [], total: sessions.length,
    units: visited.flatMap((item) => item.unit ? [item.unit] : []), kept: visited.flatMap((item) => item.kept ? [item.kept] : []), unknown: named.filter((id) => !ids.has(id)) }
}

/**
 * Deletes a plan's sessions (planPrune) through the runtime's own deletion, then their sidecar files,
 * then compacts the database. Only while no process has the database open, which it checks first and
 * refuses with who has; it holds the home's database lock (withDatabaseLock) meanwhile, so no launch
 * from any checkout starts a runtime on it. The runtime `executable` serves the database on loopback alone, without plugins, for the
 * deletions, and ends before the compaction. Resolves { deleted, failed: [{ id, why }], freed (sidecar
 * bytes), compacted: { before, after } | { skipped } }.
 */
export async function applyPrune(env, plan, { executable = runtimeExecutable(undefined, env), log = () => {} } = {}) {
  return withDatabaseLock(env, async () => {
    await requireClosed(env, plan.database)
    // The runtime that deletes opens the database as a launch's does: one of another version snapshots it first.
    await guardDatabase(env, { version: await readRuntimeVersion(executable), executable }, log)
    log(`Deleting ${plan.units.length} session${plan.units.length === 1 ? "" : "s"} through the runtime…`)
    const outcomes = await deleteThroughRuntime(env, executable, plan.units, log)
    const deleted = plan.units.filter((unit, index) => outcomes[index] === true)
    const failed = plan.units.flatMap((unit, index) => outcomes[index] === true ? [] : [{ id: unit.id, why: outcomes[index] }])
    // Each deleted session's own sidecars, and its child sessions', which live in their project's .nurel.
    const trees = deleted.flatMap((unit) => unit.tree)
    const byProject = Map.groupBy(trees, (session) => sidecarWorkspace(session.directory))
    const freed = (await Promise.all([...byProject].map(([project, items]) => removeSidecars(project, items.map((item) => item.id)).catch(() => 0)))).reduce((total, bytes) => total + bytes, 0)
    if (deleted.length) await recordDeletions(plan.database, { by: "prune", deleted: deleted.map((unit) => ({ id: unit.id, title: unit.title, directory: unit.directory, sessions: unit.sessions, why: unit.reasons.join(", ") })) }).catch(() => {})
    // What was deleted is said whatever the compaction does.
    const compacted = deleted.length ? await compactLocked(env, plan.database, log).catch((error) => ({ skipped: `compacting it failed (${error.message})` })) : { skipped: "nothing was deleted" }
    return { deleted: deleted.reduce((total, unit) => total + unit.sessions, 0), units: deleted, failed, freed, compacted }
  }, { timeoutMs: 60000, operation: "session prune", log })
}

/** Compacts the session database alone (nurelcode sessions compact): as a prune does after its deletions. */
export async function compactSessions(env, { log = () => {} } = {}) {
  const database = runtimeDatabase(env)?.active
  if (!database || !existsSync(database)) return { skipped: "there is no session database yet" }
  return withDatabaseLock(env, async () => {
    await requireClosed(env, database)
    return compactLocked(env, database, log)
  }, { timeoutMs: 60000, operation: "session compaction", log })
}

/**
 * What NurelCode's sessions take on this machine (nurelcode sessions sizes): the database's files and
 * how much of it is in use, its sessions by kind and the `top` largest (with their child sessions), the
 * sidecar folders of each project that has sessions, and the host records.
 */
export async function sessionSizes(env, { top = 10, temporary, mounts = MOUNTS, progress } = {}) {
  const database = runtimeDatabase(env)?.active
  const sessions = database && existsSync(database) ? await storedTree(database, { sizes: true, progress }) : []
  const ids = new Set(sessions.map((session) => session.id))
  const children = Map.groupBy(sessions.filter((session) => ids.has(session.parentID)), (session) => session.parentID)
  const tree = (session) => [session, ...(children.get(session.id) ?? []).flatMap(tree)]
  const reach = await reachOf(sessions.map((session) => sidecarWorkspace(session.directory)), mounts)
  const temporaryFolders = temporary ?? await temporaryRoots()
  const roots = sessions.filter((session) => !ids.has(session.parentID)).map((session) => ({ ...session, sessions: tree(session).length, bytes: tree(session).reduce((total, node) => total + node.bytes, 0) }))
  const projects = [...reach].filter(([, state]) => state.here).map(([folder]) => folder)
  const sidecars = (await Promise.all(projects.map(async (project) => ({ project, sizes: await sidecarSizes(project) }))))
    .map((item) => ({ ...item, bytes: Object.values(item.sizes).reduce((total, bytes) => total + bytes, 0) })).filter((item) => item.bytes > 0).sort((a, b) => b.bytes - a.bytes)
  const { rendezvousFolder } = await import("./folders.js")
  const hosts = path.join(rendezvousFolder(env), "hosts")
  const records = await Promise.all((await readdir(hosts).catch(() => [])).map((name) => stat(path.join(hosts, name)).then((info) => info.isFile() ? info.size : 0, () => 0)))
  return {
    database, files: database ? await databaseFiles(database) : [], pages: database && existsSync(database) ? await storedPages(database) : undefined,
    total: sessions.length, main: sessions.filter((session) => !session.parentID).length, archived: sessions.filter((session) => session.archived).length,
    gone: sessions.filter((session) => Object.keys(reach.get(sidecarWorkspace(session.directory))).length === 0).length,
    unmounted: sessions.filter((session) => reach.get(sidecarWorkspace(session.directory)).unmounted).length,
    temporary: sessions.filter((session) => temporaryFolders.some((root) => inside(session.directory, root))).length,
    largest: roots.sort((a, b) => b.bytes - a.bytes).slice(0, top), sidecars, hosts: { folder: hosts, files: records.length, bytes: records.reduce((total, bytes) => total + bytes, 0) },
  }
}

/**
 * A launch's tidying, in the background of the project `workspace`'s runtime (src/session-hygiene-plugin.js),
 * so what a prune takes does not pile up again: removes the sidecar files of sessions the database no
 * longer has (bounded, sweepSidecars), and deletes through that runtime (`remove(id)`, deleteSession: undefined once gone, else why not; its session
 * deletion) the project's ended tasks' agent sessions `days` after they were last updated, and sessions
 * that worked in a temporary folder that is gone, a day after; `days` false (team set --session-days
 * off) deletes none. At most `limit` deletions per launch: the next goes on. Never a session a running
 * host serves, nor one whose folder may be on a volume that is not mounted. The first time a home has
 * any due, none is deleted: `notice` says what would go and how to change it, and the next launch
 * (tidyNotice) says it again before the launch after deletes. Each tidy that deleted is recorded beside
 * the database (nurelcode sessions log). Resolves { deleted: [ids], swept: { files, bytes }, notice? }.
 */
export async function tidySessions({ workspace, remove, days, env = process.env, now = Date.now(), limit = 50, temporary, mounts = MOUNTS }) {
  // The database this runtime opened: a sweep against another would take live sessions' files for strays.
  const database = servedDatabase(env)
  if (!database || !existsSync(database)) return { deleted: [], swept: { files: 0, bytes: 0 } }
  const sessions = await storedTree(database)
  const swept = sessions.length ? await sweepSidecars(workspace, new Set(sessions.map((session) => session.id)), { now }) : { files: 0, bytes: 0 }
  if (days === false) return { deleted: [], swept }
  const ended = await endedTaskSessions([workspace])
  const roots = temporary ?? await temporaryRoots()
  const hosts = (await import("./host.js").then((module) => module.runningHosts(env))).map((record) => record.workspace)
  const reason = (session) => session.parentID && ended.has(session.id) && session.updated < now - days * DAY ? `ended team task, not updated for ${days} days`
    : !session.parentID && roots.some((root) => inside(session.directory, root)) && session.updated < now - DAY && !existsSync(session.directory) ? "temporary folder gone" : undefined
  const matching = sessions.filter((session) => !hosts.some((folder) => inside(session.directory, folder)) && reason(session))
  const reach = await reachOf(matching.map((session) => sidecarWorkspace(session.directory)), mounts)
  const due = matching.filter((session) => !reach.get(sidecarWorkspace(session.directory)).unmounted).slice(0, limit)
  const noticed = path.join(path.dirname(database), TIDY_NOTICE)
  const given = await readFile(noticed, "utf8").then(JSON.parse).catch(() => undefined)
  if (due.length && !given?.shown) {
    const notice = given?.notice ?? { at: now, sessions: due.length, days }
    if (!given) await writeFile(noticed, `${JSON.stringify({ notice })}\n`, { mode: 0o600 })
    return { deleted: [], swept, notice: noticeText(notice) }
  }
  const deleted = await due.reduce(async (done, session) => {
    const before = await done
    const removed = await Promise.resolve().then(() => remove(session.id)).then((why) => why === undefined, () => false)
    return removed ? [...before, session] : before
  }, Promise.resolve([]))
  await removeSidecars(workspace, deleted.map((session) => session.id)).catch(() => 0)
  if (deleted.length || due.length) await recordDeletions(database, { by: "tidy", workspace, deleted: deleted.map((session) => ({ id: session.id, title: session.title, directory: session.directory, why: reason(session) })),
    ...due.length > deleted.length ? { failed: due.length - deleted.length } : {} })
  return { deleted: deleted.map((session) => session.id), swept }
}

/**
 * The one-time notice of a launch's automatic tidying (tidySessions), for the launch after the one
 * that found sessions due on the home `env` names: [{ group, text, fix }] once, then [] for good. Its
 * tidying deletes from the launch after.
 */
export async function tidyNotice(env) {
  const database = runtimeDatabase(env)?.active
  const noticed = database && path.join(path.dirname(database), TIDY_NOTICE)
  const given = noticed && await readFile(noticed, "utf8").then(JSON.parse).catch(() => undefined)
  if (!given?.notice || given.shown) return []
  await writeFile(noticed, `${JSON.stringify({ ...given, shown: Date.now() })}\n`, { mode: 0o600 })
  return [{ group: "session", text: noticeText(given.notice), fix: "Change how long ended tasks' sessions stay with nurelcode team set --session-days N, or keep them all with --session-days off." }]
}

/** The tidying's health, for doctor: when it last deleted and how many, or that it failed and why; "" before it ever ran. */
export async function tidyHealth(env) {
  const database = runtimeDatabase(env)?.active
  const last = database && (await deletionEntries(database)).findLast((entry) => entry.by === "tidy")
  if (!last) return ""
  return last.error ? `Session tidying failed at its last launch (${new Date(last.at).toISOString().slice(0, 16).replace("T", " ")}): ${last.error}; nurelcode sessions log shows each tidy\n`
    : `Session tidying: last deleted ${plural(last.deleted.length, "session")} on ${day(last.at)}${last.failed ? `, ${last.failed} the runtime would not delete` : ""}; nurelcode sessions log lists them\n`
}

/** Records in the log beside the database `database` what a tidy or prune did: { by, deleted, ... }, or a tidy's { error }. */
export async function recordDeletions(database, entry) {
  const file = path.join(path.dirname(database), DELETIONS_LOG)
  const kept = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).slice(-(LOG_KEPT - 1))
  await writeFile(file, `${[...kept, JSON.stringify({ at: Date.now(), ...entry })].join("\n")}\n`, { mode: 0o600 })
}

// What a launch's tidying would delete, said once before it first does.
const noticeText = (notice) => `NurelCode tidies old sessions at each launch, from the next one on: ${plural(notice.sessions, "session")} would go now. It deletes ended team tasks' agent sessions ${notice.days} days after their last update, and sessions of temporary folders that are gone, never one on a volume that is not mounted; nurelcode sessions log lists what each tidy deleted.`

const deletionEntries = async (database) => (await readFile(path.join(path.dirname(database), DELETIONS_LOG), "utf8").catch(() => "")).split("\n").filter(Boolean)
  .flatMap((line) => [JSON.parse(line)])

// nurelcode sessions log: the newest `limit` tidies and prunes, each deletion they made.
async function deletionsText(database, limit) {
  const entries = database ? (await deletionEntries(database)).slice(-limit) : []
  if (!entries.length) return "Nothing has deleted a session here yet (a launch's tidying or nurelcode sessions prune --apply).\n"
  return `${entries.map((entry) => [`${new Date(entry.at).toISOString().slice(0, 16).replace("T", " ")} ${entry.by === "tidy" ? `launch tidy${entry.workspace ? ` in ${shown(entry.workspace)}` : ""}` : "sessions prune"}: ${entry.error ? `failed: ${entry.error}`
    : `deleted ${plural(entry.deleted.length, entry.by === "tidy" ? "session" : "deletion")}${entry.failed ? `, ${entry.failed} not` : ""}`}`,
  ...(entry.deleted ?? []).map((item) => `  ${item.id}  ${item.title || "(untitled)"} · ${shown(item.directory)} · ${item.why}`)].join("\n")).join("\n")}\n`
}

/**
 * The runtime sessions of the ended tasks of each project in `projects` (merged, cancelled, timed out,
 * rejected or failed), the coder's and its reviewers': a Set of ids. Nothing of the team needs them
 * once the task ended: cleanup reads the team's own records. A project without a team, or whose
 * records cannot be read, has none.
 */
export async function endedTaskSessions(projects) {
  const { existingStore } = await import("./live-config.js")
  const found = await Promise.all(projects.map(async (project) => {
    const store = await existingStore(project).catch(() => null)
    if (!store) return []
    const tasks = (await store.tasks({ readable: true }).catch(() => [])).filter((task) => ENDED.has(task.state))
    const ended = new Set(tasks.map((task) => task.id))
    // Archived tasks' reviews are in ended/ (src/team-record-archive.js).
    const reviews = (await Promise.all(["reviews", "ended/reviews"].map((folder) => store.records(folder).list({ namesOnly: true })
      .then((names) => Promise.all(names.map((name) => store.records(folder).read(name).catch(() => undefined))), () => [])))).flat()
    return [...tasks.map((task) => task.sessionID), ...reviews.filter((review) => ended.has(review?.taskID)).map((review) => review.sessionID)]
  }))
  return new Set(found.flat().filter((id) => typeof id === "string"))
}

// Refuses while any process has the database open (a host, a terminal UI, a scripted run, a stock
// runtime), or a host's launch runs, or NurelCode cannot tell.
async function requireClosed(env, database) {
  const hosts = await import("./host.js").then((module) => module.runningHosts(env))
  if (hosts.length) throw new Error(`NurelCode's host runs for ${hosts.map((record) => shown(record.workspace)).join(", ")}: end ${hosts.length === 1 ? "it" : "them"} first (nurelcode host stop DIR), then run this again. Nothing was deleted.`)
  const holders = await Promise.all(RUNTIME_STORAGE.busyDatabaseFiles.map((suffix) => `${database}${suffix}`).filter((file) => existsSync(file)).map((file) => openedBy(file).catch(() => undefined)))
  if (holders.some((pids) => pids === undefined)) throw new Error(`NurelCode cannot tell whether a runtime has ${shown(database)} open (lsof is missing or failed), so it changed nothing.`)
  const pids = [...new Set(holders.flat())]
  if (pids.length) throw new Error(`${shown(database)} is open in process ${pids.join(", ")}: quit every NurelCode session (and any other runtime using it), then run this again. Nothing was deleted.`)
}

// Deletes each unit through a runtime serving the database alone: true for each deleted (or already
// gone), else why not.
async function deleteThroughRuntime(env, executable, units, log) {
  const { hostServer } = await import("./host.js")
  const served = await hostServer()
  const cwd = path.dirname(runtimeDatabase(env).active)
  // --pure: none of the user's or NurelCode's plugins, which would start agents, watchers and requests.
  const child = spawn(executable, [...served.argv, "--pure"], { cwd, stdio: ["ignore", "ignore", "pipe"],
    env: runtimeEnv({ ...privateEnvironment(env), ...served.env }, { cwd, ownFolders: true }) })
  const output = []
  child.stderr.on("data", (chunk) => output.push(chunk))
  const exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve) })
  const authorization = serverAuthorization(served.password)
  const ask = (method, route, timeout) => fetch(`${served.url}${route}`, { method, headers: { authorization }, signal: AbortSignal.timeout(timeout) })
  const stop = async () => {
    child.kill("SIGTERM")
    const killed = setTimeout(() => child.kill("SIGKILL"), 10000)
    await exited
    clearTimeout(killed)
  }
  const ready = await Promise.race([exited.then(() => false), (async () => {
    const until = Date.now() + READY_MS
    while (Date.now() < until) {
      if (await ask("GET", "/session/status", 5000).then((response) => response.ok, () => false)) return true
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return false
  })()])
  if (!ready) {
    await stop()
    throw new Error(`the runtime did not start to delete them: ${Buffer.concat(output).toString().trim().split("\n").at(-1) || "it did not answer"}. Nothing was deleted.`)
  }
  const outcomes = await units.reduce(async (done, unit, index) => {
    const before = await done
    const outcome = await ask("DELETE", `/session/${encodeURIComponent(unit.id)}`, DELETE_MS)
      .then(async (response) => response.ok || response.status === 404 ? true : `the runtime answered ${response.status}: ${(await response.text()).slice(0, 200)}`, (error) => error.message)
    if ((index + 1) % 50 === 0) log(`  ${index + 1} of ${units.length}…`)
    return [...before, outcome]
  }, Promise.resolve([]))
  await stop()
  return outcomes
}

// Compacts the closed database once its disk has room for the compacted copy: { before, after } in
// bytes, or { skipped: why }.
async function compactLocked(env, database, log) {
  const pages = await storedPages(database)
  const needed = (pages.pages - pages.free) * pages.pageSize + SPARE_BYTES
  const free = await statfs(path.dirname(database)).then((info) => info.bavail * info.bsize)
  const before = (await databaseFiles(database)).reduce((total, file) => total + file.bytes, 0)
  if (free < needed) return { skipped: `compacting needs about ${bytes(needed)} free on its disk and ${bytes(free)} is; free some and run nurelcode sessions compact`, before }
  log(`Compacting the session database (${bytes(before)}; a few minutes for many gigabytes)…`)
  const result = await compactStore(database, { openedBy })
  return result.kept ? { skipped: `${result.kept}, so it was left as it was`, before } : { before, after: result.after }
}

// The database's files, by name and size: the file itself, its write-ahead log and the log's index.
async function databaseFiles(database) {
  const files = await Promise.all(RUNTIME_STORAGE.databaseFiles.map(async (suffix) => ({ file: `${database}${suffix}`, bytes: (await stat(`${database}${suffix}`).catch(() => undefined))?.size })))
  return files.filter((item) => item.bytes !== undefined)
}

// The folders other volumes and network shares are mounted in, by system: a project under one that is not
// there may be on a volume that is not mounted (a disk unplugged, a share disconnected), not gone.
const MOUNTS = ["/Volumes", "/Network", "/media", "/mnt", "/run/media", "/net", "/automount", "/private/var/automount", "/misc"]

/**
 * Where each project folder of `folders` is: a Map from folder to { here: true } when it is there,
 * { unmounted: volume } when it may only be out of reach (it lies under one of `mounts` and its volume
 * there is not a mounted file system of its own, or what holds it cannot be looked at), else {} (gone).
 */
async function reachOf(folders, mounts = MOUNTS) {
  const unique = [...new Set(folders)]
  // undefined: nothing there; null: it cannot be looked at (a share that does not answer, no permission).
  const look = (folder) => stat(folder).catch((error) => error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : null)
  const states = await Promise.all(unique.map(async (folder) => {
    const info = await look(folder)
    if (info) return { here: true }
    const container = mounts.find((root) => folder.startsWith(`${root}/`))
    if (info === null) return { unmounted: container ?? folder }
    if (!container) return {}
    // /run/media/USER/VOLUME; elsewhere the volume is the container's next folder.
    const volume = path.join(container, ...folder.slice(container.length + 1).split("/").slice(0, container === "/run/media" ? 2 : 1))
    const [outer, inner] = await Promise.all([look(container), look(volume)])
    return outer && inner && inner.dev !== outer.dev ? {} : { unmounted: volume }
  }))
  return new Map(unique.map((folder, index) => [folder, states[index]]))
}

// The temporary folders sessions may have worked in: this system's, by every name it goes by.
async function temporaryRoots() {
  const { realpath } = await import("node:fs/promises")
  const named = [tmpdir(), "/tmp", "/var/tmp", ...process.platform === "darwin" ? ["/private/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"] : []]
  return [...new Set([...named, ...await Promise.all(named.map((folder) => realpath(folder).catch(() => folder)))])].filter((folder) => folder !== "/" && folder !== homedir())
}

const inside = (directory, folder) => directory === folder || directory.startsWith(`${folder.replace(/\/+$/, "")}${path.sep}`)

const shown = (folder) => folder.startsWith(`${homedir()}/`) ? `~${folder.slice(homedir().length)}` : folder
const bytes = (value) => value >= 1e9 ? `${(value / 1e9).toFixed(2)} GB` : value >= 1e6 ? `${(value / 1e6).toFixed(1)} MB` : value >= 1e3 ? `${Math.round(value / 1e3)} kB` : `${value} B`
const day = (ms) => new Date(ms).toISOString().slice(0, 10)
const plural = (count, word) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`

// What a prune's dry run (or its apply, before it starts) says: what goes, by rule and project, and what
// stays though it matches.
function planText(plan, applying) {
  if (!plan.database || !plan.files.length) return "There is no session database here yet: nothing to prune.\n"
  const size = plan.files.reduce((total, file) => total + file.bytes, 0)
  const sessions = plan.units.reduce((total, unit) => total + unit.sessions, 0)
  const freed = plan.units.reduce((total, unit) => total + unit.bytes, 0)
  const byReason = Object.values(REASONS).map((reason) => [reason, plan.units.filter((unit) => unit.reasons.includes(reason))]).filter(([, units]) => units.length)
  const byProject = [...Map.groupBy(plan.units, (unit) => sidecarWorkspace(unit.directory))].map(([project, units]) => ({ project, units,
    sessions: units.reduce((total, unit) => total + unit.sessions, 0), bytes: units.reduce((total, unit) => total + unit.bytes, 0) })).sort((a, b) => b.bytes - a.bytes)
  const holds = [...Map.groupBy(plan.kept, (item) => item.hold)].map(([hold, items]) => `${plural(items.reduce((total, item) => total + item.sessions, 0), "session")} (${hold})`)
  return [
    `Session database: ${shown(plan.database)}, ${bytes(size)}, ${plural(plan.total, "session")}`,
    ...plan.unknown.length ? [`Not in it: ${plan.unknown.join(", ")}`] : [],
    plan.units.length ? `${applying ? "Deleting" : "Would delete"} ${plural(sessions, "session")} (${plural(plan.units.length, "deletion")}, child sessions going with theirs), about ${bytes(freed)} of session data:` : "Nothing matches: no session would be deleted.",
    ...byReason.map(([reason, units]) => `  ${String(units.reduce((total, unit) => total + unit.sessions, 0).toLocaleString("en-US")).padStart(7)}  ${reason} (${bytes(units.reduce((total, unit) => total + unit.bytes, 0))})`),
    ...byProject.length ? ["By project folder:", ...byProject.slice(0, 25).map((item) => `  ${bytes(item.bytes).padStart(9)}  ${plural(item.sessions, "session").padEnd(14)} ${shown(item.project)}${existsSync(item.project) ? "" : " (gone)"}`),
      ...byProject.length > 25 ? [`  … and ${plural(byProject.length - 25, "more folder")}, ${bytes(byProject.slice(25).reduce((total, item) => total + item.bytes, 0))}`] : []] : [],
    ...plan.units.length ? ["Largest:", ...plan.units.toSorted((a, b) => b.bytes - a.bytes).slice(0, 10).map((unit) => `  ${bytes(unit.bytes).padStart(9)}  ${unit.id}  ${unit.title || "(untitled)"} · ${day(unit.updated)} · ${unit.reasons.join(", ")}`)] : [],
    ...holds.length ? [`Kept though they match: ${holds.join("; ")}. Name one with --session ID to delete it anyway (never one a running host serves).`] : [],
    ...plan.units.length ? [`Their files in each project's .nurel folder go with them, then the database is compacted to give the space back.`,
      ...applying ? [] : [`Nothing was deleted. Run the same command with --apply to delete them, once no NurelCode session runs.`]] : [],
  ].join("\n") + "\n"
}

// What an apply did, exactly: each deletion made (the first ones, by id), each not made and why, and the compaction.
function appliedLine(result) {
  const compacted = result.compacted.skipped ? `The database was not compacted: ${result.compacted.skipped}.` : `The database went from ${bytes(result.compacted.before)} to ${bytes(result.compacted.after)}.`
  return [`Deleted ${plural(result.deleted, "session")}${result.units.length ? ` (${plural(result.units.length, "deletion")}, child sessions with theirs)` : ""}${result.freed ? ` and ${bytes(result.freed)} of their files` : ""}${result.units.length ? ":" : "."}`,
    ...result.units.slice(0, 25).map((unit) => `  ${unit.id}  ${unit.title || "(untitled)"} · ${shown(unit.directory)}${unit.sessions > 1 ? ` · ${unit.sessions - 1} child` : ""}`),
    ...result.units.length > 25 ? [`  … and ${plural(result.units.length - 25, "more deletion")}`] : [],
    ...result.failed.map((item) => `Not deleted: ${item.id}: ${item.why}`), compacted].join("\n")
}

function compactedLine(result) {
  return result.skipped ? `Not compacted: ${result.skipped}.` : `Compacted the session database from ${bytes(result.before)} to ${bytes(result.after)}.`
}

function sizesText(report) {
  if (!report.files.length) return "There is no session database here yet.\n"
  const size = report.files.reduce((total, file) => total + file.bytes, 0)
  const used = report.pages ? (report.pages.pages - report.pages.free) * report.pages.pageSize : size
  return [
    `Session database: ${shown(report.database)}`,
    `  ${report.files.map((file) => `${path.basename(file.file)} ${bytes(file.bytes)}`).join(", ")}; ${bytes(used)} in use${report.pages?.free ? `, ${bytes(report.pages.free * report.pages.pageSize)} empty (nurelcode sessions compact gives it back)` : ""}`,
    `  ${plural(report.total, "session")}: ${report.main.toLocaleString("en-US")} main, ${(report.total - report.main).toLocaleString("en-US")} agents' (child sessions), ${report.archived.toLocaleString("en-US")} archived`,
    `  ${plural(report.gone, "session")} whose project folder is gone, ${report.temporary.toLocaleString("en-US")} in temporary folders${report.unmounted ? `, ${report.unmounted.toLocaleString("en-US")} on volumes not mounted now (never pruned as gone)` : ""}`,
    ...report.largest.length ? ["Largest sessions (with their child sessions):", ...report.largest.map((item) => `  ${bytes(item.bytes).padStart(9)}  ${item.id}  ${item.title || "(untitled)"} · ${shown(item.directory)} · ${day(item.updated)}${item.sessions > 1 ? ` · ${item.sessions - 1} child` : ""}`)] : [],
    ...report.sidecars.length ? ["Files beside them in each project's .nurel folder:", ...report.sidecars.slice(0, 15).map((item) => `  ${bytes(item.bytes).padStart(9)}  ${shown(item.project)}: ${Object.entries(item.sizes).sort((a, b) => b[1] - a[1]).map(([folder, value]) => `${folder} ${bytes(value)}`).join(", ")}`),
      ...report.sidecars.length > 15 ? [`  … and ${plural(report.sidecars.length - 15, "more project")}`] : []] : [],
    `Host records: ${plural(report.hosts.files, "file")}, ${bytes(report.hosts.bytes)} in ${shown(report.hosts.folder)}`,
    "nurelcode sessions prune --dead shows what nothing needs any more, without deleting anything.",
  ].join("\n") + "\n"
}

// Only the project itself and the runtime's managed child directories belong
// here. In particular, never cascade a deletion into an independent checkout.
export async function projectSessions(workspace, env, { clear, executable = runtimeExecutable(undefined, env) } = {}) {
  const database = runtimeDatabase(env)
  const file = database?.own
  const read = async () => {
    if (runtimeDatabase(env)?.active !== file)
      throw new Error("This account still uses a shared session database. Migrate to the private runtime before clearing a project.")
    const sessions = file && existsSync(file) ? await storedTree(file) : []
    const own = sessions.filter((item) => sidecarWorkspace(path.resolve(item.directory)) === workspace)
    const ids = new Set(own.map((item) => item.id))
    if (sessions.some((item) => ids.has(item.parentID) && !ids.has(item.id)))
      throw new Error("A session has a child outside this project. Resolve the mixed session tree before clearing.")
    return own
  }
  if (!clear) return read()
  if (!file) throw new Error("Cannot identify the private session database.")
  return withDatabaseLock(env, async () => {
    await requireClosed(env, file)
    const rows = await read()
    const history = path.join(path.dirname(file), DELETIONS_LOG)
    // Read strictly here. A transient read error must not erase another project's log.
    const entries = await readFile(history, "utf8").then((text) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line))).catch((error) => {
      if (error.code !== "ENOENT") throw error
      return []
    })
    const kept = entries.flatMap((entry) => {
      const deleted = entry.deleted?.filter((item) => !item.directory || sidecarWorkspace(item.directory) !== workspace)
      if (entry.workspace === workspace) return deleted?.length ? [{ at: entry.at, by: entry.by, deleted }] : []
      return deleted?.length === entry.deleted?.length ? [entry] : deleted.length ? [{ ...entry, deleted }] : []
    })
    if (rows.length) await guardDatabase(env, { version: await readRuntimeVersion(executable), executable }, () => {})
    await clear.before(rows)
    if (rows.length) {
      const results = await deleteThroughRuntime(env, executable, rows, () => {})
      if (results.some((result) => result !== true) || (await read()).length) throw new Error("Some sessions remain. Project files were kept.")
      await compactLocked(env, file, () => {})
    }
    if (kept.length !== entries.length || kept.some((entry, index) => entry !== entries[index])) {
      const temporary = history + "." + randomUUID()
      await writeFile(temporary, kept.map((entry) => JSON.stringify(entry) + "\n").join(""), { mode: 0o600, flag: "wx" })
      await rename(temporary, history)
    }
    await clear.after()
  }, { timeoutMs: 60000, operation: "clear project" })
}
