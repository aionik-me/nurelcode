import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { open, readFile, readdir, readlink, stat } from "node:fs/promises"
import path from "node:path"
import net from "node:net"
import timers from "node:timers/promises"

// The services view (/services): the TCP ports this user's processes listen on and the process
// behind each, read without root and without other programs' help beyond the system's own: on
// Linux /proc (the listening sockets in /proc/net/tcp and tcp6, their owners through each
// process's fd links), elsewhere lsof and ps. Each process says where it runs (its working
// folder), how long it has run and how much processor time it has used, what its standard output
// goes to, its ancestors, its process group and terminal, and the two markers NurelCode leaves in
// what it starts (src/services-plugin.js): SERVICE_VARIABLE, which names the project, the kind of
// start, the agent's session and tool call and the launch that ran it, and the runtime's
// NUREL_WORKSPACE, which every process the runtime starts inherits. A process whose environment
// cannot be read says so (hidden): macOS shows no other program the environment of its own
// programs (sh, sleep) or of a signed app that restricts it (Google Chrome and its helpers), so
// neither marker can be seen there.

export const SERVICE_VARIABLE = "NURELCODE_SERVICE"
const WORKSPACE_VARIABLE = "NUREL_WORKSPACE"
// The marker in the environment ps -E prints after the command (environmentOf).
const MARKER = new RegExp(`(?:^|\\s)${SERVICE_VARIABLE}=(\\S+)`)
// Linux counts a process's start and processor time in clock ticks: USER_HZ, 100 on every architecture it runs on.
const TICKS = 100
// Linux names the working folder of a process whose folder was removed "PATH (deleted)".
export const DELETED = / \(deleted\)$/

// The marker a process NurelCode starts carries: the project (a short hash of its real path, so
// the value has no spaces for ps to split), how it started (agent: an agent's Bash call; shell:
// a terminal's shell) and, for an agent, its session, tool call and the launch whose runtime ran
// it (owner: its launcher's "pid:start", src/signals.js). Without an owner it has the five fields
// NurelCode wrote before it named one, which earlier versions read too.
export function serviceMarker({ project, kind, session = "", call = "", owner = "" }) {
  return ["v1", projectKey(project), kind, session, call, ...owner ? [owner] : []].map(encodeURIComponent).join(":")
}

export function readMarker(value) {
  const parts = typeof value === "string" ? value.split(":").map(decoded) : []
  if (![5, 6].includes(parts.length) || parts.includes(undefined) || parts[0] !== "v1" || !/^[0-9a-f]{16}$/.test(parts[1])) return undefined
  return { project: parts[1], kind: parts[2], session: parts[3], call: parts[4], owner: parts[5] ?? "" }
}

// A value another program set may hold any bytes: a bad escape names nothing.
function decoded(part) {
  try {
    return decodeURIComponent(part)
  } catch {
    return undefined
  }
}

export function projectKey(root) {
  return createHash("sha256").update(root).digest("hex").slice(0, 16)
}

/**
 * Every TCP port this user's processes listen on, one entry per process and port: its addresses
 * and the process (pid, parent, command, working folder, start, uptime in whole seconds counted
 * down as ps's etime counts them, so the time it was read minus its uptime is never before the
 * process started, output files, markers, ancestors). `cache` (a Map) keeps Linux's socket owners
 * between calls, so a poll scans the fd links again only when a socket it has not seen appears.
 * Not `described`: only which process listens on which port, each process as the socket listing
 * names it (pid and command), without reading the processes themselves. `complete` rejects on Linux
 * when a listening socket of this user's has no process found for it (its fd links unreadable), for
 * a caller that would act on a listener being absent; otherwise such a socket is left out.
 */
