import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { cli, relocateSession, runtimeDatabase, sessionInfo, storedSession, storedSessions } from "./engine/index.js"
import { withTimeout } from "./timeout-signal.js"

// Move provenance keeps its old paths intentionally; ordinary team records name only the current folder.
export async function projectMove(store) {
  return validMove(store.workspace, await store.records("project-moves").read("current.json"))
}

export async function requireSessionHere(store, sessionID, directory, { client, session, signal, taskID, reviewID, reviewer } = {}) {
  const move = await projectMove(store)
  if (!move || !sessionID) return
  const recovery = reviewID ? `Request a fresh review of the same candidate with workflow_task_review task_id: "${taskID}"${reviewer ? ` reviewer: "${reviewer}"` : ""}.`
    : taskID ? `Cancel task ${taskID} with workflow_task_cancel, then use workflow_task_start continue_from: "${taskID}" to carry its saved branch and work into a fresh task.`
      : `Start a new main session in ${store.workspace} with nurelcode; earlier tasks continue with workflow_task_start continue_from: their task ID.`
  const observed = session ?? await withTimeout(3000, (signal) => sessionInfo(client, sessionID, { directory, signal }), signal).catch((error) => {
    throw Object.assign(new Error(`This project moved from ${move.from} to ${move.to}, and the runtime session's directory could not be verified (${error.message}). ${recovery}`), { code: "NUREL_SESSION_MOVED" })
  })
  if (typeof observed?.directory !== "string" || observed.directory !== move.from && !observed.directory.startsWith(`${move.from}${path.sep}`)) return
  throw Object.assign(new Error(`This project moved from ${move.from} to ${move.to}. Runtime session ${sessionID} still names ${observed?.directory ?? "an unknown folder"} and cannot be reopened at ${directory}. ${recovery}`), {
    code: "NUREL_SESSION_MOVED", sessionID, previousDirectory: observed?.directory, directory,
  })
}

// Recover the store and check the coordinator before the runtime can initialize
// a missing source folder. Session relocation itself waits for launch admission.
export async function prepareMovedLaunch(workspace, { sessionID, resume = false, env = process.env, forwarded = [] } = {}) {
  try { return await movedLaunch(workspace, { sessionID, resume, env, forwarded }) } catch (error) {
    if (error.code === "NUREL_SESSION_MOVED") throw error
    return { notes: [moveProblem(error)] }
  }
}

async function movedLaunch(workspace, { sessionID, resume, env, forwarded }) {
  // Most launches have not moved: read only these two small files, without importing/opening
  // the team store or taking any of its locks before the loading screen appears.
  const [manifest, recorded] = await Promise.all([readMoveFile(path.join(workspace, ".nurel/team/manifest.json")), readMoveFile(path.join(workspace, ".nurel/team/project-moves/current.json"))])
  if (!recorded && (!manifest || manifest.workspace === workspace)) return
  const { teamStore } = await import("./team-store.js")
  const store = await teamStore(workspace)
  const move = await projectMove(store)
  if (!move) return
  const named = cli.tuiSession(forwarded)
  const requested = sessionID ?? named.session
  const continuing = resume || named.resume
  const database = runtimeDatabase(env)?.active ?? ""
  const latest = continuing ? (await storedSessions(database, { limit: 1, directory: workspace })).sessions[0]
    ?? (await storedSessions(database, { limit: 1, directory: move.from })).sessions[0] : undefined
  const selected = requested ? await storedSession(database, requested) : latest
  if (selected && selected.directory === move.from && !selected.archived && !selected.parentID && await verifiedRename(store, move, selected.id))
    return { store, move, sessionID: selected.id, relocate: true }
  if ((requested || continuing) && selected) await requireSessionHere(store, selected.id, workspace, { session: selected })
  if (continuing && !selected) throw Object.assign(new Error(`This project moved from ${move.from} to ${move.to}. No current main session can be continued here; start a new main session with nurelcode. Earlier tasks continue with workflow_task_start continue_from: their task ID.`), { code: "NUREL_SESSION_MOVED" })
  return { store, move, sessionID: named.session === undefined && resume ? selected?.id : sessionID }
}

// A manual adoption, copied records, or a re-created source directory must never
// redirect an existing session. Only the original registered main owns its children.
async function verifiedRename(store, move, sessionID) {
  if (!move.folder || await lstat(move.from).then(() => true, (error) => error.code !== "ENOENT")) return false
  const { folderIdentity } = await import("./team-rehome.js")
  return move.folder === await folderIdentity(store.directory)
    && (await store.actor({ sessionID, directory: store.workspace }).catch(() => undefined))?.role === "coordinator"
}

