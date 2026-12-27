import { ENDED_PHASES } from "../council-store.js"
import { agentTitle } from "../appearance.js"
import { agentActivity } from "../activity.js"
import { rosterModel } from "../status.js"
import { PACKS, COUNCIL_PACKS, MEMBER_PACKS } from "./avatars.js"
import { DEFAULT_COUNCIL } from "../council-defaults.js"
import { truncateCells, oneLine } from "./cells.js"
import { cardMetrics } from "./mission-model.js"
import { extendLabel } from "../team-panel.js"

// The council screen's view model: members from the registry rows, their part in the newest
// consultation, a consultation's board and the list of consultations. Pure, so the screen and
// Mission control draw the same picture.
export const COUNCIL_CARD_HEIGHT = 8
export const COUNCIL_TABS = Object.freeze(["members", "board", "objections", "past"])
export const COUNCIL_STATE_COLOR = Object.freeze({ off: "textMuted", idle: "textMuted", thinking: "primary", waiting: "warning", reported: "success", failed: "error" })
// A member's look when it has none of its own: a council pack, never a role's (src/ui/avatars.js),
// the council's icon and a color no role takes by default.
export const COUNCIL_LOOK = Object.freeze({ pack: COUNCIL_PACKS[0], icon: "❖", color: "success" })
const ACTIVITY = { off: "off", idle: "idle", thinking: "thinking", waiting: "waiting", reported: "idle", failed: "error" }
const STARTED = ["pending", "creating", "created", "ready"]
const LOST = ["failed", "unknown"]
// A turn the server has claimed and not settled: its member is at work on it.
const UNSETTLED = ["claimed", "dispatched"]
const TROUBLE = { failed: "failed", "timed-out": "timed out", unknown: "outcome unknown", interrupted: "interrupted", "no-post": "ended without its post" }
const VERDICTS = ["support", "concerns", "object"]

// /btw consultations answer one side question and never show among the council's.
function councilOnly(consultations) {
  return consultations.filter((item) => item.kind !== "btw").sort((a, b) => b.createdAt - a.createdAt)
}

export function activeConsultation(consultations) {
  return councilOnly(consultations).find((item) => !ENDED_PHASES.includes(item.phase))
}

// The one the screen shows: the one picked, else the newest still running, else the newest.
export function currentConsultation(consultations, pick) {
  const council = councilOnly(consultations)
  return council.find((item) => item.id === pick) ?? council.find((item) => !ENDED_PHASES.includes(item.phase)) ?? council[0]
}

// turns: each consultation's turn records by id, once read; they tell a member at work on its turn
// from one waiting for another's. cast: the theme's (checkCast in src/ui/avatars.js).
export function councilCards({ rows, consultations = [], turns = {}, cast }) {
  const council = councilOnly(consultations)
  // A member without a pack of its own (none, an avatar file, a pack the team's roles wear, as
  // councils seated before the council packs were, or the one setup gave a default member before
  // setups left it automatic, unless the user chose it since) is drawn in the theme cast's council
  // packs, then the council packs, that no other member shows while one is left, so members look
  // unlike each other as well as the team.
  const setup = (row) => !row.avatarChosen && DEFAULT_COUNCIL.some((member) => member.name === row.name && member.avatar === row.avatar)
  const chosen = rows.map((row) => MEMBER_PACKS.includes(row.avatar) && !setup(row) ? row.avatar : null)
  const themed = cast?.council ?? []
  const spare = [...themed.filter((pack) => !chosen.includes(pack)), ...COUNCIL_PACKS.filter((pack) => !chosen.includes(pack) && !themed.includes(pack)), ...COUNCIL_PACKS]
  const bare = rows.filter((_, index) => !chosen[index])
  return rows.map((row, index) => {
    const seated = (item) => item.members.some((member) => member.name === row.name)
    const running = council.find((item) => !ENDED_PHASES.includes(item.phase) && seated(item))
    const latest = running ?? council.find(seated)
    const seat = latest?.members.find((member) => member.name === row.name)
    const status = memberStatus(row, latest, seat, Boolean(running), running && turns[running.id]?.filter((turn) => turn.member === row.name))
    // Disabled while it works in a running consultation: it finishes there and sits out the next.
    const offAfter = !row.enabled && Boolean(running) && !LOST.includes(seat.status)
    return { ...row, avatar: chosen[index] ?? (MEMBER_PACKS.includes(row.avatar) ? null : row.avatar), label: running ? seat.letter : "", consultation: latest?.id ?? null, status, offAfter,
      activity: ACTIVITY[status], stateColor: COUNCIL_STATE_COLOR[status], note: seat?.note ?? "", ...bare.includes(row) ? { pack: spare[bare.indexOf(row) % spare.length] } : {} }
  })
}

