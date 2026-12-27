import { HOSTED_UI, STOP_HOST } from "./ui/restart-model.js"
import net from "node:net"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { existsSync, write } from "node:fs"
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile, link } from "node:fs/promises"
import { homedir, tmpdir, userInfo } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { cli, runtimeDatabase, runtimeEnv, serverPassword, servedStates, storedSession, storedSessions, useRuntime } from "./engine/index.js"
import { alive, withLock } from "./lock.js"
import { privateEnvironment } from "./privacy.js"
import { processStarted } from "./processes.js"
import { LOOK_VARIABLE, lookSettings } from "./runtime-folders.js"
import { rendezvousFolder } from "./folders.js"
import { RUNTIME_LOG_VARIABLE } from "./runtime-log.js"
import { exitCode, forwardSignals, launcherEnded, launcherState, terminalRestore } from "./signals.js"
import { runtimeOwnershipEnv } from "./team-exit.js"
import { beginStartup, releaseStartup, startupMark, startupStep } from "./startup.js"

// NurelCode's host on this machine: a project's usual NurelCode launch whose
// runtime serves on a loopback port instead of drawing a UI, started detached from every terminal,
// so a dropped ssh connection or a dead tmux never ends it. Terminal UIs attach to it (host attach,
// which nurelcode remote runs from a Mac over ssh) and leave it running when they quit.
//
// Each host has a record, KEY.json in the hosts folder (0600; KEY hashes the project's real path),
// which its launch writes once its runtime runs (publishHost) and removes when it ends: the port,
// the server's password and what a terminal UI attaching to it needs. KEY.lock keeps one host per
// project; KEY.log holds the launch's output.

/** Set in a launch that host start spawns: the record it publishes (src/cli.js). */
export const HOST_VARIABLE = "NURELCODE_HOST_RECORD"
// The format of host list --json, which nurelcode remote reads.
const LISTING_VERSION = 1
// The task states in which a coder works (src/team-store.js).
const WORKING_TASKS = new Set(["running", "reviewing", "fixing", "testing", "integrating"])

// Each host action's own options: any other is refused.
const ACTIONS = { web: { port: { type: "string" }, origin: { type: "string" } }, start: {}, status: {}, stop: { yes: { type: "boolean" } }, list: { json: { type: "boolean" } }, attach: { session: { type: "string" }, new: { type: "boolean" }, run: { type: "string" } } }
// How long the files of a nurelcode remote run whose attach has ended are kept for it to come back.
const RUN_KEEP_MS = 24 * 3600000

/**
 * nurelcode host start|status|stop|list|attach with their own arguments. registry: the registry the
 * host's launch uses. screen: the loading screen a launch already shows (src/entry.js), which an attach takes over.
 */
export async function hostCommand(args, { registry, screen, workspace = process.cwd() }) {
  if (!args.length || ["-h", "--help", "help"].some((flag) => args.includes(flag))) {
    const { commandHelp } = await import("./help.js")
    return void process.stdout.write(commandHelp(["host"]))
  }
  const usage = "Use nurelcode host start|status|attach|web [DIR], nurelcode host stop [DIR] [--yes] or nurelcode host list [--json]; see nurelcode host --help"
  if (!Object.hasOwn(ACTIONS, args[0])) throw new Error(usage)
  const parsed = parseArgs({ args: args.slice(1), allowPositionals: true, options: ACTIONS[args[0]] })
  // host list lists every project's sessions on this machine: a folder there would be dropped.
  const folders = { list: 0 }[args[0]] ?? 1
  if (parsed.positionals.length > folders) throw new Error(folders ? usage : `host list takes no folder, not ${JSON.stringify(parsed.positionals[0])}: it lists the sessions of every project on this machine`)
  if (parsed.values.new && parsed.values.session !== undefined) throw new Error("Choose --new or --session ID")
  const folder = parsed.positionals[0]
  const run = {
    list: () => listCommand(parsed.values.json),
    attach: async () => attachHost(await runTarget(parsed.values, folder, workspace), registry, { screen }),
  }[args[0]] ?? (async () => projectCommand(args[0], await projectFolder(folder ?? workspace), registry, parsed.values))
  return run()
}

