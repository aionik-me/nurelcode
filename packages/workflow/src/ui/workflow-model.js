import { agentTitle } from "../appearance.js"
import { mergeBlock, taskProblem, taskWarning } from "../team-panel.js"
import { cancelledBy } from "../cancel-record.js"
import { taskStateLabel } from "../team-view.js"
import { oneLine, truncateCells } from "./cells.js"
import { ENDED } from "../task-states.js"

// The Workflow view's model: the team's tasks by stage, the messages agents send each other as
// threads, the team log as a timeline, and the health of the merge gate, slots and lanes. Pure:
// rows are team log entries as the comms feed holds them (src/comms-runtime.js: bodies cut at
// 2000 characters), tasks the team view's (src/team-view.js), times epoch milliseconds.
export const STAGES = [
  { key: "queued", title: "QUEUED", states: ["queued"] },
  { key: "coding", title: "CODING", states: ["running", "fixing"] },
  { key: "review", title: "REVIEW", states: ["waiting-review", "reviewing", "approved"] },
  { key: "gate", title: "GATE · TESTING", states: ["testing", "tests-failed"] },
  { key: "ready", title: "READY · MERGING", states: ["ready", "integrating"] },
  { key: "merged", title: "MERGED", states: ["merged"] },
  { key: "ended", title: "CANCELLED · FAILED", states: ["cancelled", "failed", "timed-out", "rejected"] },
]
export const TABS = ["pipeline", "conversations", "timeline"]
// The timeline's kind filter, in the order a key cycles it.
export const KINDS = ["all", "tasks", "reviews", "mail", "notes", "warnings"]

// Workflow's keys as its help (?) lists them, each a key column and what it does: every key
// src/ui/workflow.jsx acts on.
export const WORKFLOW_KEYS = ["Tab, [ ], 1–3  pipeline, conversations or timeline", "↑↓ Home End    select a task, thread or event (or the mouse wheel over the list)",
  "PgUp PgDn      scroll the history, thread or event beside the list (or the mouse wheel over it)",
  "Enter          pipeline: the task's details; conversations: read the thread across the screen;", "               timeline: go to its task or thread",
  "o              pipeline: the coder's details; conversations: the thread's task", "v              watch the selected task's coder live",
  "i              pipeline: the selected task's screenshots in /screens; offered when it has some",
  "a s            filter by agent, by task", "k              filter the timeline by kind", "x              clear the filters", "l              follow new threads and events live, or stay where you are",
  "w              answer a waiting permission or question", "t              theme", "m              manage agents", "f              files", "?              these keys",
  "Esc            back to the view this opened over, else the chat"]
// The comms feed keeps this much of a body; a body this long is read in full from its mailbox.
export const BODY_LIMIT = 2000
const STATE_TONE = { queued: "textMuted", running: "primary", fixing: "warning", "waiting-review": "warning", reviewing: "accent", approved: "success",
  testing: "accent", "tests-failed": "error", ready: "success", integrating: "primary", merged: "success", cancelled: "textMuted",
  failed: "error", "timed-out": "error", rejected: "error", blocked: "warning", "awaiting coordinator": "warning", "checking team mail": "info" }
const GATE_TONE = { queued: "warning", running: "accent", unconfirmed: "warning", passed: "success", "passed, unverified": "warning", failed: "error" }
const INTENT_TONE = { request: "primary", question: "warning", reply: "text", update: "info", finding: "error", handoff: "accent", note: "textMuted",
  approved: "success", notice: "warning" }
// Root notes that say something went wrong or is held up, for the timeline's warnings.
const TROUBLE = /could not|cannot|refused|failed|stuck|slow|backed up|lost|may not|unreadable|paused|exceeded/i
const LOCK_WINDOW = 60 * 60 * 1000

// The log rows about this coordinator's tasks (a row names its task, or both tasks of a message
// between coders), and the workspace's notes that name no task (the root's wakes, the council).
export function scopedRows(rows, tasks) {
  const ids = new Set(tasks.map((task) => task.id))
  return rows.filter((row) => row && typeof row === "object" && Number.isFinite(Date.parse(row.at)) && (taskIDs(row).some((id) => ids.has(id))
    || (!taskIDs(row).length && ["note", "council"].includes(row.type))))
}

