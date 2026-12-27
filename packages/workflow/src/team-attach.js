import { createHash, randomUUID } from "node:crypto"
import { HOST, alive, thisMachine } from "./lock.js"

// A main session is attached while a live terminal UI shows it. Each UI process keeps one
// record, refreshed every HEARTBEAT_MS, replaced when it shows another session and removed when
// it shows none or exits. A record counts only while its process lives and its refresh is
// recent: a pid on another host cannot be checked, so there freshness alone decides. The root
// starts nothing on its own for a coordinator that is not attached (attachedCoordinators), so a
// session nobody opened after a restart is never revived in the background.
export const HEARTBEAT_MS = 15000
export const FRESH_MS = 3 * HEARTBEAT_MS
// A takeover the root has not answered within this time is not taken up any more.
const TAKEOVER_MS = 5 * 60000

const ownRecord = () => `${createHash("sha256").update(`${HOST}\u0000${process.pid}`).digest("hex")}.json`

export function liveAttachment(record, now = Date.now()) {
  return record?.version === 1 && /^[\w-]{1,200}$/.test(record.sessionID ?? "") && Number.isSafeInteger(record.at)
    && Math.abs(now - record.at) < FRESH_MS && alive(record.pid, record.host)
}

// drafting: the UI's chat holds text the user has not sent, so nothing may write to main for them
// (src/cut-off-plugin.js continues a cut-off turn only while no UI drafts in it).
export function attachSession(store, sessionID, drafting = false) {
  return store.records("attached").write(ownRecord(), { version: 1, sessionID, pid: process.pid, host: HOST, at: Date.now(), ...(drafting ? { drafting: true } : {}) })
}

export function detachSession(store) {
  return store.records("attached").remove(ownRecord())
}

// Attachment is advisory: an unreadable folder or record reads as unattached, so the root
// holds back rather than drive a session nobody shows.
export async function attachedSessions(store, now = Date.now()) {
  return new Set((await liveAttachments(store, now)).map((record) => record.sessionID))
}

// The live UIs' records, one per UI showing a main session.
export async function liveAttachments(store, now = Date.now()) {
  const records = store.records("attached")
  const found = await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map(async (name) => {
    const record = await records.read(name).catch(() => undefined)
    // A local UI that crashed never removes its record; nothing else would.
    if (thisMachine(record) && !alive(record?.pid, record?.host, record)) await records.remove(name).catch(() => undefined)
    return record
  }))
  return found.filter((record) => liveAttachment(record, now))
}

// The attached coordinators among sessionIDs. A coordinator is attached while a terminal UI shows
// it or a session above it (a UI publishes the top of the parent chain it shows), or while a turn
// runs in it or in a session above it: a session that a running turn created and prompts, as an
// API client or a tool does, is as present as that turn, though no UI shows it. status is the
// runtime's session status map; parentOf(id) resolves to a session's parent id, null for a main
// session and undefined when unknown. Like the UI, the walk goes at most four sessions up.
export async function attachedCoordinators(store, sessionIDs, { status, parentOf }) {
  const shown = await attachedSessions(store)
  const present = (id) => shown.has(id) || Boolean(status) && Object.hasOwn(status, id) && status[id]?.type !== "idle"
  const attached = async (id, depth) => {
    if (present(id)) return true
    const parent = depth < 4 ? await parentOf(id) : undefined
    return Boolean(parent) && attached(parent, depth + 1)
  }
  const found = await Promise.all([...new Set(sessionIDs)].map(async (id) => await attached(id, 0) ? id : undefined))
  return new Set(found.filter(Boolean))
}

// The root event selector needs live actor/session identities, including an
// attached coordinator's ancestors, without hydrating historical archives.
export async function selectTeamSessions(store, attached, parentOf) {
  const tasks = await store.tasks({ activeOnly: true, readable: true })
  const reviews = await Promise.all(tasks.filter((task) => task.reviewID).map((task) => store.records("reviews").read(`${task.reviewID}.json`)))
  const selected = new Set([...attached, ...tasks.flatMap((task) => [task.sessionID, task.coordinator.sessionID]), ...reviews.map((review) => review?.sessionID)].filter(Boolean))
  const includeAncestry = async (sessionID, depth) => {
    selected.add(sessionID)
    const parent = depth < 4 ? await parentOf(sessionID) : undefined
    if (parent) await includeAncestry(parent, depth + 1)
  }
  await Promise.all([...new Set(tasks.map((task) => task.coordinator.sessionID))].map((sessionID) => includeAncestry(sessionID, 0)))
  return selected
}