// host start, status and stop for the project in `workspace`. A stop while sessions or coders work is
// confirmed first (src/confirm.js): at a terminal, else with --yes (values.yes).
async function projectCommand(action, workspace, registry, values) {
  if (action === "start") {
    const started = await ensureHost(workspace, registry, report)
    if (started.answering === false) return void process.stdout.write(`NurelCode's host for ${shown(workspace)} runs on 127.0.0.1:${started.record.port} (pid ${started.record.pid}) but has not answered yet: it may be busy resuming its agents. nurelcode host attach opens it once it does; nurelcode host stop ends it. Its log: ${hostFiles(workspace).log}\n`)
    return void process.stdout.write(`NurelCode's host for ${shown(workspace)} ${started.started ? "started" : "runs"} on 127.0.0.1:${started.record.port} (pid ${started.record.pid}); nurelcode host attach opens it in this terminal.\n`)
  }
  const current = await hostState(hostFiles(workspace).record)
  if (action === "web") {
    if (current.state !== "up" || current.record.workspace !== workspace) throw new Error("Start the project with nurelcode host start, then run nurelcode host web again")
    const { openMobile } = await import("./mobile/server.js")
    return openMobile(current.record, values, mobileValid(current.record))
  }
  const sessions = Object.keys(current.states ?? {}).length
  const tasks = current.state === "up" ? await workingTasks(workspace) : 0
  const activity = [sessions && `${sessions} session${sessions === 1 ? "" : "s"}`, tasks && `${tasks} coder task${tasks === 1 ? "" : "s"}`].filter(Boolean).join(" and ")
  if (action === "stop") {
    if (current.state === "down") return void process.stdout.write(`No NurelCode host runs for ${shown(workspace)}.\n`)
    if (activity) {
      const { confirmed, unconfirmed } = await import("./confirm.js")
      const working = `${activity} ${sessions + tasks === 1 ? "is" : "are"} working`
      const answer = await confirmed(`${working} in NurelCode's host for ${shown(workspace)}: stopping it ends that work (the sessions stay, to resume). Stop it?`, { yes: values.yes })
      if (!answer.agreed) {
        process.stderr.write(`${unconfirmed(`Nothing stopped: ${working} in the host for ${shown(workspace)}`, answer.asked)}\n`)
        process.exitCode = 1
        return
      }
    }
    await stopHost(current.record)
    return void process.stdout.write(`Stopped NurelCode's host for ${shown(workspace)}.\n`)
  }
  if (current.state === "down") {
    process.stdout.write(`No NurelCode host runs for ${shown(workspace)}; nurelcode host start starts one.\n`)
    process.exitCode = 1
    return
  }
  if (current.state === "starting") return void process.stdout.write(`NurelCode's host for ${shown(workspace)} is starting (pid ${current.record.pid}); its log: ${hostFiles(workspace).log}\n`)
  process.stdout.write(current.state === "up"
    ? `NurelCode's host for ${shown(workspace)} runs on 127.0.0.1:${current.record.port} (pid ${current.record.pid}), ${activity ? `${activity} working` : "idle"}; its log: ${hostFiles(workspace).log}\n`
    : `NurelCode's host for ${shown(workspace)} (pid ${current.record.pid}) does not answer; nurelcode host stop ends it. Its log: ${hostFiles(workspace).log}\n`)
}

/**
 * Starts this project's host, or finds the one that runs: { record, started, states, answering }
 * (states: the project folder's busy sessions, when it answered; answering false: its launch lives
 * but its server answered none of the asks). One start at a time per project. A host whose server
 * does not answer is left alone, never stopped for the user: its agents may be at work (a host busy
 * resuming them answers late), and host stop ends it. The wait has no time limit
 * while the launch lives (a runtime upgrade can take minutes); its end ends the wait with the last
 * line it wrote. report hears what is happening.
 */
export async function ensureHost(workspace, registry, report = () => {}) {
  const files = hostFiles(workspace)
  await mkdir(path.dirname(files.record), { recursive: true, mode: 0o700 })
  const waiting = { reported: false }
  return withLock(files.lock, async () => {
    const current = await hostState(files.record, 3)
    if (current.state === "up") return { record: current.record, started: false, states: current.states }
    // Its launch lives: a host busy resuming its agents can take a minute to answer, and its terminal
    // UI says so while it loads. One that never answers is ended with host stop.
    if (current.state === "stuck") return { record: current.record, started: false, answering: false }
    // A start that was interrupted while it waited (its connection dropped) goes on: it is waited for.
    if (current.state === "starting") {
      report(`Waiting for NurelCode's host for ${shown(workspace)} to start…`)
      return { record: await startedHost(files, current.record), started: true }
    }
    // A record left by a host that ended abruptly goes first: the next record is this start's.
    await rm(files.record, { force: true })
    report(`Starting NurelCode for ${shown(workspace)}…`)
    const log = await open(files.log, "a", 0o600)
    // detached: a session of its own (setsid), which no terminal's hangup reaches. The ssh connection
    // that started it is not its own: what names that connection stays out, the look its attach
    // asked for (attachHost), and the Mac companion's token, which only that attach's UI may hold.
    const child = spawn(process.execPath, [fileURLToPath(new URL("./entry.js", import.meta.url)), "--registry", registry, "run", "--workspace", workspace], {
      cwd: workspace, detached: true, stdio: ["ignore", log.fd, log.fd],
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "NURELCODE_THEME", "NURELCODE_GLYPHS", LOOK_VARIABLE, "NURELCODE_COMPANION_TOKEN"].includes(name))), [HOST_VARIABLE]: files.record },
    })
    child.unref()
    // A host that cannot start (its Node.js gone) is this start's error, not an uncaught one.
    await once(child, "spawn").finally(() => log.close())
    // The start is claimed before the launch does anything, so the next start waits for it instead of
    // starting another. The launch's own record replaces the claim, which never replaces that record.
    // The claim is written whole beside the record and linked into place, which fails where the
    // launch's record is already there: a start cut off mid-write never leaves a half-written record,
    // which the next start would read as no host and start a second.
    const claim = { v: 1, workspace, pid: child.pid, started: await processStarted(child.pid), starting: true }
    const temporary = `${files.record}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(claim)}\n`, { mode: 0o600 })
    await link(temporary, files.record).catch((error) => { if (error.code !== "EEXIST") throw error }).finally(() => rm(temporary, { force: true }))
    return { record: await startedHost(files, claim), started: true }
  }, { timeoutMs: 24 * 3600000, operation: "host start", onWait: () => {
    if (!waiting.reported) report(`Waiting for another start of the host for ${shown(workspace)}…`)
    waiting.reported = true
  } })
}

