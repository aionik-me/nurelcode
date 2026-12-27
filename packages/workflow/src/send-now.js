import { mkdir } from "node:fs/promises"
import path from "node:path"
import { rendezvousFolder } from "./folders.js"
import { withLock } from "./lock.js"

// Queued message controls: a message the user wrote while a turn runs waits ("QUEUED") until that
// turn's next step, and one step can be a long reply or a long tool call. Because the pinned runtime
// refuses to delete a message while a turn runs, Send now, Cancel and Edit share the same stop-then-
// recheck-after-idle boundary and one per-session serialization guard (in-process plus cross-UI lock).

// Sessions with a queued-message action under way in this UI process: a second press meanwhile (a key
// held, a double click, or Send now beside Cancel/Edit) cannot interleave with it.
const active = new Set()

const safeSession = (sessionID) => String(sessionID).replace(/[^\w.-]/g, "_")
const defaultWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Host-stable lock folder shared across attached UIs even when XDG_STATE_HOME differs (carried look). */
export function queuedLockDir(env = process.env) {
  return path.join(rendezvousFolder(env), "queued-ops")
}

/**
 * Tracks a stopped turn whose automatic restart after Cancel failed, so the UI's Resume action can
 * retry that exact session/turn even when another queued message follows the aborted assistant reply.
 * Marks the turn seen only after `say` succeeds so a failed restart never hides itself from Resume.
 */
export function createResumeRetry({ say, markSeen, recent, canRetry }) {
  const pending = new Map()
  const buildTurn = (sessionID) => {
    const turn = recent?.(sessionID)
    const clock = Number.isFinite(turn?.at) ? new Date(turn.at).toTimeString().slice(0, 5) : new Date().toTimeString().slice(0, 5)
    return { messageID: turn?.messageID, clock, why: "it was stopped while it ran" }
  }
  const send = (sessionID, turn) => Promise.resolve()
    .then(() => say(sessionID, `Your last turn was interrupted at ${turn.clock} (${turn.why}) before it finished. Pick up where you left off.`))
    .then(() => {
      pending.delete(sessionID)
      if (turn.messageID) markSeen?.(turn.messageID)
      return turn
    }, (error) => {
      pending.set(sessionID, turn)
      throw error
    })
  const currentPending = (sessionID) => {
    const turn = pending.get(sessionID)
    if (!turn) return undefined
    if (canRetry && !canRetry(sessionID, turn)) {
      pending.delete(sessionID)
      return undefined
    }
    return turn
  }
  return {
    resumeAfterCancel: (sessionID) => send(sessionID, currentPending(sessionID) ?? buildTurn(sessionID)),
    pending: currentPending,
    clear: (sessionID) => pending.delete(sessionID),
    retry: (sessionID) => {
      const turn = currentPending(sessionID)
      if (!turn) return undefined
      return send(sessionID, turn)
    },
  }
}

/**
 * Sends a session's waiting messages now, one queued-message action at a time per session.
 * Steps, each injected (the engine UI's sessions): state(id) → "busy" | "retry" | "idle" |
 * "unknown"; waiting(id) → { ids }; stop(id); resend(id, messageID) → false when it holds nothing to
 * send again; wait(ms); optional lockDir/lock for cross-UI serialization. Resolves { sent: count }
 * or { sent: 0, why }.
 */
export async function sendNow(steps) {
  return withSessionGuard(steps, () => ({ sent: 0, why: "it is being sent already" }), () => sendWaiting(steps))
}

/**
 * Cancels the newest waiting message of the user's in a session, one queued-message action at a time.
 * Captures the target message ID before stopping, requires positive "idle" after stop, verifies that
 * exact ID is still waiting before deleting it, and resumes main only if this operation stopped an
 * active turn. A successful cancel and a failed resume are reported as separate outcomes.
 */
export async function cancelQueued(steps) {
  return withSessionGuard(steps, () => ({ cancelled: false, why: "another queued message action is already under way" }), () => cancelWaiting(steps))
}

/**
 * Moves the newest waiting plain-text message of the owner's into the chat prompt as an unsent draft
 * without resuming main. Refuses before stopping when status is unknown, the prompt is unfocused or
 * dirty, or the target has attachments or peer metadata. After positive idle, revalidates the prompt
 * and captured target ID, places the draft first (waiting for acknowledgement), and only then deletes
 * the queued message so the words are always in the transcript or the prompt.
 */
export async function editQueued(steps) {
  return withSessionGuard(steps, () => ({ edited: false, why: "another queued message action is already under way" }), () => editWaiting(steps))
}

