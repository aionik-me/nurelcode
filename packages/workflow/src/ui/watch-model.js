import { cellWidth, oneLine, stripControl, truncateCells, wrapCells } from "./cells.js"
import { agentTitle } from "../appearance.js"
import { gatewayOutage } from "../gateway-outage.js"
import { ENDED, reviewAssignments } from "../task-states.js"

// The live view of one agent, opened from its Mission control card: which session the card
// reads, the tail of that session as display lines, and whether the user may write to the
// agent. Only a tail is kept: the newest WATCH_MESSAGES messages, the last TEXT characters of
// each part, and at most LINES lines in all.
export const WATCH_MESSAGES = 8
const TEXT = 6000
const LINES = 400
const USER_LINES = 6
const TOOL_STATUS = { pending: "preparing", running: "running", completed: "done", error: "failed" }
// Input fields that say what a tool call is about, in the order a summary names them.
const FIELDS = ["command", "filePath", "path", "pattern", "url", "query", "subagent_type", "description", "title", "to", "agent", "task_id", "reviewer", "intent", "body", "prompt"]
export const WATCH_STATE = { working: "working", waiting: "waiting for the model", idle: "idle", empty: "no messages yet", unknown: "status unknown" }

// The session a card's agent works in, and where a message to it goes. Main and chat agents
// talk in the chat on screen. A team coder works in its task's session and a team reviewer in
// its review's: the team broker owns both, so the user reaches them only by team mail. A helper
// main started works in its running, else latest, child session, read-only here; a council
// member in its seat of the newest consultation it sat in. local says the terminal UI streams
// the session itself (sessions of its own project folder, not of task or review worktrees).
export function watchTarget({ id, status, sessionID, tasks = [], children = {}, busy = () => false, council = [], consultations = [] }) {
  const name = id.replace(/^council:/, "")
  const title = agentTitle(name)
  if (id.startsWith("council:")) {
    const card = council.find((item) => item.name === name)
    const seat = consultations.find((item) => item.id === card?.consultation)?.members?.find((member) => member.name === name)
    const refusal = `${title} answers main's consultations; ask the council with /council.`
    // A seat forked from main is removed once its consultation ends; reading it only fails.
    if (seat?.removed) return { kind: "council", title, sessionID: undefined, local: false, refusal,
      empty: `${title}'s seat in ${card.consultation} was a fork of main's chat, removed when the consultation ended; its posts stay on the council's board.` }
    return { kind: "council", title, sessionID: seat?.sessionID ?? undefined, local: false,
      empty: `${title} has not sat in a consultation yet.`, refusal }
  }
  if (id === status.main.id) return { kind: "main", title, sessionID, local: true,
    empty: "No chat is open yet.", refusal: "Main is this chat: press Esc and type in the prompt." }
  const item = status.specialists.find((entry) => entry.id === id)
  if (item?.role === "primary") return { kind: "chat", title, sessionID, local: true,
    empty: "No chat is open yet.", refusal: `${title} talks in this chat: switch to it with Tab and type in the prompt.` }
  const active = tasks.filter((task) => !ENDED.has(task.state))
  if (item?.role === "coder" || (!item && tasks.some((task) => task.agent === id))) {
    const task = active.find((entry) => entry.agent === id) ?? tasks.find((entry) => entry.agent === id)
    // Another main session's task keeps its coder busy, but its session and mail belong there.
    if (task?.heldBy) return { kind: "coder", title, sessionID: undefined, local: false, task: { id: task.id, title: task.title, state: task.state },
      empty: `An earlier main session holds ${title}'s task; watch it from that session.`, refusal: `${title}'s task belongs to an earlier main session; message it from there.` }
    return { kind: "coder", title, sessionID: task?.sessionID ?? undefined, local: false,
      task: task && { id: task.id, title: task.title, state: task.state },
      mail: task && !ENDED.has(task.state) ? { to: task.id } : undefined,
      empty: task ? `Its task is ${task.state}; its session starts when the coder's turn begins.` : `No task yet: main has not given ${title} work in this chat.`,
      refusal: `${title} has no active task to message; main gives coders their work.` }
  }
  const ids = children[id] ?? []
  const working = ids.find(busy)
  const assignment = reviewAssignments(active, id)[0]
  if (assignment?.state !== "reviewing" && status.audit?.agent === id) return {
    kind: "audit", title, sessionID: status.audit.sessionID, local: true,
    refusal: "Independent goal verification is read-only. Use /relentless to manage the run.",
  }
  const reviewing = assignment ?? (!working && active.find((task) =>
    !task.heldBy && task.review?.agent === id && !task.review.approvalID && task.review.sessionID))
  if (reviewing) return { kind: "reviewer", title, sessionID: reviewing.review.sessionID ?? undefined, local: false, reference: reviewing.review.model,
    task: { id: reviewing.id, title: reviewing.title, state: reviewing.state },
    mail: reviewing.state === "reviewing" && reviewing.review.id ? { to: reviewing.review.id } : undefined,
    empty: `Its review of ${agentTitle(reviewing.agent)}'s task starts when its turn begins.`,
    refusal: `${title}'s review is ${reviewing.state}; messages reach a reviewer only while it reviews.` }
  return { kind: "helper", title, sessionID: working ?? ids.at(-1), local: true,
    empty: item?.kind === "agent" ? `Main has not started ${title} in this chat yet.` : `${title} answers main's calls directly, without a session to show.`,
    refusal: `${title} is a helper main started; its session is read-only here. Ask main in the chat to pass a message on.` }
}