export async function listServices({ platform = process.platform, proc = "/proc", run = runCommand, uid = process.getuid?.(), cache = new Map(), described = true, complete = false } = {}) {
  const listeners = platform === "linux" ? await procListeners(proc, uid, cache, complete) : lsofListeners(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-u", String(uid), "-Fpcftn"]))
  const pids = [...new Set(listeners.map((item) => item.pid))]
  if (!pids.length) return []
  const processes = !described ? new Map() : platform === "linux" ? await procProcesses(proc, pids) : await psProcesses(run, pids)
  const grouped = new Map()
  for (const item of listeners) {
    const key = `${item.pid}:${item.port}`
    const entry = grouped.get(key) ?? { pid: item.pid, port: item.port, addresses: [], process: processes.get(item.pid) ?? { pid: item.pid, name: item.command ?? "", command: item.command ?? "", ancestors: [], outputs: [] } }
    if (!entry.addresses.includes(item.address)) entry.addresses.push(item.address)
    grouped.set(key, entry)
  }
  return [...grouped.values()].sort((a, b) => a.port - b.port || a.pid - b.pid)
}

/**
 * Every process of this user whose environment carries this project's marker (`key`, its
 * projectKey), listening or not, described as listServices describes a listener's process. With
 * `within` (folders), also each process whose environment cannot be read (hidden) that works in
 * one of them, and every other hidden process of a process group listed so far whose leader has
 * gone or is listed itself: an agent's Bash call runs in a group of its own, whose leader, its
 * shell, ends with the call, while what the call sent to the background stays in that group.
 */
export async function markedProcesses(key, { within = [], platform = process.platform, proc = "/proc", run = runCommand, uid = process.getuid?.(), kill = process.kill } = {}) {
  const entries = platform === "linux" ? await procMarked(proc, key, uid, within.length > 0) : await psMarked(run, key, uid, within.length > 0)
  const marked = entries.filter((entry) => entry.marked)
  const inside = entries.filter((entry) => entry.hidden && within.some((folder) => entry.cwd && contains(folder, entry.cwd)))
  const listed = new Set([...marked, ...inside].map((entry) => entry.pid))
  const led = new Set([...marked, ...inside].map((entry) => entry.group).filter((group) => group > 1 && (listed.has(group) || !alive(group, kill))))
  const pids = [...new Set([...listed, ...entries.filter((entry) => entry.hidden && led.has(entry.group)).map((entry) => entry.pid)])]
  if (!pids.length) return []
  const processes = platform === "linux" ? await procProcesses(proc, pids) : await psProcesses(run, pids)
  // A process read again may have gone, or (its pid reused) be another one.
  return [...processes.values()].filter((item) => readMarker(item.marker)?.project === key || within.length > 0 && item.hidden)
}

/**
 * These processes (pids), each described as listServices describes a listener's process: its
 * command, working folder (cwd), marker, whether its environment is hidden, and the rest. One that
 * has gone is left out.
 */
export async function describeProcesses(pids, { platform = process.platform, proc = "/proc", run = runCommand } = {}) {
  return platform === "linux" ? procProcesses(proc, pids) : psProcesses(run, pids)
}

// macOS: this user's processes that carry the marker (ps -E shows the command, then the
// environment) and, when asked, those whose environment ps cannot show, whose ps -E line is their
// command alone, each with its process group and working folder.
async function psMarked(run, key, uid, hidden) {
  const [environments, plain] = await Promise.all([run("ps", ["-E", "-ww", "-U", String(uid), "-o", "pid=,command="]),
    run("ps", ["-ww", "-U", String(uid), "-o", "pid=,pgid=,command="])])
  const lines = new Map(environments.split("\n").map((line) => /^\s*(\d+)\s(.*)$/.exec(line)).filter(Boolean).map((match) => [Number(match[1]), match[2]]))
  const rows = plain.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line)).filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), group: Number(match[2]), command: match[3], hidden: lines.get(Number(match[1]))?.trim() === match[3].trim() }))
  const marked = rows.filter((row) => readMarker(MARKER.exec(environmentOf(lines.get(row.pid) ?? "", row.command))?.[1])?.project === key).map((row) => row.pid)
  if (!hidden) return marked.map((pid) => ({ pid, marked: true }))
  // Without their folders the hidden processes are only listed by their groups.
  const cwds = rows.some((row) => row.hidden) ? lsofFiles(await run("lsof", ["-nP", "-a", "-u", String(uid), "-d", "cwd", "-Ffn"]).catch(() => "")) : new Map()
  return rows.filter((row) => row.hidden || marked.includes(row.pid)).map((row) => ({ pid: row.pid, group: row.group, hidden: row.hidden, marked: marked.includes(row.pid), cwd: cwds.get(row.pid)?.cwd ?? "" }))
}

// What follows a process's command on its ps -E line: its environment, never its arguments, so a
// marker written into a command line is not taken for one. None when the line does not start
// with the command ps names apart (it changed between the two reads).
function environmentOf(line, command) {
  const text = line.trim()
  const named = command.trim()
  return named && text.startsWith(named) ? text.slice(named.length) : ""
}

/**
 * Whether the process identified by { pid, start } still listens on { host, port }. A share
 * checks this after connecting and before forwarding any bytes. Reads only that pid's start
 * and sockets: no command, environment, ancestry or project scan. Failed reads refuse it.
 * This is a current observation, not an atomic guarantee against a later socket transfer.
 */
