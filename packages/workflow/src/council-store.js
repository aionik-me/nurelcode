import { createHash, randomBytes, randomUUID } from "node:crypto"
import { lstat, readdir, rm } from "node:fs/promises"
import path from "node:path"
import { HOST, alive, isLocal, processMark } from "./lock.js"
import { STALE_MS } from "./stale-files.js"
import { messageID } from "./message-parts.js"
import { memberLabel } from "./council-board.js"
import { EVIDENCE_CHARACTERS, OBJECTION_EVIDENCE } from "./objections.js"

export const ENDED_PHASES = Object.freeze(["reported", "failed", "cancelled"])
const ID = /^(council|btw)-[a-f0-9]{8}$/
const file = (id, name) => `council/${checked(id)}/${name}`

// Whether this workspace's team records hold a council consultation (a user's /btw side question is
// theirs, not main's). Main reads one with workflow_council_result, and resolves its objections,
// after the council has lost its members. An unreadable folder counts as holding one.
export async function heldConsultations(workspace) {
  return readdir(path.join(workspace, ".nurel", "team", "council"))
    .then((names) => names.some((name) => ID.test(name) && name.startsWith("council-")), (error) => error.code !== "ENOENT")
}

// A consultation's durable record. Turns and posts are separate files so a post is published
// exactly once and a turn's frozen input and native message id survive any restart.
export async function openConsultation(store, input) {
  const id = `${input.kind === "btw" ? "btw" : "council"}-${randomBytes(4).toString("hex")}`
  const now = Date.now()
  // Labels are fixed here and never renumbered: a member that fails keeps its label.
  const record = { version: 1, id, revision: 1, kind: input.kind ?? "council", owner: input.owner, question: input.question, urgency: input.urgency ?? "normal",
    origin: input.origin ?? "main", key: input.key ?? null, phase: "opening",
    members: input.members.map((member, index) => ({ ...member, letter: memberLabel(index), status: "pending", sessionID: null, sandbox: null, note: member.note ?? null })),
    skipped: input.skipped ?? [], source: input.source, goal: input.goal ?? null, plan: input.plan ?? null, settings: input.settings, context: input.context ?? null,
    board: null, requests: [], driver: null, wakes: {}, result: null, reason: "Preparing council members", createdAt: now, updatedAt: now }
  await store.withStoreLock((transaction) => transaction.writeRecord(file(id, "consultation.json"), record, { exclusive: true }))
  return record
}

export async function readConsultation(store, id) {
  const record = await store.records(`council/${checked(id)}`).read("consultation.json")
  if (!record) throw new Error(`Unknown consultation ${id}`)
  return record
}

// Finished consultations by file, with the identity their file had when read: every sweep lists every
// consultation, and a finished one rarely changes again (a read mark, a late cleanup), so one whose
// file is unchanged is not read again. Shared: callers only read a listed record.
const finished = new Map()

