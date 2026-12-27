// A screen that missed the runtime's word that a turn ended keeps showing the session busy: its
// prompt then holds the user's next message ("running") and mission control shows main thinking,
// though the server runs nothing. The screen catches this itself: a session it has shown busy while
// nothing about it changed for QUIET_MS is checked with the server, and when the server says no
// session of the project runs, the screen reloads its state from the server.

export const QUIET_MS = 30000
// After a reload the check waits this long before it may reload again.
export const SETTLE_MS = 120000

/**
 * What the check does next for the session on screen. watched: what it noted last ({ id, signature,
 * since, until }); shown: the screen's state for the session ("busy", "retry", "idle", …);
 * signature: what changes while a turn runs (its last message, parts and their progress).
 * Resolves { watched, ask } where ask says to ask the server now.
 */
export function staleStep({ watched = {}, sessionID, shown, signature, now }) {
  if (!sessionID || !["busy", "retry"].includes(shown)) return { watched: { until: watched.until }, ask: false }
  if (watched.id !== sessionID || watched.signature !== signature) return { watched: { id: sessionID, signature, since: now, until: watched.until }, ask: false }
  return { watched, ask: now - watched.since >= QUIET_MS && now >= (watched.until ?? 0) }
}

/** Whether the server's answer (serverStates: { id: state }) means the screen is stale: nothing of the project runs. */
export function serverIdle(states) {
  return Object.values(states).every((state) => state === "idle")
}

/** What changes while a turn runs, from the session's last message as the screen holds it ({ info, parts }). */
export function turnSignature(last) {
  if (!last) return "none"
  const part = last.parts?.at(-1)
  return JSON.stringify([last.info?.id, last.info?.time?.completed ?? null, last.parts?.length ?? 0, part?.id ?? null, part?.text?.length ?? 0, part?.state?.status ?? null])
}