export async function relocateTeam(prepared, server) {
  const { store, move, sessionID } = prepared
  if ((await projectMove(store))?.id !== move.id || !await verifiedRename(store, move, sessionID))
    throw new Error("The project changed before session recovery")
  const tasks = (await store.tasks({ activeOnly: true })).filter((task) => task.coordinator.sessionID === sessionID)
  // Move main last. An interruption can retry the same selection, even if some
  // children have already reached their new directories.
  const children = tasks.flatMap((task) => [
    ...task.sessionID ? [{ role: "coder", id: task.id, sessionID: task.sessionID, directory: task.worktree }] : [],
    ...task.reviewID ? [{ role: "reviewer", id: task.reviewID }] : [],
  ])
  for (const child of children) {
    const review = child.role === "reviewer" && await store.records("reviews").read(child.id + ".json")
    const id = child.sessionID ?? review?.sessionID
    if (!id) continue
    const runner = await store.records(review ? "review-runners" : "runners").read(child.id + ".json")
    if (!runner || runner.status === "active" || runner.nativeStop && runner.nativeStop.status !== "confirmed") continue
    const relative = path.join(".nurel", review ? "reviews" : "worktrees", child.id)
    const directory = path.join(move.to, relative)
    if (directory !== (review ? review.directory : child.directory) || await realpath(directory) !== directory) continue
    const actor = await store.actor({ sessionID: id, directory })
    if (actor.role !== child.role || (review ? actor.reviewID : actor.taskID) !== child.id
      || (review ? actor.parentSessionID : actor.coordinatorSessionID) !== sessionID) throw new Error("Moved session ownership changed")
    await withTimeout(15000, (signal) => relocateSession(server, { sessionID: id, parentID: sessionID, from: path.join(move.from, relative), directory }, signal))
  }
  await withTimeout(15000, (signal) => relocateSession(server, { sessionID, from: move.from, directory: move.to }, signal))
}

// A local TUI must resolve its selected main before it starts. Use the admitted
// runtime on authenticated loopback, with no team plugins or model requests.
export async function relocateBeforeLaunch(prepared, executable, env) {
  const { hostServer } = await import("./host.js")
  const { spawn } = await import("node:child_process")
  const server = await hostServer()
  const child = spawn(executable, server.argv, { cwd: prepared.store.workspace, env: { ...env, ...server.env }, stdio: ["ignore", "pipe", "ignore"] })
  const listening = Promise.withResolvers()
  const exited = new Promise((resolve) => { child.once("error", listening.reject); child.once("close", resolve) })
  const output = { text: "" }
  child.stdout.on("data", (chunk) => {
    output.text = (output.text + chunk).slice(-4096)
    if (cli.listening(output.text) === server.url) listening.resolve()
  })
  const timeout = setTimeout(() => listening.reject(new Error("The runtime did not start for session recovery")), 30000)
  try {
    await Promise.race([listening.promise, exited.then(() => { throw new Error("The runtime stopped before session recovery") })])
    await relocateTeam(prepared, server)
  } finally {
    clearTimeout(timeout)
    child.kill()
    const force = setTimeout(() => child.kill("SIGKILL"), 5000)
    await exited
    clearTimeout(force)
  }
}

function validMove(workspace, move) {
  if (!move) return
  if (move.version !== 1 || typeof move.id !== "string" || !path.isAbsolute(move.from ?? "") || move.to !== workspace
    || move.from === move.to || !Number.isFinite(move.at) || typeof move.notified !== "boolean")
    throw new Error("The project's move record cannot be read; keep .nurel/team/project-moves/current.json and repair that record before reopening earlier sessions")
  return move
}

async function readMoveFile(filename) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (!file) return
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 4096) throw new Error(`Cannot read bounded move metadata at ${filename}`)
    const buffer = Buffer.alloc(4097)
    const read = await file.read(buffer, 0, buffer.length, 0)
    if (read.bytesRead > 4096) throw new Error(`Cannot read bounded move metadata at ${filename}`)
    return JSON.parse(buffer.subarray(0, read.bytesRead).toString("utf8"))
  } finally { await file.close() }
}

export function moveProblem(error) {
  return { group: "project", text: `Team move checks could not finish: ${String(error.message).slice(0, 500)}`,
    fix: "Main can still start without team features. Keep the team records and inspect nurelcode team rehome -h before reopening an earlier session." }
}

// Claim immediately before displaying the launch notes. The metadata lock gives concurrent launches
// one notice, and launches that fail their preflight leave it for the first one that reaches display.
export async function takeMoveNote(store) {
  return store.withStoreLock(async () => {
    const move = await projectMove(store)
    if (!move || move.notified) return []
    await store.records("project-moves").write("current.json", { ...move, notified: true })
    return [{ group: "project", text: `This project moved from ${move.from}. Its team records, checkouts and branches came along. Resume the original main session here after a verified rename.`,
      fix: "If verification fails, use the fallback. Start a new main session here. Cancel an interrupted task with workflow_task_cancel, then use workflow_task_start continue_from: its task ID to bring its saved work into a fresh task. Request fresh reviews of unchanged candidates." }]
  })
}