// The snapshot read from the runtime, with the parts the terminal UI holds live laid over it:
// the runtime saves streamed text only when a part ends, while the terminal UI receives every
// change of its own project's sessions as it happens.
export function watchMessages(polled = [], live = []) {
  const messages = new Map(polled.map((message) => [message.info.id, message]))
  live.forEach((message) => messages.set(message.info.id, { info: message.info,
    parts: [...new Map([...(messages.get(message.info.id)?.parts ?? []), ...message.parts].map((part) => [part.id, part])).values()].sort(byID) }))
  return [...messages.values()].sort((a, b) => byID(a.info, b.info)).slice(-WATCH_MESSAGES)
}

// The runtime's answer to a read of the session's messages: the messages, or why there are none.
// Missing sessions can be permanent or a temporary delay while a turn is starting.
export function watchReply(reply) {
  if (!reply?.error && Array.isArray(reply?.data)) return { messages: reply.data }
  const error = reply?.error?.data?.message ?? reply?.error?.message ?? "no messages returned"
  return reply?.response?.status === 404 || reply?.error?.name === "NotFoundError" ? { error, missing: true } : { error }
}

// Avoid polling a removed session forever. An active task can publish its binding before
// the runtime will serve its messages, so a missing session still gets a slow retry.
export function watchReadDue(target, shot, now) {
  if (!target.sessionID) return false
  if (target.sessionID !== shot.sessionID || !shot.missing) return true
  return Boolean(target.mail || target.kind === "audit") && now - shot.at >= 3000
}

// What the agent does now. A native status, where the terminal UI holds one, decides; otherwise
// the newest message: a finished reply is idle, a prompt without a reply waits for the model.
export function watchState(messages, native) {
  if (["busy", "retry"].includes(native)) return "working"
  if (native === "unknown") return "unknown"
  const last = messages.at(-1)?.info
  if (!last) return "empty"
  if (native === "idle" || last.error || last.time?.completed) return "idle"
  return last.role === "user" ? "waiting" : "working"
}

