import { agentStatusLabel } from "../status.js"
import { requestSpeed } from "../team-panel.js"
import { serverTimings } from "../server-timings.js"
import { cancelledBy } from "../cancel-record.js"
import { taskStateLabel, UNCONFIRMED } from "../team-view.js"
import { agentTitle } from "../appearance.js"
import { compactTokens } from "../usage.js"
import { roleAvatar } from "./avatars.js"
import { cellWidth, oneLine, truncateCells } from "./cells.js"
import { TUI_DIALOG_WIDTH } from "../engine/ui.js"
import { ENDED, reviewAssignments } from "../task-states.js"

// The details dialog's view of one agent or one coding task: a header, notes, and sections of
// rows the dialog draws as cards. Only measured or recorded values appear; anything without a
// source reads —. Tones are theme color names.
export const UNKNOWN = "—"
// Findings longer than this many cells show a preview the user expands.
export const FINDINGS = 160
// The runtime's dialog widths by size; it caps each at the terminal width less 2.
const RECENT = 9
const TASK_TONE = { queued: "textMuted", running: "primary", "waiting-review": "warning", reviewing: "accent", approved: "success", testing: "accent",
  fixing: "warning", "tests-failed": "error", ready: "success", integrating: "primary", merged: "success", cancelled: "textMuted",
  "timed-out": "error", rejected: "error", failed: "error", interrupted: "warning", blocked: "warning", "awaiting coordinator": "warning", "checking team mail": "info" }
// The sidebar's colors for an agent's status, used when no Mission control card describes it.
const AGENT_TONE = { running: "warning", retrying: "warning", waiting: "warning", "waiting for you": "warning", "cut off": "warning", interrupted: "warning",
  unfinished: "warning", elsewhere: "warning", cancelled: "warning", refused: "warning", "not started": "warning", error: "error", unavailable: "error", done: "success" }
const TEST_TONE = { passed: "success", failed: "error", running: "warning", waiting: "warning", unknown: "warning", invalidated: "warning" }
const INTEGRATION_TONE = { merged: "success", done: "success", blocked: "warning", unknown: "warning", stale: "warning", "rebase-conflict": "warning", failed: "error" }

// The largest dialog that leaves at least 4 columns free on each side of the terminal.
export function dialogSize(width) {
  if (width >= TUI_DIALOG_WIDTH.xlarge + 8) return "xlarge"
  if (width >= TUI_DIALOG_WIDTH.large + 8) return "large"
  return "medium"
}

// Rows for the scrolling sections. The runtime opens a dialog a quarter down the terminal; its
// padding, the header, gaps, footer and our padding take 8 more rows, and 2 stay free below.
export function dialogRows(height) {
  return Math.max(3, Math.min(30, height - Math.ceil(height / 4) - 10))
}

// item is the agent's workflow status, card its Mission control card when it has one, tasks the
// coordinator's coding tasks, timing its saved request, summary and tool records, running the
// tool calls seen running in its session, thinking its effort label, phase its slot activity and
// standing its standing from main's rewards (the team view's), when main recorded any.
export function agentDetailView({ item, card, look = {}, tasks = [], timing = {}, running = [], thinking, phase = "", loading = false, standing, now = Date.now() }) {
  const mine = tasks.filter((task) => task.agent === item.id || task.review?.agent === item.id)
  const current = card?.audit ? undefined : reviewAssignments(mine, item.id)[0] ?? mine.find((task) =>
    !ENDED.has(task.state) && (task.agent === item.id || !task.heldBy && !task.review?.approvalID))
  const reviewer = Boolean(current) && current.agent !== item.id
  // A task's model is frozen when it starts: its context window is the one the server holds.
  const limit = reviewer ? current.review?.context : current?.context
  return {
    header: agentHeader(item, card, look, phase),
    // Why its model cannot serve (its card's problem when no stopped task gives one) says the reason in full.
    notes: [item.detail ? { text: item.detail, tone: item.status === "error" ? "error" : "warning" } : undefined,
      card?.problem && !item.problem ? { text: card.problem, tone: "error" } : undefined,
      card?.notice ? { text: card.notice, tone: "warning" } : undefined,
      card?.waiting ? { text: card.waiting, tone: "warning" } : undefined].filter(Boolean),
    sections: [
      current ? taskSection(current, { title: !reviewer ? "CURRENT TASK" : current.state === "reviewing" ? "REVIEWING" : "REVIEWED TASK", now, coder: reviewer })
        : item.role === "coder" ? { key: "task", title: "CURRENT TASK", rows: [{ kind: "text", text: "No active task for this coder.", tone: "textMuted" }] } : undefined,
      current?.review ? reviewSection(current, { own: reviewer }) : undefined,
      standing ? standingSection(standing, now) : undefined,
      contextSection(Number.isFinite(limit) ? { ...item, context: limit } : item, timing.request),
      speedSection(timing, card?.series ?? [], { loading, now }),
      toolsSection(timing.tools, running),
      settingsSection(item, thinking),
      recentSection(mine.filter((task) => task !== current)),
    ].filter(Boolean),
  }
}

