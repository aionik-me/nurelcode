import { execFile } from "node:child_process"
import { readdir, readFile, realpath } from "node:fs/promises"
import { freemem, totalmem } from "node:os"
import { promisify } from "node:util"
import { contains, describeProcesses, markedProcesses, projectKey, readMarker } from "./services.js"
import { LAUNCHER_VARIABLE } from "./signals.js"

// Keeps one runaway command from taking the machine down. Agent commands, setups and test gates all
// run as descendants of this NurelCode runtime process; every few seconds the guard sums the memory
// of each of their process groups and stops a group over its cap (SIGTERM, then SIGKILL), and on
// Linux it stops the largest group when the whole machine runs low. A test that looped forever once
// filled a node's memory until it stopped answering SSH. It looks only while a command runs: each
// command's start wakes it (commandStarted), and it sleeps once no process group but the runtime's
// own runs under the runtime. Looking every 3 s regardless started a whole-machine ps on macOS about
// 1,200 times an hour in an idle runtime. A process in the runtime's own group (an MCP server) is
// judged on its own; what an agent's call sent to the background and outlived it (cmd &, nohup,
// reparented to init) is found by its call's marker (src/services.js) and judged too, looked for
// every 10 s while it runs (strayMs).

const run = promisify(execFile)
// strayMs: how often the guard looks while only strays of its agents run outside the runtime; it reads
// every process's environment to find them at a third of that rate.
export const GUARD_DEFAULTS = { capShare: 0.5, lowShare: 0.05, intervalMs: 3000, graceMs: 3000, strayMs: 10000 }
// The commands stopped in the last STOP_KEPT_MS, until whoever ran them is told (takeStops).
const STOP_KEPT_MS = 10 * 60000
const stops = []

// What the guard judges among `root`'s descendants, from a process table ({ pid, ppid, pgid, rss }
// with rss in bytes), with `strays` (processes of this launch's agents no longer under root): each
// process group but root's own, with its pids and their memory summed, and each process in root's
// own group (an MCP server the runtime started) on its own, never root. target: what a stop
// signals, the group (-pgid) or the one process; leader: the process whose command names it.
export function commandGroups(table, root, strays = []) {
  const children = Map.groupBy(table, (entry) => entry.ppid)
  const descendants = []
  const visit = (pid) => (children.get(pid) ?? []).forEach((entry) => { descendants.push(entry); visit(entry.pid) })
  visit(root)
  const rootGroup = table.find((entry) => entry.pid === root)?.pgid
  const known = new Set(descendants.map((entry) => entry.pid))
  const groups = new Map()
  for (const entry of [...descendants, ...strays.filter((item) => !known.has(item.pid) && item.pid !== root)].filter((item) => item.pgid > 1)) {
    const alone = entry.pgid === rootGroup
    const target = alone ? entry.pid : -entry.pgid
    const group = groups.get(target) ?? { pgid: entry.pgid, target, leader: alone ? entry.pid : entry.pgid, rss: 0, pids: [] }
    group.rss += entry.rss
    group.pids.push(entry.pid)
    groups.set(target, group)
  }
  return [...groups.values()]
}

// What to stop of those groups, with the machine's memory: each over `cap`, and when available memory
// is under `low`, the largest remaining group. Each entry says why.
export function guardDecision(groups, { cap, available, low }) {
  const over = groups.filter((group) => group.rss > cap).map((group) => ({ ...group, reason: "cap" }))
  const rest = groups.filter((group) => group.rss <= cap).sort((a, b) => b.rss - a.rss)
  const pressure = available !== undefined && available < low && rest.length ? [{ ...rest[0], reason: "low" }] : []
  return [...over, ...pressure]
}

// The processes the guard judges: on Linux root and its descendants from /proc (no process
// started), found through each thread's children list, so a look reads the runtime's own few dozen
// small files instead of every process on the machine; every process where the kernel keeps no
// children lists. ps elsewhere.
export async function processTable(platform = process.platform, root = process.pid) {
  if (platform === "linux") return await descendants(root) ?? (await Promise.all((await readdir("/proc").catch(() => []))
    .filter((name) => /^\d+$/.test(name)).map((pid) => procEntry(Number(pid))))).filter(Boolean)
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,pgid=,rss="], { maxBuffer: 16 * 1024 * 1024, timeout: 15000 })
  return stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter((values) => values.length === 4 && values.every(Number.isFinite))
    .map(([pid, ppid, pgid, rss]) => ({ pid, ppid, pgid, rss: rss * 1024 }))
}

