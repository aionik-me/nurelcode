import { execFile, execFileSync } from "node:child_process"
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { escapeRegExp } from "./escape-regexp.js"

// What the live processes of this machine are and use, from /proc on Linux and from ps and lsof on
// macOS: when one started (with its pid, a process's identity: a pid is reused once its process is
// gone), the files they have loaded or open in a folder, and the folders they work in. A library,
// not a plugin.

const execute = promisify(execFile)
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
// How many processes a look through /proc reads at once (eachProcess): each holds a file or two open
// while it is read, and every process's at once ran past a low open-file limit (ulimit -n).
const PROCESS_READERS = 16
// A read refused for the open-file limit (EMFILE: this process's; ENFILE: the system's), while other
// work holds its files, is tried again after a moment, as often as these pauses (1.5 s in all), then
// fails as any other unreadable entry does: never read as an entry with nothing in it.
const LIMIT_CODES = new Set(["EMFILE", "ENFILE"])
const LIMIT_PAUSES_MS = [25, 50, 100, 200, 400, 800]

/**
 * When process pid started, in milliseconds since the epoch, or undefined when there is no such
 * process. Linux gives it to a hundredth of a second, macOS to the second; the boot time Linux
 * counts from can move by a second, so two readings of one process may differ by that much.
 */
export async function processStarted(pid, options) {
  return (await processIdentity(pid, options))?.start
}

/**
 * A process's start and state from the same observation; undefined when it cannot be read.
 * An exited process awaiting its parent's wait still has a pid and start, but its state is Z.
 */
export async function processIdentity(pid, { platform = process.platform, proc = "/proc", run = command } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  if (platform !== "linux") return psIdentity(await run("ps", psArguments(pid), PS_ENV).catch(() => ""))
  const [stat, boot] = await Promise.all([readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => ""), readFile(path.join(proc, "stat"), "utf8").catch(() => "")])
  // Field 22, counted after the command name in parentheses (which may hold spaces), is the start in
  // clock ticks after boot; Linux gives user space 100 ticks a second.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  const ticks = Number(fields[19])
  const btime = Number(/^btime (\d+)$/m.exec(boot)?.[1])
  return stat.includes(")") && /^[A-Za-z]$/.test(fields[0]) && Number.isSafeInteger(ticks) && Number.isSafeInteger(btime)
    ? { state: fields[0], start: btime * 1000 + ticks * 10 } : undefined
}

/**
 * processIdentity on macOS from the same ps reading, read at once, for a caller that cannot wait
 * (src/lock.js processMark reads this process's start once). Undefined elsewhere, or when it cannot
 * be read.
 */
export function processIdentityNow(pid) {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    return psIdentity(execFileSync("ps", psArguments(pid), { env: { ...process.env, ...PS_ENV }, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }))
  } catch {
    return undefined
  }
}

// One ps reading of a process's state and start, in the C locale and UTC: "S+ Wed Oct 21 23:00:07 2026".
const psArguments = (pid) => ["-o", "stat=,lstart=", "-p", String(pid)]
const PS_ENV = { LC_ALL: "C", TZ: "UTC0" }
function psIdentity(text) {
  const parts = /^(\S+) +\w{3} (\w{3}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})$/.exec(text.trim())
  return parts && MONTHS.includes(parts[2]) ? { state: parts[1], start: Date.UTC(Number(parts[7]), MONTHS.indexOf(parts[2]), Number(parts[3]), Number(parts[4]), Number(parts[5]), Number(parts[6])) } : undefined
}

// Metadata only: never read command lines or environments to discover a child.
// A single table binds each PID to its parent, process group and start time.
export async function processTable({ run = (file, args, env) => command(file, args, env, 2000) } = {}) {
  const text = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="], { LC_ALL: "C", TZ: "UTC0" })
  const rows = text.trim().split("\n").filter(Boolean).map((line) => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+\w{3} (\w{3}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})\s*$/.exec(line)
    if (!fields || !MONTHS.includes(fields[5])) throw new Error("Unreadable process metadata table")
    return { pid: Number(fields[1]), parentPID: Number(fields[2]), group: Number(fields[3]), state: fields[4],
      start: Date.UTC(Number(fields[10]), MONTHS.indexOf(fields[5]), Number(fields[6]), Number(fields[7]), Number(fields[8]), Number(fields[9])) }
  })
  if (!rows.length) throw new Error("Empty process metadata table")
  return rows
}

