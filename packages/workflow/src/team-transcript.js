import { transcript } from "./engine/index.js"
import { completedSummary, failedSummary, finishedBoundary } from "./team-lineage.js"

// A page of a stored transcript holds at most this many messages.
export const TRANSCRIPT_PAGE = 50
// Upper bound on pages read when checking whether a summary retries a failed compaction marker.
const COMPACTION_RETRY_LIMIT = 500

// The session's stored messages, oldest first, read back from the newest a page at a time until a
// page holds one of `roots` (the admitted users a lineage walk ends at, src/team-lineage.js
// admittedRoot), or to the session's start when none is stored. A walk from a later user stops at
// the first root it meets and never passes one, so it ends the same here as in the whole
// transcript, which each model request and tool call of a compacted coder once read in full.
// Call outside metadata locks. Native transcript I/O does not establish task
// ownership; callers must recheck their frozen admission after this returns.
export async function storedTranscript({ client, actor, signal, roots }) {
  const read = async (before, later = []) => {
    signal?.throwIfAborted()
    const page = await transcript.messagePage(client, { sessionID: actor.sessionID, directory: actor.directory, limit: TRANSCRIPT_PAGE, before, signal })
    signal?.throwIfAborted()
    if (!page) throw new Error("Stored native transcript is missing, foreign or ambiguous")
    const next = page.before
    const combined = [...page.messages, ...later]
    const rootAt = combined.findIndex((message) => roots.has(message?.info?.id))
    const afterRoot = rootAt >= 0 ? combined.slice(rootAt + 1) : []
    const summaryAfterRoot = afterRoot.find((message) => !(failedSummary(message) && message.info.parentID === combined[rootAt].info.id))
    // A root answered by a retried summary (skipping failed retries of that same root) needs the
    // unanswered compaction marker before it.
    const needsMarker = rootAt >= 0 && completedSummary(summaryAfterRoot)
      && summaryAfterRoot.info.parentID === combined[rootAt].info.id
      && !combined.slice(0, rootAt).some((message) => finishedBoundary(message) || transcript.isCompactionUser(message))
    // A cursor that does not move would read the same page forever; the pages read are judged below.
    return next && next !== before && (rootAt < 0 || needsMarker) ? read(next, combined) : combined
  }
  const messages = await read(undefined)
  if (messages.some((message) => typeof message?.info?.id !== "string" || !message.info.id
    || message.info.sessionID !== actor.sessionID || !["user", "assistant"].includes(message.info.role) || !Array.isArray(message.parts))
    || new Set(messages.map((message) => message.info.id)).size !== messages.length)
    throw new Error("Stored native transcript is missing, foreign or ambiguous")
  return messages
}

// Stored messages back to the newest compaction marker or finished assistant (bounded), oldest first,
// for verifying a summary retried on a later user message. Returns [] when unreadable or foreign.
export async function compactionRetryTranscript({ client, actor, signal }) {
  const read = async (before, count) => {
    signal?.throwIfAborted()
    const page = await transcript.messagePage(client, { sessionID: actor.sessionID, directory: actor.directory, limit: TRANSCRIPT_PAGE, before, signal })
    signal?.throwIfAborted()
    if (!page) return
    const total = count + page.messages.length
    const next = page.before
    const stop = !next || next === before || total >= COMPACTION_RETRY_LIMIT
      || page.messages.some((message) => finishedBoundary(message) || transcript.isCompactionUser(message))
    if (stop) return page.messages
    const earlier = await read(next, total)
    return earlier ? [...earlier, ...page.messages] : undefined
  }
  const messages = await read(undefined, 0)
  if (!messages || messages.some((message) => typeof message?.info?.id !== "string" || !message.info.id
    || message.info.sessionID !== actor.sessionID || !["user", "assistant"].includes(message.info.role) || !Array.isArray(message.parts))
    || new Set(messages.map((message) => message.info.id)).size !== messages.length) return []
  return messages
}