export async function serviceListening(service, { platform = process.platform, proc = "/proc", run = runCommand } = {}) {
  if (!service.start || !Number.isSafeInteger(service.pid) || service.pid < 1 || !Number.isSafeInteger(service.port) || service.port < 1 || service.port > 65535 || !net.isIP(service.host ?? "")) return false
  const start = () => processStart(service.pid, { platform, proc, run })
  if (await start() !== service.start) return false
  return await ownsListener(service, { platform, proc, run }) && await start() === service.start
}

/**
 * The TCP listeners of this user's processes, each { pid, port, address, command, own }: own when
 * its process is in the process group `leader` leads, or descends from that leader. A command
 * NurelCode runs leads a group of its own (src/team-command.js), so its servers are told apart from
 * every other program's. A listener whose process cannot be found is left out, and one whose
 * process the process table read with them misses is not own; rejects when the listeners or the
 * processes' parents cannot be read, so no caller takes a listener it cannot place for a command's.
 */
export async function commandListeners(leader, { platform = process.platform, proc = "/proc", run = runCommand, uid = process.getuid?.() } = {}) {
  const linux = platform === "linux"
  const [listeners, table] = await Promise.all([
    linux ? procListeners(proc, uid, new Map(), false) : run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-u", String(uid), "-Fpcftn"]).then(lsofListeners),
    linux ? new Map() : run("ps", ["-ax", "-o", "pid=,ppid=,pgid="]).then((text) => new Map(text.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)).filter(Boolean)
      .map((match) => [Number(match[1]), { ppid: Number(match[2]), group: Number(match[3]) }])))])
  // On Linux each process's stat names its parent, its group and its name (after the name: state, parent, group).
  const family = async (pid) => {
    if (!linux) return table.get(pid)
    const text = await readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => "")
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
    return text.lastIndexOf(")") < 0 ? undefined : { name: text.slice(text.indexOf("(") + 1, text.lastIndexOf(")")), ppid: Number(fields[1]), group: Number(fields[2]) }
  }
  return Promise.all(listeners.map(async (item) => {
    const self = await family(item.pid)
    const own = Boolean(self) && (self.group === leader || (await lineage(self.ppid, async (pid) => (await family(pid))?.ppid ?? 0)).includes(leader))
    return { pid: item.pid, port: item.port, address: item.address, command: item.command ?? self?.name ?? "", own }
  }))
}

async function ownsListener(service, { platform, proc, run }) {
  const address = (value) => value === "0.0.0.0" || value === "::" || value.replace(/^::ffff:/, "") === service.host.replace(/^::ffff:/, "")
  if (platform !== "linux") return lsofListeners(await run("lsof", ["-nP", "-a", "-p", String(service.pid), `-iTCP:${service.port}`, "-sTCP:LISTEN", "-Fpcftn"]).catch(() => ""))
    .some((item) => item.pid === service.pid && item.port === service.port && address(item.address))
  const inodes = new Set((await Promise.all(["tcp", "tcp6"].map((name) => readFile(path.join(proc, "net", name), "utf8").catch(() => "")))).flatMap(procNetListeners)
    .filter((item) => item.port === service.port && address(item.address)).map((item) => item.inode))
  if (!inodes.size) return false
  return (await Promise.all((await readdir(path.join(proc, String(service.pid), "fd")).catch(() => [])).map((fd) => readlink(path.join(proc, String(service.pid), "fd", fd)).catch(() => ""))))
    .some((target) => inodes.has(Number(/^socket:\[(\d+)\]$/.exec(target)?.[1])))
}

async function processStart(pid, { platform, proc, run }) {
  if (platform !== "linux") return (await run("ps", ["-o", "lstart=", "-p", String(pid)]).catch(() => "")).trim().replace(/\s+/g, " ") || undefined
  const text = await readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => "")
  return text.lastIndexOf(")") < 0 ? undefined : text.slice(text.lastIndexOf(")") + 2).trim().split(/\s+/)[19]
}