// A coding task by itself, opened from a card's task label, the comms graph or an agent's list.
// card is its coder's Mission control card when it has one.
export function taskDetailView({ task, look = {}, card, now = Date.now(), screens = 0 }) {
  return {
    header: {
      title: task.title || task.id, icon: card?.icon ?? look.icon ?? "◆", color: card?.color ?? look.color ?? "warning",
      pack: card?.pack ?? roleAvatar({ role: "coder", kind: "agent" }), custom: card?.custom,
      // The coder's own activity only while this is the task it is on.
      activity: ENDED.has(task.state) ? "off" : card?.taskID === task.id ? card.activity : "idle",
      chips: [{ text: "TASK", tone: "textMuted" }, ...stateChips(task)],
      lines: [{ text: `${task.id} · ${task.agent ? agentTitle(task.agent) : UNKNOWN}`, tone: "textMuted" }, { text: where(task), tone: "textMuted" }],
    },
    notes: [],
    sections: [taskSection(task, { title: "TASK", now, alone: true }), task.review ? reviewSection(task, { own: false }) : undefined,
      // The screenshots agents took for it (src/screenshots.js), which i opens in /screens.
      screens ? { key: "screens", title: "SCREENS", rows: [pair("screenshots", `${screens} · i opens them`, "accent")] } : undefined].filter(Boolean),
  }
}

// A council member: who it is, what it does in a running consultation and what the board waits
// for, what its seat's session holds and how fast it answered, measured as an agent's are, then
// its settings. row is its council screen card (src/ui/council-model.js councilCards), card its
// Mission control card when it shows there (its progress, memberProgress) or its look and state
// otherwise, usage and context its seat's own (memberMessages), timing its seat's last request
// and hint what the fork switch costs.
export function councilDetailView({ row, card, usage, context, timing, hint = "", now = Date.now() }) {
  const start = row.start === "fork" ? "forks main's context" : row.forkContext ? "fork switch on; main runs another model, so it starts cold" : "cold, with a brief built from the records"
  const progress = card.progress
  return {
    header: {
      title: agentTitle(row.name), icon: card.icon, color: card.color, pack: card.pack, custom: card.custom, activity: card.activity,
      chips: [{ text: "COUNCIL", tone: "textMuted" }, { text: card.statusText || row.status, tone: card.stateColor ?? "textMuted", filled: true }],
      lines: [{ text: [row.modelName ?? row.model, row.destination].filter(Boolean).join(" · ") || UNKNOWN, tone: "textMuted" },
        ...(progress ? [{ text: progress.detail, tone: "text" }] : [])],
    },
    notes: [progress?.problem ? { text: progress.problem, tone: "error" } : undefined, progress?.notice ? { text: progress.notice, tone: "warning" } : undefined,
      !progress && row.status === "failed" && row.note ? { text: row.note, tone: "error" } : undefined].filter(Boolean),
    sections: [
      { key: "member", title: "MEMBER", rows: [
        ...(row.description ? [{ kind: "text", text: row.description, tone: "text" }] : []),
        pair("seat", row.consultation ? `${row.label ? `${row.label} in ` : ""}${row.consultation}` : "not seated yet"),
        pair("state", `${row.enabled ? "on" : "off"}${row.offAfter ? " · off after this consultation" : ""}`),
        ...(row.note ? [pair("note", row.note, row.status === "failed" ? "error" : "warning")] : []),
        pair("effort", row.effort), pair("start", start),
        ...(row.spendCap ? [pair("spend cap", `$${row.spendCap} per consultation`)] : []),
        ...(hint ? [{ kind: "text", text: hint, tone: "textMuted" }] : []),
      ] },
      contextSection({ usage, context }, timing),
      speedSection({ request: timing }, card.series ?? [], { loading: false, now }),
    ],
  }
}

