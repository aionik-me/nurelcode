import { appendFile, mkdir, open, readdir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { alive } from "./lock.js"
import { nurelFolders } from "./folders.js"
import { runtimeText } from "./engine/index.js"

// The runtime's own error output (its standard error) goes to a file, not the terminal: a line
// written over a full-screen UI shifts every later redraw, and the screen fills with overlapping
// text. One file per launch under the state folder; an empty one is removed at exit, and the ten
// latest are kept, along with logs whose launcher still runs. The terminal UI tells the user when a line arrives (RUNTIME_LOG_VARIABLE names
// the file), and the end of it is printed once the screen is back.
export const RUNTIME_LOG_VARIABLE = "NUREL_RUNTIME_LOG"

export async function openRuntimeLog(env = process.env, now = new Date(), project) {
  if (project !== undefined && !/^[a-f0-9]{64}$/.test(project)) throw new Error("Invalid project log identity")
  const folder = path.join(nurelFolders(env).state, "runtime-logs")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, `${now.toISOString().replace(/[:.]/g, "-")}-${project ? project + "-" : ""}${process.pid}.log`)
  const handle = await open(file, "a", 0o600)
  // Unlinking a live launch's file leaves stderr writing to its open descriptor while its TUI
  // can no longer read the path. Keep an older log while its launcher is alive.
  const older = (await readdir(folder)).filter((name) => name.endsWith(".log")).sort().slice(0, -10)
    .filter((name) => !alive(Number(name.match(/-(\d+)\.log$/)?.[1])))
  await Promise.all(older.map((name) => rm(path.join(folder, name), { force: true })))
  return { file, handle }
}

// Never guess ownership of an earlier untagged log from its text or timestamp.
export async function projectRuntimeLogs(env, project) {
  if (!/^[a-f0-9]{64}$/.test(project)) throw new Error("Invalid project log identity")
  const folder = path.join(nurelFolders(env).state, "runtime-logs")
  const pattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-([a-f0-9]{64})-\d+\.log$/
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error
    return []
  })
  return entries.filter((entry) => entry.isFile() && entry.name.match(pattern)?.[1] === project).map((entry) => path.join(folder, entry.name)).sort()
}

// After the runtime ended: an empty log is removed; otherwise its last lines are returned to print
// once the screen is back (a crashed screen could not show them), as NurelCode words them
// (runtimeText), and the file is kept as the runtime wrote it.
export async function closeRuntimeLog(log) {
  await log.handle.close()
  const text = await readFile(log.file, "utf8").catch(() => "")
  if (!text.trim()) return rm(log.file, { force: true }).then(() => undefined)
  return `The runtime reported:\n${runtimeText(text.trimEnd().split("\n").slice(-40).join("\n"))}\nFull log: ${log.file}\n`
}

// A NurelCode plugin's failure, as one line of the runtime log. The runtime's server swallows its
// plugins' unhandled errors (it installs empty unhandledRejection and uncaughtException handlers), so
// a plugin that throws would fail without a word: the plugin's start (src/startup.js startupTimed),
// its hooks (src/engine hooks) and a rejection nothing handled in its code note it here, as the
// plugin, the hook, the error's first line and its first frames: never what a prompt or a key held,
// which a message may quote, so long runs of letters and digits are left out. At most one line a
// minute for the same failure and RATE lines a minute in all. Nothing without a runtime log (a
// launch without the terminal UI); writing never fails the caller.
export const PLUGIN_FAILURE = "[NurelCode plugin failure]"
const RATE = 10
const failures = { minute: 0, lines: 0, seen: new Map() }

export function logPluginFailure(plugin, hook, error, { env = process.env, now = Date.now() } = {}) {
  const file = env[RUNTIME_LOG_VARIABLE]
  if (!file) return
  const message = String(error instanceof Error ? `${error.name}: ${error.message}` : error).split("\n")[0].slice(0, 200)
    .replace(/[A-Za-z0-9_+=-]{24,}/g, "[…]")
  const key = `${plugin}\0${hook}\0${message}`
  if (now - (failures.seen.get(key) ?? -Infinity) < 60000) return
  if (Math.floor(now / 60000) !== failures.minute) Object.assign(failures, { minute: Math.floor(now / 60000), lines: 0 })
  if (failures.lines >= RATE) return
  failures.lines++
  failures.seen.delete(key)
  failures.seen.set(key, now)
  if (failures.seen.size > 256) failures.seen.delete(failures.seen.keys().next().value)
  const frames = (error instanceof Error ? error.stack ?? "" : "").split("\n").filter((line) => /^\s+at\s/.test(line)).slice(0, 3)
    .map((line) => line.trim().replace(/^at\s+/, "").replace(/file:\/\/[^\s)]*\/(?=[^/\s)]+\.[cm]?jsx?:)/, ""))
  void appendFile(file, `${PLUGIN_FAILURE} ${new Date(now).toISOString()} ${plugin} ${hook}: ${message}${frames.length ? ` (at ${frames.join(" < ")})` : ""}\n`).catch(() => {})
}

/**
 * The plugin failures the runtime logs of the last `days` hold, for nurelcode doctor: { count, latest
 * (the newest line, without its mark), file } or undefined when none was logged.
 */
export async function recentPluginFailures({ env = process.env, now = Date.now(), days = 1 } = {}) {
  const folder = path.join(nurelFolders(env).state, "runtime-logs")
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".log")).sort()
  const found = (await Promise.all(names.map(async (name) => (await readFile(path.join(folder, name), "utf8").catch(() => "")).split("\n")
    .filter((line) => line.startsWith(PLUGIN_FAILURE) && now - Date.parse(line.slice(PLUGIN_FAILURE.length + 1).split(" ")[0]) < days * 86400000)
    .map((line) => ({ line: line.slice(PLUGIN_FAILURE.length + 1), file: path.join(folder, name) }))))).flat()
  return found.length ? { count: found.length, latest: found.at(-1).line, file: found.at(-1).file } : undefined
}

// What the notice says of new output: its first line that is not a stack frame, as NurelCode words it, clipped.
export function runtimeLogHeadline(text) {
  const line = runtimeText(text).split("\n").map((item) => item.trim()).find((item) => item && !/^at\s/.test(item))
  return line && (line.length > 160 ? `${line.slice(0, 159)}…` : line)
}