/**
 * Stops a service's process, only when it is still the process that was listed (the same start)
 * and `allowed(process)` (it may answer a promise) says NurelCode or its agents started it: TERM,
 * then KILL after `graceMs` if it is still there. Both are asked again before KILL, of the process
 * as it is then: one that moved to another folder or project after TERM, or that is no longer what
 * it was chosen for, is not killed. Right before each signal, after whatever `allowed` took, the
 * pid's start and state are looked at once more: a pid another process took meanwhile, or whose
 * process exited, gets no signal. A process that exits on its own along the way has stopped,
 * however its exit shows: a signal answered ESRCH (it exited between its check and the signal), an
 * exited process awaiting its parent, or a read of it that failed while the pid is no process at
 * all (ps exits 1 for a process that exits as it reads). Resolves { stopped, forced } (gone: it had
 * exited before TERM), { stopped: false, refused: true } when KILL was withheld; refuses with an
 * Error when TERM is, or when a read fails or a signal is refused (EPERM) for a process that may
 * still run.
 */
export async function stopService(service, options) {
  const [result] = await stopServices([service], options)
  if (result.error) throw result.error
  return result
}

/**
 * Stops several services' processes as stopService stops one, each judged on its own, with the
 * reads they need made once for all of them: one read of every process before TERM and one of those
 * still there before KILL, and one look at their starts and states right before each round of
 * signals. `allowed(process, service)`. Resolves one result per service, in order: stopService's,
 * or { error } where stopService refuses.
 */
export async function stopServices(services, { allowed, graceMs = 3000, platform = process.platform, proc = "/proc", run = runCommand, kill = process.kill } = {}) {
  const system = { platform, proc, run, kill }
  const termed = await escalate(services, "SIGTERM", allowed, system)
  // A process that leaves after TERM has stopped; with no grace, the read before KILL tells.
  const grace = { pending: termed.flatMap((evidence, index) => evidence.signalled ? [index] : []) }
  const deadline = Date.now() + graceMs
  while (grace.pending.length && Date.now() < deadline) {
    await timers.setTimeout(100)
    grace.pending = grace.pending.filter((index) => alive(services[index].pid, kill))
  }
  const killed = await escalate(grace.pending.map((index) => services[index]), "SIGKILL", allowed, system)
  if (killed.some((evidence) => evidence.signalled)) await timers.setTimeout(200)
  const outlived = await stillRunning(grace.pending.filter((_, index) => killed[index].signalled).map((index) => services[index]), system)
  return termed.map((evidence, index) => {
    if (!evidence.signalled) return untermed(evidence, services[index])
    if (!grace.pending.includes(index)) return { stopped: true, forced: false }
    const later = killed[grace.pending.indexOf(index)]
    if (later.signalled) return { stopped: !outlived.has(services[index].pid), forced: true }
    if (later.state === "gone") return { stopped: true, forced: false }
    return later.error ? { error: later.error } : { stopped: false, forced: false, refused: true }
  })
}

// What a stop that sent no TERM resolves: the process had gone, or why it was not signalled.
function untermed(evidence, service) {
  if (evidence.state === "gone") return { stopped: true, forced: false, gone: true }
  return { error: evidence.error ?? new Error(`pid ${service.pid} was not started by NurelCode or its agents for this project; stop it where it runs`) }
}

/**
 * One round of `name` to the services' processes, each sent it on the evidence of its identity: its
 * pid, start and state (live: still the process listed; gone: no process, an exited one awaiting its
 * parent, or another process that took its pid; unknown: it cannot be told) and whether it is still
 * its owner's (owned: `allowed` asked of it as one read of all of them shows it). Just before the
 * signals the identities are looked at once more, for all of them at once, after whatever `allowed`
 * took: only a process still live then gets it. Resolves that evidence for each service, with
 * signalled, or the error that kept it from a signal.
 */
async function escalate(services, name, allowed, system) {
  if (!services.length) return []
  const pids = services.map((service) => service.pid)
  const listed = await (system.platform === "linux" ? procProcesses(system.proc, pids) : psProcesses(system.run, pids)).catch((error) => error)
  const judged = await Promise.all(services.map(async (service) => {
    const current = listed instanceof Error ? undefined : listed.get(service.pid)
    if (!current) return unseen(service.pid, listed, system.kill)
    if (current.start !== service.process.start) return { state: "gone" }
    return Promise.resolve().then(() => allowed(current, service)).then((answer) => ({ state: "live", owned: Boolean(answer) }), (error) => ({ state: "live", owned: false, error }))
  }))
  const looked = services.filter((_, index) => judged[index].state === "live").map((service) => service.pid)
  const seen = looked.length ? await identities(looked, system).catch((error) => error) : new Map()
  // Nothing is awaited from here to the signals: each goes on the identity just looked at.
  return services.map((service, index) => {
    if (judged[index].state !== "live") return judged[index]
    const identity = seen instanceof Error ? undefined : seen.get(service.pid)
    const now = !identity ? unseen(service.pid, seen, system.kill)
      : identity.start !== service.process.start || /^[ZXx]/.test(identity.state) ? { state: "gone" } : { state: "live" }
    if (now.state !== "live") return now
    if (!judged[index].owned || judged[index].error) return judged[index]
    return { ...judged[index], ...send(service.pid, name, system.kill) }
  })
}