// A display name for an agent id: the root is NurelCode, the council's board and members by name.
export function who(id) {
  if (id === "root") return "NurelCode"
  if (id === "board") return "council board"
  if (typeof id === "string" && id.startsWith("council:")) return id.slice("council:".length)
  return agentTitle(String(id ?? "unknown"))
}

// Every task of the team view by stage, with how long it has been there (from its last
// transition in the log), its gate state and why it is stuck. Empty stages stay, for counts.
export function workflowPipeline({ tasks = [], rows = [], now = Date.now() }) {
  const scoped = scopedRows(rows, tasks)
  return STAGES.map((stage) => ({ ...stage, tasks: tasks.filter((task) => stage.states.includes(task.state)).map((task) => pipelineTask(task, scoped, now)) }))
}

function pipelineTask(task, rows, now) {
  const mine = rows.filter((row) => taskIDs(row).includes(task.id))
  const entered = mine.findLast((row) => row.type === "task" && row.to === task.state)
  const since = entered ? Date.parse(entered.at) : undefined
  const state = taskStateLabel(task)
  const note = mine.findLast((row) => row.type === "note" && ["root", "coordinator"].includes(row.from) && (since === undefined || Date.parse(row.at) >= since))
  // A cancelled task ended on purpose: who ended it, and main's reason, as a note rather than a problem.
  const cancelled = cancelledBy(task)
  return {
    id: task.id, title: task.title || task.id, coder: task.agent, reviewer: task.review?.agent, tier: task.tier?.tier, state, recorded: task.state,
    tone: STATE_TONE[state] ?? "textMuted", since, age: since === undefined ? undefined : Math.max(0, now - since), gate: gateOf(task, since, now),
    reason: cancelled ? undefined : stuckReason(task),
    note: cancelled ? [cancelled.label, cancelled.reason].filter(Boolean).join(" · ") : note ? `${note.from === "root" ? "NurelCode" : "Main"}: ${oneLine(note.detail ?? "")}` : undefined,
    ended: ENDED.has(task.state),
  }
}

// The task's test gate: queued or running (with how long it has been in the gate), unconfirmed,
// passed or failed; nothing when no check of its candidate is recorded.
function gateOf(task, since, now) {
  const test = task.review?.test
  if (!test) return undefined
  const claim = { waiting: "queued", running: "running", unknown: "unconfirmed" }[test.gate?.state]
  // A pass that left something unverified (src/team-review-checks.js gateGaps) never reads as a plain pass.
  const state = claim ?? (test.status === "passed" && test.unverified ? "passed, unverified" : undefined)
    ?? { passed: "passed", failed: "failed", waiting: "queued", running: "running", unknown: "unconfirmed" }[test.status] ?? test.status ?? "unknown"
  const live = ["queued", "running", "unconfirmed"].includes(state) && task.state === "testing" && since !== undefined
  return { state, age: live ? Math.max(0, now - since) : undefined, tone: GATE_TONE[state] ?? "textMuted" }
}

// Why a task is not moving, in words: a recorded problem, then what holds it up (src/team-panel.js:
// waiting for test capacity, an unconfirmed earlier request), an interrupted turn, or a coder
// waiting on the coordinator; an ended task's last error.
export function stuckReason(task) {
  const problem = taskProblem(task) ?? taskWarning(task)
  if (problem) return problem
  if (task.phase === "interrupted") return "Interrupted: the root resumes it, or main cancels it"
  if (task.phase === "stopped") return "Stopped, its work committed: main resumes it, or cancels it"
  if (task.coordination?.pending) return "Waiting for the coordinator's answer"
  if (task.coordination?.checking) return "Checking its team mail"
}