// The tail as lines: the agent's prompts (their first lines), reasoning and text as written,
// one line per tool call, and what the user sent, in time order. A part still being written
// that the runtime has not saved yet shows as thinking or writing, with how long it has taken.
export function watchLines(messages, { now = Date.now(), root, awaitingOutput, sent = [] } = {}) {
  const entries = [...messages.map((message) => ({ at: message.info.time?.created ?? 0, message })),
    ...sent.map((note, index) => ({ at: note.at, note, index }))].sort((a, b) => a.at - b.at)
  return entries.flatMap((entry) => entry.note
    ? textLines(entry.note.text).map((text, index) => ({ key: `sent:${entry.index}:${index}`, kind: "sent", text: index ? `  ${text}` : `You, by urgent team mail: ${text}` }))
    : shownLines(entry.message, { now, root, awaitingOutput })).slice(-LINES)
}

// One message the view cannot lay out (a shape it does not know) shows as one line, and the rest of
// the session still shows.
function shownLines(message, options) {
  try {
    return messageLines(message, options)
  } catch {
    return [{ key: `${message?.info?.id ?? "message"}:unshown`, kind: "error", text: "(could not render this message)" }]
  }
}

function messageLines(message, { now, root, awaitingOutput }) {
  const info = message.info
  const parts = message.parts ?? []
  if (info.role === "user") return parts.filter((part) => part.type === "text" && !part.ignored && part.text?.trim()).flatMap((part) => {
    const lines = textLines(part.text.slice(0, USER_LINES * 400))
    return [...lines.slice(0, USER_LINES), ...(lines.length > USER_LINES ? [`… ${lines.length - USER_LINES} more lines`] : [])]
      .map((text, index) => ({ key: `${part.id}:${index}`, kind: "user", text: `${index ? " " : "›"} ${text}` }))
  })
  const done = Boolean(info.time?.completed || info.error || awaitingOutput)
  // A reply a model outage ended stopped nothing: the agent's turn waits for the model and goes on
  // (src/model-outage.js), as its card says.
  const failed = info.error ? errorText(info.error) : undefined
  return [...parts.flatMap((part) => partLines(part, { now, root, done })),
    ...(failed ? [{ key: `${info.id}:error`, ...(gatewayOutage(failed) ? { kind: "note", text: `model outage: ${failed}` } : { kind: "error", text: `stopped: ${failed}` }) }] : [])]
}

function partLines(part, { now, root, done }) {
  if (part.type === "tool") return [{ key: part.id, kind: "tool", name: part.tool, summary: toolSummary(part.state?.input, root), status: part.state?.status ?? "pending",
    label: part.state?.status === "error" ? `failed: ${truncateCells(errorText(part.state.error), 120)}` : TOOL_STATUS[part.state?.status] ?? "preparing" }]
  if (part.type === "reasoning" || part.type === "text") {
    if (part.ignored) return []
    if (part.text?.trim()) return textLines(part.text.length > TEXT ? `…${part.text.slice(-TEXT)}` : part.text).map((text, index) => ({ key: `${part.id}:${index}`, kind: part.type, text }))
    if (done || part.time?.end) return []
    return [{ key: `${part.id}:0`, kind: part.type, text: `${part.type === "reasoning" ? "thinking" : "writing"}… ${Math.max(0, Math.round((now - (part.time?.start ?? now)) / 1000))}s` }]
  }
  if (part.type === "patch") return [{ key: part.id, kind: "note", text: `changed ${part.files?.length ?? 0} file${part.files?.length === 1 ? "" : "s"}` }]
  if (part.type === "retry") return [{ key: part.id, kind: "error", text: `retrying (attempt ${part.attempt ?? "?"}): ${errorText(part.error)}` }]
  if (part.type === "compaction") return [{ key: part.id, kind: "note", text: "context compacted" }]
  return []
}