async function descendants(root) {
  const table = []
  const queue = [root]
  while (queue.length) {
    const pid = queue.shift()
    const entry = await procEntry(pid)
    if (!entry) continue
    table.push(entry)
    const threads = await readdir(`/proc/${pid}/task`).catch(() => [])
    const lists = await Promise.all(threads.map((tid) => readFile(`/proc/${pid}/task/${tid}/children`, "utf8").catch(() => undefined)))
    if (pid === root && lists.every((list) => list === undefined)) return undefined
    queue.push(...lists.flatMap((list) => (list ?? "").split(" ").filter(Boolean).map(Number)))
  }
  return table
}

async function procEntry(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined)
  if (!stat) return undefined
  // The command name may hold spaces and parentheses: fields resume after the last ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  return { pid, ppid: Number(fields[1]), pgid: Number(fields[2]), rss: Number(fields[21]) * await pageBytes() }
}

// The size of a memory page, which /proc/PID/stat counts resident memory in: 4 KB on most machines, 16
// or 64 KB on some arm64 kernels (Asahi, some servers), where taking it for 4 KB under-read memory
// 4-16 times and the cap almost never stopped a command. Asked once; 4096 when getconf cannot tell.
export function pageBytes(getconf = "getconf") {
  if (!pages.has(getconf)) pages.set(getconf, new Promise((resolve) => execFile(getconf, ["PAGESIZE"], { timeout: 5000, maxBuffer: 4096 }, (error, stdout) => {
    const size = Number(String(stdout ?? "").trim())
    resolve(!error && Number.isSafeInteger(size) && size >= 4096 ? size : 4096)
  })))
  return pages.get(getconf)
}

const pages = new Map()

// Available memory where the system reports it (Linux MemAvailable); undefined elsewhere, where free
// memory leaves out reclaimable caches and would read as pressure all the time.
export async function availableMemory(platform = process.platform) {
  if (platform !== "linux") return undefined
  const info = await readFile("/proc/meminfo", "utf8").catch(() => "")
  const kilobytes = Number(/^MemAvailable:\s+(\d+)/m.exec(info)?.[1])
  return Number.isFinite(kilobytes) ? kilobytes * 1024 : freemem()
}

