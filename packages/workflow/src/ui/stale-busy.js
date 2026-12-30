// Check a completed turn promptly. A quiet tool or long prompt needs only
// an occasional check. The server alone decides whether a turn has ended.
export const QUIET_MS = 30000

export function staleStep({ watched = {}, sessionID, shown, signature, completed, now }) {
  if (!sessionID || !["busy", "retry"].includes(shown)) return { watched: {}, ask: false }
  const changed = watched.id !== sessionID || watched.signature !== signature
  const ask = changed ? Boolean(completed) : now - watched.since >= QUIET_MS
  return { watched: changed || ask ? { id: sessionID, signature, since: now } : watched, ask }
}

/** What changes while a turn runs, from the session's last message as the screen holds it ({ info, parts }). */
export function turnSignature(last) {
  if (!last) return "none"
  const part = last.parts?.at(-1)
  return JSON.stringify([last.info?.id, last.info?.finish, last.info?.time?.completed ?? null, last.parts?.length ?? 0, part?.id ?? null, part?.text?.length ?? 0, part?.state?.status ?? null])
}