// A long finding is cut at a word, when one ends past half the preview, and ends with an ellipsis.
export function findingsPreview(text, limit = FINDINGS) {
  const full = oneLine(text ?? "").trim()
  if (cellWidth(full) <= limit) return { preview: full, full, more: false }
  const cut = truncateCells(full, limit - 1, "")
  const space = cut.lastIndexOf(" ")
  return { preview: `${(space > cut.length / 2 ? cut.slice(0, space) : cut).trimEnd()}…`, full, more: true }
}

function agentHeader(item, card, look, phase) {
  const title = agentTitle(item.id)
  return {
    title, icon: card?.icon ?? look.icon ?? "◆", color: card?.color ?? look.color ?? "primary",
    pack: card?.pack ?? roleAvatar(item), custom: card?.custom, activity: card?.activity ?? (item.enabled === false ? "off" : "idle"),
    chips: [{ text: card?.role ?? (item.role === "coder" ? "CODER" : "AGENT"), tone: "textMuted" },
      { text: card?.statusText ?? item.label ?? agentStatusLabel(item), tone: card?.stateColor ?? AGENT_TONE[item.status] ?? "textMuted", filled: true }],
    // The registry name shows where it differs from the title, for the nurelcode commands.
    lines: [{ text: where(item), tone: "textMuted" }, ...(phase ? [{ text: phase, tone: "warning" }] : item.id !== title ? [{ text: item.id, tone: "textMuted" }] : [])],
  }
}

// alone: the task is the dialog's subject, whose header already names it and shows its state.
function taskSection(task, { title, now, coder = false, alone = false }) {
  return { key: "task", title, rows: [
    ...(alone ? [] : [{ kind: "title", text: task.title || task.id, task: task.id }, { kind: "chips", chips: stateChips(task), note: task.id }]),
    ...(coder ? [pair("coder", task.agent ? agentTitle(task.agent) : UNKNOWN)] : []),
    ...(alone ? [pair("context", Number.isFinite(task.context) ? `${count(task.context)} tokens` : UNKNOWN)] : []),
    ...(task.placement ? [pair("assignment", task.placement)] : []),
    pair("branch", task.branch ?? UNKNOWN),
    // null is a task without a candidate; a task read without its record (held) is unknown.
    pair("candidate", task.candidate === undefined ? UNKNOWN : !task.candidate?.commit ? "not submitted" : alone ? task.candidate.commit : task.candidate.commit.slice(0, 12)),
    ...(task.tier ? tierRows(task.tier) : []),
    gauge("requests", task.counters?.modelRequests, task.bounds?.modelRequests),
    gauge("tools", task.counters?.toolCalls, task.bounds?.toolCalls),
    ...(ENDED.has(task.state) ? [] : [pair("deadline", deadline(task.deadlineAt, now))]),
    ...(task.queue?.position ? [pair("queue", `position ${task.queue.position}`)] : []),
    ...taskNotes(task),
  ] }
}

// The label the cards show can stand for several recorded states (blocked, awaiting
// coordinator), so the recorded state and phase show beside it where they differ.
function stateChips(task) {
  const state = taskStateLabel(task) ?? UNKNOWN
  return [{ text: state, tone: TASK_TONE[state] ?? "textMuted", filled: true },
    ...[task.state !== state ? task.state : undefined, task.phase !== task.state ? task.phase : undefined].filter(Boolean).map((text) => ({ text, tone: "textMuted" }))]
}