// The record of the host the launch `claim` names, once its server answers; while that launch lives.
async function startedHost(files, claim) {
  while (await running(claim)) {
    const record = await readRecord(files.record)
    if (record?.url && await answers(record)) return record
    await sleep(100)
  }
  const last = await readFile(files.log, "utf8").then((text) => text.trim().split("\n").at(-1), () => undefined)
  throw new Error(`NurelCode's host for ${shown(claim.workspace)} did not start: ${last || "it ended without a word"} (its log: ${files.log})`)
}

/**
 * What a host launch (src/cli.js, HOST_VARIABLE set) runs instead of its terminal UI: the runtime
 * serving on a free loopback port, never a network address, behind a fresh password.
 */
export async function hostServer() {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const free = probe.address().port
      probe.close(() => resolve(free))
    })
  })
  const password = randomBytes(24).toString("base64url")
  return { port, password, url: `http://127.0.0.1:${port}`, argv: cli.serve({ hostname: "127.0.0.1", port }), env: serverPassword(password) }
}

/** Writes a host launch's record (0600), whole or not at all, over the claim of the start that spawned it. */
export async function publishHost(file, record) {
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify({ v: 1, ...record })}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

/**
 * Calls gone(why) once this host launch's record `file` no longer names it (removed, or another
 * launch's now) or its project folder `workspace` is gone: nothing could attach to the host or stop it
 * then, and a detached host ran on for weeks. A record that cannot be read now (being written) or a
 * folder that cannot be looked at tells nothing. Looks every intervalMs; keeps no process alive;
 * returns what stops it.
 */
export function watchHostRecord(file, workspace, gone, { intervalMs = 5000 } = {}) {
  const state = { stopped: false }
  const timer = setInterval(() => void Promise.all([
    readFile(file, "utf8").then((text) => JSON.parse(text).pid === process.pid, (error) => error.code !== "ENOENT").catch(() => true),
    stat(workspace).then(() => true, (error) => error.code !== "ENOENT"),
  ]).then(([named, there]) => {
    if (state.stopped || named && there) return
    state.stopped = true
    clearInterval(timer)
    gone(!named ? `its record ${file} no longer names it` : `its project folder ${workspace} is gone`)
  }), intervalMs)
  timer.unref()
  return () => {
    state.stopped = true
    clearInterval(timer)
  }
}

/** Removes the record of the host launch `pid` (this one by default), unless another launch's replaced it. */
export async function unpublishHost(file, pid = process.pid) {
  if ((await readRecord(file))?.pid === pid) await rm(file, { force: true })
}

/**
 * What host list --json answers: this machine's newest sessions and their projects, with each
 * running host's work, from the runtime's session database and the hosts' records: no model call,
 * no message read, no runtime started.
 */
export async function hostListing(env = process.env) {
  // A database that cannot be read now (busy past its wait, damaged, unreadable) lists no session, and says why.
  const [stored, live, manifest] = await Promise.all([storedSessions(runtimeDatabase(env)?.active ?? "")
    .catch((error) => ({ sessions: [], children: [], problem: `NurelCode's session database could not be read: ${error.message}` })),
    runningHosts(env), readFile(new URL("../package.json", import.meta.url), "utf8").then(JSON.parse)])
  const hosts = new Map((await Promise.all(live.map(async (record) => {
    const states = record.url ? await servedStates({ url: record.url, password: record.password, directory: record.workspace, signal: AbortSignal.timeout(2000) }).catch(() => undefined) : undefined
    return [record.workspace, { up: Boolean(states), states: states ?? {}, tasks: states ? await workingTasks(record.workspace) : 0 }]
  }))))
  const roots = new Map(stored.children.map((child) => [child.id, child.root]))
  const sessions = stored.sessions.map((session) => {
    const host = hosts.get(session.directory)
    const working = Object.keys(host?.states ?? {}).filter((id) => id === session.id || roots.get(id) === session.id).length
    return { ...session, working, host: Boolean(host?.up), ...existsSync(session.directory) ? {} : { gone: true } }
  })
  const projects = [...new Set([...sessions.map((session) => session.directory), ...hosts.keys()])].map((directory) => ({ directory,
    updated: sessions.find((session) => session.directory === directory)?.updated ?? 0,
    host: hosts.has(directory) ? { up: hosts.get(directory).up, tasks: hosts.get(directory).tasks } : null }))
  // runs: this machine's host attach takes nurelcode remote's run (--run), to reopen after a drop what the run had on screen.
  // companionToken: its terminal UI hands back the token of the Mac companion nurelcode remote started it with (companionLink).
  return { v: LISTING_VERSION, version: manifest.version, home: homedir(), runs: true, companionToken: true, projects, sessions, ...stored.problem ? { problem: stored.problem } : {} }
}

export function mobileValid(host) {
  return async () => {
    const record = await readRecord(hostFiles(host.workspace).record)
    return record?.password === host.password && record.url === host.url && await running(record)
  }
}

/** The records of this home's hosts (`env`'s) whose launch still runs. */
export async function runningHosts(env = process.env) {
  const folder = hostsFolder(env)
  const names = (await readdir(folder).catch(() => [])).filter((name) => /^[0-9a-f]{16}\.json$/.test(name))
  const records = await Promise.all(names.map((name) => readRecord(path.join(folder, name))))
  return (await Promise.all(records.map(async (record) => record && await running(record) ? record : undefined))).filter(Boolean)
}

