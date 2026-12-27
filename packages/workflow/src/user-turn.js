import { transcript } from "./engine/index.js"

// Turn ownership is used for goal changes. Counting a cancellation as the user's
// direction also requires a specific request to stop an existing task.

/** Messages NurelCode sends main by itself start with one of these tags. */
export const AUTOMATIC = /^\[(?:Team|Council|Bridge)\]/

// Shared by goal tools, the keeper, and request-cap admission. A message containing only an image
// is still the user's input; scope changes in userTurn require their own words. Bridge peer parts
// and automatic notices are never the owner's input.
export function userMessage(message, wordsOnly = false) {
  if (message?.info?.role !== "user") return false
  const first = (message.parts ?? []).find((part) => !part.ignored && (part.type === "file"
    || part.type === "text" && typeof part.text === "string" && part.text.trim()))
  // Automatic messages lead with their reserved tag, including those carrying
  // files. Bridge peer parts carry peer origin metadata. Notes appended to a real user's image
  // must not change its ownership.
  if (first && transcript.isPeerPart(first)) return false
  if (first?.type === "text" && AUTOMATIC.test(first.text.trimStart())) return false
  return (message.parts ?? []).some((part) => !part.synthetic && !part.ignored && !transcript.isPeerPart(part)
    && (part.type === "text" && typeof part.text === "string" && part.text.trim() && !AUTOMATIC.test(part.text.trimStart())
      || !wordsOnly && part.type === "file"))
}

/**
 * The user message that began the assistant turn (context: sessionID and messageID), walking past
 * synthetic continuations after compaction (and, when syntheticContinuations is true, NurelCode's
 * own synthetic nudges and compaction overflow replays); undefined when unreadable. When `bound`
 * is provided (a Set of durably bound message IDs), stops immediately at any message in `bound`.
 */
export async function turnUser(client, directory, context, { syntheticContinuations = false, bound } = {}) {
  if (!context?.sessionID || !context?.messageID) return undefined
  // A long turn's user message can be older than any recent page: fetch these two identities alone.
  const reply = await transcript.message(client, { sessionID: context.sessionID, directory, messageID: context.messageID }).catch(() => undefined)
  const asked = reply?.info?.parentID && await transcript.message(client, { sessionID: context.sessionID, directory, messageID: reply.info.parentID }).catch(() => undefined)
  if (!asked) return undefined
  if (bound?.has(asked.info?.id)) return asked
  if (transcript.isContinuation(asked) || syntheticContinuations && (isSyntheticOnly(asked) || asked.info?.role === "user"))
    return resolveOrigin(client, directory, context.sessionID, asked, { syntheticContinuations, bound })
  return asked
}

/**
 * Whether a tool call's turn (context: its sessionID and messageID) began with the user's own message:
 * the message its reply answers is theirs, with words of their own, never a wake or a synthetic note.
 * Read from the runtime (client, in directory), so a restart forgets nothing; a transcript that cannot
 * be read counts as no.
 */
export async function userTurn(client, directory, context) {
  return userMessage(await turnUser(client, directory, context), true)
}

// A long build can start and abandon many tasks in one human turn. Only
// explicit requests get an exemption from the no-progress limit.
export async function userCancellation(client, directory, context, task) {
  const message = await turnUser(client, directory, context)
  if (!userMessage(message, true) || message.info.time?.created < task.createdAt) return false
  const first = message.parts.find((part) => !part.ignored && !part.synthetic && !transcript.isPeerPart(part)
    && part.type === "text" && typeof part.text === "string" && part.text.trim())
  const target = first?.text.trim().match(/^(?:please\s+)?(?:cancel|stop|drop|abandon)\s+([^,.;!?\n]+)/i)?.[1].trim().toLowerCase()
  return !!target && (["this task", "that task", "the current task", "all tasks", "all active tasks"].includes(target)
    || target.replace(/^task\s+/, "") === task.id.toLowerCase())
}

