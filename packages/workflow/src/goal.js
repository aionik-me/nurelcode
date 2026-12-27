import { createHash, randomUUID } from "node:crypto"
import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { ENDED } from "./task-states.js"
import { runLimitProblem } from "./relentless-limits.js"
import { inside } from "./endpoints.js"
import { setAsideRecord, withLock } from "./lock.js"
import { applyLesson, applyLessonEdit, changedLessons, LESSON_ROLES, lessonWording, loadLessons, readLessonLimits, revertLesson } from "./lessons.js"
import { applySetting, projectSetting, projectValues, restoreProjectValue, settingFile, settingTarget, settingWording } from "./setting-proposals.js"
import { readSettings } from "./test-tiers.js"
import { DEFAULT_FINISH, FINISH, FINISH_LEVELS, finishLabel, finishNote, finishOf } from "./finish.js"

// The goal ledger: one confirmed goal per workspace with acceptance criteria,
// evidence and checkpoints, stored in <workspace>/.nurel/goal.json. The goal is the user's: its
// statement, finishing and abandoning it wait for the user to accept (proposeGoalChange,
// decideProposal). Where there is no goal yet, main's goal from the user's request applies at once as
// provisional, so planning is never blocked on the user: its criteria are main's plan, not the user's
// contract, and finishing it waits for the user to confirm it (confirmGoal) or is gone when they undo
// it (undoProvisionalGoal). Its criteria main keeps current itself: each criterion change applies at once and
// is recorded with the criterion as it was, for the user to see and undo in /goal
// (applyCriterionChange, undoCriterionChange). Evidence is bound to the goal and the criterion revision
// it supports; freshness is computed from file hashes on read.
// Writes are serialized by an owner-token lock and replace the file atomically
// (rename); no fsync durability is claimed. Lessons (src/lessons.js) and project settings
// (src/setting-proposals.js) main applies at once share this ledger for its lock and ids only: they are
// how the team works, not goal changes, so the goal's summary, snapshot and /goal never show or count
// them; /lessons and projectChanges do, newest first, each one undoable. Lesson, team setting and
// criterion proposals from before they applied at once still wait there for the user (lessonProposals,
// settingProposals, pendingGoalChanges).

const KINDS = ["test", "check", "review", "manual"]
const SOURCES = ["attested", "observed"]
const PROVENANCE = ["read-bracketed", "run-bracketed", "uncertain", "record", "too-large"]
const MAX_BYTES = 20 * 1024 * 1024
// Re-runs that could not conclude (blockedRecheck), beside the ledger.
const RECHECK_FILE = "goal-recheck.json"
const hashes = new Map()
// Active criteria a goal holds, as many as a goal is set with.
const MAX_CRITERIA = 12
// Decided criterion change records the active goal keeps in the ledger (archiveChanges).
const CHANGE_RECORDS = 100

// Filesystem timestamps and Date.now can have different resolution or clock
// offset (including inside a VM). Sample the workspace filesystem before Bash
// starts; file provenance compares timestamps from that same device and clock.
export async function goalRunClock(workspace) {
  const location = await locate(workspace)
  const file = path.join(location.state, `.goal-clock-${randomUUID()}`)
  const marker = await open(file, "wx", 0o600)
  try {
    // A freshly saved input may share the creation tick of the marker. Wait for a
    // measured boundary before dispatch, never invent one or accept an equal timestamp.
    const first = await marker.stat()
    for (const delay of [0, 1, 2, 4, 8, 16]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      await marker.write(".")
      const sample = await marker.stat()
      if (sample.ctimeMs !== first.ctimeMs) return { at: sample.ctimeMs, dev: sample.dev }
    }
    // On a coarser volume the tie stays uncertain. Do not hold up every command.
    return { at: first.ctimeMs, dev: first.dev }
  } finally {
    await marker.close()
    await rm(file, { force: true })
  }
}

export async function loadGoal(workspace) {
  const location = await locate(workspace, { create: false })
  const read = await readLedger(location.file)
  if (!read.damaged) return read.ledger
  // Set aside under the ledger's lock, once: another reader or writer may have done it meanwhile.
  return withLock(`${location.file}.lock`, () => settledLedger(location), { timeoutMs: 15000 })
}

// The ledger as stored: missing state starts empty; state that cannot be read or is not a ledger is
// damaged (why, with its text when it could be read).
async function readLedger(file) {
  const text = await readFile(file, "utf8").catch((error) => error.code === "ENOENT" ? undefined : error)
  if (text === undefined) return { ledger: emptyLedger() }
  if (text instanceof Error) return { damaged: `it cannot be read (${text.message})` }
  const ledger = parse(text)
  if (ledger?.version !== 1 || !Number.isSafeInteger(ledger.revision) || !Array.isArray(ledger.criteria) || !Array.isArray(ledger.proposals) || !ledger.counters)
    return { damaged: ledger === undefined ? "it is not whole JSON" : "it is not a goal ledger", text }
  return { ledger }
}

// Under the ledger's lock: the ledger, a damaged one set aside first (setAsideLedger).
async function settledLedger(location) {
  const read = await readLedger(location.file)
  return read.damaged ? setAsideLedger(location, read) : read.ledger
}

/**
 * A damaged ledger is never left in the way: under its lock it is kept, bytes and all, in .nurel/damaged,
 * the team's log says so when the project has a team, and a fresh ledger takes its place. That ledger
 * keeps the goal's statement and criteria when they can still be read cleanly (recoverGoal), else it
 * starts empty; its goal counter stays past every archived goal, so no new goal reuses an archived
 * goal's file. It carries one notice (takeLedgerNotice): main is told once, and the user by a toast.
 * The fresh ledger replaces the damaged one in one rename: a reader without the lock (loadGoal) sees
 * one or the other, never no ledger, which once read as no goal at all.
 */
async function setAsideLedger(location, read) {
  const team = path.join(location.state, "team")
  const recovered = read.text === undefined ? undefined : recoverGoal(parse(read.text))
  const kept = await setAsideRecord(location.file, path.join(location.state, "damaged"), { replace: true,
    team: await stat(path.join(team, "manifest.json")).then(() => team, () => undefined), root: location.root,
    note: (kept) => `Set aside the goal ledger, which was damaged (${read.damaged}); its bytes are kept as ${kept}. `
      + (recovered ? `Goal ${recovered.goal.id} and its criteria could still be read and stay.` : "The goal starts empty: main re-establishes it.") })
  if (kept === undefined) throw new Error(`Goal ledger ${location.file} is damaged (${read.damaged}) and could not be set aside into ${path.join(location.state, "damaged")}; NurelCode tries again at its next read.`)
  const archived = (await readdir(path.join(location.state, "goals", "archive")).catch(() => [])).flatMap((name) => /^G(\d+)\.json$/.exec(name)?.[1] ?? []).map(Number)
  const previous = parse(read.text ?? "")?.counters
  const counter = (key) => Number.isSafeInteger(previous?.[key]) && previous[key] >= 0 ? previous[key] : 0
  const at = new Date().toISOString()
  const ledger = { ...emptyLedger(), ...recovered ? { goal: recovered.goal, criteria: recovered.criteria } : {},
    counters: { goal: Math.max(counter("goal"), ...archived, recovered ? Number(recovered.goal.id.slice(1)) : 0), proposal: counter("proposal"), evidence: counter("evidence") },
    history: [{ at, by: "nurelcode", change: `set aside the damaged ledger (${read.damaged}) as ${kept}${recovered ? `; kept goal ${recovered.goal.id} and its criteria` : ""}` }],
    notice: {
      main: recovered ? `The goal ledger was damaged and set aside (kept at ${kept}); goal ${recovered.goal.id} and its ${recovered.criteria.length} criteria could still be read and stay, without their evidence or pending proposals: record evidence again and re-establish the rest with workflow_goal_plan.`
        : `The goal ledger was damaged and set aside (kept at ${kept}); re-establish the goal with workflow_goal_plan.`,
      user: `The goal ledger was damaged and set aside (kept at ${kept}). ${recovered ? `Goal ${recovered.goal.id} and its criteria were kept.` : "Main re-establishes the goal."}`,
    } }
  await atomicWrite(location.file, ledger)
  return ledger
}

// What of a damaged ledger can still be read cleanly: its active goal's statement and its criteria,
// only when the goal and every criterion are whole as written (setUserGoal, proposals' goal and add);
// anything less, nothing. Their evidence is left: it named files and runs this ledger no longer proves.
function recoverGoal(damaged) {
  const goal = damaged?.goal
  const criteria = damaged?.criteria
  if (!goal || typeof goal !== "object" || goal.status !== "active" || !/^G\d+$/.test(goal.id ?? "") || !text(goal.statement, 1000) || !Array.isArray(criteria) || criteria.length > 100) return undefined
  const whole = (item) => /^C\d+$/.test(item?.id ?? "") && text(item.text, 400) && Number.isSafeInteger(item.rev) && item.rev >= 1 && typeof item.dropped === "boolean" && [undefined, ...PRIORITIES].includes(item.priority)
    && [undefined, ...FINISH_LEVELS].includes(item.finish)
  if (!criteria.every(whole) || new Set(criteria.map((item) => item.id)).size !== criteria.length) return undefined
  const strings = (value, limit) => Array.isArray(value) && value.length <= 10 && value.every((item) => text(item, limit)) ? value : []
  const at = new Date().toISOString()
  return {
    goal: { id: goal.id, ...typeof goal.root === "string" && /^G\d+$/.test(goal.root) ? { root: goal.root } : {}, ...Number.isSafeInteger(goal.version) && goal.version >= 1 ? { version: goal.version } : {},
      statement: goal.statement, constraints: strings(goal.constraints, 300), nonGoals: strings(goal.nonGoals, 300), status: "active", ...goal.provisional === true ? { provisional: true } : {},
      ...FINISH_LEVELS.includes(goal.finish) ? { finish: goal.finish } : {},
      createdAt: typeof goal.createdAt === "string" ? goal.createdAt : at,
      nextCriterion: Math.max(0, ...criteria.map((item) => Number(item.id.slice(1)))) },
    criteria: criteria.map((item) => ({ id: item.id, rev: item.rev, text: item.text, ...item.priority === "secondary" ? { priority: "secondary" } : {}, ...item.plan === true ? { plan: true } : {},
      ...item.finish ? { finish: item.finish } : {},
      dropped: item.dropped, revisions: [{ rev: item.rev, at }], evidence: [] })),
  }
}

// The notice a damaged ledger set aside left, handed out once: main is told with its next message,
// and the user by a toast (src/goal-tools.js).
export async function takeLedgerNotice(workspace) {
  if (!(await loadGoal(workspace)).notice) return undefined
  return updateGoal(workspace, (ledger) => {
    const notice = ledger.notice
    delete ledger.notice
    return notice
  })
}

export async function updateGoal(workspace, change) {
  const location = await locate(workspace)
  return withLock(`${location.file}.lock`, async () => {
    const current = await settledLedger(location)
    const next = structuredClone(current)
    const value = await change(next, location)
    // Keep the last movement when its direction record leaves the active ledger for the archive.
    const movedAt = next.goal && goalMovedAt(next)
    if (Number.isFinite(movedAt)) next.goal.movedAt = new Date(movedAt).toISOString()
    await archiveChanges(location, next)
    next.revision = current.revision + 1
    await atomicWrite(location.file, next)
    return value
  }, { timeoutMs: 15000 })
}

// A literal user command is itself the authority to replace the goal. The model
// still adds acceptance criteria separately; an empty set never means done.
// The goal keeps a pending ask for them, bound to the session the user set it in
// (any of main's sessions without one), until takeCriteriaAsk hands it out.
// submission, when given, is the sender's id for this command (newSubmission, sendUserGoal): an id
// with a receipt sets nothing and resolves undefined. It may come again from a retry while the first
// is still waiting for this lock, or long after, when other goals may have replaced it. The receipts
// (id: { goal, at }) are kept apart from the history, whose display bound would drop them. They are
// bounded by age: an id made more than RECEIPT_LIFE ago, or made SKEW ahead of this clock, or not
// made by newSubmission, is refused (code ESUBMISSION), so a retry is set once or refused, never set
// again; a receipt goes with a later write once SKEW past that, when its id is refused anyway.
export function setUserGoal(workspace, statement, session, submission) {
  return replaceGoal(workspace, statement, session, submission)
}

async function replaceGoal(workspace, statement, session, submission, reuse) {
  requireStatement(statement)
  return updateGoal(workspace, async (ledger, location) => {
    const at = new Date().toISOString()
    if (reuse && (reuse.prior && ledger.goal?.id === reuse.prior.id || JSON.stringify(shownGoal(ledger)) !== JSON.stringify(reuse.shown)))
      throw new Error("The current goal changed. Reopen /goal and choose again.")
    if (ledger.receipts) ledger.receipts = Object.fromEntries(Object.entries(ledger.receipts).filter(([, receipt]) => Date.parse(at) - Date.parse(receipt.at) < RECEIPT_LIFE + SKEW))
    if (submission !== undefined && Object.hasOwn(ledger.receipts ?? {}, submission)) return undefined
    if (submission !== undefined) requireSubmission(submission, Date.parse(at))
    // A lesson or team setting proposal is about the project, not the goal, so it outlives a new goal.
    for (const proposal of pendingGoalChanges(ledger)) {
      Object.assign(proposal, { status: "superseded", decidedBy: "user", decidedAt: at, decision: "The user set a new goal" })
      ledger.history.push({ at, by: "user", change: `superseded ${proposal.id}: the user set a new goal` })
    }
    if (ledger.goal) await archive(location, ledger, "replaced", at)
    ledger.goal = { id: `G${++ledger.counters.goal}`, statement: statement.trim(), constraints: [], nonGoals: [], status: "active", finish: await projectFinish(location.root), createdAt: at, nextCriterion: 0,
      baseline: { at, criteria: [] }, criteriaAsk: { session: session ?? null } }
    ledger.criteria = []
    ledger.checkpoints = []
    if (reuse?.prior) copyCriteria(ledger, reuse.prior, at)
    ledger.history.push({ at, by: "user", change: `set goal ${ledger.goal.id}: ${ledger.goal.statement}` })
    if (submission !== undefined) ledger.receipts = { ...ledger.receipts, [submission]: { goal: ledger.goal.id, at } }
    trim(ledger)
    return ledger.goal
  })
}

function copyCriteria(ledger, prior, at) {
  ledger.criteria = prior.criteria.map((item, index) => ({ ...item, id: `C${index + 1}`, rev: 1, dropped: false, revisions: [{ rev: 1, at }], evidence: [] }))
  Object.assign(ledger.goal, { finish: prior.finish, constraints: prior.constraints, nonGoals: prior.nonGoals, nextCriterion: ledger.criteria.length,
    baseline: { at, criteria: ledger.criteria.map((item) => ({ id: item.id, text: item.text, priority: item.priority })) } })
  if (ledger.criteria.length) delete ledger.goal.criteriaAsk
}

// Independent review covers the exact user request, constraints, criteria and evidence.
// A changed result cannot inherit an earlier pass.
export function reviewKey(ledger) {
  const goal = ledger.goal
  return createHash("sha256").update(JSON.stringify([goal.id, goal.createdAt, goal.statement, goal.constraints, goal.nonGoals, goal.baseline, goal.finish,
    ledger.criteria.map((item) => [item.id, item.text, item.rev, item.dropped, item.priority, item.finish, item.evidence])])).digest("hex")
}

// A queue entry is the user's explicit permission to archive this verified goal and
// start one specific saved template. No other proposal or fresh work may race it.
export function settleGoalReview(workspace, { id, revision, review, at }) {
  return updateGoal(workspace, async (ledger, location) => {
    const run = ledger.goal?.relentless
    if (review.verdict !== "pass" || !run || run.id !== id || run.passed || ledger.revision !== revision || runLimitProblem(run, at) || review.key !== reviewKey(ledger)
      || pendingGoalChanges(ledger).length || !goalMet((await assessGoal(workspace, ledger, { criteriaOnly: true })).criteria))
      throw new Error("The goal or its evidence changed during verification. Inspect /goal before continuing.")
    const hold = await integratedHold(location.root)
    if (hold) throw new Error(hold)
    const next = run.queue[0]
    const prior = next && await savedGoal(location, next.id)
    if (prior && prior.token !== next.token) throw new Error("A queued goal changed. Review the queue before continuing.")
    const when = new Date(at).toISOString()
    const completed = ledger.goal.id
    ledger.history.push({ at: when, by: review.agent, change: `Independently verified ${completed}. ${review.summary}` })
    run.passed = review
    if (prior) {
      await archive(location, ledger, "done", when)
      ledger.goal = { id: `G${++ledger.counters.goal}`, statement: prior.statement, status: "active", createdAt: when, criteriaAsk: { session: run.sessionID },
        relentless: { ...run, research: undefined, passed: undefined, queue: run.queue.slice(1), completed: [...run.completed, completed] } }
      ledger.checkpoints = []
      copyCriteria(ledger, prior, when)
      ledger.history.push({ at: when, by: "user", change: `Queued ${prior.id} started as ${ledger.goal.id} after ${completed} passed review` })
    }
    trim(ledger)
    return prior ? ledger.goal.id : undefined
  })
}

