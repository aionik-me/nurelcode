import { transcript } from "./engine/index.js"

// Runtime 1.4.3's automatic compaction writes users of its own that never pass through
// chat.message: a compaction user C, then (after the summary S) either a synthetic
// continuation K or, after a provider overflow refusal, an exact replay R of the turn's
// real user. A generation answering C, K or R still belongs to the admitted user that
// chain started from; anything looser is refused, so no arbitrary user gains authority.
export const CONTINUE_TEXT = transcript.continueText
const DEPTH = 64

// The admitted user ID that userID continues, or undefined. messages is the session's
// stored transcript in order; admitted holds the IDs bound through chat.message.
export function admittedRoot(messages, userID, admitted) {
  const position = new Map(messages.map((message, index) => [message.info.id, index]))
  let current = userID
  for (let step = 0; step < DEPTH; step++) {
    if (admitted.has(current)) return current
    const index = position.get(current)
    const message = messages[index]
    if (message?.info.role !== "user") return
    const previous = compactionUser(message) ? turnUser(messages, index) : continued(messages, index)
    if (!previous) return
    current = previous.info.id
  }
}

// The real turn a compaction user summarizes: the nearest earlier user, with only that
// turn's own assistants (finished, failed or empty) in between.
function turnUser(messages, index) {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const message = messages[cursor]
    if (message.info.role !== "user") continue
    if (compactionUser(message) || messages.slice(cursor + 1, index).some((between) => between.info.parentID !== message.info.id)) return
    return message
  }
}

// K or R: directly after a complete summary S of compaction user C (allowing earlier failed
// summaries of that same C between C and S), or a synthetic continuation K directly after a
// complete summary S that retried a pending compaction on an ordinary user P (allowing earlier
// failed summaries of that same P between P and S).
// A clipped, empty or reasoning-only summary hands nothing on (installed 1.4.3 stores finish "stop" and text).
function continued(messages, index) {
  if (index < 2) return
  const summary = messages[index - 1]
  const user = messages[index]
  if (!completedSummary(summary)) return
  const markerAt = messages.slice(0, index - 1).findLastIndex((message) => !(failedSummary(message) && message.info.parentID === summary.info.parentID))
  if (markerAt < 0) return
  const parent = messages[markerAt]
  if (summary.info.parentID !== parent.info.id) return
  if (compactionUser(parent)) {
    if (synthetic(user)) return parent
    const turn = parent.parts[0].overflow === true ? turnUser(messages, markerAt) : undefined
    // A replay copies the turn's real user exactly, its system (none, for a team actor's turn) included.
    if (turn && user.info.system === turn.info.system && sameParts(user.parts, turn.parts)) return parent
    return
  }
  if (synthetic(user) && retriedCompaction(messages, summary.info)) return parent
}

export function completedSummary(message) {
  return transcript.isSummary(message?.info) && !message.info.error && transcript.isComplete(message.info)
    && message.info.finish === "stop"
    && (message.parts ?? []).some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim())
}

export function failedSummary(message) {
  return transcript.isSummary(message?.info) && Boolean(message.info.error) && transcript.isComplete(message.info)
}

// The runtime's finished boundary for pending-compaction selection: any assistant with a truthy
// finish (summaries included), distinct from completedSummary() which requires a usable summary.
export function finishedBoundary(message) {
  return message?.info?.role === "assistant" && Boolean(message.info.finish)
}

// When a compaction marker is still pending (because an earlier summary failed, or a new user
// message landed between marker creation and the compaction loop), the runtime runs that pending
// compaction with parentID set to the newest user rather than to the earlier marker. The primary
// recovery path after failure is a fresh marker through summarizeSession (src/cut-off-plugin.js);
// this check mirrors the runtime's own selector as the last resort for a message that arrives
// before or after that retry. A summary parented to an ordinary user unlocks the session without
// shrinking history; the next turn end compacts through the normal path. Accept such a summary
// only when its parent is a plain user and an allowed compaction marker sits strictly between the
// runtime's finished boundary and that parent.
export function retriedCompaction(messages, assistant, { manual = false } = {}) {
  if (!transcript.isSummary(assistant)) return false
  const assistantAt = messages.findLastIndex((message) => message.info?.id === assistant.id)
  if (assistantAt < 0) return false
  const parentAt = messages.findLastIndex((message, index) => index < assistantAt && message.info?.id === assistant.parentID)
  if (parentAt < 0) return false
  const parent = messages[parentAt]
  if (parent.info?.role !== "user" || !Array.isArray(parent.parts) || parent.parts.some((part) => part?.type === "compaction")) return false
  const boundaryAt = messages.slice(0, assistantAt).findLastIndex(finishedBoundary)
  const pending = messages.slice(boundaryAt + 1, parentAt)
  const marker = pending.findLast((message) => transcript.isCompactionUser(message))
  return Boolean(marker && (compactionUser(marker) || manual && transcript.isManualCompaction(marker)))
}

export function compactionUser(message) {
  return transcript.isAutoCompaction(message)
}

export function synthetic(message) {
  return transcript.isContinuation(message)
}

function sameParts(replay, original) {
  return replay.length === original.length && replay.every((part, index) => part.type === "text" && original[index].type === "text"
    && part.text === original[index].text && !part.synthetic && !original[index].synthetic)
}
