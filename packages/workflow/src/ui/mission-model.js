import { extendLabel, gatewayWaitLabel, heldLabel, liveSpeed, requestCapLabel, requestLabel, firstByteLabel, teamPanel, taskProblem, taskWarning } from "../team-panel.js"
import { agentActivity } from "../activity.js"
import { agentLook, agentTitle } from "../appearance.js"
import { compactTokens, turnUsageLabel } from "../usage.js"
import { PACKS, roleAvatar } from "./avatars.js"
import { cellWidth, truncateCells } from "./cells.js"
import { pendingNote } from "./live-roster.js"
import { connectionRow } from "../connect-status.js"
import { productionLog } from "./production-model.js"
import { TASK_KIND } from "./comms-view.js"
import { ENDED } from "../task-states.js"

// Mission control's view model, built from the same team picture as the sidebar. Only
// measured values appear: anything without a source stays undefined and shows as —.
export const PIPELINE = [["QUEUED", ["queued"]], ["CODING", ["running"]], ["REVIEW", ["waiting-review", "reviewing", "approved", "testing"]],
  ["FIXES", ["fixing", "tests-failed"]], ["MERGE", ["ready", "integrating", "merged"]]]
const STATE_COLOR = { thinking: "primary", writing: "warning", reading: "info", tool: "warning", reviewing: "accent", waiting: "warning", error: "error", idle: "textMuted", off: "textMuted" }
// An idle agent whose model is being checked, waits, or cannot serve (src/connect-status.js).
const CONNECTION_COLOR = { connecting: "textMuted", loading: "textMuted", standby: "warning", fallback: "warning", unreachable: "error", unavailable: "error", changed: "warning", unchecked: "textMuted" }
const RANK = { off: 2, idle: 1 }
export const GENERATING = ["thinking", "writing", "reviewing"]
const WORKING = ["thinking", "writing", "reading", "tool", "reviewing"]
// What a card says an agent at work is doing now, in place of its session's "running".
const DOING = { thinking: "thinking", writing: "writing", reading: "reading", tool: "running a tool", reviewing: "reviewing" }

// connections: connectionView(...) (src/connect-status.js), how each model, server and agent connects.
// standing: each agent's standing from main's rewards (the team view's), whose rewards its card counts.
// cast: the theme's (checkCast in src/ui/avatars.js), which an agent wears without an avatar of its own or its role's.
export function missionAgents({ status, providers = {}, owners, tools = {}, tasks = [], timings = {}, looks = {}, slots = {}, parts = {}, series = {}, avatars = new Map(), notices = {}, connections = {}, standing = {}, cast }) {
  const shown = teamPanel(status, tasks, timings).flatMap((group) => group.items)
  const disabled = status.specialists.filter((item) => !item.enabled && !addableHelper(item)).map((item) => ({ ...item, label: "off", details: [] }))
  return [...shown, ...disabled].map((item) => ({ ...card(item, { providers, owners, tools, looks, slots, parts, series, avatars, notices, timings, connections, cast }), ...(standing[item.id]?.rewards ? { stars: standing[item.id].rewards } : {}) }))
    .map((agent, order) => ({ agent, order })).sort((a, b) => (RANK[a.agent.activity] ?? 0) - (RANK[b.agent.activity] ?? 0) || a.order - b.order).map(({ agent }) => agent)
}