// A saved goal is a template for new work. Never reinstate its task IDs,
// evidence, progress counters, automatic work or pending confirmations.
async function savedGoal(location, id) {
  if (!/^G[1-9]\d*$/.test(id)) throw new Error("Choose a saved goal ID such as G1")
  const file = path.join(location.state, "goals", "archive", `${id}.json`)
  if (await realpath(file) !== file) throw new Error("The saved goal must be a regular workspace record")
  const info = await lstat(file)
  if (!info.isFile()) throw new Error("Unreadable saved goal")
  const raw = parse(await readFile(file, "utf8"))
  const recovered = recoverGoal({ goal: { ...raw?.goal, status: "active" }, criteria: raw?.criteria })
  if (recovered?.goal.id !== id) throw new Error(`Saved goal ${id} is damaged`)
  for (const field of ["constraints", "nonGoals"]) {
    if (raw.goal[field] !== undefined && JSON.stringify(raw.goal[field]) !== JSON.stringify(recovered.goal[field]))
      throw new Error(`Saved goal ${id} has invalid ${field}`)
  }
  const description = { id, statement: recovered.goal.statement, finish: recovered.goal.finish ?? DEFAULT_FINISH,
    constraints: recovered.goal.constraints, nonGoals: recovered.goal.nonGoals,
    criteria: recovered.criteria.filter((item) => !item.dropped).map((item) => ({ text: item.text, priority: criterionPriority(item),
      ...item.finish ? { finish: item.finish } : {}, ...item.plan ? { plan: true } : {} })) }
  return { ...description, token: createHash("sha256").update(JSON.stringify(description)).digest("hex") }
}

export async function savedGoals(workspace) {
  const location = await locate(workspace, { create: false })
  const directory = path.join(location.state, "goals", "archive")
  const resolved = await realpath(directory).catch((error) => { if (error.code !== "ENOENT") throw error })
  if (!resolved) return []
  if (resolved !== directory) throw new Error("The goal archive must stay inside this workspace")
  const ids = (await readdir(directory)).filter((name) => /^G[1-9]\d*\.json$/.test(name))
    .map((name) => name.slice(0, -5)).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
  const result = []
  for (const id of ids) {
    const saved = await savedGoal(location, id).catch(() => undefined)
    if (saved) result.push(saved)
  }
  return result
}

export function researchActive(goal) {
  return goal?.relentless?.research === true && !goal.relentless.passed
}

// Keep a saved Swarm preference separate from the mode allowed to run now.
export function swarmMode(goal) {
  if (!goal || goal.provisional || goal.relentless?.passed) return
  const run = goal.relentless
  return researchActive(goal) ? { id: run.id, sessionID: run.sessionID, research: true } : goal.swarm
}

export function setGoalSwarm(workspace, enabled, shown) {
  return updateGoal(workspace, (ledger) => {
    if (!shown || ledger.goal?.id !== shown.goal || ledger.goal.statement !== shown.statement)
      throw new Error("The current goal changed. Reopen /swarm and choose again.")
    if (researchActive(ledger.goal)) throw new Error("Research manages its own investigations. Turn it off in /relentless before changing Swarm.")
    if (enabled && ledger.goal.relentless?.passed) throw new Error("This run ended. Turn off Relentless before starting Swarm.")
    if (enabled && ledger.goal.provisional) throw new Error("Confirm the proposed goal in /goal before enabling Swarm.")
    const at = new Date().toISOString()
    if (enabled && !ledger.goal.swarm) ledger.goal.swarm = { id: randomUUID(), since: at }
    if (!enabled) delete ledger.goal.swarm
    ledger.history.push({ at, by: "user", change: `Swarm ${enabled ? "on" : "off"} for ${ledger.goal.id}` })
    trim(ledger)
    return ledger.goal
  })
}

export function acceptSuggestedGoal(workspace, statement, shown, session) {
  return replaceGoal(workspace, statement, session, undefined, { shown })
}

export async function reuseGoal(workspace, saved, shown, session) {
  const location = await locate(workspace, { create: false })
  const prior = await savedGoal(location, saved.id)
  if (prior.token !== saved.token) throw new Error("Saved goal changed. Choose it again.")
  return replaceGoal(workspace, prior.statement, session, undefined, { prior, shown })
}

// A goal submission id: when it was made (11 hex digits of milliseconds since the epoch) and 5
// random hex digits, so setUserGoal can tell a retry too old to dedupe from one it has a receipt for.
export function newSubmission(now = Date.now()) {
  return `${now.toString(16).padStart(11, "0")}${randomUUID().replaceAll("-", "").slice(0, 5)}`
}

function requireSubmission(submission, now) {
  const age = /^[a-f0-9]{16}$/.test(submission) ? now - parseInt(submission.slice(0, 11), 16) : NaN
  if (age < RECEIPT_LIFE && age > -SKEW) return
  throw Object.assign(new Error(age >= RECEIPT_LIFE ? "This goal was sent more than 30 days ago and was not confirmed; nothing was set. Send it again as a new goal."
    : "This goal's submission is not valid here, or ahead of this server's clock; nothing was set. Check the clock, then send it again as a new goal."), { code: "ESUBMISSION" })
}

const DAY = 24 * 60 * 60 * 1000
const RECEIPT_LIFE = 30 * DAY
// The clocks of a goal's sender and its server may differ this much.
const SKEW = DAY
// How long a goal's confirmation event may trail the runtime's reply (sendUserGoal).
const GRACE = 2000

// A goal sent to main's session as /goal:<id> STATEMENT, with the sender's submission id, is set by
// the server's inline-commands plugin, which refuses the line so neither main nor the chat shows it.
// That refusal carries nothing back (the runtime prints any refusal but undefined over the TUI), so
// the plugin tells the sender with a command event first, which reaches a remote TUI as well:
// nurel.goal:<id> once the ledger records the id, nurel.goal:<id>:refused when setUserGoal refused
// it before writing (goalRefused, with a toast saying why). io.confirmed resolves "set" or "refused"
// on it. The runtime answers the line after the plugin ran, so the event is due by then; GRACE allows
// for the event stream lagging the reply. Without it (a reply lost, no server reached, or an outcome
// the server could not tell) the ledger decides, where this TUI shares the project (io.ledger): its
// goal for the id is returned, since the server's toast went with the missed event. Anything else is
// unknown: a server that took the line may still be saving it, so the user keeps the text, and
// sending the same submission again is safe, since the server sets an id once or refuses it. A
// refused submission is never set: the error says so (refused), and its text goes again as a new one.
export async function sendUserGoal(statement, submission, io) {
  requireStatement(statement)
  const replied = Promise.resolve().then(() => io.send(`/goal:${submission} ${statement.trim()}`)).catch(() => undefined)
  const grace = () => new Promise((resolve) => setTimeout(resolve, io.grace ?? GRACE, undefined))
  const outcome = await Promise.race([io.confirmed, replied.then(() => Promise.race([io.confirmed, grace()]))])
  if (outcome === "refused") throw Object.assign(new Error("The server refused this goal submission; nothing was set. Your text is kept: send it again as a new goal."), { refused: true })
  if (outcome === "set") return undefined
  const ledger = await Promise.resolve().then(io.ledger).catch(() => undefined)
  if (ledger?.receipts && Object.hasOwn(ledger.receipts, submission)) return { id: ledger.receipts[submission].goal, statement: statement.trim() }
  throw new Error("The runtime has not confirmed the goal. Your text is kept; sending it again is safe.")
}

// One TUI's goal sends: the same text sent again reuses its submission until the server set or
// refused it; then the text goes as a new one. heard(command) takes each command event, the
// server's nurel.goal:<id>[:refused] among them; each send waits for its own until it settles.
// io.ledger reads the ledger where this machine shares the project; io.toast says a goal the ledger
// confirmed is set, as the server's toast with the missed event would have.
export function goalSender(io) {
  const unconfirmed = { statement: undefined, submission: undefined }
  const confirmations = new Map()
  const send = (statement, deliver) => {
    if (unconfirmed.statement !== statement) Object.assign(unconfirmed, { statement, submission: newSubmission(io.now?.()) })
    const submission = unconfirmed.submission
    const done = () => { if (unconfirmed.submission === submission) Object.assign(unconfirmed, { statement: undefined, submission: undefined }) }
    const confirmed = Promise.withResolvers()
    confirmations.set(submission, confirmed)
    return sendUserGoal(statement, submission, { send: deliver, ledger: io.ledger, confirmed: confirmed.promise, grace: io.grace }).then((goal) => {
      done()
      if (goal) io.toast(goalSetMessage(goal))
    }, (error) => {
      if (error.refused) done()
      throw error
    }).finally(() => { if (confirmations.get(submission) === confirmed) confirmations.delete(submission) })
  }
  const heard = (command) => {
    const goal = /^nurel\.goal:([a-f0-9]{16})(:refused)?$/.exec(command ?? "")
    if (goal) confirmations.get(goal[1])?.resolve(goal[2] ? "refused" : "set")
  }
  return Object.assign(send, { heard, confirmations })
}

// The toast for a goal the user set (the server's inline-commands plugin, goalSender).
export function goalSetMessage(goal) {
  return `Goal ${goal.id} set: ${goal.statement.length > 80 ? `${goal.statement.slice(0, 79)}…` : goal.statement} · main will add acceptance criteria, which you may undo in /goal`
}

// Whether setUserGoal refused before writing anything, which alone proves a goal was not set. Any
// other error (a lock released badly after the write, say) leaves the outcome unknown.
export function goalRefused(error) {
  return ["ESUBMISSION", "EGOALSTATEMENT"].includes(error?.code)
}

function requireStatement(statement) {
  if (typeof statement !== "string" || !text(statement.trim(), 1000))
    throw Object.assign(new Error("A goal needs a statement of at most 1000 characters"), { code: "EGOALSTATEMENT" })
}

// Main is asked once to propose acceptance criteria for a goal the user set: by whichever
// tells it first in that session, a wake or its next message. Returns the goal to the caller
// that takes the ask, otherwise undefined. Fork sessions (council members, side questions)
// run as main's agent too, so the session binding keeps them from taking main's ask.
export async function takeCriteriaAsk(workspace, session) {
  const due = (ledger) => ledger.goal?.criteriaAsk && [null, session].includes(ledger.goal.criteriaAsk.session)
  if (!due(await loadGoal(workspace))) return undefined
  return updateGoal(workspace, (ledger) => {
    if (!due(ledger)) return undefined
    delete ledger.goal.criteriaAsk
    return ledger.goal
  })
}

// A goal change main proposes, for the user to confirm in /goal: the goal's statement (goal), finish or
// abandon. Criterion changes, lessons and project settings main applies at once (applyCriterionChange,
// applyProjectChange); an add, revise or drop given here takes the pending form older versions wrote.
// A goal where there is none applies at once as provisional (provisionalGoal), resolving its record
// with status applied; finishing a provisional goal is refused until the user confirms it.
export async function proposeGoalChange(workspace, { action, payload = {}, reason, by, automatic = false }) {
  if (!ACTIONS.includes(action) || SIDE.includes(action)) throw new Error(`action must be ${ACTIONS.filter((item) => !SIDE.includes(item)).join(", ")}`)
  if (typeof reason !== "string" || !reason.trim()) throw new Error("A reason is required for every goal change")
  const stored = payload
  // The level a provisional goal starts at: the project's; the user's own choice is recorded after.
  const finish = action === "goal" ? await projectFinish(workspace) : undefined
  return updateGoal(workspace, (ledger) => {
    const goal = ledger.goal
    if (automatic && ["goal", "finish", "abandon"].includes(action))
      throw new Error(goal ? `Continue goal ${goal.id}. Read workflow_goal_status and resolve missing work under this goal. Only propose a change of goal or closure in response to the user.` : "No active goal. An automatic turn cannot set one.")
    if (action === "goal") {
      const criteria = payload.criteria
      if (!text(payload.statement, 1000)) throw new Error("A goal needs a statement of at most 1000 characters")
      // Each refusal says exactly what to change, so one retry fixes it.
      if (!Array.isArray(criteria) || criteria.length < 1 || criteria.length > 12 || !criteria.every((item) => text(item, 400)))
        throw new Error(`A goal needs 1-12 acceptance criteria of at most 400 characters each; ${listProblems(criteria, 400)}`)
      for (const key of ["constraints", "nonGoals"])
        if (payload[key] !== undefined && (!Array.isArray(payload[key]) || payload[key].length > 10 || !payload[key].every((item) => text(item, 300))))
          throw new Error(`${key === "nonGoals" ? "non_goals" : key} must be at most 10 entries of at most 300 characters; ${listProblems(payload[key], 300)}`)
    }
    if (action !== "goal" && !goal) throw new Error("No confirmed goal; propose one with action goal first")
    if (action === "finish" && goal.provisional) throw new Error(`Goal ${goal.id} is provisional: the user has not confirmed it, so it cannot be finished yet. Ask the user to confirm it in /goal first (Confirm makes its criteria the contract); finishing then waits for their accept as always`)
    if (action === "goal" && !goal) return provisionalGoal(ledger, { payload: stored, reason, by, finish })
    // A criterion is main (the default) or secondary; revise may change only its priority.
    if (payload.priority !== undefined && !PRIORITIES.includes(payload.priority)) throw new Error(`priority is ${PRIORITIES.join(" or ")}`)
    if (action === "add" || (action === "revise" && payload.priority === undefined)) criterionText(action, payload.text)
    if (action === "revise" && payload.text !== undefined) criterionText(action, payload.text)
    const criterion = ["revise", "drop"].includes(action) ? activeCriterion(ledger, payload.criterion) : undefined
    if (pendingGoalChanges(ledger).length >= 10) throw new Error("Ten proposals already await the user's confirmation; wait for decisions first")
    const proposal = {
      id: `P${++ledger.counters.proposal}`, action, payload: structuredClone(stored), reason: reason.trim().slice(0, 500), by,
      at: new Date().toISOString(), status: "pending", goal: goal?.id ?? null, ...(criterion ? { rev: criterion.rev } : {}),
    }
    ledger.proposals.push(proposal)
    ledger.history.push({ at: proposal.at, by, change: `proposed ${proposal.id}: ${describe(proposal)}` })
    trim(ledger)
    return proposal
  })
}

// Main's goal where there is none, from the user's request: applied at once, provisional, so main can
// plan against its criteria while the user has not answered. Its criteria are main's plan (plan: true),
// which main keeps current at once like any plan criterion; nothing of it is the user's contract until
// they confirm it in /goal. An older goal proposal made while there was no goal is superseded by it.
function provisionalGoal(ledger, { payload, reason, by, finish }) {
  const at = new Date().toISOString()
  const id = `P${++ledger.counters.proposal}`
  for (const proposal of pendingGoalChanges(ledger).filter((item) => item.action === "goal" && item.goal === null)) {
    Object.assign(proposal, { status: "superseded", decidedBy: by, decidedAt: at, decision: `${id} set a provisional goal` })
    ledger.history.push({ at, by, change: `superseded ${proposal.id}: ${id} set a provisional goal` })
  }
  ledger.goal = { id: `G${++ledger.counters.goal}`, statement: payload.statement, constraints: payload.constraints ?? [], nonGoals: payload.nonGoals ?? [], status: "active", provisional: true,
    finish, createdAt: at, nextCriterion: payload.criteria.length }
  ledger.criteria = payload.criteria.map((item, index) => ({ id: `C${index + 1}`, rev: 1, text: item, plan: true, dropped: false, revisions: [{ rev: 1, at }], evidence: [] }))
  ledger.checkpoints = []
  const record = { id, action: "goal", payload: structuredClone(payload), reason: reason.trim().slice(0, 500), by, at, status: "applied", goal: ledger.goal.id, provisional: true }
  ledger.proposals.push(record)
  ledger.history.push({ at, by, change: `applied ${id}: provisional ${describe(record)}` })
  trim(ledger)
  return { ...record, criterionIDs: ledger.criteria.map((item) => item.id) }
}

