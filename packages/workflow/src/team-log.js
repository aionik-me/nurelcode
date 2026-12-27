import { appendFile, mkdir, open, readdir, rm } from "node:fs/promises"
import path from "node:path"

// What a team message is for. Agents choose one; the body stays free text.
export const QUESTION_INTENT = "question"
export const INTENTS = ["request", QUESTION_INTENT, "reply", "update", "finding", "handoff", "note"]
const DAY = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

// The team's timeline for the user: who told whom what, and how each task moved. One
// JSON object per line, one file per local day under .nurel/team/log, so reading is a
// line scan and pruning removes whole days. Logging never fails the work it records.
export async function logTeam(directory, entry) {
  const at = new Date()
  const folder = path.join(directory, "log")
  await mkdir(folder, { recursive: true, mode: 0o700 })
    .then(() => appendFile(path.join(folder, `${day(at)}.jsonl`), `${JSON.stringify({ at: at.toISOString(), ...entry })}\n`, { mode: 0o600 }))
    .catch(() => undefined)
}

// Entries in daily append order, optionally since a time and about one task
// (mail sent or received by it or its reviewer, plus its state changes).
export async function readTeamLog(directory, { since, task } = {}) {
  return createTeamLogReader(directory, { since, task }).read()
}

// Following uses append positions, not event times: two events can share a
// millisecond, or a writer can append after a newer event. Keep only cursors and
// an incomplete line; consumed entries are owned by the caller, never retained.
export function createTeamLogReader(directory, { since, task, tailBytes, maxBytes = Infinity, maxRows = Infinity } = {}) {
  if (tailBytes !== undefined && (!Number.isSafeInteger(tailBytes) || tailBytes < 0)) throw new Error("tailBytes must be a non-negative integer")
  for (const [name, value] of [["maxBytes", maxBytes], ["maxRows", maxRows]])
    if (value !== Infinity && (!Number.isSafeInteger(value) || value < 1)) throw new Error(`${name} must be a positive integer`)
  const folder = path.join(directory, "log")
  const from = since ? day(since) : undefined
  const cursors = new Map()
  const state = { incarnation: 0, oversized: 0, reads: 0 }
  const bounded = tailBytes !== undefined || maxBytes !== Infinity || maxRows !== Infinity
  const read = async () => {
    const names = (await readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error }))
      .filter((name) => DAY.test(name) && (!from || name.slice(0, 10) >= from)).sort()
    for (const name of cursors.keys()) if (!names.includes(name)) cursors.delete(name)
    const entries = []
    // Allocated once there is something to read: most polls find no new rows, and every poll's
    // garbage costs the TUI's runtime a collection.
    const scratch = { buffer: undefined }
    const budget = { bytes: 0, rows: 0 }
    for (const name of names) {
      if (budget.bytes >= maxBytes || budget.rows >= maxRows) break
      const file = await open(path.join(folder, name), "r").catch((error) => { if (error.code === "ENOENT") return; throw error })
      if (!file) { cursors.delete(name); continue }
      try {
        const stat = await file.stat()
        const identity = `${stat.dev}:${stat.ino}`
        const previous = cursors.get(name)
        const cursor = previous?.identity === identity && stat.size >= previous.offset ? previous
          // The tail only bounds the cold start: a day file that appears later, or a replaced or
          // truncated one, is read from its beginning so no new row is skipped.
          : { identity, incarnation: `${identity}:${++state.incarnation}`, offset: tailBytes === undefined || state.reads ? 0 : Math.max(0, stat.size - tailBytes), pending: Buffer.alloc(0), skipping: false }
        if (cursor !== previous) {
          cursor.lineStart = cursor.offset
          if (cursor.offset > 0) {
            scratch.buffer ??= Buffer.alloc(65536)
            const boundary = await file.read(scratch.buffer, 0, 1, cursor.offset - 1)
            budget.bytes += boundary.bytesRead
            cursor.skipping = scratch.buffer[0] === 10 ? false : "tail"
          }
        }
        cursors.set(name, cursor)
        // Read to the observed size, so a busy writer cannot extend one poll
        // indefinitely. Rotation keeps the opened inode stable for this batch.
        while (cursor.offset < stat.size && budget.bytes < maxBytes && budget.rows < maxRows) {
          scratch.buffer ??= Buffer.alloc(65536)
          const buffer = scratch.buffer
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - cursor.offset, maxBytes - budget.bytes), cursor.offset)
          if (!bytesRead) break
          const base = cursor.offset - cursor.pending.length
          cursor.offset += bytesRead
          budget.bytes += bytesRead
          const data = cursor.pending.length ? Buffer.concat([cursor.pending, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead)
          let start = 0
          for (let end; budget.rows < maxRows && (end = data.indexOf(10, start)) !== -1;) {
            const position = cursor.lineStart
            const oversized = bounded && end - start > 65536
            if (!cursor.skipping && oversized) state.oversized++
            const entry = !cursor.skipping && !oversized ? parse(data.subarray(start, end).toString("utf8")) : undefined
            cursor.skipping = false
            start = end + 1
            cursor.lineStart = base + start
            budget.rows++
            if (entry && typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at))
              && (!since || new Date(entry.at) >= since)
              && (!task || entry.task === task || Array.isArray(entry.tasks) && entry.tasks.includes(task)))
              entries.push({ ...entry, source: `log:${name}:${cursor.incarnation}:${position}` })
          }
          // A row cap may stop inside a read buffer. Rewind to the next line,
          // keeping only the cursor rather than retaining an unbounded backlog.
          if (budget.rows >= maxRows) {
            cursor.offset = base + start
            cursor.pending = Buffer.alloc(0)
            break
          }
          // Copy before reusing the read buffer; byte fragments preserve UTF-8.
          cursor.pending = cursor.skipping ? Buffer.alloc(0) : Buffer.from(data.subarray(start))
          if (bounded && cursor.pending.length > 65536) {
            state.oversized++
            cursor.skipping = "oversize"
            cursor.pending = Buffer.alloc(0)
          }
        }
      } finally { await file.close() }
    }
    state.reads++
    return entries
  }
  return { read, get oversized() { return state.oversized } }
}