// A member seated in a running consultation shows what it does there, even when it was
// disabled meanwhile: disabling only keeps it out of the next one. Its turns, once read, tell
// whether it is at work: in the discussion one member speaks at a time, and one that has posted
// waits for the others.
function memberStatus(row, consultation, seat, running, mine) {
  if (running && LOST.includes(seat.status)) return "failed"
  if (running && consultation.phase === "waiting") return "waiting"
  if (running && STARTED.includes(seat.status) && mine?.length && !mine.some((turn) => UNSETTLED.includes(turn.status))) return "idle"
  if (running && STARTED.includes(seat.status)) return "thinking"
  if (running) return "idle"
  if (!row.enabled) return "off"
  if (!seat) return "idle"
  if (LOST.includes(seat.status) || consultation.phase === "failed") return "failed"
  const reported = consultation.result?.members?.find((member) => member.name === row.name)
  return consultation.phase === "reported" && (reported?.reported || reported?.verdict) ? "reported" : "idle"
}

// The board in turn order. Members show as their label and name; main's own posts as Main and
// an investigation's findings as Investigation. A verdict differing from the member's previous
// one is marked as changed.
export function councilBoard(consultation, posts, width = 80) {
  if (!consultation) return []
  const letters = new Map(consultation.members.map((member) => [member.name, member.letter]))
  const ordered = [...posts].sort((a, b) => a.seq - b.seq)
  return ordered.map((post, index) => {
    const previous = post.member ? ordered.slice(0, index).findLast((item) => item.member === post.member && item.verdict)?.verdict ?? null : null
    const who = post.member ? `${letters.get(post.member) ?? "?"} ${post.member}` : post.kind === "investigation" && !post.declined ? "Investigation" : "Main"
    return {
      seq: post.seq, who, member: post.member ?? null, kind: post.kind, verdict: post.verdict ?? null, previous,
      changed: Boolean(post.verdict && previous && previous !== post.verdict), pass: post.pass === true,
      text: truncateCells(oneLine(post.pass ? "passes" : post.text ?? ""), width),
      request: post.request?.question ? oneLine(post.request.question) : null, answers: post.answers ?? null, declined: post.declined === true,
      ask: post.askLetter ?? null, objections: post.objections?.length ?? 0,
    }
  })
}

// Every council consultation, newest first, with what it concluded.
export function councilSummary(consultations, now = Date.now(), width = 60) {
  return councilOnly(consultations).map((item) => ({
    id: item.id, question: truncateCells(oneLine(item.question ?? ""), width), phase: item.phase, active: !ENDED_PHASES.includes(item.phase), origin: item.origin ?? "main",
    agreement: item.result?.agreement ? VERDICTS.filter((verdict) => item.result.agreement[verdict]).map((verdict) => `${item.result.agreement[verdict]} ${verdict}`).join(" · ") : "",
    objections: item.result?.objections?.length ?? 0, unverified: item.result?.unverified === true, age: age(now - item.createdAt),
  }))
}

function age(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  return `${Math.floor(seconds / 86400)}d`
}