/**
 * What the user was shown of the goal (in /goal, or as its record for nurelcode goal accept|reject):
 * its id, statement and active criteria with their revisions and priorities. Confirm, Edit and Undo of
 * a provisional goal act only while it is still exactly so, never on a criterion added or reworded
 * since, nor on a goal that replaced it. Evidence is not part of it: results recorded meanwhile stay.
 */
export function shownGoal(ledger) {
  return ledger.goal ? { goal: ledger.goal.id, statement: ledger.goal.statement, criteria: ledger.criteria.filter((item) => !item.dropped).map((item) => [item.id, item.rev, criterionPriority(item)]) } : null
}

/** What nurelcode goal show prints for a shown goal (shownGoal) to decide on: its id and a digest of what it showed, such as G1:3f2a9c0d41be. */
export function shownToken(shown) {
  return `${shown.goal}:${createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 12)}`
}

/**
 * The user confirms the provisional goal they were shown (shown, from shownGoal): it is theirs from
 * then on, and its criteria are the contract (rewording, dropping or demoting one waits for them;
 * finishing waits as always). With statement, the user's own wording replaces main's (Edit): the goal
 * is theirs as if set with /goal, and its criteria stay main's plan, for the user to pin. The goal
 * keeps its id, so a plan signed against it stays signed. Accepting its record (decideProposal,
 * nurelcode goal accept) confirms it too. Refused when the goal changed since it was shown. Resolves the goal.
 */
export async function confirmGoal(workspace, { by, statement, shown, token } = {}) {
  if (statement !== undefined && (typeof statement !== "string" || !text(statement.trim(), 1000))) throw new Error("A goal needs a statement of at most 1000 characters")
  return updateGoal(workspace, (ledger) => confirmProvisional(ledger, { by, statement, shown: shown ?? tokenShown(ledger, token) }))
}

/**
 * The user undoes the provisional goal they were shown (shown, from shownGoal): it is archived as
 * undone, with its history kept, and the workspace has no goal again. Rejecting its record
 * (decideProposal) undoes it too. Refused when the goal changed since it was shown, so a goal that
 * replaced it is never removed. Resolves the goal as it was.
 */
export async function undoProvisionalGoal(workspace, { by, shown, token } = {}) {
  return updateGoal(workspace, (ledger, location) => undoProvisional(location, ledger, { by, shown: shown ?? tokenShown(ledger, token) }))
}

// A CLI decision names what nurelcode goal show printed (shownToken) instead of the snapshot itself:
// under the lock, the goal as it is now stands for what was shown only while its token is the same.
function tokenShown(ledger, token) {
  if (typeof token !== "string" || !/^G\d+:[0-9a-f]{12}$/.test(token)) return undefined
  const now = shownGoal(ledger)
  if (now && shownToken(now) === token) return now
  const id = token.split(":")[0]
  throw new Error(`The goal changed since nurelcode goal show printed ${token} (${!now ? `goal ${id} is gone` : now.goal !== id ? `goal ${id} is gone; the goal is now ${now.goal}` : "its statement or criteria changed"}); run nurelcode goal show and decide on what it shows now`)
}

function confirmProvisional(ledger, { by, statement, shown }) {
  const goal = provisional(ledger, shown)
  const at = new Date().toISOString()
  delete goal.provisional
  if (statement === undefined) for (const criterion of ledger.criteria) delete criterion.plan
  else goal.statement = statement.trim()
  // What finishing it shows the criteria against: the contract as the user confirmed it.
  goal.baseline = { at, criteria: ledger.criteria.filter((item) => !item.dropped && !item.plan).map((item) => ({ id: item.id, text: item.text, priority: criterionPriority(item) })) }
  settleRecord(ledger, goal, { status: "accepted", by, at })
  ledger.history.push({ at, by, change: statement === undefined ? `confirmed provisional goal ${goal.id}: its criteria are the contract` : `confirmed provisional goal ${goal.id} in the user's wording: ${goal.statement}` })
  return goal
}

async function undoProvisional(location, ledger, { by, shown }) {
  const goal = provisional(ledger, shown)
  const at = new Date().toISOString()
  settleRecord(ledger, goal, { status: "undone", by, at })
  await archive(location, ledger, "undone", at)
  for (const proposal of pendingGoalChanges(ledger).filter((item) => item.goal === goal.id)) {
    Object.assign(proposal, { status: "superseded", decidedBy: by, decidedAt: at, decision: `The user undid provisional goal ${goal.id}` })
    ledger.history.push({ at, by, change: `superseded ${proposal.id}: the user undid provisional goal ${goal.id}` })
  }
  Object.assign(ledger, { goal: null, criteria: [], checkpoints: [] })
  ledger.history.push({ at, by, change: `undid provisional goal ${goal.id}` })
  return goal
}

// The record that applied the provisional goal says how the user answered it.
function settleRecord(ledger, goal, { status, by, at }) {
  const record = ledger.proposals.find((item) => item.provisional && item.goal === goal.id && item.status === "applied")
  if (record) Object.assign(record, { status, decidedBy: by, decidedAt: at })
}

// The provisional goal as the user was shown it, or why not: a decision never moves onto a goal or a
// criterion that changed after it was shown.
function provisional(ledger, shown) {
  const now = shownGoal(ledger)
  const changed = !shown?.goal ? "nothing was shown" : !now ? `goal ${shown.goal} is gone` : now.goal !== shown.goal ? `goal ${shown.goal} is gone; the goal is now ${now.goal}`
    : now.statement !== shown.statement ? "its statement changed" : criteriaChange(shown.criteria, now.criteria)
  if (changed) throw new Error(`The goal changed since it was shown (${changed}); reopen /goal and decide again`)
  if (!ledger.goal.provisional) throw new Error(`Goal ${ledger.goal.id} is already confirmed`)
  return ledger.goal
}

// How the active criteria differ from those shown ([id, rev, priority] each), in a few words; empty when they do not.
function criteriaChange(shown = [], now) {
  const before = new Map(shown.map(([id, ...rest]) => [id, rest.join(" ")]))
  const after = new Map(now.map(([id, ...rest]) => [id, rest.join(" ")]))
  return [...[...after.keys()].filter((id) => !before.has(id)).map((id) => `${id} added`), ...[...before.keys()].filter((id) => !after.has(id)).map((id) => `${id} dropped`),
    ...[...after.keys()].filter((id) => before.has(id) && before.get(id) !== after.get(id)).map((id) => `${id} revised`)].join(", ")
}

/**
 * Main's lesson or project setting (action lesson or setting), applied at once, never waiting on the
 * user: the lessons file or this project's .nurel/testing.json changes now, and the change is recorded
 * as applied with what undoing it needs, for the user to see and undo in /lessons (undoProjectChange).
 * A setting replaces the value before it, and retires any older proposal for it still waiting from
 * before. registry is the registry file whose lessons limits a lesson must fit.
 */
export async function applyProjectChange(workspace, { action, payload = {}, reason, by, registry }) {
  if (!SIDE.includes(action)) throw new Error(`action must be ${SIDE.join(" or ")}`)
  if (typeof reason !== "string" || !reason.trim()) throw new Error(action === "setting" ? "A reason is required: say what failed without this setting" : "A reason is required: say what happened that teaches this lesson")
  const root = (await locate(workspace)).root
  const limits = await readLessonLimits(registry)
  const stored = action === "lesson" ? await lessonPayload(root, payload, registry) : await projectSetting(root, payload, { by })
  return updateGoal(root, async (ledger, location) => {
    const at = new Date().toISOString()
    const undo = action === "lesson" ? await addLesson(location.root, stored, limits) : await setProjectValue(location.root, stored)
    const change = { id: `P${++ledger.counters.proposal}`, action, payload: structuredClone(stored), reason: reason.trim().slice(0, 500), by, at, status: "applied", goal: null, undo }
    ledger.proposals.push(change)
    if (action === "setting") retireOlder(ledger, change, by, at)
    ledger.history.push({ at, by, change: `applied ${change.id}: ${describe(change)}` })
    trim(ledger)
    return { ...change, wording: describe(change, 200) }
  })
}

/**
 * Undoes a lesson or project setting main applied. A setting goes back to the value before it, once
 * every later change to it is undone, so the log undoes in order; a lesson goes, and the lessons it
 * merged come back, once no later lesson merged it. Either is refused when edited by hand since.
 * Resolves the change, now undone.
 */
export async function undoProjectChange(workspace, id, { by, registry } = {}) {
  const limits = await readLessonLimits(registry)
  return updateGoal(workspace, async (ledger, location) => {
    const change = ledger.proposals.find((item) => item.id === id)
    if (!change?.undo || !SIDE.includes(change.action)) throw new Error(`${id} is not a lesson or project setting main applied; ${undoable(ledger)}`)
    if (change.status !== "applied") throw new Error(`${id} was already ${change.status}`)
    const later = ledger.proposals.findLast((item) => item.status === "applied" && order(item) > order(change) && (change.action === "setting"
      ? item.action === "setting" && settingTarget(item.payload.setting) === settingTarget(change.payload.setting)
      : item.action === "lesson" && item.undo.replaced.some((old) => old.id === change.undo.lesson)))
    if (later) throw new Error(`${later.id} ${change.action === "setting" ? `changed ${change.payload.setting}` : `merged lesson ${change.undo.lesson}`} after ${id}; undo ${later.id} first`)
    if (change.action === "setting") {
      const now = (await projectValues(location.root, change.payload)).previous
      if (JSON.stringify(now.present ? now.value : undefined) !== JSON.stringify(change.undo.written))
        throw new Error(`${change.payload.setting} was changed in ${settingFile(change.payload.setting)} since ${id}; change it there`)
      await restoreProjectValue(location.root, change.payload, change.undo.previous)
    }
    if (change.action === "lesson") await revertLesson(location.root, { id: change.undo.lesson, text: change.payload.text, replaced: change.undo.replaced }, limits)
    const at = new Date().toISOString()
    Object.assign(change, { status: "undone", decidedBy: by, decidedAt: at })
    ledger.history.push({ at, by, change: `undid ${id}: ${describe(change)}` })
    return change
  })
}

/**
 * A criterion change main makes (add, revise, drop, level), or the user (level). The goal's contract is the user's: its statement,
 * constraints and non-goals, and every criterion the user accepted. Main's own criteria are its plan.
 * A plan change applies at once, never waiting on the user, recorded with the criterion before and
 * after it for the user to see and undo in /goal or with nurelcode goal undo (undoCriterionChange).
 * Editing, dropping or demoting a contract criterion is a change of scope: it waits for the user as a
 * proposal (promoting one applies at once). Refused outright: a revise that changes nothing (staleness
 * clears with fresh evidence, never a revision), dropping or demoting the goal's last main criterion,
 * and more than MAX_CRITERIA active criteria. A revise of the wording starts a new revision; a priority
 * alone never does, so the criterion's evidence keeps applying. call identifies the tool call: the same
 * call retried after a lost reply finds its first result instead of applying twice (repeated), also
 * once that record has moved to the archive; the same call with another request is refused. An archive
 * that cannot be read whole refuses that one call and is reset (resetHistory), so calls go on.
 * The finish level (src/finish.js) is never a change of scope: level sets the goal's (no criterion) or a
 * criterion's (finish null: the goal's again) at once, undone like the rest. It never touches evidence,
 * so it never opens or closes a criterion; main records only a level the user chose (src/goal-tools.js).
 * asked marks a change main made in a turn the user's own message began (src/goal-tools.js): the
 * user's direction, which counts as their goal change (goalMovedAt).
 */
export async function applyCriterionChange(workspace, { action, payload = {}, reason, by, call, shown, asked, automatic = false }) {
  if (!CRITERIA_ACTIONS.includes(action)) throw new Error(`action must be ${CRITERIA_ACTIONS.join(", ")}`)
  if (typeof reason !== "string" || !reason.trim()) throw new Error(action === "drop" ? "A reason is required: say why the goal no longer needs this criterion" : "A reason is required for every criterion change")
  if (payload.priority !== undefined && !PRIORITIES.includes(payload.priority)) throw new Error(`priority is ${PRIORITIES.join(" or ")}`)
  if (action === "add" || (action === "revise" && payload.priority === undefined)) criterionText(action, payload.text)
  if (action === "revise" && payload.text !== undefined) criterionText(action, payload.text)
  if (action === "level" && payload.finish === undefined) throw new Error(`Action level needs level (${FINISH_LEVELS.join(", ")}), the finish level the user chose, and criterion (such as C4) for a criterion's own; without criterion it is the goal's`)
  if (action === "level" && !FINISH_LEVELS.includes(payload.finish) && !(payload.finish === null && payload.criterion !== undefined))
    throw new Error(`level is ${FINISH_LEVELS.join(", ")}: the finish level the user chose`)
  const result = await updateGoal(workspace, async (ledger, location) => {
    if (action === "level" && shown !== undefined) requireFinishTarget(ledger, payload.criterion, shown)
    const request = JSON.stringify([action, payload])
    const archived = call && !ledger.proposals.some((item) => item.call === call) ? await archivedCall(location, ledger, call) : undefined
    if (archived?.damaged) return { refused: await resetHistory(location, ledger, archived.damaged) }
    const earlier = call && (ledger.proposals.find((item) => item.call === call) ?? archived?.record)
    if (earlier && earlier.request !== request) throw new Error(`This tool call already made ${earlier.id} (${describe(earlier)}); a different change needs its own call`)
    if (earlier) return { ...earlier, wording: describe(earlier, 200), repeated: true }
    const goal = ledger.goal
    if (!goal) throw new Error("No confirmed goal: the user sets it with /goal, or propose one with action goal")
    const criterion = action === "add" || action === "level" && payload.criterion === undefined ? undefined : activeCriterion(ledger, payload.criterion)
    const active = ledger.criteria.filter((item) => !item.dropped)
    if (action === "level") unchangedLevel(goal, criterion, payload.finish)
    if (action === "add" && (active.length >= MAX_CRITERIA || ledger.criteria.length >= 100))
      throw new Error(`Goal ${goal.id} already holds ${active.length} criteria, the most it takes; revise one of yours, or drop one that no longer matters (with a reason)`)
    if (action === "revise") unchangedRevision(criterion, payload)
    const reworded = action === "revise" && payload.text !== undefined && payload.text !== criterion.text
    const demoted = action === "revise" && payload.priority === "secondary" && criterionPriority(criterion) === "main"
    if ((action === "drop" || demoted) && criterionPriority(criterion) === "main" && !active.some((item) => item !== criterion && criterionPriority(item) === "main"))
      throw new Error(`${criterion.id} is the last main criterion of the user's goal ${goal.id}; ${action === "drop" ? "dropping" : "demoting"} it would leave nothing the goal needs. Add the main criterion that replaces it first, or propose finish or abandon for the user to confirm`)
    const at = new Date().toISOString()
    const id = `P${++ledger.counters.proposal}`
    const record = { id, action, reason: reason.trim().slice(0, 500), by, at, goal: goal.id, ...(call ? { call, request } : {}), ...(asked ? { asked: true } : {}) }
    // A change of the contract's scope waits for the user, as a proposal of the earlier kind.
    if (criterion && !criterion.plan && (action === "drop" || reworded || demoted)) {
      if (pendingGoalChanges(ledger).length >= 10) throw new Error("Ten proposals already await the user's confirmation; wait for decisions first")
      const proposal = { ...record, payload: structuredClone(payload), status: "pending", rev: criterion.rev, contract: true }
      ledger.proposals.push(proposal)
      ledger.history.push({ at, by, change: `proposed ${id}: ${describe(proposal)} (the user's contract)` })
      trim(ledger)
      return { ...proposal, wording: describe(proposal, 200) }
    }
    // An automatic revision can replace work, but cannot turn a failing
    // plan into a passing one simply by removing the last open obligation.
    if (automatic && (action === "drop" || demoted) && criterionPriority(criterion) === "main") {
      const assessed = await assessGoal(workspace, ledger, { criteriaOnly: true })
      if (!goalMet(assessed.criteria) && goalMet(assessed.criteria.filter((item) => item.id !== criterion.id)))
        throw new Error(`${criterion.id} is the last unmet main criterion of goal ${goal.id}. Verify it or add its replacement first. Continue the same goal.`)
    }
    // The goal's own level is the goal's, not a criterion's: its record holds the level before and after.
    const goalLevel = action === "level" && !criterion
    const before = goalLevel ? { finish: finishOf(goal) } : criterion && criterionState(criterion)
    if (action === "add") ledger.criteria.push({ id: `C${++goal.nextCriterion}`, rev: 1, text: payload.text, ...(payload.priority === "secondary" ? { priority: "secondary" } : {}), plan: true, dropped: false, revisions: [{ rev: 1, at }], evidence: [] })
    const target = goalLevel ? undefined : criterion ?? ledger.criteria.at(-1)
    if (reworded) await reword(location.root, ledger, target, payload.text, { at })
    if (action === "revise" && payload.priority) target.priority = payload.priority
    if (action === "drop") target.dropped = true
    if (goalLevel) goal.finish = payload.finish
    if (action === "level" && target && payload.finish === null) delete target.finish
    if (action === "level" && target && payload.finish !== null) target.finish = payload.finish
    const change = { ...record, payload: { ...structuredClone(payload), ...target ? { criterion: target.id } : {} }, status: "applied",
      undo: { before: before ?? null, after: target ? criterionState(target) : { finish: goal.finish } } }
    ledger.proposals.push(change)
    ledger.history.push({ at, by, change: `applied ${id}: ${describe(change)}` })
    trim(ledger)
    return { ...change, wording: describe(change, 200) }
  })
  // The history reset is written; the call that met the damage is still refused, once.
  if (result.refused) throw Object.assign(new Error(result.refused), { historyReset: true })
  return result
}