/**
 * The files directly in folder that a live process has loaded (a mapped library) or, on macOS,
 * open: their paths, under folder's real path. Rejects when that cannot be told (lsof missing, or the
 * open-file limit keeps refusing /proc), so a caller never mistakes it for nothing in use.
 */
export async function filesInUse(folder, { platform = process.platform, proc = "/proc", run = command } = {}) {
  const real = await realpath(folder)
  if (platform !== "linux") {
    // lsof exits 1 when nothing is open there.
    const listed = await run("lsof", ["-n", "-P", "-F", "n", "+d", real]).catch((error) => { if (error.code === 1) return error.stdout ?? ""; throw error })
    return new Set(listed.split("\n").filter((line) => line.startsWith(`n${real}/`)).map((line) => line.slice(1)))
  }
  // Bun loads what it unpacks right after writing it, so the maps tell every file in use; another
  // user's processes cannot be read and cannot use a folder of this user's either.
  const maps = await eachProcess(proc, (pid) => patient(() => readFile(path.join(proc, pid, "maps"), "utf8")).catch(otherwise("")))
  return new Set(maps.flatMap((text) => text.split("\n").map((line) => line.slice(line.indexOf("/")).replace(/ \(deleted\)$/, ""))
    .filter((file) => file.startsWith(`${real}/`) && !file.slice(real.length + 1).includes("/"))))
}

/**
 * Process metadata table with exact kernel start ticks on Linux (from one /proc/<pid>/stat read
 * per process, so parent, group, state, start and ticks come from the same kernel observation).
 * On other platforms delegates to processTable.
 */
export async function processSnapshot({ platform = process.platform, proc = "/proc", run = (file, args, env) => command(file, args, env, 2000) } = {}) {
  if (platform !== "linux") return processTable({ run })
  const bootText = await patient(() => readFile(path.join(proc, "stat"), "utf8"))
  const btime = Number(/^btime (\d+)$/m.exec(bootText)?.[1])
  if (!Number.isSafeInteger(btime)) throw new Error("Unreadable process metadata table")
  const rows = (await eachProcess(proc, async (name) => {
    const text = await patient(() => readFile(path.join(proc, name, "stat"), "utf8")).catch(otherwise(""))
    const parsed = parseProcStat(Number(name), text, btime)
    return parsed ? { pid: parsed.pid, parentPID: parsed.parentPID, group: parsed.group, state: parsed.state, start: parsed.start, ticks: parsed.ticks } : undefined
  })).filter(Boolean)
  if (!rows.length) throw new Error("Empty process metadata table")
  return rows
}

/**
 * A Linux process's kernel start ticks (field 22 of /proc/<pid>/stat), or undefined elsewhere or
 * when the stat record cannot be read or parsed. Used for exact kernel identity matching without
 * wall-clock or timestamp slack.
 */
export async function processStartTicks(pid, { platform = process.platform, proc = "/proc" } = {}) {
  if (platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return undefined
  const text = await readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => "")
  return parseProcStat(pid, text, undefined)?.ticks
}

