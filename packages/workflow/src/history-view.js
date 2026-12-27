/**
 * Thinking's display as the session on screen needs it (src/tui-app.jsx): while a session holding
 * oversized saved reasoning is on screen, thinking is collapsed (hide, and told: the user hears why
 * and how to expand it again), and once another session or none is, the thinking the user had shown
 * comes back (show), unless they expanded or collapsed it themselves meanwhile. Saved reasoning does
 * not change, so each session is scanned (check) until it has loaded, then recent verdicts are kept.
 * state: { verdicts (sessionID → oversized), current, oversized, collapsed (by this) }, { verdicts:
 * new Map() } at first; seen: { sessionID (undefined off a session), loaded, hidden (the display now),
 * check() }. Returns { state, hide, show, told }.
 */
export function thinkingFor(state, seen) {
  const known = seen.sessionID ? state.verdicts.get(seen.sessionID) : false
  const oversized = known ?? seen.check()
  // loaded is read only while the verdict is unknown: a view reading the session for it follows it until then.
  const verdicts = known === undefined && seen.loaded ? new Map(state.verdicts).set(seen.sessionID, oversized) : state.verdicts
  // Evicted verdicts are cheap to recover on the next visit. Never retain
  // every previously opened session or copy that growing list on each switch.
  if (verdicts !== state.verdicts && verdicts.size > 128) verdicts.delete(verdicts.keys().next().value)
  const changed = seen.sessionID !== state.current || oversized !== Boolean(state.oversized)
  // Still collapsed as this left it: the user has not expanded it since.
  const collapsed = Boolean(state.collapsed) && seen.hidden
  const next = { verdicts, current: seen.sessionID, oversized }
  if (changed && oversized && !seen.hidden) return { state: { ...next, collapsed: true }, hide: true, show: false, told: true }
  if (changed && !oversized && collapsed) return { state: { ...next, collapsed: false }, hide: false, show: true, told: false }
  return { state: { ...next, collapsed: oversized && collapsed }, hide: false, show: false, told: false }
}

/** state once the user chose thinking's display themselves (/thinking expand, /thinking collapse): a collapse is no longer this guard's to undo on leaving the session. */
export function thinkingChosen(state) {
  return { ...state, collapsed: false }
}

// The installed TUI renders reasoning as one unbounded markdown/code block.
// Restored output can predate the streaming guard; keep it out of that renderer.
export function oversizedSavedReasoning(messages, parts) {
  return messages.some((message) => {
    if (message.role !== "assistant" || (!message.time?.completed && !message.error)) return false
    return parts(message.id).some((part) => {
      if (part.type !== "reasoning" || typeof part.text !== "string") return false
      if (part.text.length > 65536) return true
      let lines = 1
      for (let index = part.text.indexOf("\n"); index !== -1; index = part.text.indexOf("\n", index + 1))
        if (++lines > 4096) return true
      return false
    })
  })
}
