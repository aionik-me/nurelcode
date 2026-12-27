import { AsyncLocalStorage } from "node:async_hooks"
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "./folders.js"

// Every launch records when its steps ran, from the launcher's start to the chat on screen: one JSON
// object a line ({ at, by, name, ms? }) in a small file per launch under the state folder, the
// latest KEPT kept, which `nurelcode startup` reports. The launcher holds its marks until the runtime
// is about to start, then names the file to the runtime in STARTUP_VARIABLE; its server plugins and
// terminal UI append theirs. Diagnostics only: a mark that cannot be written is dropped, never an
// error, and nothing waits for one.
export const STARTUP_VARIABLE = "NUREL_STARTUP"
const KEPT = 20
// A launch's marks after the chat showed by more than this are another story (a later Instance).
const AFTER_CHAT_MS = 30000

// held: the launcher's marks wait in lines until releaseStartup; elsewhere they are written once
// the current work yields, together. A plugin is timed once a process, on the Instance it first
// serves: the runtime starts every plugin again for each Instance (each task's worktree).
// Only the runtime (Bun) takes the timeline from its environment: a nurelcode command run in a
// session's shell inherits the variable but is no part of that launch.
const state = { file: process.versions.bun && process.env[STARTUP_VARIABLE] || undefined, held: false, lines: [], scheduled: false, timed: new Set() }

export function startupFolder(env = process.env) {
  return path.join(nurelFolders(env).state, "startup")
}

/**
 * Starts a launch's timeline: the file it will be written to, with the launch line (when this
 * process started, and `details` such as the workspace) first. Marks are held in memory until
 * releaseStartup, so a launch that never reaches the runtime writes nothing. Only a launch in a
 * terminal (details.terminal) is timed: scripted ones (tests, a headless run) would push the user's
 * own out of the latest KEPT, so they get no timeline and this returns undefined.
 */
export function beginStartup(details = {}, { env = process.env, pid = process.pid, origin = performance.timeOrigin } = {}) {
  if (!details.terminal) return state.file = undefined
  state.file = path.join(startupFolder(env), `${new Date(origin).toISOString().replace(/[:.]/g, "-")}-${pid}.jsonl`)
  state.held = true
  state.lines = [JSON.stringify({ at: Math.round(origin), by: "launcher", name: "launch", pid, ...details })]
  return state.file
}

/**
 * Writes the held marks; later ones follow as they come. Resolves to the timeline's file, for the
 * runtime the launch starts (STARTUP_VARIABLE). Older timelines beyond KEPT are removed.
 */
export function releaseStartup() {
  if (!state.file || !state.held) return state.file
  state.held = false
  const folder = path.dirname(state.file)
  void flush().then(() => readdir(folder)).then((names) => Promise.all(names.filter((name) => name.endsWith(".jsonl")).sort().slice(0, -KEPT)
    .map((name) => rm(path.join(folder, name), { force: true })))).catch(() => {})
  return state.file
}

/**
 * Notes `name` now, by `by` (launcher, server or tui); `details` may give its own `at` and the `ms`
 * a step took. Without a timeline (a runtime the launcher did not start) it does nothing.
 */
export function startupMark(by, name, details = {}) {
  if (!state.file) return
  state.lines.push(JSON.stringify({ at: Date.now(), by, name, ...details }))
  if (state.held || state.scheduled) return
  state.scheduled = true
  setImmediate(flush).unref?.()
}

/** Runs `work` as the step `name`, noting when it started and how long it took; resolves as it does. */
export function startupStep(by, name, work) {
  const at = Date.now()
  const started = performance.now()
  return Promise.resolve().then(work).finally(() => startupMark(by, name, { at, ms: Math.round(performance.now() - started) }))
}

/**
 * A server plugin, timed: `loaded` when its module finished importing (this call runs as the module
 * is evaluated), then how long the runtime's first call of it took. The plugin is returned as a
 * function with the same arguments and result.
 */
export function startupTimed(name, plugin) {
  startupMark("server", `${name} loaded`)
  return (input, options) => {
    // The plugin's name goes with its start, for the hooks it builds to name it when one fails
    // (src/engine hooks); a start that fails is noted in the runtime log, then fails as it did.
    const start = () => pluginName.run(name, () => plugin(input, options))
    const first = !state.timed.has(name)
    state.timed.add(name)
    return (first ? startupStep("server", `${name} init`, start) : Promise.resolve().then(start)).catch(async (error) => {
      await import("./runtime-log.js").then((log) => log.logPluginFailure(name, "init", error), () => undefined)
      throw error
    })
  }
}

// The plugin whose start is running, as its asynchronous work goes on (startupTimed).
export const pluginName = new AsyncLocalStorage()