function taskNotes(task) {
  const integration = task.integration
  // A cancelled task ended on purpose: who ended it, and why, reads as a note, not an error.
  const cancelled = cancelledBy(task)
  return [
    task.heldBy ? ["An earlier main session holds this task; watch it from that session.", "warning"] : undefined,
    task.reviewFailure ? [`Review failed: attempt ${task.reviewFailure.round} · ${task.reviewFailure.id} · ${task.reviewFailure.reason}. The candidate is unapproved; request a fresh review explicitly or cancel.`, "error"] : undefined,
    task.reviewRefund ? [`Review retired: ${task.reviewRefund.reason}. Request a fresh review or cancel.`, "warning"] : undefined,
    task.queue?.quarantined ? [`${UNCONFIRMED}; inspect nurelcode team reconcile --lanes`, "warning"] : undefined,
    integration ? [`Integration: ${integration.status}${integration.currentCandidate || integration.currentOperation ? "" : " (earlier candidate)"} · ${integration.target}`,
      INTEGRATION_TONE[integration.status] ?? "textMuted"] : undefined,
    integration?.currentOperation ? [`Private Git: ${integration.currentOperation} · blocked, kept for inspection; cancel and start a new task to continue`, "error"] : undefined,
    integration?.detail ? [`Integration detail: ${integration.detail}`, "textMuted"] : undefined,
    task.message ? [`Last message: ${task.message.from} · ${task.message.intent} · ${task.message.preview}`, "textMuted"] : undefined,
    cancelled ? [[cancelled.label, cancelled.reason].filter(Boolean).join(" · "), "textMuted"] : task.error ? [`Error: ${task.error}`, "error"] : undefined,
    ...(task.issues ?? []).map((issue) => [`Unconfirmed: ${issue}`, "warning"]),
  ].filter(Boolean).map(([text, tone]) => ({ kind: "text", text, tone }))
}

// The task's test tier, who set it, the diff's own tier when it looks riskier, and open pushback.
function tierRows(tier) {
  return [pair("test tier", `${tier.tier} · ${tier.meaning} · ${tier.by === "main" ? "set by main" : "suggested"}`),
    ...(tier.reason ? [{ kind: "text", text: tier.reason, tone: "textMuted" }] : []),
    ...(tier.waiver ? [{ kind: "text", text: `Main waived the T3 floor for up to ${tier.waiver.files} files and ${tier.waiver.lines} lines: ${tier.waiver.reason}`, tone: "warning" }] : []),
    ...(tier.diff ? [pair("diff tier", `${tier.diff.tier} · ${tier.diff.files} file${tier.diff.files === 1 ? "" : "s"}, ${tier.diff.lines} line${tier.diff.lines === 1 ? "" : "s"}`, tier.mismatch ? "warning" : "textMuted")] : []),
    ...(tier.mismatch ? [{ kind: "text", text: `The diff looks riskier than ${tier.tier}.`, tone: "warning" }] : []),
    ...tier.pending.map((request) => ({ kind: "text", text: `${request.from} asks for ${request.tier}: ${request.reason}`, tone: "warning" }))]
}