// A pid a read did not show (it failed, or left it out): gone only when the system says it is no
// process (ESRCH); else unknown, with the read's error.
function unseen(pid, read, kill) {
  if (exited(pid, kill)) return { state: "gone" }
  return { state: "unknown", error: read instanceof Error ? read : new Error(`pid ${pid} could not be read`) }
}

// Sends `name` to pid: signalled, or gone when the pid is no process (ESRCH: it exited since it was
// looked at). Any other refusal (EPERM) is its error.
function send(pid, name, kill) {
  try {
    kill(pid, name)
    return { signalled: true }
  } catch (error) {
    return error.code === "ESRCH" ? { state: "gone" } : { error }
  }
}

// The pids of these killed processes that still run: present, and looked at once for all of them,
// neither exited (awaiting their parents) nor another process. One that cannot be told still runs.
async function stillRunning(services, system) {
  const present = services.filter((service) => alive(service.pid, system.kill))
  if (!present.length) return new Set()
  const seen = await identities(present.map((service) => service.pid), system).catch(() => new Map())
  return new Set(present.filter((service) => {
    const identity = seen.get(service.pid)
    return identity ? identity.start === service.process.start && !/^[ZXx]/.test(identity.state) : !exited(service.pid, system.kill)
  }).map((service) => service.pid))
}

// The start and state of each pid, as one look sees them, the start as the full reads give it (ps's
// lstart, or /proc stat's ticks): one ps for all of them, or each /proc stat. A pid it did not find
// is left out; ps fails when it finds none of them.
async function identities(pids, { platform, proc, run }) {
  if (platform !== "linux") return new Map((await run("ps", ["-o", "pid=,stat=,lstart=", "-p", pids.join(",")])).split("\n")
    .map((line) => /^\s*(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*$/.exec(line)).filter(Boolean)
    .map((match) => [Number(match[1]), { state: match[2], start: match[3].replace(/\s+/g, " ") }]))
  return new Map((await Promise.all(pids.map(async (pid) => {
    const text = await readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => "")
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
    return text.lastIndexOf(")") < 0 ? [] : [[pid, { state: fields[0], start: fields[19] }]]
  }))).flat())
}

// Whether the system says pid is no process (ESRCH). A live one, or one it will not say (EPERM, any
// other error), has not been shown to have exited.
function exited(pid, kill) {
  try {
    kill(pid, 0)
    return false
  } catch (error) {
    return error.code === "ESRCH"
  }
}

// The last lines of a file a service writes its output to, at most `bytes` from its end.
export async function readTail(file, { lines = 40, bytes = 16384 } = {}) {
  const handle = await open(file, "r")
  try {
    const size = (await handle.stat()).size
    const length = Math.min(size, bytes)
    const read = await handle.read(Buffer.alloc(length), 0, length, size - length)
    const text = read.buffer.toString("utf8", 0, read.bytesRead)
    return text.split(/\r?\n/).slice(size > length ? 1 : 0).filter((line, index, all) => index < all.length - 1 || line).slice(-lines)
  } finally {
    await handle.close()
  }
}

/**
 * lsof's field output (-F pcftn): p a process, c its command, f a file descriptor, t its type
 * (IPv4, IPv6), n its address. A listener's name is ADDRESS:PORT, * for every address.
 */
export function lsofListeners(text) {
  const found = []
  const state = { pid: undefined, command: undefined, family: undefined }
  for (const line of text.split("\n")) {
    const field = line[0]
    const value = line.slice(1)
    if (field === "p") Object.assign(state, { pid: Number(value), command: undefined, family: undefined })
    if (field === "c") state.command = value
    if (field === "f") state.family = undefined
    if (field === "t") state.family = value
    if (field !== "n" || !Number.isSafeInteger(state.pid)) continue
    const match = /^(.*):(\d+)$/.exec(value)
    if (!match || match[2] === "0") continue
    const host = match[1].replace(/^\[|\]$/g, "")
    found.push({ pid: state.pid, command: state.command, port: Number(match[2]), address: host === "*" ? (state.family === "IPv6" ? "::" : "0.0.0.0") : host })
  }
  return found
}