// Everything the log says about one task, oldest first, then its current gate check. tasks:
// the team view's, to name the agents its messages went to.
export function taskHistory({ task, tasks = [], rows = [], main = "nurel" }) {
  if (!task) return []
  const name = namer([task, ...tasks], main)
  const entries = rows.filter((row) => taskIDs(row).includes(task.id)).toSorted(byTime).flatMap((row) => {
    const base = { source: row.source, at: Date.parse(row.at), time: clock(row.at) }
    if (row.type === "task") return [{ ...base, kind: row.to === "merged" ? "merge" : "task", tone: STATE_TONE[row.to] ?? "text",
      title: `${row.from ?? "new"} → ${row.to}`, text: row.detail ? oneLine(row.detail) : "" }]
    if (row.type === "verdict") return [{ ...base, kind: "verdict", tone: row.approved ? "success" : "error",
      title: `${who(name(row.reviewer))} ${row.approved ? "approved" : "found problems"}`, text: String(row.findings ?? "").trim() }]
    if (row.type === "note") return [{ ...base, kind: "note", tone: TROUBLE.test(row.detail ?? "") ? "warning" : "textMuted", title: who(row.from === "coordinator" ? main : row.from), text: oneLine(row.detail ?? "") }]
    if (row.type === "message") return [{ ...base, kind: "mail", tone: INTENT_TONE[row.intent] ?? "text",
      title: `${who(sender(row, name))} → ${who(name(row.to))} · ${row.intent ?? "note"}${row.urgent ? " · urgent" : ""}`, text: oneLine(row.body ?? "").slice(0, 300) }]
    if (row.type === "integration-lock") return [{ ...base, kind: "lock", tone: "warning", title: "merge lock", text: lockText(row) }]
    return []
  })
  const test = task.review?.test
  const gate = gateOf(task, undefined, 0)
  return test ? [...entries, { source: `gate:${task.id}`, kind: "gate", tone: gate.tone, time: "now", title: `gate ${gate.state}`,
    text: [test.ran, test.command, Number.isInteger(test.exitCode) ? `exit ${test.exitCode}` : "", test.flaky ? "flaky, passed on retry" : "", test.unverified ? `unverified: ${test.unverified}` : "", test.detail].filter(Boolean).map(oneLine).join(" · ") }] : entries
}

// Agent-to-agent messages as threads: mail joined by what each reply answers (re), each review's
// verdicts as one thread per task, and the council's board. Newest activity first. filter: an
// agent taking part, a task. agents and tasks list what the filters can choose from.
export function workflowThreads({ rows = [], tasks = [], main = "nurel", council, filter = {} }) {
  const scoped = scopedRows(rows, tasks)
  const name = namer(tasks, main)
  const titles = new Map(tasks.map((task) => [task.id, task.title || task.id]))
  const messages = scoped.filter((row) => row.type === "message").toSorted(byTime).map((row) => message(row, name))
  const byID = new Map(messages.map((item) => [item.id, item]))
  const groups = new Map()
  for (const item of messages) {
    const root = rootOf(item, byID)
    groups.set(root.id, [...groups.get(root.id) ?? [], item])
  }
  const mail = [...groups.entries()].map(([id, list]) => thread({ id, kind: "mail", list, titles, continued: Boolean(list[0].re && !byID.has(list[0].re)) }))
  const reviews = [...new Set(scoped.filter((row) => row.type === "verdict").map((row) => row.task))].map((task) => {
    const list = scoped.filter((row) => row.type === "verdict" && row.task === task).toSorted(byTime).map((row) => ({ id: row.source, at: Date.parse(row.at), from: name(row.reviewer),
      to: name(task), intent: row.approved ? "approved" : "finding", tone: row.approved ? "success" : "error", urgent: false,
      body: String(row.findings ?? "").trim() || (row.approved ? "Review approved" : "Review findings"), task, truncated: false }))
    return thread({ id: `review:${task}`, kind: "review", list, titles, subject: `Review of ${titles.get(task) ?? task}` })
  })
  const board = council?.consultation && council.posts?.length ? [councilThread(council)] : []
  const all = [...mail, ...reviews, ...board].toSorted((a, b) => b.last - a.last)
  const shown = all.filter((item) => (!filter.agent || item.participants.includes(filter.agent)) && (!filter.task || item.task === filter.task))
  return { threads: shown, total: all.length, agents: [...new Set(all.flatMap((item) => item.participants))], tasks: [...new Set(all.map((item) => item.task).filter(Boolean))] }
}

