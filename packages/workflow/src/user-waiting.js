// Whether the user has written to a coordinator session in a message main has not seen yet. The
// runtime creates a user message at once, even while the session's turn runs, but main reads it
// only at the turn's next step, and one tool call is one step: a tool that waits ends its wait
// when the user writes, so main can answer. user-waiting-plugin.js keeps this state; any plugin
// reads it. A library, not a plugin. Plugin modules load from one folder, so each imports this
// file by the same URL and every plugin in the server process shares this one map.
const sessions = new Map()
// Sessions remembered at most: one for every session a wait or a message ever touched would grow for as
// long as the server runs. The one remembered longest goes first; a wait still holding its signal then
// ends at its own time, as for a missed interruption.
const LIMIT = 256

const entry = (sessionID) => {
  if (!sessions.has(sessionID)) {
    sessions.set(sessionID, { controller: new AbortController() })
    if (sessions.size > LIMIT) sessions.delete(sessions.keys().next().value)
  }
  return sessions.get(sessionID)
}

// Aborts when the user writes to this session; already aborted while such a message waits.
export function userWaiting(sessionID) {
  return entry(sessionID).controller.signal
}

export function userWrote(sessionID, messageID) {
  const current = entry(sessionID)
  current.messageID = messageID
  current.controller.abort()
}

// A request of the session's turn went out answering `messageID`, so main sees every message up
// to it (message ids ascend). A request naming no message clears the state too: a missed
// interruption costs only the old wait, while a stale one would end every later wait at once.
export function turnStarted(sessionID, messageID) {
  const current = sessions.get(sessionID)
  if (current?.controller.signal.aborted && (!messageID || !current.messageID || current.messageID <= messageID)) sessions.delete(sessionID)
}