/**
 * /proc/net/tcp or tcp6: each listening socket (state 0A) with its address, port, owner's uid and
 * inode. Addresses are hex in the kernel's byte order: each 32-bit word little-endian.
 */
export function procNetListeners(text) {
  return text.split("\n").slice(1).flatMap((line) => {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 10 || fields[3] !== "0A") return []
    const [hex, port] = fields[1].split(":")
    return [{ address: kernelAddress(hex), port: parseInt(port, 16), uid: Number(fields[7]), inode: Number(fields[9]) }]
  })
}

function kernelAddress(hex) {
  const bytes = Buffer.from(hex.match(/.{8}/g).map((word) => word.match(/../g).reverse().join("")).join(""), "hex")
  if (bytes.length === 4) return [...bytes].join(".")
  // An IPv4 client of an IPv6 socket shows as ::ffff:a.b.c.d.
  if (bytes.subarray(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return `::ffff:${[...bytes.subarray(12)].join(".")}`
  const groups = Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16))
  // The longest run of two or more zero groups becomes :: (RFC 5952).
  const run = groups.reduce((best, group, index) => {
    if (group !== "0") return best
    const start = index > 0 && groups[index - 1] === "0" ? best.current : index
    const length = index - start + 1
    return { current: start, start: length > best.length ? start : best.start, length: Math.max(best.length, length) }
  }, { current: 0, start: -1, length: 0 })
  if (run.length < 2) return groups.join(":")
  return `${groups.slice(0, run.start).join(":")}::${groups.slice(run.start + run.length).join(":")}`
}

/**
 * Which process owns each socket inode, from the fd links of this user's processes under `proc`
 * (another user's are not readable, and are skipped): socket:[INODE] -> pid.
 */
export async function socketOwners(proc, inodes) {
  const wanted = new Set(inodes)
  const owners = new Map()
  const pids = (await readdir(proc).catch(() => [])).filter((name) => /^\d+$/.test(name))
  await Promise.all(pids.map(async (pid) => {
    const folder = path.join(proc, pid, "fd")
    const fds = await readdir(folder).catch(() => [])
    for (const fd of fds) {
      const target = await readlink(path.join(folder, fd)).catch(() => "")
      const inode = Number(/^socket:\[(\d+)\]$/.exec(target)?.[1])
      // A socket a forked worker shares with its parent goes to the lower pid, so each poll agrees.
      if (wanted.has(inode) && !(owners.get(inode) < Number(pid))) owners.set(inode, Number(pid))
    }
  }))
  return owners
}

// A table that cannot be read rejects, so no caller mistakes it for nothing listening (Android hides
// them from apps); only tcp6 may be missing, on a system without IPv6.
async function procListeners(proc, uid, cache, complete) {
  const readTables = async () => (await Promise.all(["tcp", "tcp6"].map((name) => readFile(path.join(proc, "net", name), "utf8").catch((error) => {
    if (name === "tcp6" && error.code === "ENOENT") return ""
    throw error
  })))).flatMap(procNetListeners).filter((item) => uid === undefined || item.uid === uid)
  const sockets = await readTables()
  // A socket seen before keeps its owner while that process lives; any other scans the fd links.
  const known = await Promise.all(sockets.map(async (item) => cache.has(item.inode) && await stat(path.join(proc, String(cache.get(item.inode)))).then(() => true, () => false)))
  if (known.some((ok) => !ok)) {
    const owners = await socketOwners(proc, sockets.map((item) => item.inode))
    cache.clear()
    owners.forEach((pid, inode) => cache.set(inode, pid))
  }
  // A listener that closed between the table read and the fd scan has no fd left to find; re-read
  // the tables once so only a socket still listening without a readable owner fails a complete read.
  const active = complete && sockets.some((item) => !cache.has(item.inode))
    ? await readTables().then((again) => {
      const listed = new Set(again.map((item) => item.inode))
      return sockets.filter((item) => listed.has(item.inode))
    })
    : sockets
  const unowned = active.find((item) => !cache.has(item.inode))
  if (complete && unowned) throw new Error(`no process was found listening on port ${unowned.port}: its file descriptors cannot be read`)
  return active.filter((item) => cache.has(item.inode)).map((item) => ({ pid: cache.get(item.inode), port: item.port, address: item.address }))
}

