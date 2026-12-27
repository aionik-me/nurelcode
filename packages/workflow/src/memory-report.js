import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { MEMORY } from "./memory-record.js"

// nurelcode memory: how a NurelCode process's memory grew, from the record its threads keep in
// .nurel/memory.jsonl (src/memory-record.js). For each thread of the latest process: every metric's
// first and last value in the window and its trend per hour (a least-squares slope over every sample,
// so one high or low sample does not set it), the byte metrics that grew most first, resident memory
// before the rest, then the counts. Committed address space and the allocator's own counters come last
// and apart, as they are not measurements of resident memory: each WebAssembly memory the runtime
// makes (its shell-command parser, the terminal UI's syntax highlighting) adds about 4.31 GB of
// committed memory there, and they once led the report with growth resident memory did not show.

// Metrics that are not a size: cumulative counters, peaks and the time heapStats took.
const SKIPPED = /\.(?:peak|peakCommit|pageFaults|ms)$/
// The process's own totals, recorded by every thread: shown once, in the server thread's summary.
const PROCESS_WIDE = /^(?:memory\.rss|bun\.process\.)/
const BYTES = /^(?:memory\.|bun\.)|^heap\.(?:heapSize|heapCapacity|extraMemorySize)$|^heap\.mimalloc\.(?:committed|reserved|normal|huge)$|Bytes$/
// Resident memory: the process's RSS and the native allocator's resident bytes.
const RESIDENT = /^(?:memory\.rss|bun\.process\.current)$/
// Address space and allocator counters, not resident-memory measurements: committed and reserved
// bytes, and the large-block count, which also takes each WebAssembly reservation and counts another
// thread's frees elsewhere.
const ADDRESS = /^(?:bun\.process\.currentCommit|heap\.mimalloc\.(?:committed|reserved|huge))$/
// One WebAssembly memory's reservation as Bun counts it in committed memory (measured: 4.31 GB). A
// committed step reads as such reservations only within NEAR of a whole number of them, and only
// while resident memory rose by less than FLAT of that step between the same two samples.
const RESERVATION = 4.31e9
const NEAR = 0.03
const FLAT = 0.05
const SHOWN = 8

/** The records in the workspace (the moved file's first), from `since` (a Date) on when given. */
export async function readMemory(workspace, { since } = {}) {
  const folder = path.join(workspace, ".nurel")
  const texts = await Promise.all([MEMORY.rotated, MEMORY.file].map((name) => readFile(path.join(folder, name), "utf8").catch(() => "")))
  return texts.join("").split("\n").flatMap((line) => parsed(line))
    .filter((record) => Number.isFinite(record?.at) && (!since || record.at >= since.getTime()))
}

/**
 * Growth per metric for each thread of the latest process in records: { pid, earlier (other pids),
 * threads: [{ thread, from, to, samples, metrics: [{ name, first, last, growth, perHour, bytes }] }] },
 * each thread's metrics ordered as they are shown, the largest growers first.
 */
export function memorySummary(records) {
  const pid = records.at(-1)?.pid
  const own = records.filter((record) => record.pid === pid)
  const threads = [...new Set(own.map((record) => record.thread))].sort((a, b) => (a === "server" ? -1 : b === "server" ? 1 : 0))
  return {
    pid,
    earlier: [...new Set(records.filter((record) => record.pid !== pid).map((record) => record.pid))],
    threads: threads.map((thread, index) => threadSummary(thread, own.filter((record) => record.thread === thread), { processWide: index === 0 })),
  }
}

/** The summary as a few readable lines. */
export function formatMemory(summary) {
  if (!summary.threads.length) return "No memory recorded in this window. NurelCode records its memory every 5 minutes while it runs (.nurel/memory.jsonl).\n"
  const all = summary.threads.flatMap((thread) => [thread.from, thread.to])
  const lines = [`NurelCode process ${summary.pid}: ${hours(Math.max(...all) - Math.min(...all))} from ${clock(Math.min(...all))} to ${clock(Math.max(...all))}`
    + (summary.earlier.length ? ` (earlier processes in the record: ${summary.earlier.join(", ")})` : "")]
  for (const thread of summary.threads) {
    lines.push("", `${thread.thread === "ui" ? "Terminal UI" : "Server"} thread, ${thread.samples} sample${thread.samples === 1 ? "" : "s"}`)
    const grown = thread.metrics.filter((metric) => metric.growth > 0)
    const table = (title, metrics) => metrics.length ? [`  ${title}`, ...metrics.slice(0, SHOWN).map((metric) => row(metric, width(thread.metrics)))] : []
    const groups = [grown.filter((metric) => metric.bytes && !metric.address), grown.filter((metric) => !metric.bytes), grown.filter((metric) => metric.address)]
    lines.push(...table("Grew most (first → last, change, trend)", groups[0]), ...table("Counts that grew", groups[1]),
      ...table("Address space and allocator counters (not resident-memory measurements)", groups[2]))
    if (thread.reservations) lines.push(`  Committed memory rose in ${thread.reservations} step${thread.reservations === 1 ? "" : "s"} of about 4.3 GB with no matching rise in resident memory, the size of the runtime's WebAssembly memory reservations (likely address space, not RAM).`)
    if (!grown.length) lines.push("  Nothing grew.")
    const rest = thread.metrics.length - groups.reduce((sum, group) => sum + Math.min(SHOWN, group.length), 0)
    if (rest > 0) lines.push(`  ${rest} other metric${rest === 1 ? "" : "s"} grew less, held or shrank (nurelcode memory --json lists them all)`)
  }
  return `${lines.join("\n")}\n`
}