function card(item, { providers, owners, tools, looks, slots, parts, series, avatars, notices, timings, connections, cast }) {
  const look = agentLook(looks, item)
  const reviewer = item.kind === "agent" && !item.main && !["coder", "primary"].includes(item.role)
  const slot = slots[item.id]
  const capacity = item.status === "waiting" && (reviewer ? item.task?.review?.queue : item.task?.queue)?.capacity ? item.label : undefined
  const waiting = !capacity && LIVE.includes(item.status) ? gatewayWaitLabel(timings[item.id]) : undefined
  // A coder or reviewer waiting on its task (to start, for its review or the coordinator) runs no turn.
  const operations = item.status === "running" && !item.heldBy ? tools[item.id] ?? [] : []
  // A busy runtime can be waiting for output. Confirm generation from this session’s stream.
  const streamTurn = ["ollama", "nurel"].includes(providers[item.reference?.split("/")[0]]?.kind) && !item.heldBy && !operations.length
    && !waiting && ["running", "retrying"].includes(item.status)
  const record = timings[item.id]
  const phase = streamTurn && item.status === "running" && record?.reference === item.reference
    && (!owners || owners.get(item.id) === record.sessionID) && liveSpeed(record) ? record.live.phase : undefined
  const awaitingOutput = streamTurn && !phase
  const activity = item.enabled === false ? "off" : operations.length ? "tool" : waiting || awaitingOutput ? "waiting"
    : phase === "calling" ? "writing" : phase ? phase : item.status === "waiting" && item.task
    ? "waiting" : agentActivity({ status: item.status, role: reviewer ? "reviewer" : item.role, slot, part: reviewer && item.task ? undefined : parts[item.id] })
  // What the agent does comes first; an idle one shows how the check of its model went: the model
  // it runs on (main's chat model, which /models can switch), or the one saved for it while that
  // change waits to apply, as the user chose it last. A server that cannot serve says so for a
  // model nothing else runs on.
  const saved = item.pending === "change" && item.next ? item.next : item
  const row = connectionRow(connections, { id: item.id, reference: saved.reference, server: saved.destination })
  const link = activity === "idle" && row?.state !== "ready" ? row : undefined
  // A gateway's role is named after the model answering for it now.
  const own = saved === item ? row : connectionRow(connections, { id: item.id, reference: item.reference, server: item.destination })
  // An agent changed since the runtime started says when the change applies (src/ui/live-roster.js);
  // one at work shows its work instead.
  const after = activity === "idle" ? pendingNote(item) : undefined
  // A reply its gateway runs in extend says how far it has thought, its quiet folds included.
  const doing = awaitingOutput ? "awaiting output" : phase === "calling" ? "preparing tool" : activity === "thinking" ? extendLabel(timings[item.id]) ?? DOING[activity] : DOING[activity]
  return {
    id: item.id, title: agentTitle(item.id), icon: look.icon, color: look.color, enabled: item.enabled !== false, main: item.main === true, pending: item.pending,
    // A user avatar file draws in place of the pack; the role's pack stays as its fallback.
    pack: PACKS.includes(look.avatar) ? look.avatar : roleAvatar(item, cast), custom: PACKS.includes(look.avatar) ? undefined : avatars.get(look.avatar),
    role: item.main ? "COORDINATOR" : item.role === "primary" ? "CHAT" : item.role === "coder" ? saved.upstream === "@creative" ? "CREATIVE" : "CODER" : reviewer ? "REVIEWER" : item.kind === "vision" ? "VISION" : item.kind === "image" ? "IMAGE" : "HELPER",
    group: item.main || item.role === "primary" ? "lead" : item.role === "coder" ? "middle" : "side",
    activity, awaitingOutput, stateColor: link ? CONNECTION_COLOR[link.state] : STATE_COLOR[activity], statusText: item.pending === "start" ? "not started" : operations.length ? toolWork(operations) : waiting ? "waiting for gateway" : link?.status ?? (item.status === "running" && !item.heldBy ? doing : undefined) ?? item.label ?? item.status,
    connecting: link?.dim === true,
    // Its task's stage, beside the task while the agent is not generating: "ready to merge".
    stage: item.stage ?? "",
    // The task this agent is on, by title (ids are long and open with the task): a reviewer's
    // says whose task and which native review attempt.
    task: !item.task ? "" : reviewer ? `${agentTitle(item.task.agent)}: ${item.task.title} · attempt ${item.task.review?.round ?? 1}` : item.task.title,
    taskID: item.task?.id ?? "", taskTitle: item.task?.title ?? "",
    // What the card's short task label is cut from: a reviewer's names whose work it reviews.
    label: !item.task ? "" : reviewer ? agentTitle(item.task.agent) : item.task.title,
    ...item.audit && { audit: true },
    model: item.model === "unselected" ? "no model" : own?.name ?? item.model ?? "", restartable: hasTurn(item),
    // Main's turn that a quit, a crash or a host's restart cut short waits for the user to resume it.
    resumable: item.main === true && item.status === "interrupted",
    // A turn that looks stuck: retrying, or with a problem its card names. Only then does a card offer
    // restart; the details and the agent manager offer it for any turn that runs.
    stuck: hasTurn(item) && (item.status === "retrying" || Boolean(item.problem ?? link?.problem)), where: [item.destination, item.slot === undefined || item.slot === null ? "" : `slot ${item.slot}`].filter(Boolean).join(" · "),
    ...cardMetrics({ activity, usage: item.usage, context: item.context, slot, timing: timings[item.id] }),
    // Why a coder stopped comes first, then what holds its task up (a warning beside its live
    // state); otherwise the first detail neither the context line nor the work line already shows:
    // the first detail of an agent on a task describes that task.
    // A task an earlier main session holds names its holder; its notice opens the choice of
    // switching to that session or taking the task over. The graph names a paused one's state, one's
    // the runtime has not started and an idle one's connection, which no avatar activity shows.
    heldBy: item.heldBy ?? "", stateLabel: item.status === "paused" ? "paused" : item.pending === "start" ? "not started" : link?.status,
    series: series[item.id] ?? [], problem: item.problem ?? link?.problem ?? "",
    notice: notices[item.id] ?? link?.notice ?? item.warning ?? capacity ?? (item.heldBy ? "previous session holds it · choose" : after ?? ""),
    note: item.problem ?? link?.problem ?? notices[item.id] ?? link?.notice ?? item.warning ?? capacity ?? after ?? item.details?.slice(item.task ? 1 : 0).find((detail) => !/^Context\b/.test(detail)) ?? "",
  }
}