// own: the dialog is the reviewer's, whose name and model its header already shows.
function reviewSection(task, { own }) {
  const review = task.review
  const verdict = review.verdict
  const test = review.test
  return { key: "review", title: review.direct ? "MERGE GATE" : review.approvalID ? "CARRIED APPROVAL" : "REVIEW", rows: [
    { kind: "chips", chips: review.direct ? [{ text: "no reviewer", tone: "textMuted" }]
      : [{ text: review.approvalID ? "carried" : `attempt ${review.round ?? UNKNOWN}`, tone: "text" },
        verdict ? { text: verdict.approved ? "approved" : "rejected", tone: verdict.approved ? "success" : "error", filled: true } : { text: "no verdict yet", tone: "textMuted" }], note: review.approvalID ?? review.id ?? "" },
    ...(review.direct ? [pair("tested", review.candidate?.commit)]
      : review.approvalID ? [pair("review", review.id), pair("reviewed", review.sourceCandidate?.commit), pair("tested", review.candidate?.commit)] : []),
    ...(own || review.direct ? [] : [pair("reviewer", review.agent ? agentTitle(review.agent) : UNKNOWN), pair("model", where(review)),
      pair("context", Number.isFinite(review.context) ? `${count(review.context)} tokens` : UNKNOWN)]),
    ...(task.reviewBudget ? [{ ...gauge("rejections", task.reviewBudget.used, task.reviewBudget.limit),
      ...(task.reviewBudget.refunded ? { note: `${task.reviewBudget.refunded} infrastructure attempts retired` } : {}) }] : []),
    pair("tests", `${test?.status ?? "not recorded"}${test?.unverified ? ", unverified" : ""}${test?.flaky ? " (flaky; passed on retry)" : ""}${test?.ran ? ` · ${test.ran}` : ""}${test?.command ? ` · ${test.command}` : ""}`,
      test?.unverified ? "warning" : TEST_TONE[test?.status] ?? "textMuted"),
    ...(test?.unverified ? [{ kind: "text", text: `Unverified: ${test.unverified}`, tone: "warning" }] : []),
    ...(test?.plan ? [{ kind: "text", text: test.plan, tone: "textMuted" }] : []),
    ...(test?.attempts > 1 ? [pair("test runs", test.attempts)] : []),
    ...(test?.detail ? [{ kind: "text", text: test.detail, tone: "textMuted" }] : []),
    ...(review.queue?.position ? [pair("queue", `position ${review.queue.position}`)] : []),
    ...(review.queue?.quarantined ? [{ kind: "text", text: `Review ${UNCONFIRMED.toLowerCase()}`, tone: "warning" }] : []),
    ...(verdict?.findings ? [{ kind: "findings", ...findingsPreview(verdict.findings) }] : []),
    ...(review.message ? [{ kind: "text", text: `Last message: ${review.message.from} · ${review.message.intent} · ${review.message.preview}`, tone: "textMuted" }] : []),
  ] }
}

// Main's rewards and concerns after spot-checking the agent's work, newest first, each with the
// task and the evidence main gave.
function standingSection(standing, now) {
  return { key: "standing", title: "STANDING", rows: [
    { kind: "chips", chips: [{ text: `★ ${standing.rewards} reward${standing.rewards === 1 ? "" : "s"}`, tone: standing.rewards ? "success" : "textMuted", filled: standing.rewards > 0 },
      ...(standing.concerns ? [{ text: `${standing.concerns} concern${standing.concerns === 1 ? "" : "s"}`, tone: "warning" }] : [])], note: `score ${standing.score > 0 ? "+" : ""}${standing.score}` },
    ...standing.recent.flatMap((entry) => [pair(ago(entry.at, now), entry.kind === "reward" ? entry.what ?? "reward" : "concern", entry.kind === "reward" ? "success" : "warning"),
      { kind: "text", text: `${entry.title || entry.task}: ${entry.reason}`, tone: "textMuted" }]),
  ] }
}

// Session usage once the server reported tokens; otherwise what the server held for the last
// request (coders and team reviewers report no session usage here); otherwise nothing measured.
function contextSection(item, request) {
  const usage = item.usage
  const limit = usage?.context ?? item.context
  const server = request?.server
  const held = Number.isSafeInteger(server?.cache_n) && Number.isSafeInteger(server?.prompt_n) && limit > 0
    ? server.cache_n + server.prompt_n + (Number.isSafeInteger(server.predicted_n) ? server.predicted_n : 0) : undefined
  const used = usage?.reported ? usage.used : held
  const fraction = Number.isFinite(used) && limit > 0 ? Math.min(1, used / limit) : undefined
  const percent = usage?.reported ? usage.percent : fraction === undefined ? undefined : Math.round(used / limit * 100)
  return { key: "context", title: "CONTEXT", rows: [
    { kind: "gauge", label: "used", fraction, tone: fraction === undefined ? "textMuted" : fraction > 0.9 ? "error" : fraction > 0.75 ? "warning" : "primary",
      text: `${percent === undefined ? UNKNOWN : `${percent}%`} · ${compactTokens(used)} / ${compactTokens(limit)}` },
    pair("tokens", `${count(used)} / ${count(limit)}`),
    ...(usage?.reported ? [
      pair("last turn", `${count(usage.input)} in · ${count(usage.output)} out`), pair("reasoning", `${count(usage.reasoning)} of the output`),
      pair("cache", `${count(usage.cacheRead)} read · ${count(usage.cacheWrite)} write`), pair("cost", `$${usage.cost.toFixed(4)} reported`), pair("session", usage.sessionID ?? UNKNOWN),
    ] : held !== undefined ? [pair("source", "held by the server for the last request")] : [{ kind: "text", text: "No token usage reported yet.", tone: "textMuted" }]),
  ] }
}