/**
 * Asks every running NurelCode thread of the workspace for a record now (with heapStats) and waits
 * up to timeoutMs for one to arrive. Returns whether one did.
 */
export async function requestMemory(workspace, { timeoutMs = MEMORY.tickMs + 15000 } = {}) {
  const folder = path.join(workspace, ".nurel")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const asked = Date.now()
  await writeFile(path.join(folder, MEMORY.request), `${asked}\n`, { mode: 0o600 })
  const file = path.join(folder, MEMORY.file)
  const deadline = asked + timeoutMs
  while (Date.now() < deadline) {
    if (await stat(file).then((info) => info.mtimeMs > asked, () => false)) return true
    await delay(1000)
  }
  return false
}

function threadSummary(thread, records, { processWide }) {
  const series = new Map()
  records.forEach((record) => flatten({ memory: record.memory, bun: record.bun, heap: record.heap, counts: record.counts, caches: record.caches })
    .filter(([name]) => !SKIPPED.test(name) && (processWide || !PROCESS_WIDE.test(name)))
    .forEach(([name, value]) => series.set(name, [...series.get(name) ?? [], [record.at, value]])))
  const metrics = [...series].filter(([, points]) => points.length > 1).map(([name, points]) => ({ name, first: points[0][1], last: points.at(-1)[1],
    growth: points.at(-1)[1] - points[0][1], perHour: slope(points) * 3600000, bytes: BYTES.test(name), resident: RESIDENT.test(name), address: ADDRESS.test(name) }))
  // Resident bytes, then the other bytes, then address space, each by how much it grew; then counts,
  // by how much they grew against where they started.
  const group = (metric) => !metric.bytes ? 3 : metric.resident ? 0 : metric.address ? 2 : 1
  const rank = (metric) => metric.bytes ? metric.growth : metric.growth / Math.max(1, Math.abs(metric.first))
  // Steps of committed memory between samples that are a whole number of reservations while resident
  // memory held between the same samples; any other step names no cause.
  const commit = series.get("bun.process.currentCommit") ?? []
  const rss = new Map(series.get("memory.rss") ?? [])
  const reservations = commit.slice(1).reduce((sum, [at, value], index) => {
    const step = value - commit[index][1]
    const count = Math.round(step / RESERVATION)
    const resident = rss.has(at) && rss.has(commit[index][0]) ? rss.get(at) - rss.get(commit[index][0]) : Infinity
    return sum + (count > 0 && Math.abs(step - count * RESERVATION) <= NEAR * count * RESERVATION && resident < FLAT * step ? count : 0)
  }, 0)
  return { thread, from: records[0].at, to: records.at(-1).at, samples: records.length, reservations,
    metrics: metrics.sort((a, b) => group(a) - group(b) || rank(b) - rank(a)) }
}

function flatten(value, prefix = "") {
  if (typeof value === "number") return Number.isFinite(value) ? [[prefix, value]] : []
  if (!value || typeof value !== "object" || Array.isArray(value)) return []
  return Object.entries(value).flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key))
}

// The least-squares slope of value over time, per millisecond.
function slope(points) {
  const meanX = points.reduce((sum, point) => sum + point[0], 0) / points.length
  const meanY = points.reduce((sum, point) => sum + point[1], 0) / points.length
  const spread = points.reduce((sum, point) => sum + (point[0] - meanX) ** 2, 0)
  return spread ? points.reduce((sum, point) => sum + (point[0] - meanX) * (point[1] - meanY), 0) / spread : 0
}

function row(metric, nameWidth) {
  const show = metric.bytes ? size : count
  return `    ${metric.name.padEnd(nameWidth)}  ${show(metric.first).padStart(9)} → ${show(metric.last).padEnd(9)}  ${signed(metric.growth, show).padStart(10)}  ${signed(metric.perHour, show)}/h`
}

function width(metrics) {
  return Math.min(48, Math.max(...metrics.map((metric) => metric.name.length)))
}

function signed(value, show) {
  return `${value < 0 ? "-" : "+"}${show(Math.abs(value))}`
}

function size(bytes) {
  const units = ["B", "KB", "MB", "GB"]
  const exponent = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(Math.max(1, Math.abs(bytes))) / Math.log(1024))))
  const scaled = bytes / 1024 ** exponent
  return `${exponent && Math.abs(scaled) < 10 ? scaled.toFixed(1) : Math.round(scaled)} ${units[exponent]}`
}

function count(value) {
  return Math.abs(value) < 10 && !Number.isInteger(value) ? value.toFixed(1) : String(Math.round(value))
}

function clock(at) {
  return new Date(at).toTimeString().slice(0, 5)
}

function hours(ms) {
  return ms < 3600000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600000).toFixed(1)} h`
}

function parsed(line) {
  if (!line.trim()) return []
  try {
    return [JSON.parse(line)]
  } catch {
    // A line cut short by a crash or a full disk is skipped.
    return []
  }
}