/**
 * The live processes working in each of folders: those whose working folder is in it, or that hold a
 * file under it open or mapped (a shell, a detached app server, an editor), from one look at every
 * process of this user: lsof (and ps for which processes there are) on macOS, /proc on Linux. A Map
 * from folder to [{ pid, path }], one entry per fully readable process, holding only folders
 * something works in.
 * Rejects when that cannot be told: the table cannot be read, the open-file limit keeps refusing
 * /proc, on macOS a process of this user could not be listed, or on Linux an unreadable process lacks
 * stat metadata or is linked to a queried folder (a partial read inside the folder, self/ancestor
 * matching a caller's exact `{ pid, ticks }` identities in `linked`, a live ancestor working in the
 * folder, or a group/session member working in the folder). Partially unreadable processes never
 * enter the returned proven map; their partial paths count as linked uncertainty for that folder.
 * When callers pass an `uncertain` Map, per-folder linked refusals are recorded there instead of
 * failing sibling folders; global scan failures still reject.
 * Bounded blind spot on Linux: an unreadable process that detached into its own session with none of
 * those links (neither partial-read path in the folder, nor self/ancestor in `linked`, nor
 * ancestor/group/session member working in the folder) is not attributed. Because its hidden FDs and
 * mappings are unobserved, such a detached process may still hold a file or working folder in a
 * checkout; the policy accepts that missed association rather than blocking every Linux host where
 * protected supervisors (systemd --user, (sd-pam), sshd-session) deny /proc reads.
 */
export async function workingIn(folders, { platform = process.platform, proc = "/proc", run = command, uid = process.getuid?.(), linked, uncertain } = {}) {
  const within = (file, folder) => file === folder || file.startsWith(`${folder}${path.sep}`)
  if (platform !== "linux") {
    const used = await listedFiles(run, uid)
    return new Map(folders.map((folder) => [folder, used.filter((item) => within(item.path, folder))
      .filter((item, index, found) => found.findIndex((other) => other.pid === item.pid) === index)]).filter(([, found]) => found.length))
  }
  const snapshot = await procFiles(proc, uid)
  const opaque = snapshot.unreadable.filter((entry) => !entry.meta)
  if (opaque.length) throw new Error(`could not read process ${opaque.map((entry) => entry.pid).join(", ")}'s open files`)
  const direct = new Map(folders.map((folder) => [folder, snapshot.files.filter((item) => within(item.path, folder))
    .filter((item, index, found) => found.findIndex((other) => other.pid === item.pid) === index)]))
  const rootsFor = (folder) => linked instanceof Map ? (linked.get(folder) ?? []) : (linked ?? [])
  const blamed = []
  for (const folder of folders) {
    const directPids = new Set((direct.get(folder) ?? []).map((item) => item.pid))
    const workers = [...directPids].map((pid) => snapshot.processes.get(pid)).filter(Boolean)
    const folderRoots = rootsFor(folder)
    const relevant = snapshot.unreadable.filter((entry) => isLinkedToFolder(entry, folder, within, snapshot.processes, directPids, workers, folderRoots))
    if (!relevant.length) continue
    if (uncertain instanceof Map) uncertain.set(folder, formatUnreadError(relevant))
    blamed.push(...relevant)
  }
  if (!(uncertain instanceof Map) && blamed.length) {
    const unique = blamed.filter((entry, index, list) => list.findIndex((other) => other.pid === entry.pid) === index)
    throw new Error(formatUnreadError(unique))
  }
  return new Map([...direct].filter(([, found]) => found.length))
}

// Every file each process of this user uses, as lsof lists them (its working folder, open and mapped
// files): [{ pid, path }]. ps names this user's processes first: one lsof did not list that ps still
// shows as live after it could not be read.
async function listedFiles(run, uid) {
  const live = async () => (await run("ps", ["-A", "-o", "pid=,uid=,stat="])).split("\n").map((line) => line.trim().split(/\s+/))
    // A zombie (Z), or a process macOS shows trying to exit (E, as in "?Es+"), opens nothing more and
    // lsof cannot read it: it is no process of this user that could work in a folder.
    .filter((fields) => fields.length === 3 && (uid === undefined || Number(fields[1]) === uid) && !fields[2].startsWith("Z") && !fields[2].includes("E")).map((fields) => Number(fields[0]))
  const own = await live()
  const lines = (await run("lsof", ["-n", "-P", "-F", "pn"]).catch((error) => { if (error.code === 1) return error.stdout ?? ""; throw error })).split("\n").filter(Boolean)
  if (!own.length || lines.some((line) => !/^[pfn]/.test(line))) throw new Error("Unreadable process listing")
  const files = []
  const listed = new Set()
  const current = { pid: undefined }
  for (const line of lines) {
    if (line.startsWith("p")) listed.add(current.pid = Number(line.slice(1)))
    if (line.startsWith("n/")) files.push({ pid: current.pid, path: line.slice(1) })
  }
  const missed = own.filter((pid) => !listed.has(pid) && running(pid))
  // A process that ended between ps and lsof still answers a signal until its parent takes its exit:
  // ps is asked once more, and one it no longer shows as live was no process lsof failed to read.
  const unread = missed.length ? (await live()).filter((pid) => missed.includes(pid)) : []
  if (unread.length) throw new Error(`could not read process ${unread.join(", ")}'s open files`)
  return files
}

