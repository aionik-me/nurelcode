import { truncateCells, stripControl } from "./ui/cells.js"

function bodyOf(value) {
  return stripControl(String(value ?? "").slice(0, 2000)).replace(/[\uD800-\uDBFF]$/u, "")
}

function actor(name, context) {
  if (name === "coordinator") return context.coordinator ?? name
  if (context.tasks?.has(name)) return context.tasks.get(name).agent ?? name
  for (const task of context.tasks?.values() ?? [])
    if (task.review?.id === name) return task.review.agent ?? name
  return typeof name === "string" && name ? stripControl(name) : "unknown"
}

// Agent names can come from a model's raw tool input, so anything that is not a printable
// name becomes "unknown".
const nameOf = (value) => typeof value === "string" && stripControl(value).trim() ? truncateCells(stripControl(value).trim(), 64) : "unknown"

function eventOf(value) {
  if (typeof value.source !== "string" || !value.source || !Number.isFinite(Date.parse(value.at))) return
  const body = bodyOf(value.body)
  return { ...value, from: nameOf(value.from), to: nameOf(value.to), body, label: truncateCells(`${value.intent === "question" ? "? " : ""}${body.split(/\r?\n/, 1)[0] || value.kind}`, 120) }
}

// Task membership scopes the log before any name is resolved. Agent names are
// shared across coordinator sessions and cannot establish ownership themselves.
export function fromLog(entry, context) {
  if (!entry || typeof entry !== "object") return
  const taskID = [entry.task, ...(Array.isArray(entry.tasks) ? entry.tasks : [])].find(id => context.taskIDs?.has(id))
  if (!taskID) return
  const task = context.tasks?.get(taskID)
  const base = { source: entry.source, at: entry.at, task: taskID }
  // The harness logs its own notices about a task (failure, merge, budget) as the coordinator
  // mailing itself; they are drawn as coming from that task's coder.
  const notice = entry.from === "coordinator" && entry.to === "coordinator" && task?.agent
  if (entry.type === "message") return eventOf({ ...base,
    ...(typeof entry.id === "string" ? { key: `mail:${entry.id}` } : {}),
    kind: "mail", ...entry.urgent === true ? { urgent: true } : {}, from: notice ? task.agent : actor(entry.from, context), to: actor(entry.to, context), intent: entry.intent, body: entry.body })
  if (entry.type === "verdict") return eventOf({ ...base,
    ...(typeof entry.review === "string" ? { key: `verdict:${entry.review}`, review: entry.review } : {}),
    kind: entry.approved === true ? "approved" : "findings", from: actor(task?.review?.id === entry.review ? entry.review : entry.reviewer, context),
    to: task?.agent ?? "unknown", body: entry.findings || (entry.approved ? "Review approved" : "Review findings") })
  if (entry.type !== "task") return
  const kind = entry.to === "queued" ? "task" : ["waiting-review", "reviewing"].includes(entry.to) ? "review" : entry.to === "testing" ? "test" : entry.to === "merged" ? "merge" : undefined
  if (!kind) return
  const revision = entry.revision ?? entry.transition
  // A review and the test run after it go from the coder to its reviewer.
  const checked = ["review", "test"].includes(kind)
  return eventOf({ ...base, ...(Number.isSafeInteger(revision) && revision >= 0 ? { key: `task:${taskID}:${revision}` } : {}),
    kind, from: checked ? task?.agent ?? actor(entry.agent, context) : actor("coordinator", context),
    to: checked ? task?.review?.agent ?? "reviewer" : task?.agent ?? actor(entry.agent, context),
    body: entry.detail || `${taskID} ${entry.to}` })
}