function message(row, name) {
  const body = String(row.body ?? "")
  const intent = notice(row) ? "notice" : row.intent ?? "note"
  return { id: typeof row.id === "string" && row.id ? row.id : row.source, at: Date.parse(row.at), from: sender(row, name), to: name(row.to),
    intent, tone: INTENT_TONE[intent] ?? "text", urgent: row.urgent === true, body, truncated: body.length >= BODY_LIMIT,
    task: row.task, re: typeof row.re === "string" ? row.re : undefined }
}

// The message a reply chain starts from, never looping on a damaged chain.
function rootOf(item, byID, seen = new Set()) {
  const parent = item.re ? byID.get(item.re) : undefined
  if (!parent || seen.has(parent.id)) return item
  return rootOf(parent, byID, seen.add(item.id))
}

function thread({ id, kind, list, titles, subject, continued = false }) {
  const first = list[0]
  const task = first.task
  return { id, kind, messages: list, count: list.length, task, taskTitle: titles.get(task) ?? "", continued,
    subject: subject ?? truncateCells(oneLine(first.body).trim() || first.intent, 120), intent: first.intent, tone: INTENT_TONE[first.intent] ?? "text",
    participants: [...new Set(list.flatMap((item) => [item.from, item.to]))], last: Math.max(...list.map((item) => item.at)),
    urgent: list.some((item) => item.urgent), from: first.from, to: first.to }
}

function councilThread({ consultation, posts }) {
  const list = posts.filter(Boolean).toSorted((a, b) => a.seq - b.seq).map((post) => ({ id: `post:${consultation.id}:${post.seq}`, at: Number(post.at) || 0,
    from: post.member ? `council:${post.member}` : "nurel", to: "board", intent: [post.kind, post.verdict].filter(Boolean).join(" · ") || "post", tone: "secondary", urgent: false, truncated: false,
    body: [post.pass ? "passes" : post.text ?? "", ...(post.points?.length ? ["", "Points:", ...post.points.map((point) => `- ${point}`)] : []),
      ...(post.evidence?.length ? ["", "Evidence:", ...post.evidence.map((item) => `- ${item}`)] : []),
      ...(post.objections?.length ? ["", "Objections:", ...post.objections.map((item) => `- ${item.severity ?? "medium"}: ${item.text}`)] : [])].join("\n").trim() }))
  return { ...thread({ id: `council:${consultation.id}`, kind: "council", list, titles: new Map(), subject: `Council ${consultation.id}: ${truncateCells(oneLine(consultation.question ?? ""), 100)}` }),
    participants: [...new Set(list.map((item) => item.from))] }
}

// The team log newest first, each entry with what it is about and where Enter takes it: a
// message to its thread, anything about a task to that task. filter: kind (KINDS), agent, task.
export function workflowTimeline({ rows = [], tasks = [], main = "nurel", filter = {} }) {
  const scoped = scopedRows(rows, tasks)
  const name = namer(tasks, main)
  const titles = new Map(tasks.map((task) => [task.id, task.title || task.id]))
  const messages = scoped.filter((row) => row.type === "message").map((row) => message(row, name))
  const byID = new Map(messages.map((item) => [item.id, item]))
  return scoped.toSorted(byTime).reverse().flatMap((row) => {
    const event = timelineEvent(row, { name, main, byID })
    return event ? [{ ...event, source: row.source, at: Date.parse(row.at), time: clock(row.at), task: row.task, taskTitle: titles.get(row.task) ?? "" }] : []
  }).filter((event) => matchesKind(event, filter.kind) && (!filter.agent || event.agent === filter.agent || event.to === filter.agent)
    && (!filter.task || event.task === filter.task))
}