// Whether an agent has a turn its restart would stop (restartPlan in src/ui/restart-model.js asks
// again when it runs): main's or a chat agent's turn in the open chat, running, retrying or waiting
// for you; a coder's task turn (running or fixing); a team review running; a helper main started
// still at work. Idle, ready, off or unreachable with nothing running, it has none.
function hasTurn(item) {
  if (item.enabled === false || item.pending === "start" || item.audit) return false
  if (item.main || item.role === "primary") return LIVE.includes(item.status)
  if (item.task?.review?.agent === item.id) return item.task.state === "reviewing" && Boolean(item.task.review.id)
  if (item.task) return !item.heldBy && ["running", "fixing"].includes(item.task.state)
  return item.kind === "agent" && LIVE.includes(item.status)
}

const LIVE = ["running", "retrying", "waiting for you"]

// What a card measures of its agent's work, the same for an agent and a council member: the
// context its session holds, the rate it generates at while it generates, how far it got while its
// gateway holds its output back, the prompt its server reads while it reads, and its last turn's
// tokens and first byte for a line of details. usage is sessionUsage of its session, timing its last
// request's record and slot its llama.cpp slot now.
export function cardMetrics({ activity, usage, context, slot, timing }) {
  const waiting = !["idle", "off", undefined].includes(activity) ? gatewayWaitLabel(timing) : undefined
  // Coders and team reviewers report no session usage here: their context is what the server
  // held for their latest request (reused, newly read and generated) of their frozen context.
  const server = timing?.server
  // Nothing measured while it waits, the window its model has: an agent that has not run holds none of it.
  const window = !["idle", "off", undefined].includes(activity) ? undefined : usage?.context > 0 ? usage.context : context
  const held = usage?.reported && usage.context > 0 ? { used: usage.used, context: usage.context, percent: usage.percent }
    : Number.isSafeInteger(server?.cache_n) && Number.isSafeInteger(server?.prompt_n) && context > 0
      ? { used: server.cache_n + server.prompt_n + (Number.isSafeInteger(server.predicted_n) ? server.predicted_n : 0), context }
      : window > 0 ? { used: 0, context: window } : undefined
  return {
    ...(waiting ? { waiting } : {}),
    ctx: held ? { fraction: held.used / held.context, level: held.used / held.context > 0.9 ? "error" : held.used / held.context > 0.75 ? "warning" : "primary",
      text: `${held.percent ?? Math.round(held.used / held.context * 100)}% ${compactTokens(held.used)}/${compactTokens(held.context)}` } : undefined,
    // A slot's numbers belong to the agent doing the work on it: one waiting on a tool (a
    // coordinator waiting for its child on the same slot) or idle does not get them. On a server
    // without llama.cpp slots the rate is the streaming request's; the last request's speed is
    // history (lastTurn), never a rate now.
    tps: waiting || !GENERATING.includes(activity) ? undefined : slot ? slot.phase === "generating" && slot.rate > 0 ? slot.rate : undefined : liveSpeed(timing),
    held: !waiting && GENERATING.includes(activity) ? heldLabel(timing) : undefined,
    reading: !waiting && activity === "reading" && slot?.phase === "prompt" ? { read: compactTokens(slot.read ?? 0), rate: slot.rate > 0 ? Math.round(slot.rate) : undefined } : undefined,
    lastTurn: [usage?.reported ? `Last turn ${turnUsageLabel(usage)}` : requestLabel(timing), firstByteLabel(timing)].filter(Boolean).join(" · "),
  }
}