// Wide and medium terminals show cards above the board with the objections and consultations
// in a side column; a narrow or short one shows one panel at a time with tabs, as Mission
// control does. Cards are at least 34 columns with 2-column gaps; the side column sits after
// a one-column gutter. cardRows is how many rows of cards fit above a board of 12 rows.
export function councilLayout(width, height) {
  const cardRows = Math.max(1, Math.min(3, Math.floor((height - 3 - 1 - 1 - 2 - 12) / COUNCIL_CARD_HEIGHT)))
  const perRow = (room) => Math.max(1, Math.floor((room + 2) / 36))
  if (width >= 150 && height >= 40) {
    const sideWidth = Math.min(72, Math.max(50, Math.floor(width * 0.3)))
    return { mode: "wide", cardsPerRow: perRow(width - sideWidth - 1), cardRows, boardWidth: width - sideWidth - 1, sideWidth, tabs: [] }
  }
  if (width >= 100 && height >= 30) return { mode: "medium", cardsPerRow: perRow(width - 41), cardRows, boardWidth: width - 41, sideWidth: 40, tabs: [] }
  return { mode: "narrow", cardsPerRow: width >= 110 ? 3 : width >= 72 ? 2 : 1, cardRows, boardWidth: width, sideWidth: 0, tabs: [...COUNCIL_TABS] }
}

// A member's avatar, icon and color: its own council or extra pack or avatar file, else the
// council's look (the pack councilCards gave it, drawn too when its avatar file is missing). A pack
// the team's roles wear (a reviewer's cat, a coder's bot) never draws a member.
export function memberLook(card, avatars = new Map()) {
  const pack = MEMBER_PACKS.includes(card.avatar) ? card.avatar : card.pack ?? COUNCIL_LOOK.pack
  return { pack, custom: PACKS.includes(card.avatar) ? undefined : avatars.get(card.avatar), icon: COUNCIL_LOOK.icon, color: card.color ?? COUNCIL_LOOK.color }
}

// Mission control cards for the enabled members and for disabled ones still working in a running
// consultation, in a council group of their own. Ids carry a council: prefix so no action meant
// for an agent reaches a member. live holds each seated member's readings by name, measured as an
// agent's are: usage (sessionUsage of its own messages, memberMessages), context, its slot now,
// its session's newest part, its last request's timing, its rate since the UI opened (series) and
// the last error in its latest turn (turnError). In a running consultation its status says what it
// does and what the board waits for (memberProgress, from consultations and their turns at now).
export function councilMissionCards(cards, { avatars = new Map(), live = {}, consultations = [], turns = {}, now = Date.now() } = {}) {
  return cards.filter((card) => card.enabled || card.offAfter).map((card) => {
    const look = memberLook(card, avatars)
    const seat = live[card.name] ?? {}
    const running = consultations.find((item) => item.id === card.consultation && !ENDED_PHASES.includes(item.phase))
    const progress = running ? memberProgress({ consultation: running, name: card.name, turns: turns[running.id] ?? [], error: seat.error, now }) : undefined
    // A member at work shows what it does now, as an agent's avatar does: its server reading the
    // prompt, a tool running, thinking or writing.
    const activity = card.activity === "thinking" ? agentActivity({ status: "running", slot: seat.slot, part: seat.part }) : card.activity
    return {
      id: `council:${card.name}`, title: agentTitle(card.name), icon: look.icon, color: look.color, enabled: true, pack: look.pack, custom: look.custom,
      role: "COUNCIL", group: "council", activity, stateColor: card.stateColor,
      // Its restart stops a turn sent to its seat and still open, or one its seat works on now.
      restartable: progress?.running === true || ["thinking", "writing", "reading", "tool", "reviewing"].includes(activity),
      // Stuck: its seat retries, its server is slow to answer, or its last turn failed.
      stuck: (progress?.running === true || ["thinking", "writing", "reading", "tool", "reviewing"].includes(activity)) && (/retr|slow|stall/i.test(progress?.text ?? "") || Boolean(seat.error)),
      statusText: [card.label, progress?.text ?? card.status, activity === "thinking" ? extendLabel(seat.timing, now) : "", card.offAfter ? "off after this consultation" : ""].filter(Boolean).join(" · "),
      task: "", taskID: "", taskTitle: "", model: card.modelName ?? card.model, where: [card.destination, card.start].filter(Boolean).join(" · "),
      ...cardMetrics({ activity, usage: seat.usage, context: seat.context, slot: seat.slot, timing: seat.timing }),
      series: seat.series ?? [], progress, problem: progress?.problem || (card.status === "failed" ? card.note : ""), notice: progress?.notice ?? "", note: card.note || card.description || "",
    }
  })
}