function timelineEvent(row, { name, main, byID }) {
  if (row.type === "task") {
    const failed = ["tests-failed", "failed", "timed-out", "rejected"].includes(row.to)
    return { kind: row.to === "merged" ? "merge" : "task", group: "tasks", warning: failed, tone: STATE_TONE[row.to] ?? "text", agent: row.agent,
      text: `${row.from ?? "new"} → ${row.to}${row.detail ? ` · ${oneLine(row.detail)}` : ""}`, target: { tab: "pipeline", task: row.task } }
  }
  if (row.type === "verdict") return { kind: "verdict", group: "reviews", warning: false, tone: row.approved ? "success" : "error", agent: name(row.reviewer), to: name(row.task),
    text: `${row.approved ? "approved" : "found problems"}${row.findings ? ` · ${oneLine(row.findings)}` : ""}`, target: { tab: "conversations", thread: `review:${row.task}` } }
  if (row.type === "message") {
    const item = message(row, name)
    return { kind: "mail", group: "mail", warning: false, tone: INTENT_TONE[item.intent] ?? "text", agent: item.from, to: item.to,
      text: `→ ${who(item.to)} · ${item.intent}${item.urgent ? " · urgent" : ""} · ${oneLine(item.body)}`, target: { tab: "conversations", thread: rootOf(item, byID).id } }
  }
  if (row.type === "integration-lock") return { kind: "lock", group: "notes", warning: true, tone: "warning", agent: "root", text: `merge lock · ${lockText(row)}`,
    target: row.task ? { tab: "pipeline", task: row.task } : undefined }
  if (row.type === "note") {
    const detail = oneLine(row.detail ?? "")
    const kind = row.from === "council" ? "council" : /\bwoke\b|\bwake\b/i.test(detail) ? "wake" : /merge gate|gate test/i.test(detail) ? "gate" : "note"
    return { kind, group: "notes", warning: row.from === "root" && TROUBLE.test(detail), tone: TROUBLE.test(detail) ? "warning" : "textMuted",
      agent: row.from === "coordinator" ? main : row.from === "council" ? "council" : row.from === "root" ? "root" : name(row.from), text: detail,
      target: row.task ? { tab: "pipeline", task: row.task } : undefined }
  }
  if (row.type === "council") return { kind: "council", group: "notes", warning: false, tone: "secondary", agent: "council",
    text: oneLine([row.event, row.consultation, row.detail].filter(Boolean).join(" · ")) }
}

function matchesKind(event, kind) {
  if (!kind || kind === "all") return true
  if (kind === "warnings") return event.warning
  return event.group === kind
}

// The strip under the header: the merge gate (running checks with their time in the gate, the
// queue and its oldest), llama.cpp slots in use, tasks waiting for a generation lane, what the
// root flagged (gate: the team view's notice) and stuck tasks (the first one's reason), the latest
// merge lock wait, and merges that wait on uncommitted work in the main checkout.
export function workflowHealth({ tasks = [], rows = [], providers = [], gate, now = Date.now() }) {
  const pipeline = workflowPipeline({ tasks, rows, now }).flatMap((stage) => stage.tasks)
  const testing = pipeline.filter((task) => task.recorded === "testing" && task.gate)
  const running = testing.filter((task) => ["running", "unconfirmed"].includes(task.gate.state)).map((task) => ({ agent: task.coder, age: task.gate.age, state: task.gate.state }))
  const queued = testing.filter((task) => task.gate.state === "queued")
  const slots = providers.flatMap((item) => item.slots ?? [])
  const known = slots.filter((slot) => slot.state !== "unknown")
  const lanes = tasks.filter((task) => !ENDED.has(task.state) && (task.queue?.position || task.review?.queue?.position)).length
  const stuck = pipeline.filter((task) => !task.ended && task.reason)
  const lock = rows.filter((row) => row?.type === "integration-lock" && now - Date.parse(row.at) < LOCK_WINDOW).toSorted(byTime).at(-1)
  return {
    gate: { running, queued: queued.length, oldest: Math.max(0, ...queued.map((task) => task.gate.age ?? 0)) || undefined },
    slots: known.length ? { busy: known.filter((slot) => ["busy", "reading"].includes(slot.state)).length, total: known.length } : undefined,
    lanes, stuck: stuck.length, reason: stuck[0]?.reason, blocked: mergeBlock(tasks), stall: gate ? { title: gate.title, summary: gate.summary } : undefined,
    lock: lock ? { timedOut: lock.phase === "queued", text: lockText(lock), age: Math.max(0, now - Date.parse(lock.at)) } : undefined,
  }
}