function speedSection(timing, series, { loading, now }) {
  const record = timing.request
  const server = record?.server ?? {}
  const rate = requestSpeed(record, now)
  const speed = rate ? `${Math.round(rate)} tok/s` : `${UNKNOWN} tok/s`
  if (!record) return { key: "speed", title: "SPEED", rows: [
    ...(series.length ? [{ kind: "spark", label: "rate", values: series, text: speed }] : []),
    { kind: "text", text: loading ? "Reading saved timing…" : "No request measured yet.", tone: "textMuted" },
  ] }
  const prompt = [Number.isFinite(server.prompt_n) ? `${count(server.prompt_n)} new` : "", Number.isFinite(server.cache_n) ? `${count(server.cache_n)} cached${serverTimings(record).cachedShare !== undefined ? ` (${Math.round(serverTimings(record).cachedShare * 100)}%)` : ""}` : "",
    Number.isFinite(server.prompt_ms) ? `read ${duration(server.prompt_ms)}` : ""].filter(Boolean)
  const measured = serverTimings(record)
  const perSecond = (value) => value === undefined ? "" : `${count(Math.round(value))} tok/s`
  if (measured.prefillRate !== undefined) prompt.push(perSecond(measured.prefillRate))
  const generated = [Number.isFinite(server.predicted_n) ? `${count(server.predicted_n)} tokens` : Number.isFinite(record.outputTokens) ? `${count(record.outputTokens)} tokens` : "",
    Number.isFinite(server.predicted_ms) ? duration(server.predicted_ms) : "", perSecond(measured.decodeRate)].filter(Boolean)
  return { key: "speed", title: "SPEED", rows: [
    series.length ? { kind: "spark", label: "rate", values: series, text: speed } : pair("rate", speed, rate ? "text" : "textMuted"),
    ...(measured.ttftMs !== undefined ? [pair("TTFT", `${duration(measured.ttftMs)} · server, queue and prefill`)] : []),
    pair("first byte", duration(record.firstByteMs)), pair("first output", duration(record.firstOutputMs)), pair("output span", duration(record.outputMs)), pair("total", duration(record.totalMs)),
    ...(measured.totalMs !== undefined ? [pair("server total", duration(measured.totalMs))] : []),
    pair("prompt", prompt.join(" · ") || (Number.isFinite(record.inputTokens) ? `${count(record.inputTokens)} in` : UNKNOWN)),
    pair("generated", generated.join(" · ") || UNKNOWN),
    ...(measured.drafts ? [pair("drafts", `${count(measured.drafts.accepted)} of ${count(measured.drafts.proposed)} accepted · ${Math.round(measured.drafts.accepted / measured.drafts.proposed * 100)}%`)] : []),
    pair("outcome", [record.outcome ?? UNKNOWN, record.finish, record.lowCache ? "low cache reuse" : ""].filter(Boolean).join(" · "), record.outcome === "ended" ? "text" : "warning"),
    ...(timing.summary ? [pair("last summary", [duration(timing.summary.totalMs), timing.summary.outcome !== "ended" ? timing.summary.outcome : "",
      ...[["prompt_n", "new"], ["cache_n", "cached"], ["predicted_n", "generated"]].filter(([key]) => Number.isFinite(timing.summary.server?.[key])).map(([key, label]) => `${count(timing.summary.server[key])} ${label}`)].filter(Boolean).join(" · "))] : []),
  ] }
}