/**
 * Undoes one plan change main applied, as a compensating edit of only the fields it changed: an added
 * criterion is dropped (its id and evidence stay), a dropped one comes back, and a revised one gets its
 * earlier priority, or its earlier wording under a new revision (a revision number is never reused, so
 * no result recorded for another wording can count for it; failing or stale ones still do,
 * assessGoal). A level goes back to what it was. Later evidence, checkpoints and edits of
 * other fields stay. Refused when a later change wrote the same field since (undo that first), or once
 * the goal it changed is no longer active. Resolves the change, now undone.
 */
export async function undoCriterionChange(workspace, id, { by } = {}) {
  return updateGoal(workspace, async (ledger, location) => {
    const change = ledger.proposals.find((item) => item.id === id)
    if (!change?.undo || !CRITERIA_ACTIONS.includes(change.action)) throw new Error(`${id} is not a criterion change main applied; ${undoableCriteria(ledger)}`)
    if (change.status !== "applied") throw new Error(`${id} was already ${change.status}`)
    if (change.goal !== ledger.goal?.id) throw new Error(`${id} changed goal ${change.goal}, which is no longer the active goal`)
    // The goal's own level (a level change without a criterion), or a criterion's fields.
    const criterion = change.payload.criterion === undefined ? undefined : ledger.criteria.find((item) => item.id === change.payload.criterion)
    const before = change.undo.before
    const after = change.undo.after
    // The fields this change wrote, each as it left them and as it found them.
    const fields = change.action === "revise" ? [...before.text === after.text ? [] : ["text"], ...criterionPriority(before) === criterionPriority(after) ? [] : ["priority"]]
      : change.action === "level" ? ["finish"] : ["dropped"]
    const current = criterion ? criterionState(criterion) : { finish: finishOf(ledger.goal) }
    const moved = fields.find((field) => field === "priority" ? criterionPriority(current) !== criterionPriority(after) : current[field] !== after[field])
    if (moved) {
      const same = (item) => criterion ? item.payload?.criterion === criterion.id : item.action === "level" && item.payload?.criterion === undefined
      const later = ledger.proposals.findLast((item) => item.id !== id && item.goal === change.goal && same(item) && ["applied", "accepted"].includes(item.status) && order(item) > order(change))
      const field = { dropped: "presence", text: "wording", priority: "priority", finish: "finish level" }[moved]
      throw new Error(`${criterion ? `${criterion.id}'s` : `Goal ${ledger.goal.id}'s`} ${field} changed after ${id}${later ? ` (${later.id})` : ""}; ${later?.status === "applied" ? `undo ${later.id} first` : "undoing it would undo that change too"}`)
    }
    const at = new Date().toISOString()
    if (!criterion) ledger.goal.finish = before.finish
    if (fields.includes("text")) await reword(location.root, ledger, criterion, before.text, { at, restores: before.rev })
    if (fields.includes("priority")) criterion.priority = criterionPriority(before)
    if (fields.includes("dropped")) criterion.dropped = change.action === "add"
    // A criterion's own level goes back to what it was, or away when it had none (the goal's again).
    if (criterion && fields.includes("finish") && before.finish === undefined) delete criterion.finish
    if (criterion && fields.includes("finish") && before.finish !== undefined) criterion.finish = before.finish
    Object.assign(change, { status: "undone", decidedBy: by, decidedAt: at, compensation: criterion ? criterionState(criterion) : { finish: ledger.goal.finish } })
    ledger.history.push({ at, by, change: `undid ${id}: ${describe(change)}` })
    return change
  })
}

/** What /goal showed of one criterion, which Pin is bound to (pinCriterion): its goal, id, revision, wording and priority. */
export function shownCriterion(ledger, id) {
  const criterion = ledger.criteria.find((item) => item.id === id && !item.dropped)
  return ledger.goal && criterion ? { goal: ledger.goal.id, id, rev: criterion.rev, text: criterion.text, priority: criterionPriority(criterion) } : null
}

// The user takes one of main's plan criteria into the goal's contract, as shown (shownCriterion): from
// then on editing, dropping or demoting it waits for them. Refused, changing nothing, when the goal or
// that criterion changed since it was shown; evidence recorded meanwhile is not part of it. Resolves
// the criterion.
export async function pinCriterion(workspace, id, { by, shown }) {
  return updateGoal(workspace, (ledger) => {
    const current = ledger.criteria.find((item) => item.id === id)
    const changed = !shown || shown.id !== id ? "nothing was shown" : ledger.goal?.id !== shown.goal ? `goal ${shown.goal} is gone${ledger.goal ? `; the goal is now ${ledger.goal.id}` : ""}`
      : !current || current.dropped ? `${id} was dropped` : current.rev !== shown.rev || current.text !== shown.text ? `${id} was reworded`
        : criterionPriority(current) !== shown.priority ? `${id}'s priority changed` : ""
    if (changed) throw new Error(`The goal changed since it was shown (${changed}); reopen /goal and decide again`)
    const criterion = activeCriterion(ledger, id)
    if (!criterion.plan) throw new Error(`${id} is already part of the goal's contract`)
    delete criterion.plan
    const at = new Date().toISOString()
    ledger.proposals.push({ id: `P${++ledger.counters.proposal}`, action: "pin", payload: { criterion: id }, reason: "The user made it part of the contract", by, at, status: "accepted", goal: ledger.goal.id })
    ledger.history.push({ at, by, change: `pinned ${id} into the contract of ${ledger.goal.id}` })
    return criterion
  })
}

// A revise that changes nothing is refused, saying what clears staleness instead: main once proposed
// such revisions after every commit, only to bump the revision, and a lesson taught it to.
function unchangedRevision(criterion, payload) {
  if (noChange(criterion, payload))
    throw new Error(`${criterion.id} already reads so; nothing was revised. A stale criterion needs fresh evidence, not a revision: re-run the check its evidence recorded (workflow_goal_status detail: true) and record the result with workflow_goal_record, or record a different check that verifies the same thing with replaces. A project lesson saying re-attestation cannot clear a stale flag is now wrong: replace it with workflow_lesson_propose (replaces).`)
}

// A level change that changes nothing is refused, saying what the level is.
function unchangedLevel(goal, criterion, finish) {
  if (!criterion && finishOf(goal) === finish) throw new Error(`Goal ${goal.id}'s finish level is already ${finish}; nothing changed`)
  if (criterion && (criterion.finish ?? null) === finish) throw new Error(finish === null ? `${criterion.id} already follows the goal's finish level (${finishOf(goal)}); nothing changed` : `${criterion.id}'s finish level is already ${finish}; nothing changed`)
}

// A chooser's target is checked under the ledger lock. Evidence and other level changes may arrive
// while it is open; a replacement goal or a changed criterion must never receive its saved choice.
function requireFinishTarget(ledger, id, shown) {
  const current = id === undefined ? shownGoal(ledger) : shownCriterion(ledger, id)
  if (!current || !shown || current.goal !== shown.goal || (id === undefined ? current.statement !== shown.statement
    : current.id !== shown.id || current.rev !== shown.rev || current.text !== shown.text || current.priority !== shown.priority))
    throw new Error("The goal or criterion changed since it was shown; reopen /finish-level and decide again")
}

const noChange = (criterion, payload) => (payload.text === undefined || payload.text.trim() === criterion.text.trim()) && (payload.priority === undefined || payload.priority === criterionPriority(criterion))

// What a criterion change and its undo compare: its wording, priority, revision, presence, its own
// finish level, and whether it is main's plan or the user's contract.
function criterionState(criterion) {
  return { rev: criterion.rev, text: criterion.text, ...(criterion.priority === undefined ? {} : { priority: criterion.priority }), dropped: criterion.dropped, ...(criterion.plan ? { plan: true } : {}),
    ...(criterion.finish === undefined ? {} : { finish: criterion.finish }) }
}

// A new wording under a new revision, which carries the failing and stale results unresolved now as its
// obligations. Revision numbers are never reused: evidence recorded under a number belongs to the
// wording it had.
async function reword(root, ledger, criterion, wording, entry) {
  const carried = await unresolvedSources(root, ledger, criterion)
  const rev = Math.max(criterion.rev, ...(criterion.revisions ?? []).map((item) => item.rev)) + 1
  Object.assign(criterion, { text: wording, rev, revisions: [...(criterion.revisions ?? []), { rev, ...entry, ...(carried.length ? { carried } : {}) }] })
}

function undoableCriteria(ledger) {
  const open = criterionChanges(ledger).filter((item) => item.status === "applied").slice(0, 10)
  return open.length ? `main's criterion changes that can be undone, newest first: ${open.map((item) => item.id).join(", ")}` : "main has applied no criterion change to the active goal that can be undone"
}

// The lesson added, as undoing it finds it, and the lessons it replaced, as they were.
async function addLesson(root, payload, limits) {
  const applied = await applyLesson(root, payload, limits)
  return { lesson: applied.lesson.id, replaced: applied.replaced }
}

// The value a project setting replaced, and the one it wrote, which it must still read to be undone.
async function setProjectValue(root, payload) {
  const values = await projectValues(root, payload)
  if (JSON.stringify(values.previous.present ? values.previous.value : undefined) === JSON.stringify(values.written)) throw new Error(`${settingWording(payload)} is already so; nothing changed`)
  await applySetting(root, undefined, payload)
  return values
}

// Older proposals still waiting for the setting a newer change sets are never applied after it: an
// accept of a stale one once overwrote a newer, guarded setup.
function retireOlder(ledger, change, by, at) {
  for (const item of ledger.proposals.filter((other) => other.status === "pending" && other.action === "setting" && order(other) < order(change)
    && settingTarget(other.payload.setting) === settingTarget(change.payload.setting))) {
    Object.assign(item, { status: "superseded", decidedBy: by, decidedAt: at, decision: `${change.id} set it later` })
    ledger.history.push({ at, by, change: `superseded ${item.id}: ${change.id} set the same setting later` })
  }
}

// A proposal's or evidence's place in the ledger (P12, E7): ids only grow.
const order = (item) => Number(item.id.slice(1))
const when = (at) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })

function undoable(ledger) {
  const open = projectChanges(ledger).filter((item) => item.status === "applied").slice(0, 10)
  return open.length ? `main's changes that can be undone, newest first: ${open.map((item) => item.id).join(", ")}` : "main has applied nothing that can be undone"
}

// A lesson records the lessons it consolidates as they read now; applying it checks them again
// (applyLesson), so it never replaces a lesson the user edited meanwhile.
// Its tags are kept as they will be written (#Web as web).
async function lessonPayload(workspace, payload, registry) {
  const lessons = await loadLessons((await locate(workspace)).root)
  const replaces = (Array.isArray(payload.replaces) ? payload.replaces : []).map((id) => ({ id, text: lessons.find((item) => item.id === id)?.text }))
  const tags = changedLessons(lessons, { ...payload, replaces }, await readLessonLimits(registry)).at(-1).tags
  return { text: payload.text.trim(), ...(payload.roles ? { roles: payload.roles } : {}), ...(tags ? { tags } : {}), ...(replaces.length ? { replaces } : {}) }
}