// Every file each fully readable process of this user uses, from /proc, together with each
// process's /proc/PID/stat metadata and the subset whose cwd, fd or maps returned a non-gone error.
// Partial reads from a partially unreadable process stay attached to its unreadable entry rather
// than entering the proven file list. Before carrying an unreadable PID forward, re-read its stat
// to confirm the same live process still holds that PID (exiting or PID reuse mid-read is not an
// unreadable live process). An entry the open-file limit still refuses rejects the whole look.
async function procFiles(proc, uid) {
  const gone = (error) => error.code === "ENOENT" || error.code === "ESRCH"
  const bootText = await patient(() => readFile(path.join(proc, "stat"), "utf8")).catch(otherwise(""))
  const parsedBoot = Number(/^btime (\d+)$/m.exec(bootText)?.[1])
  const btime = Number.isSafeInteger(parsedBoot) ? parsedBoot : undefined
  const entries = await eachProcess(proc, async (name) => {
    const folder = path.join(proc, name)
    const info = await patient(() => stat(folder)).catch(otherwise(undefined))
    if (!info || uid !== undefined && info.uid !== uid) return undefined
    const pid = Number(name)
    const flags = { denied: false }
    const read = (step) => patient(step).catch((error) => {
      if (LIMIT_CODES.has(error.code)) throw error
      if (!gone(error)) flags.denied = true
      return undefined
    })
    const statText = (await read(() => readFile(path.join(folder, "stat"), "utf8"))) ?? ""
    const meta = parseProcStat(pid, statText, btime)
    const cwd = await read(() => readlink(path.join(folder, "cwd")))
    const fds = await read(() => readdir(path.join(folder, "fd")))
    const open = await Promise.all((fds ?? []).map((fd) => read(() => readlink(path.join(folder, "fd", fd)))))
    const maps = (await read(() => readFile(path.join(folder, "maps"), "utf8"))) ?? ""
    const paths = [cwd, ...open, ...maps.split("\n").map((line) => line.slice(line.indexOf(" /") + 1))].filter((file) => file?.startsWith("/"))
      .map((file) => ({ pid, path: file.replace(/ \(deleted\)$/, ""), ...(meta ? { ticks: meta.ticks } : {}) }))
    if (!flags.denied) return { pid, meta, paths, denied: false }
    const confirmed = await confirmUnreadable(folder, pid, meta, btime, gone)
    // Discard both metadata and any earlier partial paths when the recheck shows the process exited
    // or its PID was reused mid-read, so stale partial paths can never leak into the proven list.
    if (!confirmed.stillUnreadable) return undefined
    return { pid, meta: confirmed.meta, paths, denied: true }
  })
  const live = entries.filter(Boolean)
  return {
    files: live.filter((entry) => !entry.denied).flatMap((entry) => entry.paths),
    processes: new Map(live.filter((entry) => entry.meta).map((entry) => [entry.pid, entry.meta])),
    unreadable: live.filter((entry) => entry.denied).map((entry) => ({ pid: entry.pid, meta: entry.meta, paths: entry.paths })),
  }
}