function stamp(value) {
  const time = typeof value === "number" ? value : Date.parse(value)
  const date = new Date(time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

// Only already-held parts from the selected session and its admitted children.
// Optional sessionAgents gives child callers their real frozen agent identity.
export function fromParts(parts, context) {
  const events = []
  for (const part of parts) {
    if (part.type !== "tool" || !part.id || !context.sessionIDs?.has(part.sessionID)) continue
    const specialist = part.tool?.startsWith("workflow_specialist_")
    const background = ["workflow_agent_start", "workflow_agent_result"].includes(part.tool)
    if (part.tool !== "task" && !specialist && !background) continue
    const state = part.state ?? {}
    const metadata = state.metadata ?? {}
    const taskID = metadata.taskID ?? metadata.task_id
    if (typeof taskID === "string" && taskID.startsWith("task-") && !context.taskIDs?.has(taskID)) continue
    const owned = context.taskIDs?.has(taskID) ? taskID : undefined
    const rootID = context.sessionID ?? context.sessionIDs?.values().next().value
    const from = context.sessionAgents?.get(part.sessionID) ?? (part.sessionID === rootID ? context.coordinator ?? "coordinator" : part.sessionID)
    const to = specialist ? part.tool.slice("workflow_specialist_".length).replaceAll("_", "-") : state.input?.subagent_type ?? metadata.agent ?? state.input?.agent ?? "unknown"
    for (const phase of ["start", "end"]) {
      if (part.tool === "workflow_agent_start" && phase === "end" && state.status !== "error") continue
      if (part.tool === "workflow_agent_result" && (phase === "start" || metadata.status !== "done" && state.status !== "error")) continue
      if (phase === "end" && !["completed", "error"].includes(state.status)) continue
      const at = stamp(state.time?.[phase])
      if (!at) continue
      const event = eventOf({ source: `part:${part.id}:${phase}`, at, sessionID: part.sessionID,
        ...(owned ? { key: `call:${owned}:${phase}`, task: owned } : {}),
        kind: phase === "end" ? "result" : specialist ? "vision" : "task", phase,
        from: phase === "start" ? from : to, to: phase === "start" ? to : from,
        body: phase === "start" ? state.input?.prompt ?? state.input?.description ?? part.tool : state.output ?? state.error ?? "Completed" })
      if (event) events.push(event)
    }
  }
  return events
}

// Source updates replace one observation. A proven semantic key can correlate
// distinct observations; logs win. Unkeyed review cycles and equal text remain.
export function mergeEvents(stream, events, { limit = 200 } = {}) {
  const count = Math.max(0, Math.min(200, Number.isSafeInteger(limit) ? limit : 200))
  if (!count) return []
  const sources = new Map()
  for (const event of [...stream, ...events]) {
    if (!event || typeof event.source !== "string" || !Number.isFinite(Date.parse(event.at))) continue
    const previous = sources.get(event.source)
    sources.set(event.source, { event, arrival: previous?.arrival ?? sources.size })
  }
  const keys = new Map()
  const kept = []
  for (const item of sources.values()) {
    if (!item.event.key) { kept.push(item); continue }
    const previous = keys.get(item.event.key)
    if (!previous) { keys.set(item.event.key, item); continue }
    if (item.event.source.startsWith("log:") && !previous.event.source.startsWith("log:"))
      keys.set(item.event.key, { ...item, arrival: Math.min(item.arrival, previous.arrival) })
  }
  return [...kept, ...keys.values()].sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at) || a.arrival - b.arrival)
    .slice(-count).map(item => item.event)
}

export function links(stream, { window = 8 } = {}) {
  const count = Math.max(0, Number.isSafeInteger(window) ? window : 8)
  if (!count) return []
  const recent = stream.slice(-count)
  const pairs = new Map()
  recent.forEach((event, index) => {
    const actors = [event.from, event.to].sort()
    const key = JSON.stringify(actors)
    const previous = pairs.get(key)
    pairs.set(key, { a: actors[0], b: actors[1], count: (previous?.count ?? 0) + 1, last: event, heat: (index + 1) / recent.length })
  })
  return [...pairs.values()]
}