// What a seated member does in a running consultation and what the board waits for, from its
// records: its open turn (its kind and, in the discussion, which of its posts of the limit; a
// reminder; how long it has run), else whose turn the board waits for and since when. What went
// wrong comes beside it: a seat that could not start or a last turn that failed, timed out or
// ended unknown (problem), an interrupted turn, an opening or closing without its post, an error
// in its turn's replies (error, turnError) or a reason the server wrote (notice). text is the
// short form for a status line; detail the full one.
export function memberProgress({ consultation, name, turns = [], error, now = Date.now() }) {
  const seat = consultation.members.find((member) => member.name === name)
  const last = turns.filter((turn) => turn.member === name).sort((a, b) => a.n - b.n).at(-1)
  const reason = last?.reason ?? seat?.reason ?? consultation.reason ?? ""
  const kind = turnKind(consultation, name)
  if (LOST.includes(seat?.status)) return { text: "failed", detail: `could not take part: ${seat.note ?? seat.status}`, problem: seat.note ?? `its seat is ${seat.status}`, notice: reason }
  if (last && UNSETTLED.includes(last.status)) return { ...openTurn(last, kind, now), problem: "", notice: reason || (error ? `last call: ${oneLine(error)}` : "") }
  const failed = ["failed", "timed-out", "unknown"].includes(last?.status)
  // A discussion turn without a post is a pass; an opening or closing one gets a reminder.
  const trouble = last && TROUBLE[last.status] && !(last.status === "no-post" && last.kind === "discussion")
    ? `${kind(last)} ${TROUBLE[last.status]}${last.error ?? error ? `: ${oneLine(last.error ?? error)}` : ""}` : ""
  const waits = boardWait(consultation, turns, Boolean(last), now)
  return { text: failed ? `${kind(last)} ${TROUBLE[last.status]}` : waits.text, detail: waits.detail, problem: failed ? trouble : "", notice: reason || (failed ? "" : trouble) }
}

// A turn's kind as a member's status names it: in the discussion, which of its posts of the
// limit (postsPerMember, and one more for each investigation answer) the turn is for.
function turnKind(consultation, name) {
  const limit = (consultation.settings?.postsPerMember ?? 0) + (consultation.board?.bonus ?? 0)
  return (turn, long = false) => turn.kind === "discussion" && limit > 0
    ? `discussion ${Math.min(limit, (consultation.board?.posts?.[name] ?? 0) + 1)}${long ? " of " : "/"}${limit}` : turn.kind
}

// A member's own open turn: its kind, a reminder, and how long it has run since it was sent.
function openTurn(turn, kind, now) {
  const sent = turn.status === "dispatched"
  const running = age(now - (turn.dispatchedAt ?? turn.createdAt))
  return { running: sent, text: `${kind(turn)}${turn.reminder ? " reminder" : ""} · ${sent ? running : "queued"}`,
    detail: `${kind(turn, true)} turn, ${sent ? `running ${running}` : "not sent yet"}${turn.reminder ? " · reminder sent" : ""}` }
}