// Runs the guard for this process until stop(). onStop(group, reason) is told of each group stopped,
// with the command line its leader ran (group.command) and its processes (group.processes, described
// by src/services.js: each one's marker and working folder among the rest), read before the stop: a
// process that exits on SIGTERM shows only its bare name in parentheses, or nothing, once it is
// stopped. Each stop is kept, with its reason (why), for whoever ran it (takeStops) before the signal,
// so the agent's own result for the stopped call already finds it.
export function startMemoryGuard({ root = process.pid, settings = GUARD_DEFAULTS, onStop = () => {}, table = processTable, memory = availableMemory, total = totalmem(),
  project, owner = (process.env[LAUNCHER_VARIABLE] ?? "").split(" ").at(-1), marked = markedProcesses } = {}) {
  const cap = Math.floor(total * settings.capShare)
  const low = Math.floor(total * settings.lowShare)
  const strayMs = settings.strayMs ?? GUARD_DEFAULTS.strayMs
  const stopping = new Set()
  // strays: the processes ({ pid, pgid }) of this launch's agents last found, looked for at most every
  // three strayMs (a look reads every process's environment), each look reading their memory anew.
  const state = { timer: undefined, wokenAt: 0, stopped: false, strays: [], strayedAt: 0 }
  // What an agent's call of this launch sent to the background (cmd &, nohup) and outlived its shell
  // is no longer under the runtime: found by the marker its call gave it (src/services.js) naming this
  // project and this launch, with its process group and memory. One whose pid now names a process of
  // another group has gone.
  const strays = async (listed, now) => {
    if (project && owner && (now || Date.now() - state.strayedAt >= 3 * strayMs)) {
      state.strayedAt = Date.now()
      const found = (await marked(projectKey(await realpath(project).catch(() => project))).catch(() => [])).filter((item) => readMarker(item.marker)?.owner === owner)
      state.strays = found.map((item) => ({ pid: item.pid, pgid: undefined }))
    }
    const entries = (await Promise.all(state.strays.map(async (known) => {
      const entry = listed.find((item) => item.pid === known.pid) ?? await procEntry(known.pid)
      return entry && (known.pgid === undefined || entry.pgid === known.pgid) ? entry : undefined
    }))).filter(Boolean)
    state.strays = entries.map((entry) => ({ pid: entry.pid, pgid: entry.pgid }))
    return entries
  }
  // true while a command runs under the runtime, "strays" while only strays of its agents run
  // elsewhere, once each group over its cap is stopped; false when nothing runs, after one more look
  // for strays (a command that just ended may have left one). The runtime's own group's processes are
  // judged at each look but keep no look going: an MCP server lives as long as the runtime. A table
  // that cannot be read tells nothing, so the guard looks again.
  const tick = async () => {
    const listed = await table(process.platform, root).catch(() => undefined)
    if (!listed) return true
    const under = commandGroups(listed, root).some((group) => group.target < 0)
    const found = await strays(listed, !under && !state.strays.length)
    const groups = commandGroups(listed, root, found)
    if (!groups.length) return false
    const decision = guardDecision(groups, { cap, available: await memory().catch(() => undefined), low })
    for (const group of decision.filter((item) => !stopping.has(item.target))) {
      stopping.add(group.target)
      const processes = [...(await describeProcesses(group.pids).catch(() => new Map())).values()]
      const stop = { ...group, command: processes.find((item) => item.pid === group.leader)?.command ?? "", processes, at: Date.now(), why: group.reason === "cap"
        ? `used ${gigabytes(group.rss)} of memory, over the ${gigabytes(cap)} one command may use`
        : `was the largest command while the machine had ${gigabytes(low)} or less memory left` }
      stops.splice(0, stops.length, ...stops.filter((item) => stop.at - item.at < STOP_KEPT_MS), stop)
      signal(group.target, "SIGTERM")
      killing.add(group.target)
      setTimeout(() => {
        killing.delete(group.target)
        signal(group.target, "SIGKILL")
        stopping.delete(group.target)
      }, settings.graceMs).unref()
      await Promise.resolve(onStop(stop, stop.why)).catch(() => undefined)
    }
    return under || (found.length > 0 && "strays")
  }
  // One look at a time. A command woken for less than an interval before a look may not show in it
  // yet (the runtime wakes the guard just before it starts its shell): it gets a later look. While
  // only strays run, it looks every strayMs.
  const look = async () => {
    const started = Date.now()
    const running = await tick()
    const woken = state.wokenAt > started - settings.intervalMs
    state.timer = !state.stopped && (running || woken) ? setTimeout(look, running === "strays" && !woken ? strayMs : settings.intervalMs).unref() : undefined
  }
  const guard = {
    wake: () => {
      state.wokenAt = Date.now()
      if (!state.timer && !state.stopped) state.timer = setTimeout(look, settings.intervalMs).unref()
    },
    stop: () => {
      state.stopped = true
      clearTimeout(state.timer)
      guards.delete(guard)
    },
    cap, low,
  }
  guards.add(guard)
  return guard
}

// The guards running in this process.
const guards = new Set()
// The groups asked to stop whose SIGKILL is still due. The timer that sends it keeps no runtime
// alive, so a runtime that exits within the grace period kills them as it exits: a group ignoring
// SIGTERM would otherwise run on with nothing left to stop it.
const killing = new Set()
process.on("exit", () => killing.forEach((target) => signal(target, "SIGKILL")))

// A command starts under this runtime (an agent's or the user's shell command, a setup, a test or a
// gate): each guard of this process looks until nothing runs.
export function commandStarted() {
  guards.forEach((guard) => guard.wake())
}

/**
 * Whether the stopped command `stop` was run by `owner` ({ session, folder }: an agent's session and
 * the checkout it works in, either optional). Its processes tell: an agent's Bash call gives every
 * process it starts a marker naming its session (src/services-plugin.js). A group none of whose
 * processes shows a marker (macOS hides the environment of its own programs, such as the shell, and
 * of signed apps) is told by where it works, inside folder.
 */
export function ranBy(stop, owner) {
  const markers = stop.processes.map((item) => readMarker(item.marker)).filter(Boolean)
  if (markers.length) return Boolean(owner.session) && markers.some((marker) => marker.kind === "agent" && marker.session === owner.session)
  return Boolean(owner.folder) && stop.processes.some((item) => item.cwd && contains(owner.folder, item.cwd))
}

/** The commands `owner` ran (ranBy) that the guard stopped since it was last told, taken once. */
export function takeStops(owner, now = Date.now()) {
  const taken = stops.filter((stop) => now - stop.at < STOP_KEPT_MS && ranBy(stop, owner))
  stops.splice(0, stops.length, ...stops.filter((stop) => now - stop.at < STOP_KEPT_MS && !taken.includes(stop)))
  return taken
}

// target: a process group (-pgid) or one process.
function signal(target, name) {
  try { process.kill(target, name) } catch {}
}

const gigabytes = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`