// A card's model as its room allows: whole, else what comes before " · " (a gateway role without
// the alias answering it), else cut short; nothing in under four cells.
export function modelLabel(model, cells, ellipsis = "…") {
  if (!model || cells < 4) return ""
  if (cellWidth(model) <= cells) return model
  return cellWidth(model.split(" · ")[0]) <= cells ? model.split(" · ")[0] : truncateCells(model, cells, ellipsis)
}

// What a card's work line says after its task label: why the agent stopped or is held up, else
// what its server reads, how far it got while its gateway holds its output back, or the rate it
// generates at (with a sweep or a sparkline before the numbers) while it does, else its task's stage
// or a council member's note. tone is a theme color name.
export function workLine(agent) {
  if (agent.problem) return { text: agent.problem, tone: "error" }
  if (agent.waiting) return { text: agent.waiting, tone: "warning" }
  if (agent.notice && agent.group !== "council") return { text: agent.notice, tone: "warning" }
  const line = agent.reading ? { text: `reading ${agent.reading.read}${agent.reading.rate ? ` · ${agent.reading.rate} t/s` : ""}`, tone: "info", meter: "sweep" }
    : agent.held ? { text: agent.held, tone: "text", meter: "sweep" }
    : GENERATING.includes(agent.activity) || agent.tps !== undefined
      ? { text: agent.tps === undefined ? "— tok/s" : `${Math.round(agent.tps)} tok/s`, tone: "text", meter: agent.series?.length ? "spark" : undefined }
      : { text: agent.stage ?? "", tone: "textMuted" }
  // A council wait reason complements its measured progress; it must not hide
  // prompt reading or tokens/s when the backend is still producing a reply.
  if (agent.notice) return { ...line, text: [line.text, agent.notice].filter(Boolean).join(" · "), tone: line.text ? line.tone : "warning" }
  return line.text || agent.group !== "council" ? line : { ...line, text: agent.note }
}

// A task title's first words, as many whole words as fit in cells, without trailing
// punctuation; a first word longer than that is cut. The card opens the task for the rest.
export function shortTask(title, cells = 16, ellipsis = "…") {
  const words = String(title ?? "").split(/\s+/).filter(Boolean)
  const count = words.findIndex((_, i) => cellWidth(words.slice(0, i + 1).join(" ")) > cells)
  return truncateCells(words.slice(0, count === -1 ? words.length : count).join(" ").replace(/[\s:;,.·—–-]+$/u, "") || words[0] || "", cells, ellipsis)
}