// Newest first. Given damaged, a consultation whose record cannot be read is left out instead of
// failing the list, and damaged(id, error) is told: for a caller that must not stop on one damaged
// record (the council's sweeps, src/live-config.js), which would stop every other consultation.
export async function listConsultations(store, { damaged } = {}) {
  const names = await readdir(path.join(store.directory, "council")).catch((error) => { if (error.code === "ENOENT") return []; throw error })
  const records = await Promise.all(names.filter((name) => ID.test(name)).map(async (name) => {
    const at = path.join(store.directory, "council", name, "consultation.json")
    // Taken before the read: a record replaced in between is read again next time.
    const info = await lstat(at).catch(() => null)
    const identity = info && `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
    if (identity && finished.get(at)?.identity === identity) return finished.get(at).record
    const record = await store.records(`council/${name}`).read("consultation.json").catch((error) => {
      if (!damaged) throw error
      damaged(name, error)
    })
    if (record?.finishedAt && identity) finished.set(at, { identity, record })
    return record
  }))
  return records.filter(Boolean).sort((a, b) => b.createdAt - a.createdAt)
}

// Consultations that ended more than STALE_MS ago, with every member released (no session or
// sandbox kept), go with their turns and posts: nothing reads them again, and every sweep listed them.
// Its last change dates it (a cancelled one is never finished). Resolves the ids removed.
export async function pruneConsultations(store, { now = Date.now() } = {}) {
  const old = (await listConsultations(store, { damaged: () => {} })).filter((record) => ENDED_PHASES.includes(record.phase) && (record.finishedAt || record.phase === "cancelled")
    && now - record.updatedAt > STALE_MS && record.members.every((member) => member.released !== false))
  return store.withStoreLock(async (transaction) => {
    // Read again under the lock: one changed since it was listed stays.
    const current = await Promise.all(old.map((record) => transaction.readRecord(file(record.id, "consultation.json"), { optional: true })))
    const gone = old.filter((record, index) => current[index]?.revision === record.revision).map((record) => record.id)
    await Promise.all(gone.map((id) => rm(path.join(store.directory, "council", id), { recursive: true, force: true })))
    gone.forEach((id) => finished.delete(path.join(store.directory, "council", id, "consultation.json")))
    return gone
  })
}

// change returns the next record, or undefined to leave it as it is. A driver's update is
// fenced: refused once another driver holds the consultation or it has ended. Only the ending
// transition itself (`ending`), which checks the phase on its own, may see an ended record.
export async function updateConsultation(store, id, change, { driver, ending = false } = {}) {
  return store.withStoreLock(async (transaction) => {
    const record = await transaction.readRecord(file(id, "consultation.json"), { optional: true })
    if (!record) throw new Error(`Unknown consultation ${id}`)
    if (driver !== undefined) fence(record, driver, ending)
    const next = change(structuredClone(record))
    if (next === undefined) return record
    const saved = { ...next, revision: record.revision + 1, updatedAt: Date.now() }
    await transaction.writeRecord(file(id, "consultation.json"), saved)
    return saved
  })
}

// One process drives a consultation. Its mark distinguishes the owner from a reused pid;
// a driver on another machine is never taken over. An ended consultation is driven once more only
// to finish it (tell main, clean up), and never after that or after a cancel.
export async function claimDriver(store, id) {
  const token = randomUUID()
  const record = await updateConsultation(store, id, (current) => {
    if (current.phase === "cancelled" || current.finishedAt) return undefined
    const driver = current.driver
    const ours = isLocal(driver)
    if (driver && !ours && alive(driver.pid, driver.host, driver)) return undefined
    return { ...current, driver: { pid: process.pid, host: HOST, ...processMark(), token, at: Date.now() } }
  })
  return record.driver?.token === token ? record : null
}

// shown: the newest post seq the turn's text brings the member up to, recorded with that frozen text.
export async function claimTurn(store, id, { member, kind, text, driver, reminder = false, shown }) {
  return store.withStoreLock(async (transaction) => {
    fence(await transaction.readRecord(file(id, "consultation.json")), driver)
    const n = (await names(store, id, "turns")).length + 1
    const turn = { version: 1, n, member, kind, reminder, driver, messageID: messageID(), text, ...shown !== undefined ? { shown } : {}, status: "claimed", postSeq: null, error: null,
      reason: `${member}'s ${kind} ${reminder ? "reminder " : ""}turn is waiting to be sent`, createdAt: Date.now() }
    await transaction.writeRecord(file(id, `turns/t${pad(n)}.json`), turn, { exclusive: true })
    return turn
  })
}

export async function settleTurn(store, id, n, driver, change) {
  return store.withStoreLock(async (transaction) => {
    const consultation = await transaction.readRecord(file(id, "consultation.json"))
    fence(consultation, driver)
    const turn = await transaction.readRecord(file(id, `turns/t${pad(n)}.json`))
    if (Object.entries(change).every(([name, value]) => turn[name] === value)) return turn
    const next = { ...turn, ...change }
    await transaction.writeRecord(file(id, `turns/t${pad(n)}.json`), next)
    if (change.reason !== undefined && change.reason !== turn.reason) await transaction.writeRecord(file(id, "consultation.json"), { ...consultation,
      members: consultation.members.map((member) => member.name === turn.member ? { ...member, reason: change.reason } : member),
      revision: consultation.revision + 1, updatedAt: Date.now() })
    return next
  })
}

export async function listTurns(store, id) {
  return Promise.all((await names(store, id, "turns")).map((name) => store.records(`council/${checked(id)}/turns`).read(name)))
}

// A member posts during its own open turn, once; main's investigation answers have no turn.
export async function publishPost(store, id, { member, kind, turn = null, content }) {
  return store.withStoreLock(async (transaction) => {
    const consultation = await transaction.readRecord(file(id, "consultation.json"))
    if (ENDED_PHASES.includes(consultation.phase)) throw new Error(`Consultation ${id} has ended; its board is closed`)
    const posts = await Promise.all((await names(store, id, "posts")).map((name) => transaction.readRecord(file(id, `posts/${name}`))))
    const turnFile = turn === null ? null : file(id, `turns/t${pad(turn)}.json`)
    const current = turnFile && await transaction.readRecord(turnFile)
    // The posts decide whether a turn has posted: a crash between the post and the turn
    // update leaves a real post that the turn alone would not show.
    if (current && (current.member !== member || posts.some((post) => post.turn === turn) || !["claimed", "dispatched"].includes(current.status)))
      throw new Error("This turn already has its post: one post per turn. Stop now")
    const seq = posts.length + 1
    const post = { version: 1, seq, member, kind, turn, ...content, at: Date.now() }
    await transaction.writeRecord(file(id, `posts/p${pad(seq)}.json`), post, { exclusive: true })
    if (current) await transaction.writeRecord(turnFile, { ...current, postSeq: seq })
    return post
  })
}

export async function listPosts(store, id) {
  return Promise.all((await names(store, id, "posts")).map((name) => store.records(`council/${checked(id)}/posts`).read(name)))
}

// One lock covers the check, the answer post and the request update, so concurrent replies
// produce one answer; a crash after the post is repaired from the post, which names the request.
export async function answerRequest(store, id, { request, content, change }) {
  return store.withStoreLock(async (transaction) => {
    const consultation = await transaction.readRecord(file(id, "consultation.json"))
    if (ENDED_PHASES.includes(consultation.phase)) throw new Error(`Consultation ${id} has ended; its board is closed`)
    const found = consultation.requests.find((item) => item.id === request)
    if (!found) throw new Error(`Unknown request ${request} in ${id}`)
    const posts = await Promise.all((await names(store, id, "posts")).map((name) => transaction.readRecord(file(id, `posts/${name}`))))
    if (found.status !== "open" || posts.some((post) => post.answers === request)) throw new Error(`Request ${request} is already answered`)
    const post = { version: 1, seq: posts.length + 1, member: null, kind: "investigation", turn: null, answers: request, ...content, at: Date.now() }
    await transaction.writeRecord(file(id, `posts/p${pad(post.seq)}.json`), post, { exclusive: true })
    const next = { ...change(consultation, post), revision: consultation.revision + 1, updatedAt: Date.now() }
    await transaction.writeRecord(file(id, "consultation.json"), next)
    return { consultation: next, post }
  })
}

// An answer post whose request is still open lost its request update to a crash; the reply's
// own change is applied again from the post. Without a driver token (main's sweep) it is not
// fenced, like the reply itself.
export async function repairAnswers(store, id, driver, change) {
  const posts = await listPosts(store, id)
  return updateConsultation(store, id, (record) => {
    const answers = posts.filter((post) => post.answers && record.requests.some((item) => item.id === post.answers && item.status === "open"))
    return answers.length ? answers.reduce((current, post) => change(current, post), record) : undefined
  }, { driver })
}

// A report's objections are filed under ids derived from the report post, so the report tool
// and the engine's recovery each file an objection exactly once.
export function reportObjectionID(consultation, seq, index) {
  return `obj-${createHash("sha256").update(`${consultation}:${seq}:${index}`).digest("hex").slice(0, 8)}`
}

// One completion check per goal, plan and source identity, however often it is requested.
export async function claimCompletion(store, key) {
  const name = `${key}.json`
  const record = { key, consultation: null, status: "opening", at: Date.now() }
  const claimed = await store.withStoreLock((transaction) => transaction.writeRecord(`council-completions/${name}`, record, { exclusive: true }))
    .then(() => true, (error) => { if (error.code !== "EEXIST") throw error; return false })
  return claimed ? { claimed, record } : { claimed, record: await store.records("council-completions").read(name) }
}

// A key that got no check (no source to verify, or it could not start) keeps its claim and says
// why, so it is never tried again.
export async function settleCompletion(store, key, consultation, reason = null) {
  await store.withStoreLock((transaction) => transaction.writeRecord(`council-completions/${key}.json`,
    { key, consultation, status: consultation ? "opened" : "not-started", reason, at: Date.now() }))
}

function fence(record, driver, ending = false) {
  if (record.driver?.token !== driver) throw new Error(`Consultation ${record.id} is driven elsewhere`)
  if (!ending && ENDED_PHASES.includes(record.phase)) throw new Error(`Consultation ${record.id} has ended`)
}

async function names(store, id, folder) {
  return (await store.records(`council/${checked(id)}/${folder}`).list({ namesOnly: true })).filter((name) => /^[tp]\d{6}\.json$/.test(name))
}

function checked(id) {
  if (!ID.test(id ?? "")) throw new Error(`Unknown consultation ${id}`)
  return id
}

function pad(number) {
  return String(number).padStart(6, "0")
}

// Models sometimes send a list argument as JSON text, and the runtime hands tools their arguments
// without checking them against the schema. A list is accepted as a list or as text that parses
// to one; anything else is refused before it is recorded.
export function argumentList(value, label, max, item) {
  const list = typeof value === "string" ? parsed(value) : value ?? []
  if (!Array.isArray(list) || list.length > max) throw new Error(`${label} must be a list of at most ${max} entries`)
  return list.map((entry, index) => item(entry, `${label} entry ${index + 1}`))
}

export function textEntry(limit) {
  return (entry, label) => {
    if (typeof entry !== "string" || entry.length > limit) throw new Error(`${label} must be text of at most ${limit} characters`)
    return entry
  }
}

// One objection: an object with text (a plain sentence counts as its text), an optional severity
// and optional evidence.
export function objectionEntry(entry, label) {
  const objection = typeof entry === "string" ? { text: entry } : entry
  if (!objection || typeof objection !== "object" || typeof objection.text !== "string" || !objection.text.trim() || objection.text.length > 2000)
    throw new Error(`${label} needs a text of 1-2000 characters`)
  if (objection.severity !== undefined && !["high", "medium", "low"].includes(objection.severity)) throw new Error(`${label} severity must be high, medium or low`)
  return { text: objection.text, severity: objection.severity ?? "medium", evidence: argumentList(objection.evidence, `${label} evidence`, OBJECTION_EVIDENCE, textEntry(EVIDENCE_CHARACTERS)) }
}

// A report recorded before arguments were checked may hold its objections as text. Text that does
// not parse (a model's broken JSON) is kept as one objection rather than lost, and evidence past what
// an objection holds is clipped: its post is published, so a refusal would lose the member's report.
export function recordedObjections(post) {
  const text = typeof post.objections === "string" ? post.objections.trim() : null
  const list = text !== null ? parsed(text) ?? (text ? [{ text: `(as the member wrote it) ${text}` }] : []) : post.objections
  return Array.isArray(list) ? list.flatMap((entry) => {
    const objection = typeof entry === "string" ? { text: entry } : entry
    return objection && typeof objection.text === "string" && objection.text.trim() ? [{ text: objection.text.slice(0, 2000),
      severity: ["high", "medium", "low"].includes(objection.severity) ? objection.severity : "medium",
      evidence: Array.isArray(objection.evidence) ? objection.evidence.filter((item) => typeof item === "string").slice(0, OBJECTION_EVIDENCE).map((item) => item.slice(0, EVIDENCE_CHARACTERS)) : [] }] : []
  }) : []
}

// Text that is not JSON is not a list or object either.
export function parsed(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