async function withSessionGuard(steps, busyResult, work) {
  if (active.has(steps.sessionID)) return busyResult()
  active.add(steps.sessionID)
  const run = async () => {
    if (steps.lock) return steps.lock(steps.sessionID, work)
    if (!steps.lockDir) return work()
    await mkdir(steps.lockDir, { recursive: true, mode: 0o700 })
    const file = path.join(steps.lockDir, `${safeSession(steps.sessionID)}.lock`)
    return withLock(file, work, { timeoutMs: steps.lockTimeoutMs ?? 25, retryMs: 10, operation: "queued-message" }).catch((error) => {
      if (error?.code === "NUREL_LOCK_TIMEOUT") return busyResult()
      throw error
    })
  }
  return run().finally(() => active.delete(steps.sessionID))
}

async function settleIdle({ sessionID, state, stop, wait = defaultWait, settleMs = 10000 }) {
  await stop(sessionID)
  // Positive idle is required: "unknown" (reloading, disconnected, waiting on reconciliation) never
  // counts as a confirmed stop before mutating the transcript.
  for (const until = Date.now() + settleMs; state(sessionID) !== "idle";) {
    if (Date.now() > until) return false
    await wait(100)
  }
  return true
}

async function sendWaiting(steps) {
  const current = steps.state(steps.sessionID)
  if (current === "unknown") return { sent: 0, why: "session status is unknown; try again once connected" }
  const wasBusy = ["busy", "retry"].includes(current)
  if (!steps.waiting(steps.sessionID).ids.length) return { sent: 0, why: wasBusy ? "no message of yours is waiting for this turn" : "every message of yours here has its answer" }
  if (wasBusy && !await settleIdle(steps)) return { sent: 0, why: "the turn did not stop in time; try again" }
  // Read again: a step that stopped just as it began a reply has read the messages before it.
  const waiting = steps.waiting(steps.sessionID)
  if (!waiting.ids.length) return { sent: 0, why: "every message of yours here has its answer" }
  if (!await steps.resend(steps.sessionID, waiting.ids.at(-1))) return { sent: 0, why: "the waiting message has nothing of yours to send again" }
  return { sent: waiting.ids.length }
}

function selectTarget(steps, ids) {
  if (!steps.inspect) return { id: ids.at(-1), target: undefined }
  const id = ids.findLast((item) => {
    const target = steps.inspect(steps.sessionID, item)
    return Boolean(target && !target.empty && !target.peer)
  })
  return { id, target: id ? steps.inspect(steps.sessionID, id) : undefined }
}

async function cancelWaiting(steps) {
  const current = steps.state(steps.sessionID)
  if (current === "unknown") return { cancelled: false, why: "session status is unknown; try again once connected" }
  const wasBusy = ["busy", "retry"].includes(current)
  const initial = steps.waiting(steps.sessionID)
  if (!initial.ids.length) return { cancelled: false, why: wasBusy ? "no message of yours is waiting for this turn" : "every message of yours here has its answer" }
  const { id: targetID } = selectTarget(steps, initial.ids)
  if (!targetID) return { cancelled: false, why: "no message of yours is waiting (only peer or system messages are queued)" }
  if (wasBusy && !await settleIdle(steps)) return { cancelled: false, stopped: true, messageID: targetID, why: "the turn did not stop in time; try again" }
  // Recheck that the exact captured target ID is still waiting; a newer message arriving during the
  // stop must never be deleted in its place.
  if (!steps.waiting(steps.sessionID).ids.includes(targetID)) {
    const restarted = wasBusy && steps.resume ? await attemptResume(steps) : { resumed: false }
    return { cancelled: false, gone: true, messageID: targetID, stopped: wasBusy, ...restarted, why: "that message is no longer queued (main may already have read it)" }
  }
  await steps.remove(steps.sessionID, targetID)
  if (!wasBusy) return { cancelled: true, messageID: targetID, stopped: false, resumed: false }
  const restarted = steps.resume ? await attemptResume(steps) : { resumed: false }
  return { cancelled: true, messageID: targetID, stopped: true, ...restarted }
}

async function attemptResume(steps) {
  return Promise.resolve().then(() => steps.resume(steps.sessionID))
    .then(() => ({ resumed: true }), (error) => ({ resumed: false, resumeError: error?.message ?? String(error) }))
}