// The graph describes current assignments, even before the first message arrives.
// Traffic remains available as history and must never keep a test or a review alive.
export function missionGraph(view, agents, links, expanded, now) {
  const main = agents.find((agent) => agent.main)?.id
  const unavailable = view.loading || view.error || view.unavailable || view.observedAt && now - view.observedAt > 90000
  const work = unavailable ? [] : view.tasks.filter((task) => !ENDED.has(task.state))
  const assigned = new Set(work.flatMap((task) => [task.agent, ...task.state === "reviewing" ? [task.review?.agent] : []]))
  const idle = agents.filter((agent) => agent.activity === "idle" && !agent.main && !assigned.has(agent.id) && !agent.taskID)
  const group = idle.length >= 3 && work.length > 0
  const visible = group && !expanded ? agents.filter((agent) => !idle.includes(agent)) : agents
  const known = new Set(visible.map((agent) => agent.id))
  const current = work.flatMap((task) => {
    const testing = task.state === "testing"
    const reviewing = task.state === "reviewing" && task.review?.agent
    const kind = testing ? "test" : reviewing ? "review" : ["ready", "integrating"].includes(task.state) ? "merge" : TASK_KIND
    const from = reviewing ? task.agent : main
    const to = reviewing ? task.review.agent : task.agent
    if (!known.has(from) || !known.has(to)) return []
    const blocker = taskProblem(task) || taskWarning(task) || task.outage?.text || task.coordination?.pending && "awaiting coordinator"
      || (task.pause || view.pause) && "paused" || ["stopped", "interrupted"].includes(task.phase) && task.phase
      || task.issues?.length && "status unavailable"
    const active = !blocker && (testing ? (task.review?.test?.gate?.state ?? task.review?.test?.status) === "running"
      : reviewing ? task.review.runner === "active" : task.state === "integrating" || ["running", "fixing"].includes(task.state)
        && task.phase === "executing" && task.runner === "active")
    const label = [task.title, blocker || (active ? task.state : "waiting · " + task.state)].join(" · ")
    return [{ a: from, b: to, heat: active ? 1 : 0.3, last: { from, to, task: task.id, source: "assignment:" + task.id, kind, label, active, current: true } }]
  })
  const history = links.flatMap((link) => {
    if (!link.last || !known.has(link.a) || !known.has(link.b)) return []
    const same = current.findIndex((item) => [item.a, item.b].includes(link.a) && [item.a, item.b].includes(link.b))
    const mail = link.last.kind === "mail"
    if (same >= 0 && (!mail || current[same].last.active || now - Date.parse(link.last.at) >= 600000)) return []
    // Mail takes an idle link. During work the urgent shortcut still opens it.
    if (same >= 0) current.splice(same, 1)
    const recentCall = link.last.phase === "start" && !link.last.task && !unavailable && !view.pause && now - Date.parse(link.last.at) < 90000
    return [{ ...link, last: { ...link.last, ...recentCall ? {} : { active: false, history: true } } }]
  })
  return { agents: visible.toSorted((a, b) => Number(assigned.has(b.id)) - Number(assigned.has(a.id))),
    links: [...current, ...history], idle: group ? idle.length : 0,
    problem: unavailable ? "Task state unavailable" : view.omitted ? `${view.omitted} tasks omitted` : undefined }
}

export function missionTasks(tasks, looks) {
  return tasks.flatMap((task) => {
    const column = PIPELINE.find(([, states]) => states.includes(task.state))?.[0]
    return column ? [{ id: task.id, state: task.state, column, agent: task.agent, title: task.title, color: agentLook(looks, { id: task.agent, kind: "agent", role: "coder" }).color }] : []
  })
}