// The newest tool calls first, timed by their elapsed time, which includes waits.
function toolsSection(record, running) {
  const recent = record?.calls?.slice(-5).reverse() ?? []
  if (!recent.length && !running.length) return undefined
  return { key: "tools", title: "TOOLS", rows: [
    ...running.map((call) => pair(Number.isFinite(call.observedMs) ? `≥${seconds(call.observedMs)}` : "running", `${call.tool} · running`, "warning")),
    ...recent.map((call) => pair(seconds(call.elapsedMs), `${call.tool}${call.outcome !== "completed" ? ` · ${call.outcome}` : ""}`, call.outcome === "completed" ? "text" : "warning")),
    { kind: "text", text: "Elapsed times include waits.", tone: "textMuted" },
  ] }
}

// The defaults shown are the runtime's: all reasoning replayed, the repetition guard on.
function settingsSection(item, thinking) {
  const sampling = Object.entries(item.generation?.sampling ?? {})
  return { key: "settings", title: "SETTINGS", rows: [
    pair("output", item.output === undefined ? "provider default" : `${typeof item.output === "number" ? item.output.toLocaleString("en-US") : item.output}${item.thinkingBudget ? ` · thinking up to ${item.thinkingBudget.toLocaleString("en-US")}` : ""}`), pair("thinking", thinking ?? UNKNOWN),
    ...(item.strengths?.length ? [pair("good for", item.strengths.join(", "))] : []),
    ...(item.steps !== undefined ? [pair("turn budget", `${item.steps} model turns`)] : []),
    pair("replay", item.generation?.reasoningRetention ?? "all"), pair("repeat guard", item.generation?.repetitionGuard === false ? "off" : "on"),
    ...(sampling.length ? [pair("sampling", sampling.map(([key, value]) => `${key}=${value}`).join(", "))] : []),
    ...(item.background ? [pair("background", "available")] : []),
  ] }
}

// A cancelled task says who ended it (main, or a later main session releasing an earlier one's)
// and main's reason on a line of its own.
function recentSection(tasks) {
  if (!tasks.length) return undefined
  return { key: "recent", title: "RECENT TASKS", rows: [...tasks.slice(0, RECENT).flatMap((task, index) => {
    const state = taskStateLabel(task)
    const cancelled = cancelledBy(task)
    return [{ kind: "task", id: task.id, index: index + 1, title: task.title || task.id, state: cancelled?.label ?? state, tone: TASK_TONE[state] ?? "textMuted" },
      ...(cancelled?.reason ? [pair("reason", cancelled.reason, "textMuted")] : [])]
  }), ...(tasks.length > RECENT ? [{ kind: "text", text: `${tasks.length - RECENT} more; /workflow lists them`, tone: "textMuted" }] : [])] }
}

function pair(label, value, tone = "text") {
  return { kind: "pair", label, value: value === undefined || value === null || value === "" ? UNKNOWN : String(value), tone }
}

function gauge(label, used, limit) {
  const known = Number.isFinite(used) && Number.isFinite(limit) && limit > 0
  const fraction = known ? Math.min(1, used / limit) : undefined
  return { kind: "gauge", label, fraction, text: `${count(used)}/${count(limit)}`, tone: !known ? "textMuted" : fraction >= 1 ? "error" : fraction >= 0.8 ? "warning" : "primary" }
}

function where(item) {
  return [item.model === "unselected" ? "no model" : item.model, item.destination, Number.isInteger(item.slot) ? `slot ${item.slot}` : ""].filter(Boolean).join(" · ") || UNKNOWN
}

function ago(at, now) {
  if (!Number.isFinite(at)) return UNKNOWN
  const span = Math.max(0, now - at)
  return span < 3600000 ? `${Math.max(1, Math.round(span / 60000))} min ago` : span < 172800000 ? `${Math.round(span / 3600000)} h ago` : `${Math.round(span / 86400000)} d ago`
}

function deadline(at, now) {
  if (!Number.isFinite(at)) return UNKNOWN
  const span = (ms) => ms < 60000 ? `${Math.round(ms / 1000)} s` : ms < 3600000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600000).toFixed(1)} h`
  return at >= now ? `in ${span(at - now)}` : `passed ${span(now - at)} ago`
}

function count(value) {
  return Number.isFinite(value) ? value.toLocaleString("en-US") : UNKNOWN
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return UNKNOWN
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })} s`
}

function seconds(ms) {
  return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : UNKNOWN
}