async function confirmUnreadable(folder, pid, initialMeta, btime, gone) {
  const afterText = await patient(() => readFile(path.join(folder, "stat"), "utf8")).catch(otherwise(""))
  const afterMeta = parseProcStat(pid, afterText, btime)
  if (initialMeta && afterMeta) {
    const sameLive = afterMeta.ticks === initialMeta.ticks && afterMeta.state !== "Z"
    return { stillUnreadable: sameLive, meta: sameLive ? afterMeta : undefined }
  }
  const stillPresent = await patient(() => stat(folder)).then(() => true, (error) => {
    if (LIMIT_CODES.has(error.code)) throw error
    return !gone(error)
  })
  if (!stillPresent) return { stillUnreadable: false, meta: undefined }
  return { stillUnreadable: true, meta: undefined }
}

function parseProcStat(pid, text, btime) {
  const open = text.indexOf("(")
  const close = text.lastIndexOf(")")
  if (open < 0 || close <= open) return undefined
  const fields = text.slice(close + 2).split(" ")
  const parentPID = Number(fields[1])
  const group = Number(fields[2])
  const session = Number(fields[3])
  const ticks = Number(fields[19])
  if (!/^[A-Za-z]$/.test(fields[0] ?? "") || !Number.isSafeInteger(parentPID) || !Number.isSafeInteger(group) || !Number.isSafeInteger(session) || !Number.isSafeInteger(ticks)) return undefined
  return { pid, command: text.slice(open + 1, close), state: fields[0], parentPID, group, session, ticks,
    start: btime !== undefined ? btime * 1000 + ticks * 10 : undefined }
}

function ancestorChain(meta, processes) {
  const chain = []
  const seen = new Set()
  for (let current = meta; current && !seen.has(current.pid);) {
    seen.add(current.pid)
    chain.push(current)
    current = current.parentPID > 1 ? processes.get(current.parentPID) : undefined
  }
  return chain
}

function matchesIdentity(proc, identity) {
  return Boolean(identity) && proc.pid === identity.pid && Number.isSafeInteger(identity.ticks) && proc.ticks === identity.ticks
}

function isLinkedToFolder(entry, folder, within, processes, directPids, workers, folderRoots) {
  if (entry.paths.some((item) => within(item.path, folder))) return true
  const chain = ancestorChain(entry.meta, processes)
  if (chain.some((item) => folderRoots.some((identity) => matchesIdentity(item, identity)))) return true
  if (chain.slice(1).some((item) => directPids.has(item.pid))) return true
  return workers.some((worker) => (entry.meta.group > 1 && worker.group === entry.meta.group) || (entry.meta.session > 1 && worker.session === entry.meta.session))
}

function formatUnreadError(entries) {
  const names = entries.map((entry) => entry.meta?.command ? `${entry.pid} (${entry.meta.command})` : String(entry.pid))
  return `could not read process ${names.join(", ")}'s open files`
}

const running = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error.code === "EPERM" } }

/**
 * The live processes that have `file` open, as the system tells: lsof on macOS, the fd links under
 * /proc on Linux (this user's processes: another user's cannot be read). Rejects when that cannot
 * be told.
 */
export async function openedBy(file, { platform = process.platform, proc = "/proc", run = command } = {}) {
  if (platform !== "linux") {
    // lsof exits 1 when nothing has it open, or it does not exist.
    const listed = await run("lsof", ["-nP", "-Fp", "--", file]).catch((error) => { if (error.code === 1) return error.stdout ?? ""; throw error })
    return [...new Set(listed.split("\n").filter((line) => /^p\d+$/.test(line)).map((line) => Number(line.slice(1))))]
  }
  const real = await realpath(file).catch(() => file)
  const found = await eachProcess(proc, async (pid) => {
    const targets = await Promise.all((await patient(() => readdir(path.join(proc, pid, "fd"))).catch(otherwise([]))).map((fd) => readlink(path.join(proc, pid, "fd", fd)).catch(() => "")))
    return targets.includes(real) ? [Number(pid)] : []
  })
  return found.flat()
}

// Set by the launcher in a runtime's environment (src/cli.js): the runtime keeps every lock it holds
// visible as an open file (src/lock.js). An earlier NurelCode's runtime does not.
export const ANCHORS_VARIABLE = "NUREL_LOCK_ANCHORS"

