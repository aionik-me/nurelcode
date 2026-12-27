import { agentLook, agentTitle } from "../appearance.js"
import { agentConnection, connectionCounts } from "../connect-status.js"
import { oneLine } from "./cells.js"
import { PACKS, roleAvatar } from "./avatars.js"

// How each connection state moves and reads in the loading view: an avatar thinks while its server
// is asked (or the runtime is still starting), reads while the server loads its model (or a gateway
// keeps it on standby), rests once ready and flashes when its model cannot be used.
const STATES = {
  starting: { activity: "thinking", tone: "textMuted" },
  connecting: { activity: "thinking", tone: "textMuted" },
  loading: { activity: "reading", tone: "warning" },
  standby: { activity: "reading", tone: "warning" },
  ready: { activity: "idle", tone: "success" },
  changed: { activity: "idle", tone: "warning" },
  unchecked: { activity: "idle", tone: "textMuted" },
  unreachable: { activity: "error", tone: "error" },
  unavailable: { activity: "error", tone: "error" },
}

// The loading view (src/ui/loading.jsx) while a launch starts: the agents the launch's connection
// record follows (src/connect-status.js), drawn with their Mission control cards' looks, each with
// how its connection goes. Before there is a record (the runtime still starting, or a launch that
// checks nothing) the enabled cards are starting. headline says what the launch waits for: the
// runtime to answer (answered false: it is still loading its agents), then the model servers.
export function loadingView({ record, cards = [], now = Date.now(), answered = true }) {
  const ids = record?.agents ? Object.keys(record.agents) : cards.filter((card) => card.enabled).map((card) => card.id)
  const agents = ids.map((id) => {
    const card = cards.find((item) => item.id === id) ?? { title: agentTitle(id), pack: roleAvatar({ main: id === "nurel", kind: "agent" }), ...agentLook({}, { id, kind: "agent" }) }
    const entry = record?.agents?.[id] ? agentConnection(record, id) : { state: "starting" }
    return { id, title: card.title, pack: card.pack, custom: card.custom, icon: card.icon, color: card.color, ...STATES[entry.state] ?? STATES.connecting, label: label(entry, now) }
  })
  const counts = record?.agents ? connectionCounts(record) : undefined
  return { agents, headline: !answered ? "loading agents…" : !counts ? "starting…" : counts.ready < counts.total ? `connecting to models · ${counts.ready}/${counts.total} ready` : "finishing startup…" }
}

// The cards the loading view draws before Mission control's are ready (src/tui.jsx): the launch's
// roster (src/status.js) in each agent's own looks, as src/ui/mission-model.js draws them.
export function rosterCards(roster, looks = {}, cast) {
  return [{ ...roster.main, main: true, kind: "agent" }, ...roster.specialists.filter((item) => item.enabled && item.kind === "agent")].map((item) => {
    const look = agentLook(looks, item)
    return { id: item.id, title: agentTitle(item.id), icon: look.icon, color: look.color, enabled: true, main: item.main === true, pack: PACKS.includes(look.avatar) ? look.avatar : roleAvatar(item, cast) }
  })
}

function label(entry, now) {
  if (entry.state === "loading") return `loading ${Math.max(0, Math.round((now - entry.since) / 1000))}s`
  if (entry.state === "changed") return "model changed"
  if (entry.state === "unchecked") return "not checked"
  return entry.state
}

// A reload briefly clears the runtime's session store. Keep only visible reply
// text for this route, in memory. Never copy a user draft, tools or reasoning.
export function sessionPreview(sessionID, previous, messages) {
  if (!sessionID) return
  const prior = previous?.sessionID === sessionID ? previous : undefined
  if (!messages) return prior
  const reply = messages.findLast((message) => message.info?.role === "assistant" && message.info.sessionID === sessionID
    && message.parts?.some((part) => part.type === "text" && !part.synthetic && !part.ignored && part.text))
  const text = reply?.parts.findLast((part) => part.type === "text" && !part.synthetic && !part.ignored && part.text)?.text
  return { sessionID, text: text ? oneLine(text.slice(-600)) : prior?.text }
}

// The cover over a chat whose session has not arrived from the server (src/tui.jsx; the runtime
// draws nothing there until it has). lookup is how the server's answer for the session went:
// undefined while asked, "found", or "failed", which is asked again after retryAfter. Once it
// answered either way and the runtime has its first answers (answered), the runtime has
// uncoverAfter more to hold the session; then the screen is the runtime's whatever it holds, so
// nothing stays covered for good. The headline says how busy the host is (agents at work) and,
// after a few seconds, how long it has waited.
export const OPENING_MS = 30000
export const LOOKUP_RETRY_MS = 2000
export function sessionCover({ lookup, answered, agents = 0, seconds = 0 }) {
  const opening = lookup === "found" && answered
  return {
    headline: `${opening ? "opening the session…" : "loading session…"}${agents ? ` · host busy: ${agents} agent${agents === 1 ? "" : "s"} at work` : ""}${seconds >= 3 ? ` · ${seconds}s` : ""}`,
    uncoverAfter: lookup && answered ? OPENING_MS : undefined,
    retryAfter: lookup === "failed" ? LOOKUP_RETRY_MS : undefined,
  }
}