// Says which field is missing or how long the wording is, so a caller can correct it.
function criterionText(action, value) {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Action ${action} needs the criterion wording in text${action === "revise" ? ", and the criterion id (such as C3) in criterion" : ""}`)
  // The stored wording is the value as given, so its full length is what counts.
  if (value.length > 400) throw new Error(`Criterion text is ${value.length} characters; the limit is 400`)
}

// kind "lesson" decides lesson proposals only (/lessons, nurelcode lessons), kind "setting" team
// setting proposals only (/lessons, nurelcode team accept|reject), applied to registry (the registry
// file) through the same change nurelcode team set makes; an accepted lesson must fit the registry's
// lessons limits. text is the user's own wording for a lesson they accept; the proposal keeps main's
// wording as proposedText. Lesson and setting proposals come from before main applied them at once.
// A setting proposal with a newer change to the same setting (applied, accepted or waiting) is never
// applied: accepting it resolves it superseded, and accepting a setting retires the older ones.
export async function decideProposal(workspace, id, { accept, by, reason, kind, text: edited, registry }) {
  return updateGoal(workspace, async (ledger, location) => {
    const proposal = ledger.proposals.find((item) => item.id === id)
    if (!proposal) throw new Error(`Unknown proposal ${id}`)
    if (kind === "lesson" && proposal.action !== "lesson") throw new Error(`${id} is ${proposal.action === "setting" ? "a team setting" : "a goal change"}, not a lesson; decide it in ${proposal.action === "setting" ? `/lessons or with nurelcode team accept|reject ${id}` : `/goal or with nurelcode goal accept|reject ${id}`}`)
    if ((kind === "setting") !== (proposal.action === "setting") && kind !== "lesson")
      throw new Error(proposal.action === "setting" ? `${id} is a team setting; decide it in /lessons or with nurelcode team accept|reject ${id}` : `${id} is not a team setting; decide it in ${proposal.action === "lesson" ? "/lessons" : "/goal"}`)
    // The record of a provisional goal still standing: accepting it confirms the goal, rejecting undoes
    // it, both only while the goal is as the record set it.
    if (proposal.provisional && proposal.status === "applied" && ledger.goal?.provisional && ledger.goal.id === proposal.goal) {
      const shown = { goal: proposal.goal, statement: proposal.payload.statement, criteria: proposal.payload.criteria.map((_, index) => [`C${index + 1}`, 1, "main"]) }
      if (accept) confirmProvisional(ledger, { by, shown })
      else await undoProvisional(location, ledger, { by, shown })
      return proposal
    }
    if (proposal.status !== "pending") throw new Error(`${id} was already ${proposal.status}`)
    if (edited !== undefined && (proposal.action !== "lesson" || !accept)) throw new Error("Your own wording applies only to accepting a lesson")
    if (edited !== undefined && (typeof edited !== "string" || !edited.trim())) throw new Error("Type the lesson's wording")
    if (edited !== undefined && edited.trim() !== proposal.payload.text) Object.assign(proposal, { payload: { ...proposal.payload, text: edited.trim() }, proposedText: proposal.payload.text })
    const at = new Date().toISOString()
    const newer = accept && proposal.action === "setting" && ledger.proposals.find((item) => item.action === "setting" && order(item) > order(proposal)
      && ["applied", "accepted", "pending"].includes(item.status) && settingTarget(item.payload.setting) === settingTarget(proposal.payload.setting))
    if (newer) {
      Object.assign(proposal, { status: "superseded", decidedBy: by, decidedAt: at, decision: `${newer.id} sets it later` })
      ledger.history.push({ at, by, change: `superseded ${id}: ${newer.id} sets the same setting later` })
      return proposal
    }
    if (CRITERIA_ACTIONS.includes(proposal.action)) {
      const conflict = accept && criterionConflict(ledger, proposal)
      if (conflict) throw new Error(conflict)
      return decideCriterionChange(location.root, ledger, proposal, { accept, by, reason, at })
    }
    Object.assign(proposal, { status: accept ? "accepted" : "rejected", decidedBy: by, decidedAt: at, ...(reason ? { decision: reason } : {}) })
    ledger.history.push({ at, by, change: `${accept ? "accepted" : "rejected"} ${id}${proposal.proposedText ? " in the user's wording" : ""}: ${describe(proposal)}${reason ? ` (${reason})` : ""}` })
    if (!accept) return proposal
    // A lesson that no longer fits (the cap, an edited lesson it replaces) fails here and stays pending.
    if (proposal.action === "lesson") {
      await applyLesson(location.root, proposal.payload, await readLessonLimits(registry))
      return proposal
    }
    // So does a setting the registry or testing file now refuses; applying the same value again
    // after an interruption changes nothing.
    if (proposal.action === "setting") {
      await applySetting(location.root, registry, proposal.payload)
      retireOlder(ledger, proposal, by, at)
      return proposal
    }
    // Never rebase a decision onto a goal that changed after the proposal.
    if (proposal.goal !== (ledger.goal?.id ?? null))
      throw new Error(`${id} targets ${proposal.goal ? `goal ${proposal.goal}` : "no active goal"}, but the active goal is ${ledger.goal?.id ?? "none"}; propose it again`)
    if (proposal.action === "finish") {
      const hold = await integratedHold(location.root)
      if (hold) throw new Error(hold)
    }
    if (ledger.goal)
      await archive(location, ledger, { goal: "replaced", finish: "done", abandon: "abandoned" }[proposal.action], at)
    if (proposal.action === "goal") {
      const previous = ledger.goal
      // A restated goal keeps the number the user knows it by (root) and counts its versions; its id
      // stays new, so evidence and links for the earlier wording never count for this one.
      // The contract as the user accepted it stays with the goal (baseline), so finishing it can show
      // every change since, however long the change records grow.
      // A restated goal keeps its level.
      const goal = { id: `G${++ledger.counters.goal}`, root: previous?.root ?? previous?.id ?? `G${ledger.counters.goal}`, version: (previous?.version ?? 1) + (previous ? 1 : 0), statement: proposal.payload.statement, constraints: proposal.payload.constraints ?? [], nonGoals: proposal.payload.nonGoals ?? [], status: "active",
        finish: previous?.finish ?? await projectFinish(location.root), createdAt: at, nextCriterion: proposal.payload.criteria.length }
      ledger.goal = goal
      ledger.criteria = proposal.payload.criteria.map((item, index) => ({ id: `C${index + 1}`, rev: 1, text: item, dropped: false, revisions: [{ rev: 1, at }], evidence: [] }))
      goal.baseline = { at, criteria: ledger.criteria.map((item) => ({ id: item.id, text: item.text, priority: "main" })) }
      ledger.checkpoints = []
    }
    if (["finish", "abandon"].includes(proposal.action)) Object.assign(ledger, { goal: null, criteria: [], checkpoints: [] })
    return proposal
  })
}

/**
 * The user's answer to the criterion changes listed to them as waiting from before main applied them at
 * once, all together: shown is each one's id and the revision it targets, as listed ({ id, rev }).
 * Under one lock each is decided as decideProposal would, or refused with why and left as it is: one
 * decided meanwhile, one that is not such a change (the goal's statement, finish, abandon and changes of
 * the contract's scope are decided one at a time), one whose criterion moved on. Proposals that arrived
 * after the list was shown are never touched. Resolves each one's outcome, in the order shown.
 */
export async function decideProposals(workspace, shown, { accept, by, reason }) {
  return updateGoal(workspace, async (ledger, location) => {
    const at = new Date().toISOString()
    const outcomes = []
    for (const item of shown) outcomes.push(await decideListed(location.root, ledger, item, { accept, by, reason, at }))
    return outcomes
  })
}

// One listed criterion change decided, or refused with why (decideProposals).
async function decideListed(root, ledger, item, options) {
  const proposal = ledger.proposals.find((other) => other.id === item.id)
  if (!proposal) return { id: item.id, refused: `Unknown proposal ${item.id}` }
  if (proposal.status !== "pending") return { id: item.id, refused: `${item.id} was already ${proposal.status}` }
  if (!waiting(proposal)) return { id: item.id, refused: `${item.id} (${describe(proposal)}) is decided on its own` }
  if (proposal.rev !== item.rev) return { id: item.id, refused: `${item.id} is not the change that was listed` }
  const conflict = options.accept && criterionConflict(ledger, proposal)
  return conflict ? { id: item.id, refused: conflict } : { id: item.id, status: (await decideCriterionChange(root, ledger, proposal, options)).status }
}

// Criterion changes still waiting from before main applied them at once: what accept all and reject all
// decide (decideProposals), oldest first.
export function waitingCriterionChanges(ledger) {
  return ledger.proposals.filter(waiting).map((item) => ({ id: item.id, rev: item.rev, action: item.action, text: describe(item), reason: item.reason, by: item.by }))
}

const waiting = (proposal) => proposal.status === "pending" && CRITERIA_ACTIONS.includes(proposal.action) && !proposal.contract

// Why accepting a criterion change cannot apply now, or undefined: a decision is never rebased onto a
// goal or criterion revision that changed after the proposal, and it keeps the bounds main's own
// changes keep (applyCriterionChange) as the ledger stands now, after any change accepted with it.
function criterionConflict(ledger, proposal) {
  if (proposal.goal !== (ledger.goal?.id ?? null)) return `${proposal.id} targets ${proposal.goal ? `goal ${proposal.goal}` : "no active goal"}, but the active goal is ${ledger.goal?.id ?? "none"}; propose it again`
  const active = ledger.criteria.filter((item) => !item.dropped)
  if (proposal.action === "add") return active.length >= MAX_CRITERIA || ledger.criteria.length >= 100 ? `${proposal.id} would give goal ${ledger.goal.id} more than the ${MAX_CRITERIA} criteria it holds; drop one first` : undefined
  const criterion = ledger.criteria.find((item) => item.id === proposal.payload.criterion)
  if (!criterion) return `Unknown criterion ${proposal.payload.criterion}`
  if (criterion.dropped) return `Criterion ${criterion.id} was dropped`
  if (criterion.rev !== proposal.rev && !noChange(criterion, proposal.payload)) return `${proposal.id} targets revision ${proposal.rev} of ${ledger.goal.id}/${criterion.id}, which is now revision ${criterion.rev}; propose it again`
  const removes = proposal.action === "drop" || proposal.payload.priority === "secondary"
  if (removes && criterionPriority(criterion) === "main" && !active.some((item) => item !== criterion && criterionPriority(item) === "main"))
    return `${proposal.id} would leave goal ${ledger.goal.id} without a main criterion (${criterion.id} is its last); add the one that replaces it first, or finish or abandon the goal`
}

// The user's answer to a criterion change waiting for them (checked by criterionConflict). One that
// would change nothing is retired as obsolete, whatever the answer: such revisions only reset a stale
// state, which fresh evidence clears now. An accepted criterion is part of the contract; a revision of
// its wording starts a new revision, of its priority alone never.
async function decideCriterionChange(root, ledger, proposal, { accept, by, reason, at }) {
  const criterion = proposal.action === "add" ? undefined : ledger.criteria.find((item) => item.id === proposal.payload.criterion)
  if (proposal.action === "revise" && criterion && noChange(criterion, proposal.payload)) {
    Object.assign(proposal, { status: "obsolete", decidedBy: by, decidedAt: at, decision: "It changes nothing: fresh evidence clears a stale criterion now" })
    ledger.history.push({ at, by, change: `retired ${proposal.id} as obsolete: ${describe(proposal)} changes nothing` })
    return proposal
  }
  if (accept) {
    const before = criterion && criterionState(criterion)
    if (proposal.action === "add") ledger.criteria.push({ id: `C${++ledger.goal.nextCriterion}`, rev: 1, text: proposal.payload.text, ...(proposal.payload.priority === "secondary" ? { priority: "secondary" } : {}), dropped: false, revisions: [{ rev: 1, at }], evidence: [] })
    const target = criterion ?? ledger.criteria.at(-1)
    if (proposal.action === "revise" && proposal.payload.text !== undefined && proposal.payload.text !== target.text) await reword(root, ledger, target, proposal.payload.text, { at })
    if (proposal.action === "revise" && proposal.payload.priority) target.priority = proposal.payload.priority
    if (proposal.action === "drop") target.dropped = true
    proposal.result = { criterion: target.id, before: before ?? null, after: criterionState(target) }
  }
  Object.assign(proposal, { status: accept ? "accepted" : "rejected", decidedBy: by, decidedAt: at, ...(reason ? { decision: reason } : {}) })
  ledger.history.push({ at, by, change: `${accept ? "accepted" : "rejected"} ${proposal.id}: ${describe(proposal)}${reason ? ` (${reason})` : ""}` })
  return proposal
}

// The user pins, unpins or retags accepted lesson id ({ pinned, tags }) in /lessons, within the
// registry file's lessons limits: under the ledger's lock, which serializes every write to the lessons
// file, without changing the ledger. Resolves the lesson as written.
export async function editLesson(workspace, id, change, { registry } = {}) {
  const location = await locate(workspace)
  const limits = await readLessonLimits(registry)
  return withLock(`${location.file}.lock`, () => applyLessonEdit(location.root, id, change, limits), { timeoutMs: 15000 })
}

// files: workspace paths hashed now, or manifests prepared from observed reads
// ({ path, sha256, provenance, range }). Provenance labels say what was observed;
// nothing here claims the exact bytes a reader saw.
export async function recordEvidence(workspace, input, { maxBytes = MAX_BYTES } = {}) {
  if (!KINDS.includes(input.kind)) throw new Error("kind must be test, check, review or manual")
  if (!["pass", "fail"].includes(input.outcome)) throw new Error("outcome must be pass or fail")
  if (!SOURCES.includes(input.source)) throw new Error("source must be attested or observed")
  if (!text(input.summary, 2000)) throw new Error("A summary of at most 2000 characters is required")
  if (input.command !== undefined && !text(input.command, 500)) throw new Error("command must be at most 500 characters")
  if (!Array.isArray(input.files ?? []) || (input.files ?? []).length > 50) throw new Error("files must be a list of at most 50 workspace paths")
  if (!Array.isArray(input.absent ?? []) || (input.absent ?? []).length > 50) throw new Error("absent must be a list of at most 50 workspace paths")
  if (input.replaces !== undefined && (!Array.isArray(input.replaces) || !input.replaces.length || input.replaces.length > 10 || !input.replaces.every((item) => /^E\d+$/.test(item))))
    throw new Error("replaces lists 1-10 evidence ids, such as E12")
  const root = (await locate(workspace)).root
  const files = [...await Promise.all((input.files ?? []).map((file) => manifest(root, file, maxBytes))), ...await Promise.all((input.absent ?? []).map((file) => absence(root, file)))]
  return updateGoal(root, async (ledger) => {
    if (!ledger.goal) throw new Error("No confirmed goal; propose one with action goal first")
    if (input.goal && input.goal !== ledger.goal.id) throw new Error(`Evidence targets goal ${input.goal}, but the active goal is ${ledger.goal.id}`)
    const criterion = activeCriterion(ledger, input.criterion)
    // A result gathered under earlier wording does not support the current criterion.
    if (input.rev !== undefined && input.rev !== criterion.rev)
      throw new Error(`Evidence targets revision ${input.rev} of ${ledger.goal.id}/${criterion.id}, which is now revision ${criterion.rev}; the result applies to the earlier wording. Run or review it again against the current criterion.`)
    if (input.expectSource && !activeExpectedSource(ledger, ledger.goal.id, criterion.id, input.expectSource))
      throw Object.assign(new Error(`Source ${input.expectSource.id} is no longer active for ${ledger.goal.id}/${criterion.id}`), { code: "NUREL_EVIDENCE_SUPERSEDED" })
    const replaced = resolveReplacements(ledger, criterion, { ...input, files })
    const evidence = {
      id: `E${++ledger.counters.evidence}`, goal: ledger.goal.id, criterion: criterion.id, rev: criterion.rev, kind: input.kind, outcome: input.outcome,
      summary: input.summary, ...(input.command ? { command: input.command } : {}), files, source: input.source,
      ...(replaced.length ? { replaces: replaced, replaceReason: input.replaceReason.trim() } : {}),
      ...(input.observed ? { observed: input.observed } : {}), by: input.by, at: new Date().toISOString(),
    }
    // The highest the criterion ever reached, under any of its wordings, kept since its first result,
    // else as it stands now, risen when its results' outcomes say it last rose. Rewording it keeps it.
    const kept = criterion.progress ?? { reach: reach(await assessCriterion(root, ledger, criterion, maxBytes)), at: replayedRise(ledger, criterion) }
    criterion.evidence = bounded([...criterion.evidence, evidence])
    const assessed = await assessCriterion(root, ledger, criterion, maxBytes)
    const now = reach(assessed)
    criterion.progress = now > kept.reach ? { reach: now, at: evidence.at } : kept
    // Return current conflicts to the coordinator without freezing a mutable
    // review decision into the evidence ledger.
    const conflict = assessed.unknown?.find((item) => item.evidence === evidence.id && item.conflict)
    return conflict ? { ...evidence, reviewHold: `${criterion.id} still needs review. ${conflict.path} — ${conflict.conflict}. Resolve the review before claiming completion.` } : evidence
  })
}

// When a criterion with no progress kept for its wording (results recorded before NurelCode kept it)
// last reached more, replayed from the outcomes of its results under that wording, as reach reads
// them: the files they read are not hashed again, since what they were then is gone.
function replayedRise(ledger, criterion) {
  const evidence = criterion.evidence.filter((item) => item.goal === ledger.goal.id && item.rev === criterion.rev)
  return evidence.reduce((run, item, index) => {
    const replaced = new Set(evidence.slice(0, index + 1).flatMap((entry) => entry.replaces ?? []))
    const latest = latestSources(evidence.slice(0, index + 1)).filter((entry) => !replaced.has(entry.id))
    const level = !latest.some((entry) => entry.outcome === "pass") ? 0 : latest.every((entry) => entry.outcome === "pass") ? 2 : 1
    return level > run.level ? { level, at: item.at } : run
  }, { level: 0, at: undefined }).at
}

// How far an assessed criterion has come under its wording: 2 once met (stale counts, since it was met
// and only its files changed since), 1 with a pass of its own that does not make it met yet (failing on
// another source, or unverified), 0 with no pass. recordEvidence keeps the highest a criterion reached
// under any of its wordings (progress), with when it rose: that rise is progress, and nothing else is
// (goalMovedAt). A re-check settling a stale pass, a fix bringing back what a merge broke, or main
// rewording a criterion and passing it again reaches nothing new, so a run of tasks that only does that
// is caught as no progress, never mistaken for it.
function reach(assessed) {
  if (!assessed.sources.some((source) => source.rev === undefined && source.outcome === "pass" && source.state !== "replaced")) return 0
  return ["met", "stale"].includes(assessed.state) ? 2 : 1
}

/**
 * Evidence ids a new result replaces explicitly: an auditable claim that it verifies what the old
 * one did, with the same purpose and scope (replaceReason says how), so the old one no longer stands
 * (assessGoal); all prior observations stay immutable in the ledger. When a displayed id has been
 * superseded by a newer active observation of the exact same authoritative sourceKey, criterion and
 * revision, replacement hands off to that active observation and validates its entire scope under
 * the ledger lock. Any omitted requirements are collected and reported together in one refusal,
 * naming the current active evidence id when superseded.
 */
function resolveReplacements(ledger, criterion, input) {
  if (!input.replaces?.length) return []
  const evidence = criterion.evidence.filter((item) => item.goal === ledger.goal.id)
  const replacedBy = new Map(evidence.flatMap((item) => (item.replaces ?? []).map((entry) => [entry, item.id])))
  const latest = latestSources(evidence)
  const checks = input.replaces.map((id) => replaceable(ledger, criterion, evidence, replacedBy, latest, id, input))
  const partials = input.files
    .filter((file) => !file.absent && (file.sha256 === null || ["uncertain", "too-large"].includes(file.provenance) || file.range))
    .map((file) => `${file.path} was not read whole and certain (${file.range ? "a partial read" : file.provenance}); a replacement needs every file hashed whole`)
  const reasonIssue = !text(input.replaceReason, 500)
    ? ["A replacement needs replace_reason: why this check verifies what the replaced evidence did, with the same purpose and scope (at most 500 characters)"]
    : []
  const perIdIssues = checks.flatMap((item) => item.issues)
  const hasProblems = perIdIssues.length > 0 || partials.length > 0 || reasonIssue.length > 0
  if (hasProblems) {
    const notes = checks.map((item) => item.superseded).filter(Boolean)
    const problems = [...new Set([...notes, ...perIdIssues, ...partials, ...reasonIssue])]
    throw new Error(problems.join(". "))
  }
  return [...new Set(checks.map((item) => item.target.id))]
}

function replaceable(ledger, criterion, evidence, replacedBy, latest, id, input) {
  const oldIndex = evidence.findIndex((item) => item.id === id)
  const old = oldIndex >= 0 ? evidence[oldIndex] : undefined
  if (!old) return { target: undefined, issues: [`${id} is not evidence of ${ledger.goal.id}/${criterion.id}; replaces names evidence of the same criterion`] }
  // Only hand off to a later active result in ledger order that actually superseded old under
  // latestSources' observed/attested rules: never hand off backwards to an earlier observed record.
  const successors = !latest.some((item) => item.id === old.id) && !replacedBy.has(old.id) && old.rev === criterion.rev
    ? latest.filter((item) => !replacedBy.has(item.id)
      && evidence.indexOf(item) > oldIndex
      && sourceKey(item) === sourceKey(old)
      && item.rev === old.rev
      && (old.source !== "observed" || item.source === "observed"))
    : []
  const target = successors.find((item) => item.source === "observed") ?? successors.at(-1) ?? old
  const issues = []
  if (family(target.kind) !== family(input.kind))
    issues.push(`${target.id} is a ${target.kind}; only a ${family(target.kind) === "test" ? "test or check" : target.kind} replaces it`)
  const missing = target.files.map((file) => file.path).filter((file) => !input.files.some((own) => own.path === file))
  if (missing.length)
    issues.push(`A replacement covers what ${target.id} did: name ${missing.join(", ")} too (in files, or in absent if deleted)`)
  if (target.source === "observed" && input.source !== "observed")
    issues.push(`${target.id} was observed by NurelCode; only an observed run or review replaces it, not an attested one`)
  const superseded = target.id !== old.id ? `${old.id} was superseded by current active evidence ${target.id} for the same check` : undefined
  return { target, superseded, issues }
}

const family = (kind) => kind === "check" ? "test" : kind

export async function recordCheckpoint(workspace, { summary, next, blockers, by }) {
  if (!text(summary, 1000)) throw new Error("A checkpoint needs a summary of at most 1000 characters")
  return updateGoal(workspace, (ledger) => {
    const checkpoint = { at: new Date().toISOString(), summary, ...(next ? { next: String(next).slice(0, 500) } : {}), ...(blockers ? { blockers: String(blockers).slice(0, 500) } : {}), by }
    ledger.checkpoints = [...ledger.checkpoints, checkpoint].slice(-20)
    return checkpoint
  })
}

// The goal assessed as this machine reads it; undefined where it cannot read the project's ledger,
// as attached to a remote runtime, where /goal still sets a goal: the server sets it (sendUserGoal).
export async function readableGoal(workspace) {
  const ledger = await loadGoal(workspace).catch(() => undefined)
  return ledger && assessGoal(workspace, ledger)
}

/**
 * Pure read: each criterion's state from its evidence. The latest result of every source (a test or
 * check command, or a review's file set) stands until that same source runs again (observed by
 * NurelCode, when the result it supersedes was: latestSources), or until a newer
 * result replaces it explicitly (replaceable: same criterion and family, every path it named, files
 * hashed whole). A failing result thus clears only by its own check passing, or by a replacement whose
 * check passes; a stale one (a pass whose files changed or went missing since) the same way. Nothing
 * else clears either: a different check over the same files may verify something else.
 * Results under another wording never make a criterion met, and old passes are never taken as proof
 * of new wording. The failing and stale results a wording change found unresolved are recorded with
 * the new revision (carried, by unresolvedSources) and stand as its obligations until cleared as above.
 * A source whose files changed since its latest result (every stale one, and a failing test or check)
 * says how it is settled (recheck): "rerun", a test or check with its command, which NurelCode runs
 * again itself (src/goal-recheck.js); "review", which only a repeated review or manual check settles;
 * "blocked", a re-run that could not conclude on these very file versions (blockedRecheck), with why.
 * Such a criterion carries the ids under recheck, so it is re-checked, never reworked.
 */
export async function assessGoal(workspace, ledger, { maxBytes = MAX_BYTES, store, tasks, plan, criteriaOnly = false } = {}) {
  const location = await locate(workspace, { create: false })
  const record = parse(await readFile(path.join(location.state, RECHECK_FILE), "utf8").catch(() => ""))
  const blocked = record?.version === 1 && record.goal === ledger.goal?.id && record.blocked && typeof record.blocked === "object" ? record.blocked : {}
  const review = videoReview(location.root)
  const criteria = await Promise.all(ledger.criteria.map((criterion) => assessCriterion(location.root, ledger, criterion, maxBytes, blocked, review)))
  const assessed = { ...ledger, criteria }
  delete assessed.completionHold
  // Keep the cheap criterion predicate for admission. Only when it would
  // close the goal do we need live team state for the completion decision.
  if (criteriaOnly || !ledger.goal || !goalMet(criteria)) return assessed
  const team = store ?? await import("./live-config.js").then((module) => module.existingStore(location.root))
  const visual = await integratedHold(location.root)
  if (visual) return { ...assessed, completionHold: visual }
  if (!team) return ledger.goal.relentless ? { ...assessed, completionHold: "Restore the coding team before verifying this run." } : assessed
  const { readPlan, planCompletionHold } = await import("./plan-record.js")
  const hold = completionHold(tasks ?? await team.tasks({ activeOnly: true }))
    ?? planCompletionHold(plan === undefined ? (await readPlan(team, { history: 1 }))?.head : plan, ledger)
  if (hold) return { ...assessed, completionHold: hold }
  if (ledger.goal.relentless && ledger.goal.relentless.passed?.key !== reviewKey(ledger))
    return { ...assessed, verificationPending: true, completionHold: ledger.goal.relentless.passed
      ? "Evidence changed after verification. Start another run in /relentless."
      : "Independent final verification pending. Check /relentless." }
  return assessed
}

async function integratedHold(workspace) {
  const { baselineStatus } = await import("./visual-baseline.js")
  return baselineStatus(workspace).then((status) => status?.hold, (error) => `Visual verification incomplete. ${error.message}`)
}

// Resolve at most once per assessment, and only for visual evidence that
// still matches its recorded bytes. Ordinary test results stay independent.
function videoReview(root) {
  let pending
  return async (file) => {
    if (!file.sha256 || !/\.(mp4|webm|mov|mkv|m4v|ogv)$/i.test(file.path)) return
    pending ??= import("./continuity.js").then((module) => module.videoReviewHolds(root))
    return (await pending).get(file.sha256)?.reason
  }
}

async function assessCriterion(root, ledger, criterion, maxBytes, blocked = {}, review = videoReview(root)) {
  if (criterion.dropped) return { ...criterion, state: "dropped" }
  const evidence = criterion.evidence.filter((item) => item.goal === ledger.goal?.id)
  const replacedBy = new Map(evidence.flatMap((item) => (item.replaces ?? []).map((id) => [id, item.id])))
  const carried = new Set((criterion.revisions ?? []).findLast((item) => item.rev === criterion.rev)?.carried ?? [])
  const latest = latestSources(evidence).filter((item) => item.rev === criterion.rev || carried.has(item.id))
  // Each source is checked against the file versions it saw.
  const sources = (await Promise.all(latest.map(async (item) => {
    const files = await Promise.all(item.files.map(async (file) => {
      const reason = await freshness(root, file, maxBytes)
      const conflict = reason === "fresh" && item.kind === "review" && item.outcome === "pass" && !replacedBy.has(item.id) && await review(file)
      return { path: file.path, provenance: file.provenance, ...(file.absent ? { absent: true } : {}), reason: conflict ? "uncertain" : reason, ...conflict ? { conflict } : {} }
    }))
    const changed = files.some((file) => ["changed", "missing"].includes(file.reason))
    const state = replacedBy.has(item.id) ? "replaced" : item.outcome === "fail" ? "failing" : changed ? "stale" : files.some((file) => ["unknown", "uncertain"].includes(file.reason)) ? "unverified" : "met"
    const rerun = ["test", "check"].includes(item.kind) && Boolean(item.command)
    const due = state === "stale" || state === "failing" && changed && rerun
    const held = due && rerun && blocked[item.id]
    // Hashed again only for a block, which holds while its files stay the versions it could not settle.
    const recheck = !due ? undefined : !rerun ? "review" : held && held.fingerprint === (await sourceFiles(root, item.files, { maxBytes })).fingerprint ? "blocked" : "rerun"
    return { id: item.id, kind: item.kind, source: item.source, outcome: item.outcome, ...(item.command ? { command: item.command } : {}), ...(item.observed ? { exit: item.observed.exit } : {}),
      summary: item.summary, at: item.at, ...(item.rev === criterion.rev ? {} : { rev: item.rev }), state, ...(replacedBy.has(item.id) ? { replacedBy: replacedBy.get(item.id) } : {}),
      ...(item.replaces ? { replaces: item.replaces } : {}), ...recheck ? { recheck } : {}, ...recheck === "blocked" ? { blocked: held.reason } : {}, files }
  }))).filter((item) => item.rev === undefined || ["failing", "stale", "replaced"].includes(item.state))
  // Sources that decide the state come first, so failures are never hidden behind later passes.
  const rank = { failing: 0, stale: 1, unverified: 2, met: 3, replaced: 4 }
  sources.sort((a, b) => rank[a.state] - rank[b.state])
  const deciding = sources.filter((item) => item.state !== "replaced")
  if (!deciding.length) return { ...criterion, state: "open", sources }
  const checks = deciding.flatMap((item) => item.files.map((file) => ({ ...file, evidence: item.id })))
  const stale = unique(checks.filter((item) => ["changed", "missing"].includes(item.reason)))
  const unknown = unique(checks.filter((item) => ["unknown", "uncertain"].includes(item.reason)))
  const failing = deciding.filter((item) => item.state === "failing").map((item) => item.id)
  const settling = deciding.filter((item) => item.recheck)
  const ids = (kind) => settling.filter((item) => item.recheck === kind).map((item) => item.id)
  const recheck = settling.length ? { rerun: ids("rerun"), review: ids("review"), blocked: settling.filter((item) => item.recheck === "blocked").map((item) => ({ id: item.id, command: item.command, reason: item.blocked })) } : undefined
  return { ...criterion, state: failing.length ? "failing" : stale.length ? "stale" : unknown.length ? "unverified" : "met", sources, stale, unknown, ...(failing.length ? { failing } : {}), ...recheck ? { recheck } : {} }
}

/**
 * A source's files as they are now, for a re-run (src/goal-recheck.js): each one's hash, absent, or
 * null when it cannot be hashed whole, and a fingerprint of them all. The same fingerprint before and
 * after a run proves the run saw these versions; a block (blockedRecheck) holds while it stays.
 */
export async function sourceFiles(workspace, files, { maxBytes = MAX_BYTES } = {}) {
  const root = await realpath(workspace)
  const now = await Promise.all(files.map(async (file) => {
    const resolved = path.join(root, file.path)
    const info = await stat(resolved).catch((error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? null : undefined)
    if (info === null) return { path: file.path, absent: true }
    if (!info?.isFile() || info.size > maxBytes) return { path: file.path, sha256: null }
    return { path: file.path, sha256: await hash(resolved, info).catch(() => null) }
  }))
  return { fingerprint: createHash("sha256").update(JSON.stringify(now)).digest("hex"), files: now }
}

/**
 * A re-run of evidence id that could not conclude (it did not start, did not finish, or its files
 * changed while it ran), on the file versions fingerprint names: it is not run again until they
 * change, and assessGoal reports it blocked, with reason, to main and the user. Settled ids
 * (keep: the ids still under re-check) leave the record. Under its own lock, beside the ledger.
 */
export async function blockedRecheck(workspace, goal, entry, { keep } = {}) {
  const location = await locate(workspace)
  const file = path.join(location.state, RECHECK_FILE)
  return withLock(`${file}.lock`, async () => {
    const record = parse(await readFile(file, "utf8").catch(() => ""))
    const prior = record?.version === 1 && record.goal === goal && record.blocked && typeof record.blocked === "object" ? record.blocked : {}
    const kept = Object.entries(prior).filter(([id]) => !keep || keep.includes(id))
    if (!entry && kept.length === Object.keys(prior).length) return
    // Evicting a current block makes an unchanged command eligible again. keep removes settled ids.
    const blocked = Object.fromEntries([...kept.filter(([id]) => id !== entry?.id), ...entry ? [[entry.id, { fingerprint: entry.fingerprint, reason: String(entry.reason).slice(0, 300), at: new Date().toISOString() }]] : []])
    await atomicWrite(file, { version: 1, goal, blocked })
  }, { timeoutMs: 15000 })
}

// The failing and stale results a criterion has now, under its wording and those it carried: what a
// new wording takes over as obligations (the revision's carried ids).
async function unresolvedSources(root, ledger, criterion) {
  return (await assessCriterion(root, ledger, criterion, MAX_BYTES)).sources.filter((item) => ["failing", "stale"].includes(item.state)).map((item) => item.id)
}

// A frozen, bounded orientation note: goal identity and constraints, then failing
// and stale criteria first, whole entries only, with truncation labelled.
export function goalSnapshot(assessed, { at = new Date().toISOString() } = {}) {
  const pending = pendingGoalChanges(assessed)
  if (!assessed.goal && !pending.length) return ""
  const goal = assessed.goal
  const lines = [`[Goal ledger snapshot${goal ? ` ${goal.id}` : ""} r${assessed.revision} · ${at} — call workflow_goal_status for the current state]`]
  // The finish level is named only when it is not the default (src/finish.js).
  const levels = goal ? finishNote(goal, assessed.criteria) : ""
  lines.push(goal ? `Goal ${goal.id}${goal.provisional ? " (provisional: the user has not confirmed it; its criteria are your plan)" : ""}${levels ? ` [${levels}]` : ""}: ${clip(goal.statement, 220)}` : "No confirmed goal.")
  if (goal?.relentless) lines.push(goal.relentless.passed ? "Relentless run ended. Check /relentless for the review." : "Relentless mode. Work toward the existing goal. Record evidence and checkpoint real blockers. An independent reviewer checks the final result.")
  const swarm = swarmMode(goal)
  if (swarm?.research) lines.push("Research mode. Use main criteria as questions. The swarm investigates them in read-only plans. Compare workflow_inbox findings with primary sources, cite evidence for each answer and distinguish uncertainties. Do not implement changes.")
  if (swarm && !swarm.research && !goalMet(assessed.criteria)) lines.push("Swarm on. Start independent implementation tasks now. Spare coders test different approaches in read-only plans. Compare findings, choose one owner per edit and verify the integrated result.")
  if (goal?.constraints?.length) lines.push(`Constraints: ${clip(goal.constraints.join("; "), 150)}`)
  const tail = []
  if (pending.length) tail.push(`Awaiting user confirmation: ${pending.slice(0, 2).map((item) => `${item.id} ${describe(item, 60)}`).join("; ")}${pending.length > 2 ? ` (+${pending.length - 2} more)` : ""}`)
  const checkpoint = assessed.checkpoints.at(-1)
  // Elapsed time, not turn counts: counting turns would need the whole transcript.
  const age = checkpoint ? Math.max(0, Date.parse(at) - Date.parse(checkpoint.at)) : 0
  if (goal && checkpoint) tail.push(`Last checkpoint ${elapsed(age)} ago: ${clip(checkpoint.summary, 120)}${checkpoint.next ? `. Next: ${clip(checkpoint.next, 80)}` : ""}`)
  if (goal && !checkpoint) tail.push("No checkpoint recorded yet.")
  if (goal && age >= 45 * 60000) tail.push(`No checkpoint for ${elapsed(age)}: record one at the next milestone.`)
  if (goal) {
    const order = { failing: 0, stale: 1, unverified: 2, open: 3, met: 4 }
    const active = assessed.criteria.filter((item) => item.state !== "dropped")
      .sort((a, b) => (criterionPriority(a) === "main" ? 0 : 1) - (criterionPriority(b) === "main" ? 0 : 1) || order[a.state] - order[b.state])
    const unverified = active.filter((item) => item.state === "unverified").length
    if (goalMet(active)) lines.push(assessed.completionHold ? `Goal still open. ${assessed.completionHold}` : doneReport(active))
    const prefix = active.length ? `Criteria (${active.filter((item) => item.state === "met").length}/${active.length} met${unverified ? `, ${unverified} unverified` : ""}): `
      : "Acceptance criteria needed: add 1-5 measurable criteria with workflow_goal_plan."
    const budget = Math.max(0, 1200 - [...lines, ...tail].join("\n").length - prefix.length - 60)
    const detail = (item) => item.state === "unverified" ? item.unknown.slice(0, 2).map((file) => `${file.path} ${file.conflict ?? file.reason}`).join(", ") : item.state === "stale" && item.recheck ? recheckWords(item.recheck) : ""
    const entries = active.map((item) => `${item.id}${criterionPriority(item) === "secondary" ? " (secondary)" : ""} ${item.state}${detail(item) ? ` (${detail(item)})` : ""} — ${clip(item.text, 60)}`)
    const shown = entries.reduce((kept, entry) => [...kept.list, entry].join(" · ").length <= budget && kept.open ? { list: [...kept.list, entry], open: true } : { ...kept, open: false }, { list: [], open: true }).list
    lines.push(`${prefix}${shown.join(" · ")}${shown.length < entries.length ? ` (+${entries.length - shown.length} more criteria; see workflow_goal_status)` : ""}`)
  }
  const snapshot = [...lines, ...tail].join("\n")
  return snapshot.length <= 1200 ? snapshot : `${snapshot.slice(0, 1170)}… (truncated; see workflow_goal_status)`
}

// How a criterion's results under re-check are settled (assessGoal recheck), in short: by re-running
// recorded commands, by repeating a review or manual check, and the re-runs that could not conclude.
export function recheckWords(recheck) {
  return [recheck.rerun.length ? `re-run ${recheck.rerun.join(", ")}` : "", recheck.review.length ? `re-review ${recheck.review.join(", ")}` : "",
    ...recheck.blocked.map((item) => `${item.id} re-run blocked: ${clip(item.reason ?? "unknown", 80)}`)].filter(Boolean).join("; ")
}

// Give Main evidence for the final check against the original scope.
function doneReport(criteria) {
  const evidence = criteria.filter((item) => criterionPriority(item) === "main")
    .map((item) => `${item.id} ${(item.sources ?? []).filter((source) => source.state === "met").slice(0, 2).map((source) => `${source.id} ${source.kind}`).join(", ")}`)
  return `Goal met: every main criterion passes (${evidence.join("; ")}). Check workflow_goal_status for active work. Verify the integrated result against the original goal and constraints. If anything required is missing, add it with workflow_goal_plan or record a failing result with workflow_goal_record and continue. Otherwise report the evidence.`
}

/**
 * Whether all main criteria pass. Completion also needs the task and plan checks. No new task
 * starts (src/goal-focus.js) until a criterion reopens, by a failing or stale result, or the goal
 * gains one (a new goal, or a criterion added). criteria are assessed (assessGoal) or goal focus's.
 */
export function goalMet(criteria) {
  const main = criteria.filter((item) => item.state !== "dropped" && criterionPriority(item) === "main")
  return main.length > 0 && main.every((item) => item.state === "met")
}

// Passing criteria stop new assignments. Existing tasks may still change the result.
export function completionHold(tasks) {
  const active = tasks.filter((task) => !ENDED.has(task.state))
  if (active.length) return `Check workflow_task_status and settle active work (${active.slice(0, 5).map((task) => `${task.id} ${task.state}`).join(", ")}). Verify the final result before reporting completion.`
}

/**
 * When the active goal last moved, in milliseconds: it was set, the user changed it, or a criterion
 * reached a state it had never reached (reach). A goal whose older changes went to the archive before
 * NurelCode kept when it moved (movedAt) moved now, and its next write keeps that: what moved it may be
 * archived, and the tasks admitted before are never held against it. The user's changes are structural,
 * never read from what they wrote: a criterion change or level they made in /goal or with nurelcode
 * goal, one of main's they accepted or undid, a finish level (only ever the user's choice), and a
 * criterion change main made in a turn their own message began (asked), also one of their contract
 * that waits for their accept in /goal: their answer is the direction, and the team never waits on a
 * second confirmation of it. Main's own plan changes in a wake's turn are not the user's direction.
 * The progress breaker (src/goal-focus.js) counts the tasks ended since that were admitted after it,
 * and the user's own reply while it holds moves the goal (movedAt, src/goal-keeper.js user).
 */
export function goalMovedAt(ledger) {
  const goal = ledger.goal
  const changes = ledger.proposals.filter((item) => item.goal === goal.id).flatMap((item) => directionEvents(item).map((event) => event.at))
  const reached = ledger.criteria.filter((item) => !item.dropped).map((item) => item.progress ? item.progress.at : replayedRise(ledger, item))
  const unknown = goal.movedAt === undefined && goal.archivedChanges > 0 ? [Date.now()] : []
  return Math.max(...[goal.createdAt, goal.movedAt, ...changes, ...reached].filter(Boolean).map(Date.parse).filter(Number.isFinite), ...unknown)
}

function directionEvents(item) {
  if (![...CRITERIA_ACTIONS, "goal"].includes(item?.action)) return []
  return [...item.by === "user" || item.asked || item.action === "level" ? [{ kind: "change", at: item.at }] : [],
    ...item.decidedBy === "user" && ["accepted", "undone"].includes(item.status) ? [{ kind: item.status, at: item.decidedAt }] : []]
}

// Counts for the terminal UI, from an assessed ledger; done when the goal is met (goalMet).
export function goalSummary(assessed) {
  const swarm = swarmMode(assessed.goal)
  const active = assessed.criteria.filter((item) => item.state !== "dropped")
  const count = (state) => active.filter((item) => item.state === state).length
  return {
    goal: assessed.goal && { id: assessed.goal.id, label: goalLabel(assessed.goal), statement: assessed.goal.statement, ...assessed.goal.provisional ? { provisional: true } : {},
      ...swarm && { swarm: true }, ...swarm?.research && { research: true }, ...assessed.goal.relentless ? { relentless: assessed.goal.relentless.passed ? assessed.completionHold || !goalMet(active) ? "ended" : "verified" : "on" } : {}, finish: finishLabel(assessed.goal, active) }, total: active.length,
    needsCriteria: Boolean(assessed.goal && !active.length), done: Boolean(assessed.goal) && !assessed.completionHold && goalMet(active),
    ...assessed.completionHold ? { completionHold: assessed.completionHold } : {},
    met: count("met"), failing: count("failing"), stale: count("stale"), unverified: count("unverified"), open: count("open"),
    // Re-runs that could not conclude: the user sees them, since nothing settles them by itself.
    blocked: active.flatMap((item) => (item.recheck?.blocked ?? []).map((entry) => ({ criterion: item.id, id: entry.id, reason: entry.reason }))),
    pending: pendingGoalChanges(assessed).map((item) => ({ id: item.id, action: item.action, text: describe(item), reason: item.reason, by: item.by })),
  }
}

/**
 * Every change to the active goal's criteria since it was set, newest first: main's plan changes
 * (applied, or undone by the user) and the user's own (accepted proposals, criteria pinned into the
 * contract), each with who, why and the criterion before and after. The log /goal and nurelcode goal
 * show and undo from, and what the user reviews before accepting finish; the goal's archivedChanges
 * older ones are in .nurel/goals/changes/<goal>.jsonl. seen is the newest change the user already saw
 * (markGoalSeen): later ones are unseen.
 */
export function criterionChanges(ledger, { seen } = {}) {
  return ledger.proposals.filter((item) => goalRecord(ledger, item) && ["applied", "undone", "accepted"].includes(item.status)).toReversed().map((item) => ({
    id: item.id, action: item.action, criterion: item.payload.criterion ?? item.result?.criterion ?? (item.action === "level" ? "Goal" : undefined), wording: describe(item, 200), change: changeWording(item), reason: item.reason, by: item.by,
    ...(item.decidedBy && item.status === "accepted" ? { acceptedBy: item.decidedBy } : {}), at: item.at, when: when(item.at), status: item.status, ...(item.decidedAt ? { decidedAt: item.decidedAt } : {}),
    ...(item.status === "undone" ? { undone: when(item.decidedAt) } : {}), ...(seen !== undefined && order(item) > seen ? { unseen: true } : {}),
  }))
}

// A criterion change as the user reads it: the criterion before and after, when the record has them.
function changeWording(change) {
  const states = change.undo ?? change.result
  if (change.action === "pin") return "made part of the contract"
  if (!states) return describe(change, 160)
  const before = states.before
  const after = states.after
  const level = (state) => state.finish ? FINISH[state.finish].label : "as the goal"
  if (change.action === "level") return `finish ${level(before)} → ${level(after)}`
  if (change.action === "add") return `added "${clip(after.text, 160)}"${criterionPriority(after) === "secondary" ? " (secondary)" : ""}`
  if (change.action === "drop") return `dropped "${clip(before.text, 160)}"`
  return [...before.text === after.text ? [] : [`"${clip(before.text, 160)}" → "${clip(after.text, 160)}"`],
    ...criterionPriority(before) === criterionPriority(after) ? [] : [`${criterionPriority(before)} → ${criterionPriority(after)}`]].join("; ")
}

/**
 * What finishing the goal changes against what the user set: the criteria they accepted when they set
 * it (the goal's baseline) beside the criteria now, as lines such as "C2 dropped" or "C4 added by main",
 * complete however many change records were archived; undefined for a goal set before NurelCode kept a
 * baseline.
 */
export function baselineChanges(ledger) {
  const baseline = ledger.goal?.baseline
  if (!baseline) return undefined
  const kept = new Map(baseline.criteria.map((item) => [item.id, item]))
  return ledger.criteria.flatMap((item) => {
    const before = kept.get(item.id)
    const origin = item.plan ? "by main" : "by you"
    if (!before) return item.dropped ? [] : [`${item.id} added ${origin}: "${clip(item.text, 120)}"`]
    if (item.dropped) return [`${item.id} dropped: "${clip(before.text, 120)}"`]
    return [...before.text === item.text ? [] : [`${item.id} reworded: "${clip(before.text, 120)}" → "${clip(item.text, 120)}"`],
      ...before.priority === criterionPriority(item) ? [] : [`${item.id} ${before.priority} → ${criterionPriority(item)}`]]
  })
}

// The active goal's history resets (resetHistory) as /goal and nurelcode goal list them.
export function historyResets(ledger) {
  return (ledger.goal?.historyResets ?? []).map((reset) => ({ ...reset, when: when(reset.at),
    wording: `Older change history was damaged and set aside on ${when(reset.at)}; retries from before it can't be recognised` }))
}