// This user's processes under `proc` whose environment holds this project's marker and, when
// asked, those whose environment cannot be read (a program that made itself undumpable), each with
// its process group and working folder; another user's environment is not readable anyway, unless
// NurelCode runs as root.
async function procMarked(proc, key, uid, hidden) {
  const pids = (await readdir(proc).catch(() => [])).filter((name) => /^\d+$/.test(name))
  const entries = await Promise.all(pids.map(async (pid) => {
    const owner = await stat(path.join(proc, pid)).then((info) => info.uid, () => undefined)
    if (uid !== undefined && owner !== uid) return undefined
    const environ = await readFile(path.join(proc, pid, "environ"), "utf8").catch(() => undefined)
    const entry = environ?.split("\0").find((item) => item.startsWith(`${SERVICE_VARIABLE}=`))
    const marked = readMarker(entry?.slice(SERVICE_VARIABLE.length + 1))?.project === key
    if (!marked && (!hidden || environ !== undefined)) return undefined
    const [status, cwd] = await Promise.all([readFile(path.join(proc, pid, "stat"), "utf8").catch(() => ""), readlink(path.join(proc, pid, "cwd")).catch(() => "")])
    return { pid: Number(pid), marked, hidden: environ === undefined, cwd, group: Number(status.slice(status.lastIndexOf(")") + 2).split(" ")[2]) }
  }))
  return entries.filter(Boolean)
}

async function procProcesses(proc, pids) {
  const uptime = Number((await readFile(path.join(proc, "uptime"), "utf8").catch(() => "0")).split(" ")[0])
  const status = async (pid) => {
    const text = await readFile(path.join(proc, String(pid), "stat"), "utf8").catch(() => "")
    const close = text.lastIndexOf(")")
    if (close < 0) return undefined
    const fields = text.slice(close + 2).split(" ")
    // After the name: state, parent, process group, session, terminal (0: none), ..., user and system time, ..., start.
    return { name: text.slice(text.indexOf("(") + 1, close), ppid: Number(fields[1]), group: Number(fields[2]), terminal: fields[4] === "0" ? "" : fields[4],
      cpu: (Number(fields[11]) + Number(fields[12])) / TICKS, start: fields[19] }
  }
  const entries = await Promise.all(pids.map(async (pid) => {
    const own = await status(pid)
    if (!own) return undefined
    const folder = path.join(proc, String(pid))
    const [cmdline, cwd, environ, outputs, executable] = await Promise.all([
      readFile(path.join(folder, "cmdline"), "utf8").catch(() => ""),
      readlink(path.join(folder, "cwd")).catch(() => ""),
      readFile(path.join(folder, "environ"), "utf8").catch(() => undefined),
      Promise.all(["1", "2"].map((fd) => readlink(path.join(folder, "fd", fd)).catch(() => ""))),
      // Node can leave the main thread's label in stat instead of the service name.
      ["MainThread", "node-MainThread"].includes(own.name) ? readlink(path.join(folder, "exe")).catch(() => "") : "",
    ])
    const env = Object.fromEntries((environ ?? "").split("\0").filter(Boolean).map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]))
    const ancestors = await lineage(own.ppid, async (parent) => (await status(parent))?.ppid ?? 0)
    return [pid, { pid, ppid: own.ppid, name: path.basename(executable) || own.name, command: cmdline.split("\0").filter(Boolean).join(" ") || own.name, cwd, start: own.start,
      uptime: Math.max(0, Math.floor(uptime - Number(own.start) / TICKS)), outputs: outputFiles(outputs), marker: env[SERVICE_VARIABLE], workspace: env[WORKSPACE_VARIABLE], ancestors,
      group: own.group, terminal: own.terminal, cpu: own.cpu, hidden: environ === undefined }]
  }))
  return new Map(entries.filter(Boolean))
}

