// An approach that keeps failing: main, a chat agent or a coder is told once, on its next model
// request, to stop it and switch (its prompt asks it to switch after as many, src/config.js
// APPROACH_CHECK). An approach is scoped to the working folder and matches one subject (its command, or the file it names, else
// its arguments) with whitespace collapsed and every number read as #, so `timeout 120 python3
// golay2.py` and `timeout 300 python3 golay3.py` are one approach. It failed when its command exited
// non-zero (timeout's 124 too), reached its own timeout, or ended on its own error. A user interruption
// or unknown outcome is neither a failure nor a success. APPROACH.failures
// failures among the session's last APPROACH.window results advise; edits and other calls between
// them change nothing, a success of the approach clears its count, and so does the advice, so another
// takes as many failures again. src/repeat-calls-plugin.js reports the results and
// src/generation-runtime.js adds the advice to the session's next request. This process's, in memory.

export const APPROACH = Object.freeze({ failures: 3, window: 20 })
// Sessions remembered at most, the oldest dropped first, and approaches with failures per session.
const SESSIONS = 512
const APPROACHES = 64

// Each session's count of results and, by approach, the result numbers of its recent failures.
const sessions = new Map()
// The advice each session's next request carries.
const notes = new Map()

/**
 * A tool call's result in a session: { tool, subject (its command, file or arguments as text), failed,
 * exit (a command's exit code, null when it was stopped; undefined for other tools) }. failed is
 * undefined for an interrupted or unknown result, which advances the window without clearing failures.
 * When this failure
 * makes APPROACH.failures within the window, the advice waits for the session's next request
 * (takeApproachNote) and this returns { count, shown (the subject in short), note }.
 */
export function approachResult(sessionID, result) {
  const state = sessions.get(sessionID) ?? { results: 0, approaches: new Map() }
  sessions.delete(sessionID)
  sessions.set(sessionID, state)
  if (sessions.size > SESSIONS) sessions.delete(sessions.keys().next().value)
  state.results += 1
  if (result.failed === undefined) return
  const key = `${result.tool}\n${result.workdir ?? ""}\n${result.subject.slice(0, 500).replace(/\d+/g, "#").replace(/\s+/g, " ").trim()}`
  const earlier = state.approaches.get(key) ?? []
  state.approaches.delete(key)
  if (!result.failed) return
  const failures = [...earlier.filter((at) => at > state.results - APPROACH.window), state.results]
  if (failures.length < APPROACH.failures) {
    state.approaches.set(key, failures)
    if (state.approaches.size > APPROACHES) state.approaches.delete(state.approaches.keys().next().value)
    return
  }
  const line = result.subject.replace(/\s+/g, " ").trim()
  const shown = line.length > 160 ? `${line.slice(0, 160)}…` : line
  const ended = result.exit === undefined ? "" : result.exit === null ? ", the last stopped before it ended" : `, the last with exit ${result.exit}`
  const note = `[NurelCode] One approach has now failed ${failures.length} times the same way in your last ${APPROACH.window} tool calls: ${result.tool} \`${shown}\`${ended}. `
    + "Another small change will not fix it: stop, think of two or three other ways (an established method first, one you can check directly next, trial and error last) and switch to the one most likely to work."
  notes.delete(sessionID)
  notes.set(sessionID, note)
  if (notes.size > SESSIONS) notes.delete(notes.keys().next().value)
  return { count: failures.length, shown, note }
}

/** The advice a session's next request carries, taken once; undefined when there is none. */
export function takeApproachNote(sessionID) {
  const note = notes.get(sessionID)
  notes.delete(sessionID)
  return note
}