/**
 * The user looked at the goal in /goal: remembers the newest criterion change they saw there, in
 * .nurel/goal-seen.json beside the ledger, so marking it never changes the ledger's revision (which
 * would send main its snapshot again). Resolves the change number they had seen before (0 for none, or
 * when the goal changed since), for criterionChanges' seen.
 */
export async function markGoalSeen(workspace) {
  const location = await locate(workspace)
  const file = path.join(location.state, "goal-seen.json")
  const previous = parse(await readFile(file, "utf8").catch(() => ""))
  const ledger = await loadGoal(location.root)
  const newest = ledger.proposals.findLast((item) => goalRecord(ledger, item) && ["applied", "undone", "accepted"].includes(item.status))
  await atomicWrite(file, { goal: ledger.goal?.id ?? null, change: newest ? order(newest) : 0 })
  return previous?.goal === (ledger.goal?.id ?? null) && Number.isSafeInteger(previous?.change) ? previous.change : 0
}

/**
 * Main's note after a merge: the criteria it left stale that main was not told about yet, each with
 * its stale files and how it is re-checked: NurelCode re-runs recorded commands itself
 * (src/goal-recheck.js), and main repeats a review or manual check once, never a coder task. told is
 * the keys an earlier note returned. Resolves { text, keys }: text is empty when nothing newly went
 * stale; keys name every stale file now, for the next note.
 */