// What needs attention now leads the log, newest messages after it: servers that cannot be
// reached, a slow merge gate (gate: the team view's notice) and tasks that stopped or are held
// up, each with the reason; production incidents and steps waiting for a decision (production: the
// team view's) among them.
export function missionLog({ events, looks, limit = 50, providers = [], tasks = [], gate, production }) {
  const warnings = [
    ...providers.filter((item) => item.health === "down").map((item) => ({ time: "now".padEnd(8), icon: "✕", color: "error", warning: true,
      text: item.missingKey ? `${laneLabel(item)}: ${item.error} · k sets it` : `${laneLabel(item)} unreachable${item.error ? `: ${item.error}` : ""}` })),
    ...(gate ? [{ time: "now".padEnd(8), icon: "!", color: "warning", warning: true, text: gate.summary }] : []),
    ...productionLog(production),
    ...tasks.filter((task) => !ENDED.has(task.state)).flatMap((task) => {
      const reason = taskProblem(task) ?? taskWarning(task)
      return reason ? [{ time: "now".padEnd(8), icon: "!", color: "warning", warning: true, text: `${task.title || task.id}: ${reason}` }] : []
    }),
  ]
  return [...warnings, ...events.slice(-limit).reverse().map((event) => {
    const date = new Date(event.at)
    return {
      time: Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 8) : "",
      icon: agentLook(looks, { id: event.from, kind: "agent" }).icon, color: agentLook(looks, { id: event.from, kind: "agent" }).color,
      text: `${agentTitle(event.from)} → ${agentTitle(event.to)} · ${event.label}`,
    }
  })]
}