// What a tool call is about, in a few words: its leading fields, paths relative to the project
// or to the task or review worktree they are in.
export function toolSummary(input, root) {
  if (!input || typeof input !== "object") return ""
  // A worktree path starts a word: matching only from a word's start keeps this linear on a long
  // one-line value (a written file's content), where trying every position took seconds.
  const shorten = (value) => {
    const local = value.replaceAll(/(?<!\S)\S*\/\.nurel\/(?:worktrees|reviews)\/[\w-]+\//g, "")
    return root ? local.replaceAll(`${root}/`, "") : local
  }
  const describe = (key) => {
    const value = input[key]
    if (typeof value === "string") return value.trim() ? [shorten(value)] : []
    if (typeof value === "number" || typeof value === "boolean") return [`${key} ${value}`]
    return Array.isArray(value) ? [`${value.length} ${key}`] : []
  }
  // Only the first two fields with something to say are described.
  return oneLine([...FIELDS.filter((key) => Object.hasOwn(input, key)), ...Object.keys(input).filter((key) => !FIELDS.includes(key))]
    .reduce((said, key) => said.length < 2 ? [...said, ...describe(key)] : said, []).join(" · ")).slice(0, 400)
}

// Lines as terminal rows of at most `width` cells: text wraps, a tool call is cut to one row.
export function watchRows(lines, width, ellipsis = "…") {
  return lines.flatMap((line) => {
    if (line.kind !== "tool") return wrapCells(line.text, width).map((text, piece) => ({ key: line.key, piece, kind: line.kind, text }))
    const head = truncateCells(`▸ ${line.name}`, width, ellipsis)
    const tail = truncateCells(` · ${line.label}`, Math.max(0, width - cellWidth(head)), ellipsis)
    const room = width - cellWidth(head) - cellWidth(tail) - 1
    return [{ key: line.key, piece: 0, kind: "tool", status: line.status, head, summary: room > 0 && line.summary ? ` ${truncateCells(line.summary, room, ellipsis)}` : "", tail }]
  })
}

// The rows in view: the newest while following (no anchor), else from the row the user scrolled
// to, which holds still as output arrives; once that row has left the kept tail, the oldest kept
// row shows. fresh says output arrived since the user scrolled away from the newest.
export function watchWindow(rows, height, anchor) {
  const size = Math.max(1, height)
  const bottom = Math.max(0, rows.length - size)
  const start = anchor ? Math.min(bottom, Math.max(0, rows.findIndex((row) => row.key === anchor.key && row.piece === anchor.piece),
    rows.findIndex((row) => row.key === anchor.key))) : bottom
  return { start, end: Math.min(rows.length, start + size), below: Math.max(0, rows.length - start - size), fresh: Boolean(anchor) && newest(rows) !== anchor.newest }
}

// Where scrolling by delta rows leaves the view: anchored on its new top row, or following again
// once it reaches the newest rows.
export function watchScroll(rows, height, anchor, delta) {
  const bottom = Math.max(0, rows.length - Math.max(1, height))
  const start = Math.max(0, Math.min(bottom, watchWindow(rows, height, anchor).start + delta))
  if (start >= bottom) return undefined
  return { key: rows[start].key, piece: rows[start].piece, newest: anchor?.newest ?? newest(rows) }
}

// The view's heading: who the agent is, what it is on and how far its session has got.
export function watchHeader({ card, target, state }) {
  return {
    title: `${card?.icon ? `${card.icon} ` : ""}${card?.title ?? target.title}${card?.role ? ` · ${card.role}` : ""}`,
    summary: [card?.statusText, target.kind === "audit" ? "Independent goal verification" : target.task ? `${target.task.title} (${target.task.state})` : "", card?.model, card?.where].filter(Boolean).join(" · "),
    state: !target.sessionID ? "no session yet" : WATCH_STATE[state === "working" && card?.awaitingOutput ? "waiting" : state],
  }
}

// A part's text as lines: tabs as spaces, no control characters, no runs of blank lines.
function textLines(text) {
  const lines = String(text).replaceAll("\t", "  ").split(/\r?\n/).map((line) => stripControl(line).trimEnd())
    .filter((line, index, all) => line || (index > 0 && all[index - 1]))
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines
}

function errorText(error) {
  return oneLine(error?.data?.message ?? error?.message ?? error?.name ?? String(error ?? "unknown error")).slice(0, 300)
}

function newest(rows) {
  return rows.length ? `${rows.at(-1).key}:${rows.at(-1).piece}` : ""
}

function byID(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