// A coder or reviewer turn runs while its runner record is active under a live process.
export async function runningTurn(store, task) {
  const runner = await store.records("runners").read(`${task.id}.json`)
  if (runner?.status === "active" && alive(runner.pid, runner.host, runner)) return true
  const review = task.reviewID ? await store.records("review-runners").read(`${task.reviewID}.json`) : undefined
  return review?.status === "active" && alive(review.pid, review.host, review)
}

// The terminal UI asks to hand an earlier main session's paused tasks to the session it shows.
// Only the root holds the broker that may release them; it answers in the same record.
export async function requestTakeover(store, { from, to }) {
  const id = `takeover-${randomUUID().replaceAll("-", "")}`
  await store.records("takeovers").publish(`${id}.json`, { version: 1, id, from, to, at: Date.now(), status: "requested" })
  return id
}

export function readTakeover(store, id) {
  return store.records("takeovers").read(`${id}.json`)
}

// Claimed under the store lock, so one root takes each request; the lock is taken only when one
// is due. Requests older than TAKEOVER_MS are removed, answered or not, except an answer that hands a
// task over that may still be active: that answer is the takeover (taskManagers). It goes once every
// task it hands over is known to have ended; a damaged or unreadable record, or tasks that cannot be
// listed, keep it.
export async function claimTakeovers(store, now = Date.now()) {
  const records = store.records("takeovers")
  const open = store.taskRecords({ activeOnly: true })
    .then((read) => new Set([...read.tasks.map((task) => task.id), ...read.damaged.map((record) => record.name)]), () => undefined)
  const due = async () => (await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map(async (name) => {
    const request = await records.read(name).catch(() => undefined)
    if (!Number.isSafeInteger(request?.at) || now - request.at >= TAKEOVER_MS) {
      const ids = await open
      if (request?.status === "done" && request.results?.some((result) => result.managed && (!ids || ids.has(result.id)))) return undefined
      return records.remove(name).catch(() => undefined)
    }
    return request.version === 1 && request.status === "requested" && `${request.id}.json` === name && request.from !== request.to
      && [request.from, request.to].every((id) => /^[\w-]{1,200}$/.test(id ?? "")) ? request : undefined
  }))).filter(Boolean)
  if (!(await due()).length) return []
  return store.withStoreLock(async () => {
    const claimed = await due()
    await Promise.all(claimed.map((request) => records.write(`${request.id}.json`, { ...request, status: "taking", pid: process.pid, host: HOST })))
    return claimed
  })
}

export function finishTakeover(store, request, outcome) {
  return store.records("takeovers").write(`${request.id}.json`, { ...request, status: "done", doneAt: Date.now(), ...outcome })
}

// The main session that manages each task now, as a function of the task: the session that took it
// over last (Take them over here) while no terminal UI shows the session holding it, else its holder.
// The holder keeps the task in its records, so the reviews, runner and approval records bound to it
// stay valid and every action on it goes with the holder's identity; shown again, the holder is active
// and manages its task. The terminal UI's view, main's task status and every action main or the UI
// takes on a task (src/team-plugin.js act) ask this one rule.
export async function taskManagers(store) {
  const records = store.records("takeovers")
  const answers = await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map((name) => records.read(name).catch(() => undefined)))
  const taken = new Map(answers.filter((answer) => answer?.status === "done" && Array.isArray(answer.results) && Number.isSafeInteger(answer.doneAt))
    .toSorted((a, b) => a.doneAt - b.doneAt)
    .flatMap((answer) => answer.results.filter((result) => result?.managed).map((result) => [result.id, answer.to])))
  const shown = await attachedSessions(store)
  return (task) => !shown.has(task.coordinator.sessionID) && taken.get(task.id) || task.coordinator.sessionID
}