// ps and lsof name the rest: every process's parent (for ancestors), process group, terminal ("??":
// none), processor time and executable, each listener's start, uptime and command, its environment
// (ps -E: the command followed by it, for this user's programs that macOS lets ps read; the command
// alone otherwise) and its working folder and output files.
async function psProcesses(run, pids) {
  const list = pids.join(",")
  const [table, details, environment, files] = await Promise.all([
    run("ps", ["-ax", "-o", "pid=,ppid=,pgid=,tty=,time=,comm="]),
    run("ps", ["-ww", "-o", "pid=,ppid=,lstart=,etime=,command=", "-p", list]),
    run("ps", ["-E", "-ww", "-o", "pid=,command=", "-p", list]).catch(() => ""),
    run("lsof", ["-nP", "-a", "-p", list, "-d", "cwd,1,2", "-Fftn"]).catch(() => ""),
  ])
  const rows = new Map(table.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line)).filter(Boolean).map((match) => [Number(match[1]),
    { ppid: Number(match[2]), group: Number(match[3]), terminal: ["??", "-"].includes(match[4]) ? "" : match[4], cpu: clockSeconds(match[5]), executable: (match[6] ?? "").trim() }]))
  const environments = new Map(environment.split("\n").map((line) => /^\s*(\d+)\s(.*)$/.exec(line)).filter(Boolean).map((match) => [Number(match[1]), match[2]]))
  const opened = lsofFiles(files)
  return new Map(await Promise.all(psDetails(details).map(async (entry) => {
    const line = environments.get(entry.pid) ?? ""
    const env = environmentOf(line, entry.command)
    const row = rows.get(entry.pid)
    const ancestors = await lineage(entry.ppid, (parent) => rows.get(parent)?.ppid ?? 0)
    // An app's executable may have spaces in its path (Google Chrome): its name is the executable's
    // when the command starts with it, else the command's first word (a title the program set).
    const name = path.basename(row?.executable && (entry.command === row.executable || entry.command.startsWith(`${row.executable} `)) ? row.executable : entry.command.split(" ")[0] ?? "")
    return [entry.pid, { ...entry, name, cwd: opened.get(entry.pid)?.cwd ?? "", outputs: outputFiles(opened.get(entry.pid)?.outputs ?? []),
      marker: MARKER.exec(env)?.[1],
      // Its value may hold spaces: it runs to the next variable.
      workspace: new RegExp(`(?:^|\\s)${WORKSPACE_VARIABLE}=(.*?)(?=\\s[A-Za-z_][A-Za-z0-9_]*=|$)`).exec(env)?.[1], ancestors,
      group: row?.group, terminal: row?.terminal ?? "", cpu: row?.cpu ?? 0, hidden: line !== "" && line.trim() === entry.command }]
  })))
}

// A time as ps writes it, [[DD-]HH:]MM:SS[.ss] (its processor time counts minutes past 59), in seconds.
function clockSeconds(text) {
  const [clock, days] = text.split("-").reverse()
  return clock.split(":").map(Number).reduce((total, value) => total * 60 + value, 0) + Number(days ?? 0) * 86400
}

/**
 * ps -o pid=,ppid=,lstart=,etime=,command= (LC_ALL=C): lstart is five words (Mon Oct 20 10:00:00
 * 2026) and names the process's start; etime is [[DD-]HH:]MM:SS.
 */
export function psDetails(text) {
  return text.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\S+)\s+(.*)$/.exec(line)).filter(Boolean).map((match) => {
    return { pid: Number(match[1]), ppid: Number(match[2]), start: match[3].replace(/\s+/g, " "), uptime: clockSeconds(match[4]), command: match[5].trim() }
  })
}

// lsof -Fftn over a process list: its working folder (fd cwd) and the files fds 1 and 2 write to.
function lsofFiles(text) {
  const files = new Map()
  const state = { pid: undefined, fd: undefined, type: undefined }
  for (const line of text.split("\n")) {
    const value = line.slice(1)
    if (line[0] === "p") state.pid = Number(value)
    if (line[0] === "f") Object.assign(state, { fd: value, type: undefined })
    if (line[0] === "t") state.type = value
    if (line[0] !== "n" || !Number.isSafeInteger(state.pid)) continue
    const entry = files.get(state.pid) ?? { cwd: "", outputs: [] }
    if (state.fd === "cwd") entry.cwd = value
    if ((state.fd === "1" || state.fd === "2") && state.type === "REG") entry.outputs.push(value)
    files.set(state.pid, entry)
  }
  return files
}

// A process's parents up to init, nearest first (at most 64, a loop ends it).
async function lineage(pid, parentOf, seen = []) {
  if (pid <= 1 || seen.length >= 64 || seen.includes(pid)) return seen
  return lineage(await parentOf(pid), parentOf, [...seen, pid])
}

// Whether `file` is `folder` or inside it; Linux's name for a removed folder is its old path.
export function contains(folder, file) {
  const relative = path.relative(folder, file.replace(DELETED, ""))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

// Files a process writes its output to: absolute paths of regular files, not terminals or pipes.
function outputFiles(targets) {
  return [...new Set(targets.filter((target) => target.startsWith("/") && !target.startsWith("/dev/") && !/ \(deleted\)$/.test(target)))]
}

function alive(pid, kill) {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => execFile(command, args, { encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
    // lsof exits 1 when it finds nothing: its output is still the answer.
    (error, stdout) => error && !(command === "lsof" && error.code === 1) ? reject(error) : resolve(stdout)))
}