async function editWaiting(steps) {
  const current = steps.state(steps.sessionID)
  if (current === "unknown") return { edited: false, why: "session status is unknown; try again once connected" }
  const initialPrompt = steps.prompt()
  if (!initialPrompt?.ok || !initialPrompt.sameSession || !initialPrompt.focused) return { edited: false, why: "open and focus the chat prompt first" }
  if (initialPrompt.draft?.text?.trim() || initialPrompt.draft?.held) return { edited: false, why: "clear or send what is in the prompt first" }
  const wasBusy = ["busy", "retry"].includes(current)
  const initial = steps.waiting(steps.sessionID)
  if (!initial.ids.length) return { edited: false, why: wasBusy ? "no message of yours is waiting for this turn" : "every message of yours here has its answer" }
  const { id: targetID, target } = selectTarget(steps, initial.ids)
  if (!targetID || !target) return { edited: false, why: "no message of yours is waiting (only peer or system messages are queued)" }
  if (target.nonText) return { edited: false, why: "that queued message has attachments or mentions the prompt cannot restore as a draft; cancel it or send it now instead" }
  if (wasBusy && !await settleIdle(steps)) return { edited: false, stopped: true, messageID: targetID, why: "the turn did not stop in time; try again" }
  // Revalidate session, focused editor, clean draft and exact captured message ID after idle.
  const settledPrompt = steps.prompt()
  // A refusal after the stop restarts main, as Cancel does: the message is still queued, and a turn
  // left stopped without a word would stall the team behind it.
  const kept = async (why) => ({ edited: false, stopped: wasBusy, messageID: targetID, ...(wasBusy && steps.resume ? await attemptResume(steps) : { resumed: false }), why })
  if (!settledPrompt?.ok || !settledPrompt.sameSession || !settledPrompt.focused) return kept("the chat prompt is no longer focused on this session; your queued message was kept")
  if (settledPrompt.draft?.text?.trim() || settledPrompt.draft?.held) return kept("clear or send what is in the prompt first")
  if (!steps.waiting(steps.sessionID).ids.includes(targetID)) {
    const restarted = wasBusy && steps.resume ? await attemptResume(steps) : { resumed: false }
    return { edited: false, gone: true, stopped: wasBusy, messageID: targetID, ...restarted, why: "that message is no longer queued (main may already have read it)" }
  }
  // Place first and wait for acknowledgement: if placement fails, nothing was deleted and main resumes.
  const placed = await Promise.resolve().then(() => steps.setDraft(target.text)).then((ack) => ack !== false, () => false)
  if (!placed) {
    const restarted = wasBusy && steps.resume ? await attemptResume(steps) : { resumed: false }
    return { edited: false, placementFailed: true, stopped: wasBusy, messageID: targetID, ...restarted, why: "could not put the queued message in the prompt; it is still queued" }
  }
  // Only delete after the prompt holds the draft; if delete fails or is uncertain, the draft is safe
  // in the prompt and the user is told the original may still be queued (Cancel removes it).
  const removed = await Promise.resolve().then(() => steps.remove(steps.sessionID, targetID)).then(() => ({ ok: true }), (error) => ({ ok: false, error }))
  if (!removed.ok) {
    return { edited: false, placed: true, deleteFailed: true, stopped: wasBusy, messageID: targetID, text: target.text,
      why: removed.error?.message ?? String(removed.error) }
  }
  return { edited: true, stopped: wasBusy, messageID: targetID, text: target.text }
}

/** The line beside the prompt for what waits ({ ids, stopped }, busy), else undefined. */
export function waitingHint({ ids, stopped }, busy, key) {
  if (!ids.length) return undefined
  const trigger = key || "palette"
  if (busy) return `${ids.length} queued · ${trigger} sends now`
  // Idle: only what the user's stop left unanswered (a message just sent waits a moment for its turn).
  return stopped ? `${ids.length === 1 ? "your message is" : `${ids.length} messages are`} unanswered · ${trigger} sends` : undefined
}

/**
 * Formats the status line beside the prompt. When a queued-message hint is present it comes first
 * so narrow terminals and long activity labels never clip or bury it; trailing segments truncate or
 * drop before the queue hint is ever touched.
 */
export function promptStatusLine({ queued, status, paste, sidebar, width } = {}) {
  if (!queued) return [status, paste, sidebar].filter(Boolean).join(" · ")
  const trailing = [status, paste, sidebar].filter(Boolean)
  if (!Number.isFinite(width) || width <= 0) return [queued, ...trailing].join(" · ")
  const budget = Math.max(queued.length, Math.floor(width) - 24)
  return trailing.reduce((acc, part) => {
    if (acc.full) return acc
    if (acc.line.length + 3 + part.length <= budget) return { line: `${acc.line} · ${part}`, full: false }
    if (part === status && budget - acc.line.length - 4 >= 8) return { line: `${acc.line} · ${part.slice(0, budget - acc.line.length - 4)}…`, full: true }
    return { ...acc, full: true }
  }, { line: queued, full: false }).line
}

/** In-UI help line for queued-message Session controls, naming the effective key(s). */
export function queuedHelpLine({ sendNow: sendKey, cancel: cancelKey, edit: editKey } = {}) {
  const send = sendKey ? ` (${sendKey})` : ""
  const cancel = cancelKey ? ` (${cancelKey})` : ""
  const edit = editKey ? ` (${editKey})` : ""
  return `  Queued          Send${send}, Cancel${cancel} or Edit${edit} queued message (Session in palette)`
}