// Removes whole days: everything before a date, or all but the newest N days.
export async function pruneTeamLog(directory, { before, keepDays }) {
  const folder = path.join(directory, "log")
  const days = (await readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error })).filter((name) => DAY.test(name)).sort()
  const cutoff = before ?? (keepDays === 0 ? "9999-99-99" : day(new Date(Date.now() - (keepDays - 1) * 86400000)))
  const removed = days.filter((name) => name.slice(0, 10) < cutoff)
  for (const name of removed) await rm(path.join(folder, name), { force: true })
  return { removed: removed.map((name) => name.slice(0, 10)), kept: days.length - removed.length }
}

// One readable line per entry; message bodies are folded to one line unless full.
export function formatTeamLog(entries, { full = false } = {}) {
  let shown
  return entries.map((entry) => {
    const date = entry.at.slice(0, 10)
    const time = new Date(entry.at).toTimeString().slice(0, 8)
    const stamp = date === shown ? time : `${(shown = date)} ${time}`
    const task = entry.task ? ` ${entry.task.slice(5, 13)}` : ""
    if (entry.type === "message") {
      const body = full ? `\n    ${entry.body.replaceAll("\n", "\n    ")}` : ` ${fold(entry.body)}`
      return `${stamp}${task}  ${entry.from} → ${entry.to}  [${entry.intent}${entry.re ? ` re ${entry.re}` : ""}${entry.urgent ? ", urgent" : ""}]${body}`
    }
    if (entry.type === "task") return `${stamp}${task}  ${entry.agent}  ${entry.from ?? "new"} → ${entry.to}${entry.detail ? `  (${fold(entry.detail, 140)})` : ""}`
    if (entry.type === "note") return `${stamp}${task}  ${entry.from}: ${full ? entry.detail : fold(entry.detail)}`
    if (entry.type === "verdict") return `${stamp}${task}  ${entry.reviewer} ${entry.approved ? "approved" : "rejected"}: ${full ? entry.findings : fold(entry.findings)}`
    if (entry.type === "integration-lock") return `${stamp}${task}  Merge ${entry.target}: ${entry.phase === "queued" ? "still queued after lock wait" : "waiting for lock"} (${entry.waitedMs} ms waited; limit ${entry.timeoutMs} ms)`
    return `${stamp}${task}  ${JSON.stringify(entry)}`
  }).join("\n")
}

function parse(line) {
  try { return JSON.parse(line) } catch { return undefined }
}

function fold(text, width = 160) {
  const line = String(text).replace(/\s+/g, " ").trim()
  return line.length > width ? `${line.slice(0, width - 1)}…` : line
}

function day(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}