/**
 * Refuses a launch of its own (a scripted nurelcode run -c or -s ID) on a session of a project whose host
 * runs: two runtimes writing one session overwrite each other's replies and saved state. `session` is the
 * id -s named, else the launch continues `workspace`'s latest.
 */
export async function refuseBesideHost(workspace, session, env = process.env) {
  const stored = session === undefined ? undefined : await storedSession(runtimeDatabase(env)?.active ?? "", session).catch(() => undefined)
  const project = stored ? sidecarProject(stored.directory) : workspace
  const record = (await runningHosts(env)).find((item) => item.workspace === project)
  if (!record) return
  throw new Error(`NurelCode's host for ${shown(project)} runs (pid ${record.pid}) and serves ${session ? `session ${session}` : "this project's sessions"}: a second runtime on it would overwrite the host's replies. Open it with nurelcode host attach${session ? ` --session ${session}` : ""}, or end the host first (nurelcode host stop ${shown(project)}).`)
}

// The project a session working in `directory` belongs to: a coder's checkout is inside it (PROJECT/.nurel/…).
const sidecarProject = (directory) => directory.includes(`${path.sep}.nurel${path.sep}`) ? directory.slice(0, directory.indexOf(`${path.sep}.nurel${path.sep}`)) : directory

async function listCommand(json) {
  const listing = await hostListing()
  if (json) return void process.stdout.write(`${JSON.stringify(listing)}\n`)
  const { listingLines } = await import("./session-picker.js")
  if (listing.problem) process.stderr.write(`${listing.problem}\n`)
  process.stdout.write(listing.sessions.length ? `${listingLines(listing).join("\n")}\n` : listing.problem ? "" : "No NurelCode sessions on this machine yet.\n")
}

// Coders at work in a project's team, for a running host: none without a team.
async function workingTasks(workspace) {
  const { existingStore } = await import("./live-config.js")
  const store = await existingStore(workspace).catch(() => null)
  if (!store) return 0
  return (await store.tasks({ activeOnly: true, readable: true }).catch(() => [])).filter((task) => WORKING_TASKS.has(task.state)).length
}

/**
 * What host attach opens for nurelcode remote's run --run (which the Mac names at each attach of the
 * run): after a drop, exactly what the run's UI last had on screen (onScreen), once the attach the
 * drop left, which sshd keeps until it notices the drop, has ended (endAttach); at the run's first
 * attach, and without --run, what the options name (attachTarget). { workspace, session, draft, run }:
 * run the run's files (runFiles).
 */
async function runTarget(values, folder, here) {
  if (values.run === undefined) return attachTarget(values, folder, here)
  if (!/^[0-9a-f]{8}$/.test(values.run)) throw new Error("--run names a run of nurelcode remote: 8 hex digits")
  await forgetRuns()
  const run = runFiles(values.run)
  const before = await readRecord(run.attach)
  if (!before) return { ...await attachTarget(values, folder, here), run }
  await endAttach(before)
  return onScreen({ workspace: await projectFolder(before.workspace), session: before.session ?? undefined, run })
}

// target with what its run's UI last had on screen, when it kept that (src/tui-app.jsx): its session,
// or none (its home screen), and the chat's unsent draft.
async function onScreen(target) {
  const screen = target.run && await readRecord(target.run.screen)
  if (!screen) return target
  // Old UIs persisted the read-only review tab. Never put its draft in another chat.
  if (screen.session) {
    const database = runtimeDatabase(process.env)?.active ?? ""
    const stored = await storedSession(database, screen.session)
    if (stored?.parentID) {
      const main = await mainSession(database, stored)
      if (main.directory !== target.workspace || main.archived) throw new Error("The review's main chat is unavailable in this project")
      return { ...target, session: main.id, draft: undefined }
    }
  }
  return { ...target, session: screen.session ?? undefined, draft: { text: screen.draft ?? "", held: screen.held === true } }
}

/**
 * Ends the attach a run had before a drop, then the terminal UI it ran, while either runs: a link that
 * went quiet keeps both until sshd notices. Each is told by its pid and start time, as stopHost tells a
 * host: a pid another process took is never signalled. A UI ended so is gone before its screen is read.
 */
async function endAttach(record) {
  await [record, record.ui].filter((owner) => owner?.started !== undefined).reduce((done, owner) => done.then(async () => {
    if (await hostIdentity(owner) !== "running") return
    signal(owner.pid, "SIGTERM")
    if (await stopping(owner, Date.now() + 5000) !== "running") return
    signal(owner.pid, "SIGKILL")
    await stopping(owner, Date.now() + 1000)
  }), Promise.resolve())
}

// The files a nurelcode remote run keeps on this machine (in the hosts folder): attach, its attach's
// record (pid and start, its UI's, the workspace and session it opened), written by that attach alone;
// screen, what its UI has on screen, written by that UI alone.
function runFiles(run, env = process.env) {
  const base = path.join(hostsFolder(env), `run-${run}`)
  return { attach: `${base}.json`, screen: `${base}.screen.json` }
}

// Removes the files of runs whose attach ended more than RUN_KEEP_MS ago: such a run does not come back.
// One that cannot be read any more (damaged, cut short) goes too once it is that old: nothing names it.
async function forgetRuns() {
  const folder = hostsFolder(process.env)
  const names = (await readdir(folder).catch(() => [])).filter((name) => /^run-[0-9a-f]{8}\.json$/.test(name))
  await Promise.all(names.map(async (name) => {
    const file = path.join(folder, name)
    const old = await stat(file).then((info) => Date.now() - info.mtimeMs > RUN_KEEP_MS, () => false)
    if (!old) return
    const record = await readRecord(file)
    if (record && await hostIdentity(record) === "running") return
    await Promise.all([file, file.replace(/\.json$/, ".screen.json")].map((item) => rm(item, { force: true })))
  }))
}

