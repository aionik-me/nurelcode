import { agentTitle } from "../appearance.js"

// What NurelCode does with what the runtime waits on the user for (src/engine/v1/tui.js asks): its
// permission asks and the question tool's questions. The runtime draws its own prompt for one only in
// the chat of a session without a parent, for that session and its direct children; NurelCode's views
// give way to that prompt while it waits, and NurelCode's own prompt brings the others to the user.

// How long an ask no chat on screen shows waits before NurelCode's prompt brings it to the user: the
// council refuses a member's ask well within it, and the user switching back to its chat finds the
// runtime's own prompt there first.
export const ASK_GRACE = 1500

/**
 * The asks NurelCode's own prompt brings to the user, oldest first: those the runtime draws no prompt
 * for on the screen now (shown(ask) is false) that have waited at least ASK_GRACE since first seen
 * (seen: a Map of ids to times) and that the user did not put aside. None while an ask the chat shows
 * waits: the user answers that one first, in the runtime's own prompt.
 */
export function asksElsewhere(asks, { shown, seen, now, aside }) {
  if (asks.some(shown)) return []
  return asks.filter((ask) => !shown(ask) && !aside.has(ask.id) && now - (seen.get(ask.id) ?? now) >= ASK_GRACE)
}

/**
 * NurelCode's prompt for an ask no chat on screen shows: who asks (origin: { title, agent }, as
 * src/engine/v1/tui.js asks.origin gives it), what it wants, and choices that answer it as the
 * runtime's prompt does, or show the chat where that prompt is. A question is answered in its chat.
 */
export function askPrompt(ask, origin) {
  const who = origin.agent ? agentTitle(origin.agent) : "An agent"
  const where = `in "${clip(origin.title, 60)}"`
  const open = { title: "Open its chat", value: "open", description: `${where}, where the runtime's own prompt shows it` }
  if (ask.kind !== "permission") return { title: `${who} has a question ${where}`, what: clip(ask.questions?.[0] ?? "", 160), options: [open] }
  const what = clip(`${ask.permission}${ask.patterns.length ? ` · ${ask.patterns.join(", ")}` : ""}`, 160)
  return {
    title: `${who} needs your permission ${where}`, what,
    options: [
      { title: "Allow once", value: "once", description: what },
      { title: "Allow always", value: "always", description: `${ask.permission} without asking again until NurelCode restarts` },
      { title: "Reject", value: "reject", description: `the call fails, and ${who === "An agent" ? "the agent" : who} is told you rejected it` },
      open,
    ],
  }
}

/**
 * What a toast beside the runtime's prompt says for a permission ask the prompt names only by its
 * permission (NurelCode's own git_init and browser_install: "Call tool git_init"): who asks and what,
 * from the ask's patterns, which NurelCode words as what the call does. Undefined for an ask that
 * names nothing more.
 */
export function askDetail(ask, origin) {
  if (ask.kind !== "permission" || !ask.patterns?.length) return undefined
  return { title: `Permission required · ${ask.permission}`, message: `${origin.agent ? agentTitle(origin.agent) : "An agent"} asks for: ${clip(ask.patterns.join("; "), 300)}` }
}

function clip(text, length) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim()
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`
}