// The health strip as labelled segments, most urgent last so a narrow screen keeps the gate.
export function healthSegments(health) {
  const gate = health.gate
  const runs = gate.running.map((run) => `${who(run.agent)}${run.age !== undefined ? ` ${span(run.age)}` : ""}${run.state === "unconfirmed" ? " unconfirmed" : ""}`)
  return [
    { label: "GATE", tone: gate.running.length || gate.queued ? "accent" : "textMuted",
      text: [gate.running.length ? `running ${runs.join(", ")}` : gate.queued ? "none running" : "idle", gate.queued ? `${gate.queued} queued${gate.oldest ? ` (oldest ${span(gate.oldest)})` : ""}` : ""].filter(Boolean).join(" · ") },
    { label: "SLOTS", tone: health.slots && health.slots.busy >= health.slots.total ? "warning" : "textMuted", text: health.slots ? `${health.slots.busy}/${health.slots.total} busy` : "—" },
    { label: "LANES", tone: health.lanes ? "warning" : "textMuted", text: health.lanes ? `${health.lanes} waiting` : "free" },
    ...(health.lock ? [{ label: "LOCK", tone: "warning", text: `${health.lock.text} · ${span(health.lock.age)} ago` }] : []),
    ...(health.stuck ? [{ label: "STUCK", tone: "warning", text: `${health.stuck} task${health.stuck === 1 ? "" : "s"}${health.reason ? ` · ${health.reason}` : ""}` }] : []),
    ...(health.blocked ? [{ label: "MERGES", tone: "warning", text: `${health.blocked.waiting} waiting: ${health.blocked.short} · ${health.blocked.action}` }] : []),
    ...(health.stall ? [{ label: "!", tone: "warning", text: health.stall.summary || health.stall.title }] : []),
  ]
}

// The next value of a filter that cycles through its choices and back to none.
export function cycle(choices, current) {
  const list = [undefined, ...choices]
  return list[(list.indexOf(current) + 1) % list.length]
}

// A duration in the largest unit that keeps it short: 45s, 12m, 3h 5m, 2d.
export function span(ms) {
  if (!Number.isFinite(ms)) return "—"
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
  return `${Math.floor(seconds / 86400)}d`
}

function lockText(row) {
  return `${row.phase === "queued" ? "wait timed out" : "waiting"} ${Number.isFinite(row.waitedMs) ? span(row.waitedMs) : "—"}${Number.isFinite(row.timeoutMs) ? ` of ${span(row.timeoutMs)}` : ""}${row.target ? ` on ${oneLine(row.target)}` : ""}`
}

// Names in a log row: the coordinator is main, a task or review id its agent; an internal notice
// (the coordinator mailing itself) comes from the root.
function namer(tasks, main) {
  const agents = new Map(tasks.flatMap((task) => [[task.id, task.agent], ...(task.review?.id ? [[task.review.id, task.review.agent]] : [])]))
  return (value) => value === "coordinator" ? main : agents.get(value) ?? (typeof value === "string" && oneLine(value).trim() ? truncateCells(oneLine(value).trim(), 64) : "unknown")
}

function sender(row, name) {
  return notice(row) ? "root" : name(row.from)
}

function notice(row) {
  return row.from === "coordinator" && row.to === "coordinator"
}

function taskIDs(row) {
  return [row.task, ...(Array.isArray(row.tasks) ? row.tasks : [])].filter((id) => typeof id === "string" && id)
}

function byTime(a, b) {
  return Date.parse(a.at) - Date.parse(b.at)
}

function clock(at) {
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 8) : ""
}