// A review can itself have children. Follow the saved lineage to the writable
// chat, refusing broken links instead of choosing some other recent session.
async function mainSession(database, session, seen = new Set()) {
  if (!session.parentID) return session
  if (session.archived || seen.has(session.id) || seen.size >= 32) throw new Error("Cannot resume this agent session. Use nurelcode host list to select a main chat.")
  seen.add(session.id)
  const parent = await storedSession(database, session.parentID)
  if (!parent) throw new Error("The agent's parent session is missing. Use nurelcode host list to select a main chat.")
  return mainSession(database, parent, seen)
}

// What host attach opens: { workspace, session }. --session names a session (in its own folder),
// --new a new one here or in DIR (only remote --new without DIR uses the last project).
// Otherwise the session a UI of DIR last had on
// screen (lastOnScreen), else DIR's newest session, or a new one. here: the project the command was
// run in (src/project-root.js), for DIR when none is named.
async function attachTarget(values, folder, here) {
  const database = runtimeDatabase(process.env)?.active ?? ""
  if (values.session !== undefined) {
    const stored = await storedSession(database, values.session)
    if (!stored) throw new Error(`No NurelCode session ${values.session} on this machine. Use nurelcode host list to see available chats.`)
    const session = await mainSession(database, stored)
    if (session.archived) throw new Error(`Session ${session.id} is archived; nurelcode host list shows the sessions that can be opened`)
    if (folder !== undefined) {
      // A missing old directory still goes through project relocation below.
      const saved = await realpath(session.directory).catch((error) => { if (error.code !== "ENOENT") throw error })
      if (saved && await projectFolder(folder) !== saved)
        throw new Error(`Session ${session.id} belongs to ${saved}. Use that folder or choose a session in ${folder}.`)
    }
    const moved = await import("./team-relocation.js").then((module) => module.prepareMovedLaunch(path.resolve(folder ?? here), { sessionID: session.id }))
    if (moved?.relocate) return { workspace: moved.store.workspace, session: session.id, moved }
    return { workspace: await projectFolder(session.directory), session: session.id }
  }
  if (values.new && values.run !== undefined && folder === undefined) {
    const last = (await storedSessions(database, { limit: 1 })).sessions[0]
    if (!last) throw new Error("No project here has a NurelCode session yet: name its folder, nurelcode host attach --new DIR")
    return { workspace: await projectFolder(last.directory), session: undefined }
  }
  const workspace = await projectFolder(folder ?? here)
  if (values.new) return { workspace, session: undefined }
  return { workspace, session: await lastOnScreen(workspace, database) ?? (await storedSessions(database, { limit: 1, directory: workspace })).sessions[0]?.id }
}

/**
 * The session the UI of `workspace` that wrote last had on screen: the project's own record (any attach's
 * UI keeps it, attachHost) or a nurelcode remote run's of that project, the newest of them. A session
 * gone or archived since or of another folder is passed over. A child restores its main chat.
 */
export async function lastOnScreen(workspace, database, env = process.env) {
  const folder = hostsFolder(env)
  const runs = (await readdir(folder).catch(() => [])).filter((name) => /^run-[0-9a-f]{8}\.json$/.test(name)).map((name) => path.join(folder, name))
  const ofProject = await Promise.all(runs.map(async (file) => (await readRecord(file))?.workspace === workspace ? file.replace(/\.json$/, ".screen.json") : undefined))
  const shown = await Promise.all([hostFiles(workspace, env).screen, ...ofProject.filter(Boolean)].map(async (file) => {
    const [record, info] = await Promise.all([readRecord(file), stat(file).catch(() => undefined)])
    return record && info && typeof record.session === "string" ? { session: record.session, at: info.mtimeMs } : undefined
  }))
  for (const { session } of shown.filter(Boolean).sort((a, b) => b.at - a.at)) {
    const stored = await storedSession(database, session).then((row) => row && mainSession(database, row)).catch(() => undefined)
    if (stored?.directory === workspace && !stored.archived) return stored.id
  }
}

/**
 * Runs NurelCode's terminal UI in this terminal, attached to the project's host (started when none
 * runs) and on the session given. Quitting it ends only this UI; /restart (its relaunch file)
 * restarts the host and attaches again on the session it names. It starts in this attach's look:
 * NURELCODE_THEME and NURELCODE_GLYPHS, which nurelcode remote sets to the Mac's choice, else this
 * machine's (src/launch-screen.js currentLook); this machine's saved choice changes only when the
 * user picks a theme in it. The look settings nurelcode remote carries (LOOK_VARIABLE: the sidebar,
 * tool details…) apply to this attach's UIs alone, unless the user changes one in them
 * (src/runtime-folders.js attachedState). They are read once, when the attach starts: `carried`,
 * which every UI it starts again (/restart, a host that ended under it) takes over as the UI before
 * left it, so neither a restart nor a host started again loses the look or a change the user made.
 * An attach that carries none (one run on this machine) starts its UIs in this machine's own. The
 * terminal shows NurelCode's loading screen from the start, and the UI's own loading view once it
 * draws, until the session has arrived: a host busy resuming its agents takes a while to answer, so
 * the plugin opens the session (src/tui.jsx) rather than the runtime, which draws nothing until the
 * server has answered for it. drawn: the loading screen the launch already shows (src/entry.js).
 * In a terminal the attach is timed (src/startup.js, nurelcode startup) from `origin`: this process's
 * start, or a restart's.
 */