export function staleNote(assessed, told = [], { commit } = {}) {
  const key = (item, file) => `${assessed.goal?.id}:${item.id}:${item.rev}:${file.evidence}:${file.path}`
  // A failing criterion's stale checks need re-running too: its failure is a separate obligation.
  const stale = assessed.criteria.filter((item) => item.stale?.length)
  const keys = stale.flatMap((item) => item.stale.map((file) => key(item, file)))
  const fresh = stale.filter((item) => item.stale.some((file) => !told.includes(key(item, file))))
  if (!fresh.length) return { text: "", keys }
  const entries = fresh.slice(0, 5).map((item) => {
    const files = `${item.stale.slice(0, 3).map((file) => `${file.path} ${file.reason}`).join(", ")}${item.stale.length > 3 ? ` +${item.stale.length - 3} more` : ""}`
    const settling = item.sources.filter((source) => source.recheck)
    const commands = [...new Set(settling.filter((source) => source.recheck !== "review").map((source) => source.command))]
    const reviews = settling.filter((source) => source.recheck === "review").map((source) => source.id)
    const how = [commands.length ? `NurelCode re-runs ${commands.slice(0, 2).map((command) => `\`${clip(command, 160)}\``).join(" and ")}` : "", reviews.length ? `repeat the review in ${reviews.slice(0, 2).join(", ")} yourself` : ""].filter(Boolean).join("; ")
    return `${item.id} (${clip(item.text, 60)}): ${files}${how ? `; ${how}` : ""}`
  })
  const text = `Goal check after this merge (goal ${assessed.goal.id} r${assessed.revision}${commit ? ` at ${commit.slice(0, 12)}` : ""}): ${fresh.length} criteri${fresh.length === 1 ? "on" : "a"} went stale. ${entries.join(" · ")}${fresh.length > 5 ? ` (+${fresh.length - 5} more: workflow_goal_status)` : ""}. A stale criterion takes no new task: NurelCode re-runs its recorded checks on the current tree itself and tells you each result; a failing one reopens it.${fresh.some((item) => item.recheck?.review.length) ? " Repeat a listed review once yourself (read its files or start a background review) and record it with workflow_goal_record naming the same files." : ""} Do not revise criteria for it.`
  return { text: clip(text, 1500), keys }
}

// Goal changes awaiting the user: every pending proposal but lessons and team settings.
export function pendingGoalChanges(ledger) {
  return ledger.proposals.filter((item) => item.status === "pending" && !SIDE.includes(item.action))
}

// Team setting proposals, for /lessons, nurelcode team show and main's status: pending ones only,
// unless all, which keeps decided ones too.
export function settingProposals(ledger, { all = false } = {}) {
  return ledger.proposals.filter((item) => item.action === "setting" && !item.undo && (all || item.status === "pending")).map((item) => ({
    id: item.id, setting: item.payload.setting, value: item.payload.value, wording: settingWording(item.payload), reason: item.reason, by: item.by, at: item.at, status: item.status,
    ...(item.decision ? { decision: item.decision } : {}),
  }))
}

// Lessons and project settings main applied, newest first, with what became of each (applied or
// undone): the log /lessons and nurelcode lessons show and undo from, and main's status.
export function projectChanges(ledger) {
  return ledger.proposals.filter((item) => SIDE.includes(item.action) && item.undo).toReversed().map((item) => ({
    id: item.id, action: item.action, wording: describe(item, 200), reason: item.reason, by: item.by, at: item.at, when: when(item.at), status: item.status,
    ...(item.decidedAt ? { decidedAt: item.decidedAt, undone: when(item.decidedAt) } : {}),
  }))
}

// Lesson proposals awaiting the user, for /lessons and nurelcode lessons.
export function lessonProposals(ledger) {
  return ledger.proposals.filter((item) => item.status === "pending" && item.action === "lesson").map((item) => ({
    id: item.id, text: item.payload.text, roles: item.payload.roles ?? LESSON_ROLES, ...(item.payload.tags ? { tags: item.payload.tags } : {}), replaces: item.payload.replaces ?? [], wording: lessonWording(item.payload),
    reason: item.reason, by: item.by, at: item.at,
  }))
}

// The latest result of every source is kept however long the history grows, so
// trimming can never erase an unresolved failure; older results are trimmed first.
function bounded(evidence) {
  const latest = new Set(Object.values(Object.groupBy(evidence, (item) => item.rev)).flatMap(latestSources))
  const room = 50 - latest.size
  const extra = room > 0 ? evidence.filter((item) => !latest.has(item)).slice(-room) : []
  return evidence.filter((item) => latest.has(item) || extra.includes(item))
}

function unique(items) {
  return [...new Map(items.map((item) => [`${item.path}:${item.reason}`, item])).values()]
}

const ACTIONS = ["goal", "add", "revise", "drop", "finish", "abandon", "lesson", "setting"]
// Proposals that share the ledger but are not goal changes.
const SIDE = ["lesson", "setting"]
// Criterion changes main applies at once (applyCriterionChange); level is the finish level's.
const CRITERIA_ACTIONS = ["add", "revise", "drop", "level"]
const PRIORITIES = ["main", "secondary"]
export const criterionPriority = (criterion) => criterion.priority === "secondary" ? "secondary" : "main"

// The level a new goal starts at: the project's testing.json finish, else solid. A testing.json that
// cannot be read never stops a goal being set: it starts at solid, which the user may change.
async function projectFinish(root) {
  return (await readSettings(root).catch(() => undefined))?.finish ?? DEFAULT_FINISH
}

// The ledger of a workspace with no goal.json yet.
export function emptyLedger() {
  return { version: 1, revision: 0, goal: null, criteria: [], proposals: [], checkpoints: [], history: [], counters: { goal: 0, proposal: 0, evidence: 0 } }
}

// Canonical workspace and a contained .nurel directory for every reader and writer. A reader
// (create false) makes nothing: without a .nurel folder it finds no ledger, as goal show and lessons
// read it from any folder.
async function locate(workspace, { create = true } = {}) {
  const root = await realpath(workspace)
  const state = path.join(root, ".nurel")
  if (create) await mkdir(state, { recursive: true })
  const real = await realpath(state).catch((error) => { if (create || error.code !== "ENOENT") throw error })
  if (real === undefined) return { root, state, file: path.join(state, "goal.json") }
  inside(root, real)
  if (create) await writeFile(path.join(state, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {})
  return { root, state, file: path.join(state, "goal.json") }
}

async function archive(location, ledger, status, at) {
  // Written before the active ledger changes: a crash in between leaves the proposal
  // pending, and accepting it again rewrites this archive from the unchanged ledger.
  const directory = path.join(location.state, "goals", "archive")
  await mkdir(directory, { recursive: true })
  inside(location.root, await realpath(directory))
  await atomicWrite(path.join(directory, `${ledger.goal.id}.json`), {
    goal: { ...ledger.goal, status, endedAt: at }, criteria: ledger.criteria, checkpoints: ledger.checkpoints,
    proposals: ledger.proposals.filter((item) => item.goal === ledger.goal.id),
  })
}

async function atomicWriteText(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { mode: 0o600 }).then(() => rename(temporary, file)).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

async function atomicWrite(file, value) {
  return atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`)
}