// What the board waits for while it is not this member's turn: main's answers to investigation
// requests, the members whose turns are open, or with none open the next turn, since the board
// last moved; before the member's first turn (spoke), its seat starting.
function boardWait(consultation, turns, spoke, now) {
  const letter = (member) => consultation.members.find((item) => item.name === member)?.letter ?? "?"
  if (consultation.phase === "waiting") {
    const requests = consultation.requests?.filter((item) => item.status === "open").length ?? 0
    const since = age(now - (consultation.waitingSince ?? consultation.updatedAt ?? consultation.createdAt))
    return { text: `waits for main · ${since}`, detail: `waits for main's ${requests > 1 ? `answers to ${requests} requests` : "answer to a request"} · ${since}` }
  }
  const open = turns.filter((turn) => UNSETTLED.includes(turn.status)).sort((a, b) => a.n - b.n)
  if (open.length) {
    const since = age(now - (open[0].dispatchedAt ?? open[0].createdAt))
    return { text: `waits for ${open.length === 1 ? `${letter(open[0].member)} ${open[0].member}` : open.map((turn) => letter(turn.member)).join(", ")} · ${since}`,
      detail: `waits for ${open.length === 1 ? `${letter(open[0].member)} ${open[0].member}'s ${open[0].kind} post` : open.map((turn) => `${letter(turn.member)} ${turn.member}`).join(", ")} · ${since}` }
  }
  const moved = age(now - (consultation.updatedAt ?? consultation.createdAt))
  if (spoke) return { text: `waits for the next turn · ${moved}`, detail: `no turn open; the board last moved ${moved} ago` }
  return { text: "starting", detail: "its seat is starting" }
}

// The last error in a turn's replies (turnReplies): a server error on a reply, else a tool call
// the server refused or that failed, as its tool and message.
export function turnError(replies, partsOf) {
  return replies.slice(-5).flatMap((message) => [
    ...partsOf(message.id).filter((part) => part.type === "tool" && part.state?.status === "error").map((part) => `${part.tool}: ${part.state.error}`),
    ...(message.error ? [message.error.data?.message ?? message.error.name] : []),
  ]).at(-1)
}

// Each member's seat in the consultation its card shows, described as the roster describes an
// agent (src/status.js): where its model runs (its seat's snapshot: a full server can move a cold
// member to another with the same model), the agent and model its requests are recorded under,
// its session, and for a fork its own turns. A fork seat removed with its consultation has no
// session left. status says whether it works now, which a slot's live reading needs, and
// convened whether its consultation still runs.
// turns: each consultation's turn records by consultation id.
export function memberSeats(cards, consultations = [], turns = {}) {
  return cards.flatMap((card) => {
    const seat = consultations.find((item) => item.id === card.consultation)?.members.find((member) => member.name === card.name)
    if (!seat?.sessionID || seat.removed) return []
    const model = seat.snapshot?.model
    const place = model?.provider?.models?.[model.alias] ? rosterModel({ providers: { [model.providerID]: model.provider } }, model.reference) : { reference: seat.model ?? card.model }
    return [{ ...place, id: `council:${card.name}`, name: card.name, sessionID: seat.sessionID, start: seat.start, agent: seat.agent ?? (seat.start === "fork" ? "nurel" : "council"),
      status: card.status === "thinking" ? "running" : "idle", convened: Boolean(card.label), turns: (turns[card.consultation] ?? []).filter((turn) => turn.member === card.name).sort((a, b) => a.n - b.n) }]
  })
}

// A member's own messages in its seat's session: a cold seat's session is all its own; a fork
// opens with main's history, so only the replies to its own turns are.
export function memberMessages(seat, messages) {
  return seat.start === "fork" ? turnReplies(messages, seat.turns) : messages
}

// The assistant replies to the given turns, by the turn's own message id.
export function turnReplies(messages, turns) {
  const asked = new Set(turns.map((turn) => turn.messageID))
  return messages.filter((message) => message.role === "assistant" && asked.has(message.parentID))
}

// What the /btw panel shows. The server writes the consultation id and a status onto the
// request record. The member's session is a fork of main, so it opens with main's history:
// only replies to the member's own turn are the answer. The final answer is kept on the
// consultation's result once it is reported.
export function btwView({ request, consultation, turn, messages = [], partsOf = () => [] }) {
  const replies = turn ? turnReplies(messages, [turn]) : []
  const streamed = replies.flatMap((message) => partsOf(message.id)).filter((part) => part.type === "text" && !part.synthetic && !part.ignored && part.text)
    .map((part) => part.text.trim()).filter(Boolean).join("\n\n")
  const refusal = ["refused", "failed"].includes(request?.status) ? request.reason ?? request.error ?? "the server did not take the question"
    : ["failed", "cancelled"].includes(consultation?.phase) ? consultation.endedReason ?? consultation.phase : ""
  const status = refusal ? "refused" : consultation?.phase === "reported" ? "answered" : consultation ? "answering" : "waiting"
  const label = { waiting: "waiting for the server", answering: "answering", answered: "answered", refused: `refused: ${refusal}` }[status]
  return { status, label, answer: streamed || consultation?.result?.answer || "", sessionID: consultation?.members?.[0]?.sessionID ?? null, consultation: consultation?.id ?? null }
}

// Which keys the /btw panel takes. Unfocused, or under a dialog, it takes none. Focused, it never
// takes a Ctrl, Meta or Super combination (the runtime's Ctrl+V pastes a clipboard image), the
// runtime's leader key or the key after it (Ctrl+X W gives the keys back through the runtime's
// own command); it takes every other key, used or not, so none reaches the runtime's plain-key
// commands behind it (Tab switches main's agent, Esc interrupts main, the page keys scroll the
// chat). The panel never listens for paste.
export function btwKey(event, { focused, dialog, leader, afterLeader }) {
  if (!focused || dialog || event.ctrl || event.meta || event.super || leader || afterLeader) return { take: false }
  const scroll = { up: -1, down: 1, pageup: -10, pagedown: 10 }
  if (Object.hasOwn(scroll, event.name)) return { take: true, scroll: scroll[event.name] }
  return { take: true, action: { s: "send", t: "talk", a: "ask", c: "council", p: "pin", x: "close", escape: "close" }[event.name] }
}

export const BTW_KEPT = 10

// The /btw panel docked beside the chat: its questions (request records, oldest first), whether
// it is pinned and whether it holds the keys. A question asked while it is pinned joins it (the
// newest BTW_KEPT stay); unpinned, a question replaces the one shown. Anything else taking the
// screen or the dock (covered) closes an unpinned panel, while a pinned one waits underneath
// without the keys and comes back. Each step returns the panel (undefined once closed) and the
// requests it closed, which the caller closes on the server.
export function btwStep(panel, action) {
  if (action.type === "ask") {
    if (panel?.entries.some((request) => request.id === action.request.id)) return { panel, closed: [] }
    const keep = panel?.pinned || action.followUp
    const entries = [...keep ? panel?.entries ?? [] : [], action.request]
    return { panel: { entries: entries.slice(-BTW_KEPT), pinned: panel?.pinned === true, focused: action.focus }, closed: [...keep ? [] : panel?.entries ?? [], ...entries.slice(0, -BTW_KEPT)] }
  }
  if (!panel) return { panel, closed: [] }
  if (action.type === "close" || action.type === "covered" && !panel.pinned) return { panel: undefined, closed: panel.entries }
  if (action.type === "covered" || action.type === "leave") return { panel: { ...panel, focused: false }, closed: [] }
  if (action.type === "focus") return { panel: { ...panel, focused: true }, closed: [] }
  if (action.type === "pin") return { panel: { ...panel, pinned: !panel.pinned }, closed: [] }
  return { panel, closed: [] }
}