async function attachHost(target, registry, { carried = lookSettings(process.env[LOOK_VARIABLE]), screen: drawn, origin = performance.timeOrigin } = {}) {
  const screen = drawn ?? (process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb"
    ? await import("./launch-screen.js").then((module) => module.launchScreen({ workspace: target.workspace, sessionID: target.session })).catch(() => undefined) : undefined)
  beginStartup({ workspace: target.workspace, terminal: Boolean(screen), attach: true }, { origin })
  if (screen) startupMark("launcher", "launch screen", { at: screen.at })
  screen?.status("reaching the host…")
  const host = await startupStep("launcher", "host", () => ensureHost(target.workspace, registry, (line) => screen ? screen.note(line) : report(line))).catch((error) => {
    screen?.release()
    throw error
  })
  const record = host.record
  if (target.moved) await import("./team-relocation.js").then((module) => module.relocateTeam(target.moved, record)).catch((error) => {
    screen?.release()
    throw error
  })
  // SSH starts today's launcher even when the project is still serving yesterday's
  // release. Only the UI follows that host. A requested restart still uses this launcher.
  const { nurelcodeBuild, updateRoot } = await import("./update.js")
  const own = await nurelcodeBuild()
  const theirs = record.nurelcode
  const changed = theirs?.version !== own.version || theirs?.commit !== own.commit
  const unavailable = (reason) => {
    screen?.release()
    const build = (item) => `${item.version}${item.commit ? ` (${item.commit.slice(0, 12)})` : ""}`
    return new Error(`NurelCode's host for ${shown(record.workspace)} runs ${theirs ? `NurelCode ${build(theirs)}` : "an unknown build"}, and this is ${build(own)}. ${reason} The host and its agents are still running. When work finishes, run nurelcode host stop ${record.workspace} and attach again.`)
  }
  if (changed) {
    if (!theirs?.commit || !record.tuiConfig || !record.version) throw unavailable("The host has no verified UI configuration.")
    screen?.status(`loading the running host's UI (${theirs.version})…`)
    const { readRuntimeVersion } = await import("./runtime.js")
    if (await readRuntimeVersion(record.runtime).catch(() => undefined) !== record.version) throw unavailable("The host's runtime version is unavailable.")
  }
  const agents = Object.keys(host.states ?? {}).length + await workingTasks(record.workspace)
  screen?.status(`loading session…${agents ? ` · host busy: ${agents} agent${agents === 1 ? "" : "s"} at work` : ""}`)
  const relaunch = path.join(tmpdir(), `nurelcode-relaunch-${process.pid}-${randomUUID()}`)
  // The runtime's profile the host chose, for the environment below and the plugins it hands it to.
  useRuntime(record.version)
  const [{ currentLook }, { attachTui }] = await Promise.all([import("./launch-screen.js"), import("./tui-config.js")])
  const look = !target.session && screen?.look ? screen.look : await currentLook({ workspace: record.workspace, sessionID: target.session, measure: false }).catch(() => screen?.look)
  // Only a same-build attach can fall back to the host's original config. Its plugin path follows updates.
  // A run's UI keeps what it has on screen for the run's next attach (screen), and starts with the draft it brings back.
  // Every UI keeps what it has on screen: a run's for the run's next attach, any other's for the project's
  // next attach (attachTarget), which opens the session last on screen there.
  const tui = await attachTui(record.tuiConfig, look, process.env, { workspace: record.workspace, plugin: { open: target.session, host: { agents }, screen: target.run ? target.run.screen : hostFiles(target.workspace).screen,
    ...target.draft?.text ? { draft: target.draft } : {} }, carried, release: changed ? { build: theirs, root: updateRoot() } : undefined, folder: path.dirname(hostFiles(record.workspace).record) })
    .catch(() => {
      if (changed) throw unavailable("The matching terminal UI could not be verified from local releases.")
      // Even the original config needs an isolated prompt history.
      return attachTui(undefined, undefined, process.env, { workspace: record.workspace, carried })
        .then((fallback) => ({ ...fallback, tuiConfig: record.tuiConfig }))
    })
  if (changed) {
    const message = `Using NurelCode ${theirs.version} for this session. The running host and agents stay in place.`
    if (screen) screen.note(message)
    else report(message)
  }
  const argv = cli.attach({ url: record.url, directory: record.workspace, session: tui.opens ? undefined : target.session })
  // This UI starts here, not through the host's launch: its ownership is its own, attached and bound to
  // this process as its parent, so quitting it neither waits on nor stops the team of the host it leaves running.
  const env = { ...runtimeEnv({ ...privateEnvironment(), ...record.env, ...runtimeOwnershipEnv(cli.tuiOwnership(argv)), NUREL_WORKFLOW_RELAUNCH: relaunch, [HOSTED_UI]: "1", ...serverPassword(record.password) },
    { cwd: record.workspace, tuiConfig: tui.tuiConfig, ownFolders: true, fastBoot: true, ...record.settings, startup: releaseStartup() }), ...tui.stateHome ? { XDG_STATE_HOME: tui.stateHome } : {} }
  // /update must target the installed checkout even from a temporary copy of the UI.
  if (changed) env.NURELCODE_UPDATE_CHECKOUT = updateRoot()
  // The keys the registry's providers read, from this machine's key store (this process's folders: the
  // runtime's environment names its own), as the host's launch gives its runtime (src/cli.js): this
  // UI's own checks of the providers send them. A registry it cannot read gives none.
  const { keyStore, loadKeys, registryKeyNames } = await import("./keys.js")
  await loadKeys(await readFile(registry, "utf8").then(JSON.parse).then(registryKeyNames).catch(() => []), env, keyStore())
  // Its error output joins the host's runtime log, which the UI watches: over the UI it wrecks the screen.
  const log = record.env[RUNTIME_LOG_VARIABLE] ? await open(record.env[RUNTIME_LOG_VARIABLE], "a").catch(() => undefined) : undefined
  // The runtime starts on the loading screen and paints over it.
  screen?.handOver()
  // This attach's record for its run's next attach (runTarget): written before its UI starts, and again
  // with the UI's. Its pid comes first, where the look at HOST reads it (src/ssh-session.js DIAGNOSIS).
  const owned = target.run && { v: 1, pid: process.pid, started: await processStarted(process.pid), workspace: target.workspace, session: target.session ?? null }
  if (owned) await writeRun(target.run.attach, owned)
  const child = spawn(record.runtime, argv, { cwd: record.workspace, env, stdio: ["inherit", "inherit", log?.fd ?? "inherit"] })
  const unforward = forwardSignals(child)
  child.once("spawn", () => startupMark("launcher", "spawn", { runtime: record.version, child: child.pid }))
  if (owned) child.once("spawn", () => void processStarted(child.pid).then((started) => writeRun(target.run.attach, { ...owned, ui: { pid: child.pid, started } })).catch(() => {}))
  // A run's files are kept RUN_KEEP_MS from its attach's end (forgetRuns), which their age tells: while
  // attached, the record is dated now every hour, and once more when the UI ends.
  const touch = () => utimes(target.run.attach, new Date(), new Date()).catch(() => {})
  const fresh = owned ? setInterval(touch, 3600000) : undefined
  fresh?.unref()
  // A host that ends while this UI is attached (killed, out of memory) leaves the UI on a server that
  // is gone: the UI is ended, and the host started again on the same session, which then offers to
  // resume main's interrupted turn (src/tui-app.jsx). One stopped on purpose (host stop, a quit of
  // its launch) took its record with it: this attach just ends.
  const gone = { ended: undefined, looking: false }
  const watch = setInterval(() => {
    if (gone.ended || gone.looking) return
    gone.looking = true
    void hostEnded(record).then((ended) => {
      gone.looking = false
      if (!ended || gone.ended) return
      gone.ended = ended
      child.kill("SIGTERM")
    })
  }, 2000)
  const [code, signal] = await new Promise((resolve) => {
    child.once("error", (error) => {
      screen?.release()
      process.stderr.write(`Cannot start NurelCode's terminal UI: ${error.message}\n`)
      resolve([1, null])
    })
    child.once("exit", (...ended) => resolve(ended))
  })
  clearInterval(watch)
  clearInterval(fresh)
  if (owned) await touch()
  unforward()
  // The look the next UI of this attach starts in: this one's as it left it.
  const [, left] = await Promise.all([log?.close(), tui.cleanup()])
  // The terminal may be gone already (a dropped connection): a failed write is ignored.
  if (process.stdout.isTTY) write(1, terminalRestore(code, signal), () => {})
  const ended = gone.ended ?? await hostEnded(record)
  if (ended === "crashed") {
    report(`NurelCode's host for ${shown(target.workspace)} ended while it ran (its log: ${hostFiles(target.workspace).log}); starting it again on this session…`)
    // The run's UI kept what it had on screen; without that, the folder's newest session, which it may have started.
    return attachHost(await onScreen({ ...target, draft: undefined, session: target.session ?? (await attachTarget({}, target.workspace, target.workspace)).session }), registry, { carried: left, origin: Date.now() })
  }
  if (ended === "stopped" && gone.ended) report(`NurelCode's host for ${shown(target.workspace)} was stopped, so this terminal UI ended; nurelcode host attach starts it again.`)
  const named = await readFile(relaunch, "utf8").then((text) => text.trim(), () => undefined)
  // Quit with "End the session": the host and its agents stop, as nurelcode host stop does.
  if (named === STOP_HOST) {
    await rm(relaunch, { force: true })
    const current = await hostState(hostFiles(target.workspace).record)
    if (current.state !== "down") await stopHost(current.record)
    report(`Ended NurelCode's session for ${shown(target.workspace)}: its host and agents have stopped. nurelcode starts it again on this session.`)
    process.exitCode = 0
    return
  }
  if (named === undefined) {
    // Ended for its host's stop, the UI did not fail.
    process.exitCode = gone.ended ? 0 : exitCode(code, signal)
    return
  }
  await rm(relaunch, { force: true })
  report(`Restarting NurelCode's host for ${shown(target.workspace)}…`)
  const current = await hostState(hostFiles(target.workspace).record)
  if (current.state !== "down") await stopHost(current.record)
  return attachHost({ ...target, draft: undefined, session: /^ses_\w+$/.test(named) ? named : target.session }, registry, { carried: left, origin: Date.now() })
}