// A workspace path recorded as verified absent: it must not exist now. sha256 null means unknown, never
// absent, so absence has its own entry.
async function absence(root, file) {
  if (typeof file !== "string" || !file) throw new Error("Each absent path needs a workspace path")
  const resolved = path.resolve(root, file)
  const relative = path.relative(root, resolved)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !relative) throw new Error(`${file} is outside the workspace`)
  if (relative === ".nurel" || relative.startsWith(`.nurel${path.sep}`)) throw new Error(`${file}: .nurel state cannot be evidence`)
  inside(root, await realpath(path.dirname(resolved)).catch(() => root))
  if (await lstat(resolved).then(() => true, (error) => !["ENOENT", "ENOTDIR"].includes(error.code))) throw new Error(`${file} exists; absent lists only paths that are gone`)
  return { path: relative.split(path.sep).join("/"), absent: true, provenance: "record" }
}

async function manifest(root, file, maxBytes) {
  const entry = typeof file === "string" ? { path: file } : file
  if (typeof entry?.path !== "string" || !entry.path) throw new Error("Each evidence file needs a workspace path")
  const resolved = path.resolve(root, entry.path)
  const relative = path.relative(root, resolved)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${entry.path} is outside the workspace`)
  if (relative === ".nurel" || relative.startsWith(`.nurel${path.sep}`)) throw new Error(`${entry.path}: .nurel state cannot be evidence`)
  const normalized = relative.split(path.sep).join("/")
  if (typeof file !== "string") {
    if (!PROVENANCE.includes(entry.provenance) || (entry.sha256 !== null && !/^[0-9a-f]{64}$/.test(entry.sha256)))
      throw new Error(`Invalid evidence manifest for ${entry.path}`)
    // Prepared manifests get the same canonical containment as plain paths.
    const target = await realpath(resolved).catch(() => undefined)
    if (target) inside(root, target)
    return { path: normalized, sha256: entry.sha256, provenance: entry.provenance, ...(entry.range ? { range: entry.range } : {}) }
  }
  const info = await stat(resolved).catch(() => undefined)
  if (!info?.isFile()) throw new Error(`${entry.path} does not exist or is not a file`)
  inside(root, await realpath(resolved))
  if (info.size > maxBytes) return { path: normalized, sha256: null, provenance: "too-large" }
  return { path: normalized, sha256: await hash(resolved, info), provenance: "record" }
}

async function freshness(root, file, maxBytes) {
  // A path verified absent is fresh while it stays so.
  if (file.absent) return await lstat(path.join(root, file.path)).then(() => "changed", (error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? "fresh" : "unknown")
  if (file.sha256 === null) return "unknown"
  // A read that overlapped a change cannot vouch for any version, even a matching one.
  if (file.provenance === "uncertain") return "uncertain"
  const resolved = path.join(root, file.path)
  const info = await stat(resolved).catch(() => undefined)
  if (!info?.isFile()) return "missing"
  if (info.size > maxBytes) return "unknown"
  return await hash(resolved, info).then((current) => current === file.sha256 ? "fresh" : "changed", () => "unknown")
}

// The cache key includes ctime and inode: restoring mtime after a same-size write
// still changes ctime, so the content is hashed again.
async function hash(file, info) {
  const key = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`
  const cached = hashes.get(file)
  if (cached?.key === key) return cached.sha256
  const sha256 = createHash("sha256").update(await readFile(file)).digest("hex")
  hashes.set(file, { key, sha256 })
  if (hashes.size > 5000) hashes.delete(hashes.keys().next().value)
  return sha256
}

/**
 * The latest result of each source, oldest source first. A result NurelCode observed is superseded only
 * by another observed one: a later attested result of the same source stands beside it instead (its
 * own failure still counts), so an attested claim never clears an observed failure or staleness. An
 * observed result supersedes every earlier result of its source.
 */
function latestSources(evidence) {
  return [...evidence.reduce((sources, item) => {
    const key = sourceKey(item)
    if (sources.get(key)?.source === "observed" && item.source !== "observed") return sources.set(`${key}\0attested`, item)
    sources.delete(`${key}\0attested`)
    return sources.set(key, item)
  }, new Map()).values()]
}

// A test and a check of one command are one source: running it again settles both.
export function sourceKey(item) {
  return ["test", "check"].includes(item.kind) ? `test:${item.command ?? item.summary}` : `${item.kind}:${item.files.map((file) => file.path).sort().join(",")}`
}

// Whether an expected re-run source is still the current, unreplaced, eligible active evidence on
// its criterion revision. Checked inside updateGoal's ledger lock so a stale re-run never overwrites
// a concurrent replacement or newer observation.
export function activeExpectedSource(ledger, goal, criterionId, expect) {
  if (!ledger.goal || (goal && ledger.goal.id !== goal)) return undefined
  const criterion = ledger.criteria.find((item) => item.id === criterionId && !item.dropped)
  if (!criterion) return undefined
  if (expect.rev !== undefined && criterion.rev !== expect.rev) return undefined
  const evidence = criterion.evidence.filter((item) => item.goal === ledger.goal.id)
  const replacedBy = new Map(evidence.flatMap((item) => (item.replaces ?? []).map((id) => [id, item.id])))
  if (replacedBy.has(expect.id)) return undefined
  const match = latestSources(evidence).find((item) => item.id === expect.id)
  if (!match) return undefined
  if (expect.rev !== undefined && match.rev !== expect.rev) return undefined
  if (expect.key !== undefined && sourceKey(match) !== expect.key) return undefined
  if (!["test", "check"].includes(match.kind) || !match.command) return undefined
  return match
}

function activeCriterion(ledger, id) {
  const criterion = ledger.criteria.find((item) => item.id === id)
  if (!criterion) throw new Error(`Unknown criterion ${id}`)
  if (criterion.dropped) throw new Error(`Criterion ${id} was dropped`)
  return criterion
}

function describe(proposal, length = 80) {
  const payload = proposal.payload
  if (proposal.action === "goal") return `goal "${clip(payload.statement, length)}"`
  if (proposal.action === "add") return `add${payload.criterion ? ` ${payload.criterion}` : ""}${payload.priority === "secondary" ? " secondary" : ""} "${clip(payload.text, length)}"`
  if (proposal.action === "level") return `finish level of ${payload.criterion ?? "the goal"}: ${payload.finish ?? "the goal's"}`
  if (proposal.action === "revise") return `revise ${payload.criterion}${payload.priority ? ` as ${payload.priority}` : ""}${payload.text ? ` "${clip(payload.text, length)}"` : ""}`
  if (proposal.action === "drop") return `drop ${payload.criterion}`
  if (proposal.action === "pin") return `pin ${payload.criterion} into the contract`
  if (proposal.action === "lesson") return `${proposal.undo ? `${proposal.undo.lesson} ` : ""}${lessonWording({ ...payload, text: clip(payload.text, length) })}${payload.replaces ? ` (replacing ${payload.replaces.map((item) => item.id).join(", ")})` : ""}`
  if (proposal.action === "setting") return settingWording(payload, length)
  return `${proposal.action} ${proposal.goal}`
}

// The active goal's criterion change records are bounded apart (archiveChanges): finishing the goal
// lists every one since it was set.
function trim(ledger) {
  const decided = ledger.proposals.filter((item) => item.status !== "pending" && !goalRecord(ledger, item))
  if (decided.length > 50) ledger.proposals = ledger.proposals.filter((item) => item.status === "pending" || decided.slice(-50).includes(item))
  ledger.history = ledger.history.slice(-200)
}

const goalRecord = (ledger, item) => item.goal !== null && item.goal === ledger.goal?.id && [...CRITERIA_ACTIONS, "pin"].includes(item.action)

/**
 * The active goal keeps its newest CHANGE_RECORDS decided criterion change records in the ledger; older
 * ones move to .nurel/goals/changes/<goal>.jsonl, counted in the goal's archivedChanges, so the
 * ledger stays small and nothing since the goal was set is lost. Written before the ledger: a stop in
 * between leaves a record in both, the same record under the same id. Archived changes are no longer
 * undone from /goal.
 */
async function archiveChanges(location, ledger) {
  const records = ledger.proposals.filter((item) => item.status !== "pending" && goalRecord(ledger, item))
  if (records.length <= CHANGE_RECORDS) return
  const moved = records.slice(0, records.length - CHANGE_RECORDS)
  const directory = path.join(location.state, "goals", "changes")
  await mkdir(directory, { recursive: true })
  inside(location.root, await realpath(directory))
  await appendFile(path.join(directory, `${ledger.goal.id}.jsonl`), moved.map((item) => `${JSON.stringify(item)}\n`).join(""), { mode: 0o600 })
  ledger.proposals = ledger.proposals.filter((item) => !moved.includes(item))
  ledger.goal.archivedChanges = (ledger.goal.archivedChanges ?? 0) + moved.length
}

// The archived criterion change record a tool call made ({ record }, record undefined when none), or
// why the archive cannot be read whole ({ damaged }): "no earlier call" is never guessed from a read
// that failed, which once applied a retried change twice.
async function archivedCall(location, ledger, call) {
  if (!ledger.goal?.archivedChanges) return {}
  const read = await readChangeArchive(location, ledger)
  return read.damaged ? read : { record: read.records.find((item) => item.call === call) }
}

async function readChangeArchive(location, ledger) {
  const text = await readFile(archiveFile(location, ledger), "utf8").catch((error) => error)
  if (text instanceof Error) return { damaged: text.code === "ENOENT" ? "it is missing" : `it cannot be read (${text.code ?? text.message})` }
  const records = text.split("\n").filter((line) => line.trim()).map(parse)
  const broken = records.findIndex((item) => !archivedRecord(ledger, item))
  return broken >= 0 ? { damaged: `line ${broken + 1} is damaged` } : { records }
}

// An archived row holds together as the change record archiveChanges moved there: a decided criterion
// change or pin of this goal, its payload an object, and its call receipt whole when it has one
// (records from before call receipts have neither call nor request). Valid JSON short of that is
// damage, never a healthy row that merely lacks the call.
function archivedRecord(ledger, item) {
  return /^P\d+$/.test(item?.id ?? "") && [...CRITERIA_ACTIONS, "pin"].includes(item.action) && item.goal === ledger.goal.id
    && ["applied", "undone", "accepted", "rejected", "obsolete", "superseded"].includes(item.status)
    && Boolean(item.payload) && typeof item.payload === "object" && !Array.isArray(item.payload)
    && (item.call === undefined ? item.request === undefined : typeof item.call === "string" && typeof item.request === "string")
}

const archiveFile = (location, ledger) => path.join(location.state, "goals", "changes", `${ledger.goal.id}.jsonl`)

/**
 * A damaged change archive is never left in the way: under the ledger's lock it is kept, bytes and
 * all, in .nurel/damaged (no reader finds a gap), a fresh archive starts, and the goal records a
 * history reset (when, why, how many archived changes can no longer be checked) that /goal and
 * nurelcode goal list. The call that met it is refused once with that reason; calls go on after. A call
 * from before the reset that is no longer in the ledger cannot be recognised and applies as new, as the
 * reset says. Resolves the refusal's reason.
 */
async function resetHistory(location, ledger, why) {
  const file = archiveFile(location, ledger)
  const at = new Date().toISOString()
  const note = (kept) => `Set aside goal ${ledger.goal.id}'s change archive, which was damaged (${why}); its bytes are kept as ${kept}.`
  const exists = await lstat(file).then(() => true, () => false)
  // A file is kept as a link and replaced in one rename; anything else (a folder) is moved aside whole.
  const kept = exists ? await setAsideRecord(file, path.join(location.state, "damaged"), { replace: true, root: location.root, note })
    ?? await setAsideRecord(file, path.join(location.state, "damaged"), { root: location.root, note }) : undefined
  if (exists && kept === undefined) throw new Error(`Goal ${ledger.goal.id}'s change archive ${path.relative(location.root, file)} is damaged (${why}) and could not be set aside into .nurel/damaged; nothing was changed, and NurelCode tries again with the next change.`)
  if (await lstat(file).then((info) => info.isFile(), () => false)) await atomicWriteText(file, "")
  const reset = { at, why, unchecked: ledger.goal.archivedChanges, ...(kept ? { kept } : {}),
    note: "Retries of tool calls from before this cannot be recognised: such a call no longer in the ledger applies as new." }
  ledger.goal.historyResets = [...(ledger.goal.historyResets ?? []), reset].slice(-10)
  ledger.goal.archivedChanges = 0
  ledger.history.push({ at, by: "nurelcode", change: `reset the change history of ${ledger.goal.id}: ${why}${kept ? `; kept as ${kept}` : ""}` })
  return `Goal ${ledger.goal.id}'s archived change history was damaged (${why})${kept ? ` and is set aside as ${kept}` : ""}, so this call could not be checked against the ${reset.unchecked} changes it held and was not applied. A fresh history starts now: make the change again if it is still needed (a retry from before cannot be recognised).`
}

// What is wrong with a list argument: its count, or which entries are empty or too long.
function listProblems(list, max) {
  if (!Array.isArray(list)) return "it was not given as a list"
  const wrong = list.flatMap((item, index) => text(item, max) ? [] : [`entry ${index + 1} ${typeof item === "string" && item.trim() ? `has ${item.length} characters` : "is empty"}`])
  return [`${list.length} given`, ...wrong].join(", ")
}

function text(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max
}

function elapsed(ms) {
  const minutes = Math.round(ms / 60000)
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`
}

function clip(value, max) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function parse(textValue) {
  try {
    return JSON.parse(textValue)
  } catch {
    return undefined
  }
}

// How the user sees a goal: the number it was set under, and how often it was restated since.
export function goalLabel(goal) {
  return goal.version > 1 ? `${goal.root ?? goal.id} · revised ${goal.version - 1}×` : goal.root ?? goal.id
}
