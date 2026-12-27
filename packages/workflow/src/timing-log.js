import { createReadStream } from "node:fs"
import { appendFile, mkdir, readdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"

// Each finished model request and tool call, one JSON line in a file per day, so `nurelcode timing`
// shows where an agent's time goes between model calls. Diagnostics only: a failed or full log never
// affects the work it describes, and it holds names and durations, never prompt or tool text.
const DAY_LIMIT = 32 * 1024 * 1024
const sizes = new Map()

export function appendTiming(workspace, entry) {
  if (!workspace || !Number.isFinite(entry?.at) || !Number.isFinite(entry.ms)) return Promise.resolve()
  // Physical attempts have a separate daily limit. Never count them again as model calls.
  const file = logFile(workspace, entry.at, entry.kind === "gateway-attempt")
  const line = `${JSON.stringify(entry)}\n`
  return (async () => {
    if (!sizes.has(file)) sizes.set(file, await stat(file).then((info) => info.size, () => 0))
    if (sizes.size > 8) sizes.delete(sizes.keys().next().value)
    if (sizes.get(file) + line.length > DAY_LIMIT) return
    sizes.set(file, sizes.get(file) + line.length)
    await mkdir(path.dirname(file), { recursive: true })
    await appendFile(file, line, { mode: 0o600 })
  })().catch(() => {})
}

/**
 * Removes the days of the workspace's timing log older than KEEP_DAYS, which nurelcode timing can no
 * longer show: at launch, in the background (src/cli.js). Resolves how many days went.
 */
export async function pruneTiming(workspace, now = Date.now()) {
  const folder = path.dirname(logFile(workspace, now))
  const oldest = path.basename(logFile(workspace, now - KEEP_DAYS * 86400000))
  const old = (await readdir(folder).catch(() => [])).filter((name) => /^\d{4}-\d{2}-\d{2}(?:\.attempts)?\.jsonl$/.test(name) && name.slice(0, 10) < oldest.slice(0, 10))
  await Promise.all(old.map((name) => rm(path.join(folder, name), { force: true })))
  return old.length
}
// The days kept: nurelcode timing --days reads at most 90.
const KEEP_DAYS = 90

// Read line by line, so parsing a day's log (up to DAY_LIMIT) never holds the event loop, and signal
// stops the read at once. keep picks the entries a caller needs, so only those are held. A missing or
// unreadable day has no entries.
export async function readTiming(workspace, { days = 1, now = Date.now(), signal, attempts = false, keep = () => true } = {}) {
  const since = now - days * 86400000
  const files = [...new Set(Array.from({ length: days + 1 }, (_, index) => logFile(workspace, now - index * 86400000, attempts)))]
  const entries = []
  for (const file of files) await (async () => {
    for await (const line of createInterface({ input: createReadStream(file, { encoding: "utf8", signal }), crlfDelay: Infinity })) {
      const entry = line && parse(line)
      if (entry && entry.at >= since && typeof entry.agent === "string" && Number.isFinite(entry.ms) && keep(entry)) entries.push(entry)
    }
  })().catch((error) => { if (signal?.aborted) throw error })
  return entries
}

// Per agent: time in model requests, and time in tool calls by tool, with their medians and slowest.
// Per model: what NurelCode's guards did to its replies (src/generation-runtime.js onGuard), beside
// how many requests it answered, so each guard's rate can be read per model and server.
export function timingReport(entries, { days = 1 } = {}) {
  // A tool call names only its native agent; the session's requests name the coder or reviewer.
  const labels = new Map(entries.filter((entry) => entry.kind === "model" && entry.session).map((entry) => [entry.session, entry.agent]))
  const guards = Object.entries(Object.groupBy(entries.filter((entry) => entry.kind === "guard" && typeof entry.reference === "string"), (entry) => entry.reference))
    .map(([reference, list]) => ({ reference, server: list.at(-1).server, requests: entries.filter((entry) => entry.kind === "model" && entry.reference === reference).length,
      counts: Object.fromEntries(Object.entries(Object.groupBy(list, (entry) => `${entry.guard}:${entry.outcome}`)).map(([key, items]) => [key, {
        count: items.length, syntaxes: Object.fromEntries(Object.entries(Object.groupBy(items.filter((item) => item.syntax), (item) => item.syntax)).map(([syntax, found]) => [syntax, found.length])) }])) }))
    .sort((left, right) => left.reference.localeCompare(right.reference))
  const agents = Object.entries(Object.groupBy(entries.filter((entry) => entry.kind !== "guard"), (entry) => entry.kind === "tool" ? labels.get(entry.session) ?? entry.agent : entry.agent)).map(([agent, list]) => {
    const requests = list.filter((entry) => entry.kind === "model")
    // Compare paired usage only. thinkTokens is a watchdog estimate and may overlap
    // the server's reasoningTokens. A missing count never implies zero.
    const paired = requests.filter((item) => Number.isSafeInteger(item.reasoningTokens) && Number.isSafeInteger(item.outputTokens)
      && item.outputTokens > 0 && item.reasoningTokens >= 0 && item.reasoningTokens <= item.outputTokens)
    const toolTimes = requests.map((item) => item.firstToolMs).filter(Number.isFinite).sort((a, b) => a - b)
    const longReasoning = requests.filter((item) => item.longReasoning === true).length
    const efforts = Object.entries(Object.groupBy(requests.filter((item) => item.requestedEffort), (item) => item.requestedEffort))
      .map(([level, items]) => ({ level, requests: items.length, forwarded: items.filter((item) => item.forwardedEffort).length,
        changed: items.filter((item) => item.forwardedEffort && item.forwardedEffort !== level).length }))
    const calls = list.filter((entry) => entry.kind === "tool")
    const modelMs = sum(requests.map((entry) => entry.ms))
    const toolMs = sum(calls.map((entry) => entry.ms))
    const tools = Object.entries(Object.groupBy(calls, (entry) => entry.tool)).map(([tool, used]) => {
      const times = used.map((entry) => entry.ms).sort((a, b) => a - b)
      return { tool, calls: used.length, ms: sum(times), medianMs: quantile(times, 0.5), p95Ms: quantile(times, 0.95), errors: used.filter((entry) => entry.outcome !== "completed").length }
    }).sort((a, b) => b.ms - a.ms)
    return { agent, requests: requests.length, modelMs, firstOutputMs: quantile(requests.filter((entry) => Number.isFinite(entry.firstOutputMs)).map((entry) => entry.firstOutputMs + (entry.attemptOffsetMs ?? 0)).filter(Number.isFinite).sort((a, b) => a - b), 0.5),
      ...(paired.length ? { usage: { requests: paired.length, reasoning: sum(paired.map((item) => item.reasoningTokens)), output: sum(paired.map((item) => item.outputTokens)) } } : {}),
      ...(longReasoning ? { longReasoning } : {}),
      ...(toolTimes.length ? { firstTool: { requests: toolTimes.length, medianMs: quantile(toolTimes, 0.5), p95Ms: quantile(toolTimes, 0.95) } } : {}),
      ...(efforts.length ? { efforts } : {}),
      toolCalls: calls.length, toolMs, modelShare: modelMs + toolMs ? modelMs / (modelMs + toolMs) : 0, tools }
  }).sort((a, b) => b.modelMs + b.toolMs - a.modelMs - a.toolMs)
  return { days, agents, guards }
}

// Each guard outcome in a few words, by its count.
const GUARDS = {
  "tool-call:recovered": (count) => `${count} tool call${count === 1 ? "" : "s"} written as text made native`,
  "tool-call:unrecovered": (count) => `${count} written as text but left as written (not runnable)`,
  "tool-call:refused": (count) => `${count} written as text for a tool not offered or with wrong arguments, handed to the runtime to refuse`,
  "repeat:refused": (count) => `${count} loop${count === 1 ? "" : "s"} of repeated calls refused`,
  "thinking:reissued": (count) => `${count} repl${count === 1 ? "y" : "ies"} stopped thinking past the limit without acting and asked again`,
  "thinking:reported": (count) => `${count} stopped a second time in a row and reported`,
  "repeat:reminded": (count) => `${count} reminder${count === 1 ? "" : "s"} about the same call made again and again`,
  "approach:advised": (count) => `${count} note${count === 1 ? "" : "s"} to switch from an approach that kept failing the same way`,
  "batch:advised": (count) => `${count} note${count === 1 ? "" : "s"} to apply known fixes together instead of one per render or screenshot`,
  "batch:checkpoint": (count) => `${count} reminder${count === 1 ? "" : "s"} to review existing visual evidence before more captures`,
  "repetition:stopped": (count) => `${count} stopped by the repetition guard (why: nurelcode generation guard-stops)`,
  "summary:retried": (count) => `${count} summar${count === 1 ? "y" : "ies"} that began with a tool call asked again without tools`,
  "summary:empty": (count) => `${count} empty summar${count === 1 ? "y" : "ies"} asked again`,
  "stall:stopped": (count) => `${count} stopped after sending no output mid-reply for the stall bound (the turn went on)`,
}

export function formatTiming(report) {
  if (!report.agents.length) return `No timed requests or tool calls in the last ${report.days === 1 ? "day" : `${report.days} days`}. NurelCode records them while it runs (.nurel/timing-log).\n`
  return [`Where agents' time went in the last ${report.days === 1 ? "day" : `${report.days} days`} (model requests and tool calls; waiting between them is not counted):`, "",
    ...report.agents.flatMap((agent) => [
      `${agent.agent}: model ${duration(agent.modelMs)} (${Math.round(agent.modelShare * 100)}%) in ${agent.requests} requests${agent.firstOutputMs !== undefined ? `, first output after ${duration(agent.firstOutputMs)} (median)` : ""} · tools ${duration(agent.toolMs)} in ${agent.toolCalls} calls`,
      ...(agent.usage ? [`  reasoning ${agent.usage.reasoning}/${agent.usage.output} output tokens (${(100 * agent.usage.reasoning / agent.usage.output).toFixed(1)}%) across ${agent.usage.requests}/${agent.requests} requests with paired counts`] : []),
      ...(agent.longReasoning ? [`  ${agent.longReasoning} requests streamed at least 60,000 reasoning characters and took at least 120 seconds before text or a tool call`] : []),
      ...(agent.firstTool ? [`  first tool delta in ${agent.firstTool.requests} requests · median ${duration(agent.firstTool.medianMs)}, p95 ${duration(agent.firstTool.p95Ms)}`] : []),
      ...(agent.efforts ? [`  requested effort ${agent.efforts.map((item) => `${item.level} × ${item.requests}${item.forwarded ? ` (${item.forwarded} gateway reports, ${item.changed} different)` : ""}`).join(", ")}`] : []),
      ...agent.tools.slice(0, 8).map((tool) => `  ${tool.tool.padEnd(28)} ${duration(tool.ms).padStart(8)}  ${String(tool.calls).padStart(5)} calls  median ${duration(tool.medianMs)}, slowest 5% ${duration(tool.p95Ms)}${tool.errors ? `, ${tool.errors} failed` : ""}`),
      ""]),
    ...(report.guards?.length ? ["Guards on models' replies:", ...report.guards.map((model) => `  ${model.reference}${model.server ? ` (${model.server})` : ""}: ${Object.entries(model.counts)
      .map(([key, found]) => `${GUARDS[key]?.(found.count) ?? `${found.count} ${key}`}${Object.keys(found.syntaxes).length ? ` (${Object.entries(found.syntaxes).map(([syntax, count]) => `${syntax} ${count}`).join(", ")})` : ""}`)
      .join("; ")}, in ${model.requests} request${model.requests === 1 ? "" : "s"}`), ""] : []),
  ].join("\n")
}

// A line cut short (a full disk, a crash mid-write) is skipped, not fatal to the report.
function parse(line) {
  try { return JSON.parse(line) } catch { return undefined }
}

function logFile(workspace, at, attempts = false) {
  return path.join(workspace, ".nurel", "timing-log", `${new Date(at).toISOString().slice(0, 10)}${attempts ? ".attempts" : ""}.jsonl`)
}

const sum = (values) => values.reduce((total, value) => total + value, 0)

function quantile(sorted, fraction) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] : undefined
}

function duration(ms) {
  if (ms === undefined) return "-"
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  if (ms < 3600000) return `${(ms / 60000).toFixed(1)} min`
  return `${(ms / 3600000).toFixed(1)} h`
}