// A run's attach record (runFiles), written whole or not at all (0600).
async function writeRun(file, record) {
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

/**
 * Ends a host: its launch forwards SIGTERM to the runtime and cleans up as a quit does (its agents'
 * leftovers stop, its record goes). One still running after 30 s is killed; its runtime then ends
 * with it (src/launcher-plugin.js). The host is told by its pid and start time before each signal
 * and at each look while it stops: a pid another process has taken is never signalled, nor one whose
 * start cannot be read (or a record without one), which the stop refuses with what to do instead.
 */
export async function stopHost(record) {
  const file = hostFiles(record.workspace).record
  const before = await hostIdentity(record)
  if (before === "unknown") throw unconfirmed(record, "nothing was signalled")
  if (before === "running") signal(record.pid, "SIGTERM")
  const after = before === "running" ? await stopping(record, Date.now() + 30000) : before
  if (after === "unknown") throw unconfirmed(record, "it was asked to stop, and nothing more was signalled")
  if (after === "running") signal(record.pid, "SIGKILL")
  if (after === "replaced") report(`pid ${record.pid}, NurelCode's host for ${shown(record.workspace)}, belongs to another process now: the host has ended, and that process was left alone.`)
  await unpublishHost(file, record.pid)
}

// Looks at a stopping host until it has ended or the deadline passed: its last identity (hostIdentity).
async function stopping(record, deadline) {
  await sleep(250)
  const state = await hostIdentity(record)
  if (state !== "running" && state !== "unknown" || Date.now() >= deadline) return state
  return stopping(record, deadline)
}

// Whether record's pid is still its host (src/signals.js launcherState); a record without a start time cannot tell.
const hostIdentity = (record) => record.started === undefined ? Promise.resolve(alive(record.pid) ? "unknown" : "gone") : launcherState(`${record.pid}:${record.started}`)

const unconfirmed = (record, done) => new Error(`pid ${record.pid} may no longer be NurelCode's host for ${shown(record.workspace)}: its start time cannot be confirmed, so ${done}. Check it with ps -p ${record.pid}, end it yourself if it is the host, then run nurelcode host stop again.`)

// A process that ended meanwhile needs no signal.
function signal(pid, name) {
  try {
    process.kill(pid, name)
  } catch (error) {
    if (error.code !== "ESRCH") throw error
  }
}

// A host by its record: down (no record, or its launch ended), starting (a start's claim, whose launch
// lives), up (its server answered, with the project folder's session states) or stuck (its launch
// lives and its server answered none of `tries` asks, 5 s each).
async function hostState(file, tries = 1) {
  const record = await readRecord(file)
  if (!record || !await running(record)) return { state: "down" }
  if (!record.url) return { state: "starting", record }
  for (const attempt of Array.from({ length: tries }, (_, index) => index)) {
    const states = await servedStates({ url: record.url, password: record.password, directory: record.workspace, signal: AbortSignal.timeout(5000) }).catch(() => undefined)
    if (states) return { state: "up", record, states }
    if (attempt < tries - 1) await sleep(1000)
  }
  return { state: "stuck", record }
}

// How the host of `record` ended, once it has: "crashed" while its record still names it (its launch
// ended without its cleanup, as a kill or the out-of-memory killer ends it), else "stopped".
// undefined while it runs.
async function hostEnded(record) {
  if (await running(record)) return undefined
  return (await readRecord(hostFiles(record.workspace).record))?.pid === record.pid ? "crashed" : "stopped"
}

// Whether a record's launch still runs: its pid is the process that started then, not one that took
// the pid after a reboot or a kill (src/signals.js launcherEnded).
const running = async (record) => record.started === undefined ? alive(record.pid) : !await launcherEnded(`${record.pid}:${record.started}`)

const answers = (record) => servedStates({ url: record.url, password: record.password, directory: record.workspace, signal: AbortSignal.timeout(2000) }).then(() => true, () => false)

const readRecord = (file) => readFile(file, "utf8").then(JSON.parse).catch(() => undefined)

/** The files of a project's host: { record, lock, log }. */
export function hostFiles(workspace, env = process.env) {
  const base = path.join(hostsFolder(env), createHash("sha256").update(workspace).digest("hex").slice(0, 16))
  return { record: `${base}.json`, lock: `${base}.lock`, log: `${base}.log`, screen: `${base}.screen.json` }
}

function hostsFolder(env) {
  return path.join(rendezvousFolder(env), "hosts")
}

// A project folder by its real path; ~ and ~USER (this user) are this machine's home (a folder named
// from a Mac arrives as typed). Another user's ~NAME is refused: Node cannot read where it is, and a
// folder literally named ~NAME is never what was meant.
async function projectFolder(folder) {
  const tilde = /^~([^/]*)(?=$|\/)/.exec(folder)
  if (tilde?.[1] && tilde[1] !== userInfo().username) throw new Error(`${folder}: NurelCode cannot tell where ~${tilde[1]} is on this machine; name the folder by its full path`)
  const given = path.resolve(tilde ? `${homedir()}${folder.slice(tilde[0].length)}` : folder)
  const info = await stat(given).catch(() => undefined)
  // Only nurelcode remote's picker makes a project folder (src/companion-ssh.js hostFolder), once the user agrees.
  if (!info) throw new Error(`${given} does not exist on this machine: create it first, or name another folder (nurelcode remote's New session offers to create it)`)
  if (!info.isDirectory()) throw new Error(`${given} is not a folder on this machine`)
  return realpath(given)
}

const shown = (folder) => folder.startsWith(`${homedir()}/`) ? `~${folder.slice(homedir().length)}` : folder

const report = (line) => process.stderr.write(`${line}\n`)