// The heading over the cards. Team agents on and off and council members are counted apart, so a
// council member is never counted as an agent and an agent turned off never as on; working
// counts the cards whose agent generates, reads or runs a tool now.
export function missionCounts({ agents, providers = [] }) {
  const team = agents.filter((agent) => agent.group !== "council")
  const on = team.filter((agent) => agent.enabled).length
  return [`${on} agent${on === 1 ? "" : "s"}`, team.length > on ? `${team.length - on} off` : "", agents.length > team.length ? `${agents.length - team.length} council` : "",
    `${agents.filter((agent) => WORKING.includes(agent.activity)).length} working`, providers.length ? `${providers.length} provider${providers.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ")
}

// What can be done to an agent, as [key, label], the same wherever it is listed: its Mission control
// card and the keys for the selected card, its details and Manage agents. While the runtime runs it,
// it is watched; while it has a turn (restartable: a card's hasTurn, a council member's open turn)
// that turn can be restarted (RESTART: its turn alone, never the app, which only /restart starts
// again); it is edited (model, role, description, thinking effort, removal) and turned off or on. The
// coordinator always runs, so it is never turned off here; its turn a quit or a restart cut short is
// resumed (resumable). compact (a Mission control card and its
// keys) offers restart only for a turn that looks stuck, so a healthy working agent shows none.
export function agentActions(agent, { compact = false } = {}) {
  // A changed agent runs on its old model until its change applies; one added since launch
  // (src/ui/live-roster.js) has nothing running yet, which its card says.
  return [...agent.resumable ? [["i", "resume"]] : [], ...(agent.enabled && agent.pending !== "start" ? [["v", "watch"]] : []), ...(agent.enabled && agent.restartable && (!compact || agent.stuck) ? [["r", "restart"]] : []), ["e", "edit"],
    ...(agent.main ? [] : [["d", agent.enabled ? "disable" : "enable"]])]
}

export const RESTART = "stop this agent's stuck turn and start it again (never the app)"

// Mission control's keys as its help (?) lists them, each a key column and what it does: every key
// src/ui/mission.jsx acts on.
export const MISSION_KEYS = ["Tab, arrows   select an agent", "Enter         open the selected agent",
  "v             watch the selected agent live; m there messages a team coder or reviewer", `r             restart: ${RESTART}; offered only while it has a turn`,
  "i             resume the selected agent's interrupted turn; offered only then",
  "e             edit the selected agent: model, role, description, thinking effort, removal", "d             disable or enable the selected agent, as Manage agents does",
  "1–9           select an agent", "[ ]           switch tabs", "g             show comms or switch between graph and sequence",
  "a             expand or group idle agents", "u             open the latest urgent message", "o             open the selected agent's task",
  "z             zoom comms to the full panel or restore it", "PgUp PgDn     scroll agents or earlier and later messages (also the wheel)", "w             answer a waiting permission or question", "t             theme",
  "m             manage agents", "f             files: search, browse and edit", "s             services: the ports the project's agents and terminals listen on",
  "p             production: the steps waiting for a decision, the recent ones and auto-approve grants",
  "k             set key: paste a key a provider in PROVIDERS reports missing; offered only then", "l             finish level: how far the team takes the goal (Ship, Solid, Polish); offered with a goal",
  "?             these keys", "Esc           unzoom first, then go back to the previous view"]

// A helper that is off with no model (the image to text and text to image a new setup lists) is not
// part of the team: no card, row or count shows it, and Manage agents offers it under Add a helper.
// Images reach a model that reads them meanwhile: main's own when its model takes images. item: a
// roster entry (model "unselected" without one) or a Manage agents row (model null).
export function addableHelper(item) {
  return item.enabled === false && item.kind !== "agent" && [undefined, null, "unselected"].includes(item.model)
}

// A provider's state in PROVIDERS (providerStatus in src/providers-view.js): a short word beside its
// name, and a second line with the reason it cannot serve or a gateway's models counted by state.
// tone is a theme color name.
export function providerLine(item, now = Date.now()) {
  if (item.missingKey) return { word: "needs key", tone: "error", detail: `${item.error} · k sets it` }
  if (item.state === "unreachable") return { word: "unreachable", tone: "error", ...(item.error ? { detail: item.error } : {}) }
  if (item.state === "loading") return { word: `loading${Number.isFinite(item.since) ? ` ${Math.max(0, Math.round((now - item.since) / 1000))}s` : ""}`, tone: "warning", detail: "loading its model; requests wait for it" }
  const counts = item.counts && { detail: `models ${[["ready", "ready"], ["loading", "loading"], ["standby", "standby"], ["unavailable", "offline"]]
    .filter(([state]) => state === "ready" || item.counts[state]).map(([state, word]) => `${item.counts[state] ?? 0} ${word}`).join(" · ")}` }
  if (item.state === "connecting") return { word: "checking…", tone: "warning", ...counts }
  // A check that failed only where it ran (a key missing in this UI) is a note under a ready server.
  const detail = [counts?.detail, item.note].filter(Boolean).join(" · ")
  if (item.state === "ready") return { word: "ready", tone: "success", ...(detail ? { detail } : {}) }
  return { word: item.kind === "openrouter" ? "not checked · cloud" : "not checked", tone: "textMuted" }
}

// The keys providers report missing (providerStatus's missingKey), one issue per key whatever number
// of providers read it: { name, ids, labels, text (where it is missing, as their error says) }. The
// set key action (src/ui/key-dialog.jsx) is offered for each, and only while one is.
export function keyIssues(providers) {
  const missing = providers.filter((item) => item.missingKey)
  return [...new Set(missing.map((item) => item.missingKey))].map((name) => {
    const reading = missing.filter((item) => item.missingKey === name)
    return { name, ids: reading.map((item) => item.id), labels: reading.map((item) => laneLabel(item)).join(", "), text: reading[0].error }
  })
}

// What PROVIDERS' marks mean, as [state, words] for healthMark (src/ui/blocks.jsx), under its list.
export const PROVIDER_KEY = [["ready", "ready"], ["connecting", "checking or loading"], ["unreachable", "unreachable"], ["unchecked", "not checked"]]

// A server set up under a generic name (server, server-2, local) is named by its address. short
// drops the first two parts of an IPv4 address, which the servers of one network share.
export function laneLabel(item, options = {}) {
  if (!/^(server|local)(-\d+)?$/.test(item.label)) return item.label
  return options.short ? item.host.replace(/^\d+\.\d+\.(?=\d+\.\d+)/, "") : item.host
}

// The live generation rate is the sum of agents generating now; none measured means —.
export function missionHeader({ title, goal, agents, requestCap }) {
  const rates = agents.map((agent) => agent.tps).filter((value) => value !== undefined)
  return { session: title, ...(goal ? { goal } : {}),
    ...(requestCap && (requestCap.used > 0 || requestCap.exhausted) ? { requestCap: { used: requestCap.used, limit: requestCap.limit, remaining: requestCap.remaining, active: requestCap.active, exhausted: requestCap.exhausted,
      ...requestCap.adaptive ? { adaptive: true } : {},
      label: requestCap.exhausted ? requestCap.message : requestCapLabel(requestCap) } } : {}),
    rate: rates.length ? rates.reduce((sum, value) => sum + value, 0) : undefined }
}

export function missionWaiting(status) {
  const item = [status.main, ...status.specialists].find((entry) => entry?.status === "waiting for you")
  return item ? { agent: agentTitle(item.id), what: "a permission or question" } : undefined
}

const TOOL_WORK = {
  storyboard: "Storyboard", video_check: "Video QA", video_compose: "Composing", image: "Image", video: "Video", video_edit: "Video edit", mesh: "3D mesh", blender: "Blender", godot: "Godot",
  image_check: "Vision", image_view: "Inspecting", app_view: "Browser", task_test: "Testing", task_review: "Review",
  team_wait: "Team wait", bash: "Shell", read: "Reading", write: "Writing", edit: "Editing",
}

function toolWork(tools) {
  const names = tools.map((tool) => String(tool).replace(/^workflow_/, ""))
  const summary = [...Map.groupBy(names, (name) => Object.hasOwn(TOOL_WORK, name) ? TOOL_WORK[name] : name.replaceAll("_", " "))]
  return summary.map(([label, group]) => group.length > 1 ? `${label} ×${group.length}` : label).join(" + ")
}

// Use the newest reply already in memory and live tool events for sessions
// whose transcript has never been opened. No transcript reads or polling.
export function missionTools({ main, sessionID, children, team, active, state, messages, parts }) {
  const owners = new Map([[main, sessionID]])
  for (const [agent, ids] of Object.entries(children)) {
    if (agent !== main && ids.length) owners.set(agent, ids.find((id) => ["busy", "retry"].includes(state(id))) ?? ids.at(-1))
  }
  if (sessionID && team.sessionID === sessionID) {
    if (team.audit?.sessionID) owners.set(team.audit.agent, team.audit.sessionID)
    for (const task of team.tasks) {
      if (task.heldBy) continue
      if (["running", "fixing"].includes(task.state)) owners.set(task.agent, task.sessionID)
      if (task.state === "reviewing" && task.review?.sessionID && !task.review.approvalID) owners.set(task.review.agent, task.review.sessionID)
    }
  }
  const tools = Object.create(null)
  const live = Object.create(null)
  const calls = []
  const events = Map.groupBy(active.values(), (call) => call.sessionID)
  for (const [agent, id] of owners) {
    if (!id || state(id) === "idle") continue
    const last = messages(id).findLast((message) => message.role === "assistant")
    const latest = last ? parts(last.id) : []
    if (latest.length && !last.time?.completed) live[agent] = latest.at(-1)
    const current = new Map((events.get(id) ?? []).map((part) => [part.id, part]))
    for (const part of latest) {
      if (part.type !== "tool") continue
      if (!last.time?.completed && part.state?.status === "running") current.set(part.id, part)
      else current.delete(part.id)
    }
    if (!current.size) continue
    calls.push(...current.values())
    tools[agent] = [...current.values()].map((part) => part.tool)
  }
  return { owners, tools, live, calls }
}