function isSyntheticOnly(message) {
  const parts = (message?.parts ?? []).filter((part) => !part.ignored)
  if (message?.info?.role !== "user" || !parts.length || !parts.every((part) => part.synthetic === true)) return false
  // Synthetic automatic notices ([Team], [Council], [Bridge]) start their own wake turn rather than
  // continuing an earlier turn.
  const first = parts.find((part) => part.type === "text" && typeof part.text === "string" && part.text.trim())
  return !(first && AUTOMATIC.test(first.text.trimStart()))
}

function sameTextParts(replay, original) {
  return Array.isArray(replay) && Array.isArray(original) && replay.length > 0 && replay.length === original.length
    && replay.every((part, index) => part.type === "text" && original[index].type === "text"
      && part.text === original[index].text && !part.synthetic && !original[index].synthetic)
}

// Walk back from a synthetic continuation, harness synthetic nudge, or overflow replay to the
// user message that started the turn. For ordinary non-synthetic messages that are not an overflow
// replay, returns the message itself once verified against its immediate predecessor.
async function resolveOrigin(client, directory, sessionID, asked, { syntheticContinuations, bound }) {
  const needsWalk = transcript.isContinuation(asked) || syntheticContinuations && isSyntheticOnly(asked)
  const newest = []
  for (let before; newest.length < COMPACTED_READ;) {
    const page = await transcript.messagePage(client, { sessionID, directory, limit: 200, before }).catch(() => undefined)
    if (!page) return needsWalk ? undefined : asked
    newest.push(...page.messages.toReversed())
    const result = turnStart(newest, asked, { syntheticContinuations, bound })
    if (result.done || !page.before || !page.messages.length) return result.found
    before = page.before
  }
  return needsWalk ? undefined : asked
}

// { done, found }: done is false while the messages read (newest first) have not yet reached the
// turn's start; found is the originating user message or undefined.
function turnStart(newest, initial, { syntheticContinuations, bound }) {
  const continuation = (message) => transcript.isContinuation(message) || syntheticContinuations && isSyntheticOnly(message)
  for (let current = initial; ;) {
    if (bound?.has(current.info?.id)) return { done: true, found: current }
    const at = newest.findIndex((message) => message.info?.id === current.info.id)
    if (at < 0) return { done: false, found: undefined }
    if (!continuation(current)) {
      if (!syntheticContinuations) return { done: true, found: current }
      const replayed = overflowOriginal(newest, at, current)
      if (replayed === null) return { done: false, found: undefined }
      if (!replayed) return { done: true, found: current }
      current = replayed
      continue
    }
    const summary = newest[at + 1]
    if (summary && transcript.isSummary(summary.info) && !summary.info.error && summary.info.finish === "stop") {
      const parent = newest.find((message) => message.info?.id === summary.info.parentID)
      if (!parent) return { done: false, found: undefined }
      if (!transcript.isCompactionUser(parent)) {
        current = parent
        continue
      }
    }
    const prior = newest.slice(at + 1).find((message) => message.info?.role === "assistant" && !transcript.isSummary(message.info))
    const start = prior && newest.find((message) => message.info?.id === prior.info.parentID)
    if (!start) return { done: false, found: undefined }
    current = start
  }
}

// If `current` at newest-first index `at` is a compaction overflow replay directly after
// [C(overflow: true), S(C)], returns the original user message it replayed, `null` if more pages
// are needed to find that original, or `undefined` if `current` is not an overflow replay.
function overflowOriginal(newest, at, current) {
  const summary = newest[at + 1]
  if (!summary || !transcript.isSummary(summary.info) || summary.info.error || summary.info.finish !== "stop") return undefined
  const markerAt = newest.findIndex((message, index) => index > at + 1 && message.info?.id === summary.info.parentID)
  if (markerAt < 0) return null
  const marker = newest[markerAt]
  if (!transcript.isAutoCompaction(marker) || marker.parts?.[0]?.overflow !== true) return undefined
  const original = newest.slice(markerAt + 1).find((message) => message.info?.role === "user" && !transcript.isCompactionUser(message) && !isSyntheticOnly(message))
  if (!original) return null
  return sameTextParts(current.parts, original.parts) && current.info.system === original.info.system ? original : undefined
}

const COMPACTED_READ = 2000