// Resolves once the lines are written; a full disk or a read-only state folder loses diagnostics,
// nothing else.
function flush() {
  state.scheduled = false
  if (!state.lines.length) return Promise.resolve()
  const file = state.file
  const text = `${state.lines.splice(0).join("\n")}\n`
  return mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).then(() => appendFile(file, text, { mode: 0o600 })).catch(() => {})
}

/** The latest `launches` timelines, newest first: { file, launch, marks } with marks sorted by time. */
export async function readStartups({ env = process.env, launches = 5 } = {}) {
  const folder = startupFolder(env)
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".jsonl")).sort().reverse().slice(0, launches)
  const read = await Promise.all(names.map(async (name) => {
    const entries = (await readFile(path.join(folder, name), "utf8").catch(() => "")).split("\n").filter(Boolean).flatMap((line) => {
      const entry = parse(line)
      return entry && Number.isFinite(entry.at) && typeof entry.name === "string" ? [entry] : []
    })
    const launch = entries.find((entry) => entry.name === "launch")
    return launch ? [{ file: path.join(folder, name), launch, marks: entries.filter((entry) => entry !== launch).sort((a, b) => a.at - b.at) }] : []
  }))
  return read.flat()
}

/**
 * Each launch's timeline relative to its start, and its slowest steps: { launches: [{ started,
 * workspace, runtime, chatMs, firstFrameMs, spawnMs, steps: [{ name, by, startMs, ms }],
 * marks: [{ name, by, atMs }] }], slowest: [{ name, by, ms, launches }] }.
 */
export function startupReport(timelines) {
  const launches = timelines.map((timeline) => {
    const start = timeline.launch.at
    const at = (name) => timeline.marks.find((mark) => mark.name === name)
    const chat = at("chat shown")
    const relevant = timeline.marks.filter((mark) => !chat || mark.at <= chat.at + AFTER_CHAT_MS)
    const steps = relevant.filter((mark) => Number.isFinite(mark.ms)).map((mark) => ({ name: mark.name, by: mark.by, startMs: mark.at - start, ms: mark.ms }))
    const marks = relevant.filter((mark) => !Number.isFinite(mark.ms)).map((mark) => ({ name: mark.name, by: mark.by, atMs: mark.at - start }))
    const offset = (name) => at(name) ? at(name).at - start : undefined
    return { started: new Date(start).toISOString(), workspace: timeline.launch.workspace, runtime: at("spawn")?.runtime, file: timeline.file,
      chatMs: offset("chat shown"), firstFrameMs: offset("tui first frame"), screenMs: offset("launch screen"), spawnMs: offset("spawn"), steps, marks }
  })
  const slowest = Object.entries(Object.groupBy(launches.flatMap((launch) => launch.steps), (step) => `${step.by}\u0000${step.name}`)).map(([key, list]) => ({
    by: key.split("\u0000")[0], name: key.split("\u0000")[1], ms: Math.max(...list.map((step) => step.ms)), launches: list.length,
  })).sort((a, b) => b.ms - a.ms).slice(0, 8)
  return { launches, slowest }
}

export function formatStartup(report) {
  if (!report.launches.length) return `No launch has been timed yet. Every nurelcode launch records its startup (${startupFolder()}).\n`
  return [...report.launches.flatMap((launch) => [
    `${launch.started.replace("T", " ").slice(0, 19)}  ${launch.workspace ?? ""}${launch.runtime ? `  runtime ${launch.runtime}` : ""}`,
    `  ${[launch.screenMs !== undefined && `screen ${duration(launch.screenMs)}`, launch.spawnMs !== undefined && `runtime started ${duration(launch.spawnMs)}`,
      launch.firstFrameMs !== undefined && `first frame ${duration(launch.firstFrameMs)}`, `chat ${launch.chatMs === undefined ? "not shown" : duration(launch.chatMs)}`].filter(Boolean).join(" · ")}`,
    ...[...launch.steps.map((step) => ({ ...step, atMs: step.startMs })), ...launch.marks].sort((a, b) => a.atMs - b.atMs)
      .map((item) => `  ${`+${duration(item.atMs)}`.padStart(9)}  ${item.by.padEnd(8)} ${item.name}${item.ms !== undefined ? ` (${duration(item.ms)})` : ""}`),
    ""]),
  "Slowest steps in these launches:",
  ...report.slowest.map((step) => `  ${duration(step.ms).padStart(8)}  ${step.by.padEnd(8)} ${step.name}${step.launches > 1 ? ` (slowest of ${step.launches})` : ""}`),
  ""].join("\n")
}

// A line cut short (a crash mid-write) is skipped, not fatal to the report.
function parse(line) {
  try { return JSON.parse(line) } catch { return undefined }
}

function duration(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  return `${(ms / 60000).toFixed(1)} min`
}