/**
 * The NurelCode runtimes of this user working on `root`, as their environments say: the launcher
 * names the workspace (NUREL_WORKSPACE) and the launchers the runtime ends with (NUREL_LAUNCHER), and
 * every process the runtime starts inherits them, so an agent's or a terminal's command, which also
 * carries NURELCODE_SERVICE, is left out. Each { pid, launchers, anchors }, anchors telling one that
 * keeps the locks it holds visible (ANCHORS_VARIABLE). Rejects when the environments cannot be read.
 */
export async function workspaceRuntimes(root, { platform = process.platform, proc = "/proc", run = command, uid = process.getuid?.() } = {}) {
  const roots = new Set([root, await realpath(root).catch(() => root)])
  const environments = platform !== "linux"
    // ps -E shows the command, then the environment; a value may hold spaces, up to the next variable.
    ? (await run("ps", ["-E", "-ww", "-U", String(uid), "-o", "pid=,command="])).split("\n").map((line) => /^\s*(\d+)\s(.*)$/.exec(line)).filter(Boolean)
      .map((match) => ({ pid: Number(match[1]), variable: (name) => new RegExp(`(?:^|\\s)${escapeRegExp(name)}=(.*?)(?=\\s[A-Za-z_][A-Za-z0-9_]*=|$)`).exec(match[2])?.[1] }))
    : await eachProcess(proc, async (pid) => {
      const entries = (await patient(() => readFile(path.join(proc, pid, "environ"), "utf8")).catch(otherwise(""))).split("\0")
      return { pid: Number(pid), variable: (name) => entries.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1) }
    })
  return environments.filter((item) => roots.has(item.variable("NUREL_WORKSPACE")) && item.variable("NURELCODE_SERVICE") === undefined)
    .map((item) => ({ pid: item.pid, launchers: (item.variable("NUREL_LAUNCHER") ?? "").split(" ").filter(Boolean), anchors: item.variable(ANCHORS_VARIABLE) === "1" }))
}

// read(name) for each process folder of proc (its name is its pid), PROCESS_READERS at a time: their
// results, in the folder's order. The readers share one iterator, each taking the next process as it
// finishes one. A folder refused for the open-file limit is listed again after a pause (patient).
async function eachProcess(proc, read) {
  const names = (await patient(() => readdir(proc))).filter((name) => /^\d+$/.test(name))
  const queue = names.entries()
  const results = []
  const reader = async () => {
    for (const [index, name] of queue) results[index] = await read(name)
  }
  // The first rejection ends the look: the processes left in the queue are dropped, so no reader
  // takes another (each could wait out the limit's pauses again).
  await Promise.all(Array.from({ length: Math.min(PROCESS_READERS, names.length) }, () => reader().catch((error) => {
    Array.from(queue)
    throw error
  })))
  return results
}

// read(), tried again after each of LIMIT_PAUSES_MS while the open-file limit refuses it; its own
// rejection otherwise, or the limit's once the pauses are over.
function patient(read, pauses = LIMIT_PAUSES_MS) {
  return read().catch(async (error) => {
    if (!LIMIT_CODES.has(error.code) || !pauses.length) throw error
    await new Promise((resolve) => setTimeout(resolve, pauses[0]))
    return patient(read, pauses.slice(1))
  })
}

// A rejection's handler for an entry that may be unreadable (another user's, or one that ended): it
// stands for `value`, unless the open-file limit refused it, which tells nothing of the entry.
const otherwise = (value) => (error) => {
  if (LIMIT_CODES.has(error.code)) throw error
  return value
}

function command(file, args, env = {}, timeout = 15000) {
  // A minimal SSH or terminal PATH on macOS can omit /usr/sbin. Missing
  // lsof would keep other hosts waiting the entire database opening timeout.
  const options = { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout }
  return execute(file, args, options).catch((error) => {
    if (process.platform === "darwin" && file === "lsof" && error.code === "ENOENT")
      return execute("/usr/sbin/lsof", args, options)
    throw error
  }).then((result) => result.stdout)
}
