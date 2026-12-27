import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"
import { logTeam } from "./team-log.js"
import { stopSummary } from "./repetition.js"

// The repetition guard's newest stops in a workspace, with the evidence to tune it by: which check
// fired, its counts, the repeated unit and the end of the stream, both redacted (src/repetition.js
// repetitionGuard). The newest KEEP stay; each holds at most a few KB. Diagnostics only: a failed write
// never affects the reply it describes. Every append, and the rewrite to the newest KEEP once the file
// holds more than COMPACT lines, happens under one lock shared by every process (src/lock.js, which
// takes over only a lock whose holder has ended), so no stop is lost to a rewrite running beside it;
// within a process writes queue, in order.
export const KEEP = 50
const COMPACT = 2 * KEEP
// A stop waits at most LOCK_WAIT_MS for the lock, then is left out of the file (the team log still has its note).
const LOCK_WAIT_MS = 5_000
const writes = new Map()

export function guardStopsFile(workspace) {
  return path.join(workspace, ".nurel", "guard-stops.jsonl")
}

/**
 * Records a stop: the stop as repetitionGuard gives it, with who and what it stopped (agent, task,
 * session, reference, model, server, role). Where team names the team folder (.nurel/team), its log
 * says so in one line too.
 */
export function recordGuardStop(workspace, stop, { team } = {}) {
  const file = guardStopsFile(workspace)
  const entry = { at: new Date().toISOString(), ...stop, summary: stopSummary(stop) }
  const write = Promise.resolve(writes.get(file)).then(async () => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await withLock(`${file}.lock`, async () => {
      await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
      const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean)
      if (lines.length <= COMPACT) return
      // Replaced whole, so a reader never sees it half-trimmed.
      const temporary = `${file}.${randomUUID()}.tmp`
      await writeFile(temporary, lines.slice(-KEEP).map((line) => `${line}\n`).join(""), { mode: 0o600 })
      await rename(temporary, file).catch((error) => rm(temporary, { force: true }).then(() => { throw error }))
    }, { timeoutMs: LOCK_WAIT_MS })
  }).catch(() => {})
  writes.set(file, write)
  void write.finally(() => { if (writes.get(file) === write) writes.delete(file) })
  const who = `${entry.agent ?? "an agent"}'s ${entry.channel ?? "reply"}${entry.model ? ` (${entry.model})` : ""}`
  return Promise.all([write, team && logTeam(team, { type: "note", ...entry.task ? { task: entry.task } : {}, from: "repetition guard",
    detail: `Stopped ${who}: ${entry.summary}. Evidence: nurelcode generation guard-stops` })])
}

/** The recorded stops, oldest first (the newest KEEP); a line that does not read is skipped. */
export async function readGuardStops(workspace) {
  const text = await readFile(guardStopsFile(workspace), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error })
  return text.split("\n").filter(Boolean).flatMap((line) => {
    const entry = parse(line)
    return entry && typeof entry.at === "string" && typeof entry.check === "string" ? [entry] : []
  }).slice(-KEEP)
}

/** The stops for a reader: when, who, why, the repeated unit and how the stream ended. */
export function formatGuardStops(entries) {
  if (!entries.length) return "The repetition guard has stopped no generation here yet (NurelCode records each stop in .nurel/guard-stops.jsonl).\n"
  return `${[`The repetition guard's last ${entries.length} stop${entries.length === 1 ? "" : "s"}, oldest first (--json for every field):`, "",
    ...entries.flatMap((entry) => [
      `${entry.at.slice(0, 19).replace("T", " ")}  ${entry.agent ?? "agent"}${entry.task ? ` (${entry.task})` : ""}${entry.reference ? ` on ${entry.reference}` : ""}${entry.server ? ` at ${entry.server}` : ""}`,
      `  ${entry.check}: ${entry.summary}`,
      ...Number.isFinite(entry.chars) ? [`  after ${entry.chars.toLocaleString("en-US")} characters of ${entry.channel}`] : [],
      ...typeof entry.tail === "string" && entry.tail ? [`  ended: …${entry.tail.slice(-400).replace(/\s+/g, " ")}`] : [],
      ""]),
  ].join("\n")}`
}

function parse(line) {
  try { return JSON.parse(line) } catch { return undefined }
}
