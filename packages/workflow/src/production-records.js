import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { alive, HOST, withLock } from "./lock.js"
import { APPROVAL_MODES, PRODUCTION_FILE, RULES_VERSION, redactCommand, validateProduction } from "./production-risk.js"

// The production guard's durable state, in <workspace>/.nurel/production: one record per production
// action (a coder's or main's command, a write to a live file, a candidate's merge), updated in place
// through its states, and the user's auto-approve grants. A decision is single-use and bound to the
// exact action (binding: task, coordinator, tool call, arguments, resolved folder, the hashes of the
// scripts and files it was judged on, its target and the production settings' version): the first
// decision wins, by main, the user or a grant, and any change to what it was bound to makes it stale.
// Approval never widens what an agent may do: every other check still runs. A record outlives the
// process that made it, so a crash leaves it pending (cancelled once its caller is gone) or, once
// its step may have run, unknown, which is reconciled before anything is retried and never replayed.
// Secrets never reach a record: commands are stored redacted. A library, not a plugin.
//
// States: pending (waits for a decision), approved, denied, cancelled (its caller ended or it changed),
// started (its step runs), completed (with its outcome), unknown (it may have run; its outcome was lost).

export const ACTION_STATES = ["pending", "approved", "denied", "cancelled", "started", "completed", "unknown"]
const TERMINAL = new Set(["denied", "cancelled", "completed", "unknown"])
const KEEP = 200
const HISTORY = 24
// A coder's step pending this long without a decision is offered to the user: main may be busy or down.
export const MAIN_UNAVAILABLE_MS = 90000
// Grants cover a step of these categories only when the user ticked data loss too.
export const DATA_LOSS = new Set(["data-loss", "database"])

/** The production guard's folder in a workspace. */
export function productionFolder(workspace) {
  return path.join(workspace, ".nurel", "production")
}

/**
 * The production settings as the guard applies them: { production (the checked
 * .nurel/production.json, or undefined), approval (who decides), version (a hash of everything a
 * decision rests on, who decides included, with the rules' version: bound into decisions), error (why
 * a damaged file was set aside) }. A damaged file guards
 * nothing extra and says so; it never blocks work.
 */
export async function readPolicy(workspace) {
  const file = path.join(workspace, PRODUCTION_FILE)
  const text = await readFile(file, "utf8").catch((error) => error.code === "ENOENT" ? undefined : error)
  const parsed = typeof text === "string" ? (() => { try { return validateProduction(JSON.parse(text), file) } catch (error) { return error } })() : text
  const production = parsed instanceof Error || parsed === undefined ? undefined : parsed
  const approval = APPROVAL_MODES.includes(production?.approval) ? production.approval : "main-or-user"
  // Every field a decision rests on: the surfaces and who decides. A change makes earlier approvals stale.
  return { production, approval, version: createHash("sha256").update(JSON.stringify([RULES_VERSION, { ...production, approval }])).digest("hex").slice(0, 16),
    ...parsed instanceof Error ? { error: parsed.message } : {} }
}

/** This project's .nurel/production.json as written, checked; undefined when it has none. Throws when it is damaged. */
export async function readProductionFile(workspace) {
  const file = path.join(workspace, PRODUCTION_FILE)
  const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  if (text === undefined) return undefined
  return validateProduction(await Promise.resolve(text).then(JSON.parse).catch((error) => { throw new Error(`${file} is not valid JSON: ${error.message}`) }), file)
}

/**
 * Sets one key of .nurel/production.json (undefined removes it), checked in full first; check: true
 * only checks. Resolves the file's new content. A project setting (src/setting-proposals.js) writes
 * through here, so its change is recorded with undo like any other.
 */
export async function setProductionKey(workspace, key, value, { check = false } = {}) {
  const file = path.join(workspace, PRODUCTION_FILE)
  const next = validateProduction(Object.fromEntries(Object.entries({ ...await readProductionFile(workspace), [key]: value }).filter(([, item]) => item !== undefined)), file)
  if (check) return next
  await mkdir(path.dirname(file), { recursive: true })
  await atomicWrite(file, next)
  return next
}

/** The binding a decision holds to: a hash of every part of the action it was made for. */
export function bindingOf(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

/**
 * Records a new pending action and returns it. fields: kind (command, file or merge), requester
 * ({ role, agent, taskID, title, sessionID, callID }), coordinator (the main session that decides),
 * action ({ command, cwd, tool, files, candidate, target, diff, key: what finds the step's records }),
 * risk, binding, policy, inspected, plan ({ impact, rollback, verification }), prior (an earlier
 * attempt of the same step whose outcome is unknown), state (pending unless main confirmed its own
 * step: approved), holder (null for a step no process waits on, such as a merge, which recovery
 * leaves alone). An optional guard sees the latest records for this step under
 * the write lock. Returning false skips publication and resolves undefined.
 */
export async function createAction(workspace, fields, guard) {
  const now = Date.now()
  const record = { version: 1, id: `pa-${randomBytes(8).toString("hex")}`, kind: fields.kind, state: fields.state ?? "pending", at: now, updatedAt: now,
    requester: fields.requester, coordinator: fields.coordinator ?? null,
    action: { ...fields.action, ...typeof fields.action?.command === "string" ? { command: redactCommand(fields.action.command).slice(0, 4000) } : {},
      ...typeof fields.action?.diff === "string" ? { diff: redactCommand(fields.action.diff).slice(0, 16000) } : {} },
    risk: fields.risk, binding: fields.binding, policy: fields.policy, approval: fields.approval ?? null, inspected: fields.inspected ?? [], plan: fields.plan ?? null,
    decision: fields.decision ?? null, review: null, notes: [], outcome: null, prior: fields.prior ?? null,
    holder: fields.holder === null ? null : { pid: process.pid, host: HOST }, history: [{ state: fields.state ?? "pending", at: now, by: fields.requester?.role ?? "main", note: fields.note ?? null }] }
  return locked(workspace, async (folder) => {
    if (guard && guard(await actionsForKey(workspace, record.action.key), record) === false) return
    await write(folder, record)
    await reopen(folder, record)
    // The records of one step (a command in a folder, a task's merge), found without reading them all.
    if (typeof record.action.key === "string") {
      const file = path.join(folder, "keys", `${record.action.key}.json`)
      const ids = await readIndex(folder, file, (each) => each.action?.key === record.action.key, true)
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await atomicWrite(file, { version: 1, ids: [...ids.filter((id) => id !== record.id), record.id].slice(-20) })
    }
    await prune(folder)
    return record
  })
}

/** The actions not settled yet (pending, approved or started), newest first: what the views show as waiting or running. */
export async function openActions(workspace) {
  const folder = productionFolder(workspace)
  const ids = await readIndex(folder, path.join(folder, "open.json"), (record) => !TERMINAL.has(record.state), false)
  return (await Promise.all(ids.map((id) => readAction(workspace, id)))).filter((record) => record && !TERMINAL.has(record.state)).sort((a, b) => b.at - a.at)
}

/**
 * What the views show of production, read only: the steps waiting for a decision (with whether main
 * is unavailable for them) and the open incidents of the watch, each clipped and redacted.
 */
export async function productionState(workspace) {
  const open = await openActions(workspace).catch(() => [])
  // The watch's own file (src/production-watch.js), which it rewrites whole: a damaged one shows no incident.
  const incidents = await readFile(path.join(productionFolder(workspace), "incidents.json"), "utf8").catch((error) => { if (error.code === "ENOENT") return "{}"; throw error }).then((text) => {
    try { return JSON.parse(text)?.checks ?? {} } catch { return {} }
  })
  return {
    pending: open.filter((record) => record.state === "pending").map((record) => ({ id: record.id, kind: record.kind, taskID: record.requester?.taskID ?? null, line: clip(actionLine(record), 200),
      category: record.risk?.category, reason: clip(record.risk?.reason ?? "", 300), since: record.reauthorize?.at ?? record.at, ...record.approval === "user" ? { userOnly: true } : {}, inference: record.risk?.inference === true, mainUnavailable: Boolean(record.mainUnavailable) })),
    incidents: Object.values(incidents).filter((entry) => entry?.state === "down" && entry.incident && !entry.incident.recoveredAt)
      .map((entry) => ({ id: entry.incident.id, check: entry.incident.check, target: clip(entry.incident.target, 200), kind: entry.incident.kind, detail: clip(entry.incident.detail ?? "", 120), since: entry.incident.since })),
  }
}

/** An attempt of a step whose outcome was lost and that nobody has reconciled yet: what a retry must be decided against. */
export function lostAttempt(records) {
  return records.find((record) => record.state === "unknown" && !record.reconciled)
}

/** The records of one step (action.key), newest first: a command's earlier attempts, a task's merge decisions. */
export async function actionsForKey(workspace, key) {
  if (!/^[\w.-]{1,120}$/.test(String(key))) return []
  const folder = productionFolder(workspace)
  const ids = await readIndex(folder, path.join(folder, "keys", `${key}.json`), (record) => record.action?.key === key, false)
  const records = await Promise.all(ids.map((id) => readAction(workspace, id)))
  return records.filter(Boolean).sort((a, b) => b.at - a.at)
}

/** One action record, or undefined. */
export async function readAction(workspace, id) {
  if (!/^pa-[a-f0-9]{16}$/.test(String(id))) return
  return read(path.join(productionFolder(workspace), "actions"), id)
}

/** The action records, newest first, at most limit; damaged ones are left out. */
export async function listActions(workspace, { limit = KEEP } = {}) {
  const folder = path.join(productionFolder(workspace), "actions")
  const names = await readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error })
  const records = await Promise.all(names.filter((name) => /^pa-[a-f0-9]{16}\.json$/.test(name)).map((name) => read(folder, name.slice(0, -5))))
  return records.filter(Boolean).sort((a, b) => b.at - a.at).slice(0, limit)
}

/**
 * Moves an action from one of `from` to `to` under the lock, with patch merged in and the change in
 * its history; resolves the updated record, or undefined when it was no longer in one of `from` (or
 * the guard check refuses it). guard(record) may throw to refuse with a reason.
 */
export async function moveAction(workspace, id, from, to, { patch = {}, by = "nurelcode", note = null, guard } = {}) {
  return locked(workspace, async (folder) => {
    const record = await read(path.join(folder, "actions"), id)
    if (!record || !from.includes(record.state)) return
    guard?.(record)
    const now = Date.now()
    const next = { ...record, ...patch, state: to, updatedAt: now, history: [...record.history, { state: to, at: now, by, note }].slice(-HISTORY) }
    await write(folder, next)
    await reopen(folder, next)
    return next
  })
}

/** Adds a note to an action (main's annotation in user mode, a notice), without changing its state. */
export async function annotateAction(workspace, id, note) {
  return locked(workspace, async (folder) => {
    const record = await read(path.join(folder, "actions"), id)
    if (!record) return
    const next = { ...record, updatedAt: Date.now(), ...note.review ? { review: note.review } : {}, ...note.mainUnavailable && record.state === "pending" ? { mainUnavailable: note.mainUnavailable } : {},
      ...note.reconciled ? { reconciled: note.reconciled } : {},
      notes: note.text ? [...record.notes, { at: Date.now(), by: note.by, text: redactCommand(note.text).slice(0, 2000) }].slice(-10) : record.notes }
    await write(folder, next)
    return next
  })
}

// How long a review claim may run before another caller may take it over, even while its owner lives.
export const REVIEW_CLAIM_MS = 30 * 60000

/**
 * Claims the advisory review asked for on a pending step, atomically under the records' lock: a
 * requested review becomes running with this caller's token and process, so exactly one caller asks
 * the reviewer. A running claim whose owner process is gone, or older than REVIEW_CLAIM_MS, is lost
 * and taken over. Resolves the claimed record, or undefined when there is nothing to claim.
 */
export async function claimReview(workspace, id, { token, reviewer, now = Date.now() }) {
  return locked(workspace, async (folder) => {
    const record = await read(path.join(folder, "actions"), id)
    const review = record?.review
    if (record?.state !== "pending" || !review) return
    const lost = review.state === "running" && (!review.owner || !alive(review.owner.pid, review.owner.host) || now - review.claimedAt > REVIEW_CLAIM_MS)
    if (review.state !== "requested" && !lost) return
    const next = { ...record, updatedAt: now, review: { ...review, state: "running", reviewer, token, owner: { pid: process.pid, host: HOST }, claimedAt: now,
      ...lost ? { retaken: (review.retaken ?? 0) + 1 } : {} },
    notes: lost ? [...record.notes, { at: now, by: "nurelcode", text: `The review claim of ${review.reviewer ?? "a reviewer"} was lost (its process ended or it ran too long); it is asked again.` }].slice(-10) : record.notes }
    await write(folder, next)
    return next
  })
}

/** Publishes a review's outcome only for the claim that holds it (token); resolves the record, or undefined when the claim was lost meanwhile. */
export async function settleReview(workspace, id, token, review) {
  return locked(workspace, async (folder) => {
    const record = await read(path.join(folder, "actions"), id)
    if (record?.review?.state !== "running" || record.review.token !== token) return
    const next = { ...record, updatedAt: Date.now(), review: { ...review, token, owner: null } }
    await write(folder, next)
    return next
  })
}

/**
 * A decision on a pending action: { by: main, user or grant, who, approve, reason }. The first one wins;
 * a later one is refused with what decided it. In user mode main's word is a note, not a decision; in
 * main mode the user decides only once main has been unavailable (mainUnavailable). A retry of a step
 * whose outcome was lost (prior) is never a grant's to approve: main or the user decides it, and their
 * approval is recorded on the lost attempt as its reconciliation. Resolves the record.
 */
export async function decideAction(workspace, id, { by, who, approve, reason, grant }) {
  if (typeof reason !== "string" || !reason.trim()) throw new Error("A production decision needs a reason")
  const policy = await readPolicy(workspace)
  const record = await readAction(workspace, id)
  if (!record) throw new Error(`There is no production action ${id}`)
  if (by === "main" && policy.approval === "user") {
    await annotateAction(workspace, id, { by: "main", text: `${approve ? "Main recommends approving" : "Main recommends denying"}: ${reason}` })
    throw new Error(`Production approval is the user's in this project (${PRODUCTION_FILE} approval: user): your recommendation is noted on ${id}, and the user decides in /production`)
  }
  const decided = await moveAction(workspace, id, ["pending"], approve ? "approved" : "denied", { by, note: reason.trim().slice(0, 1000),
    patch: { decision: { by, who: who ?? null, approve: approve === true, reason: reason.trim().slice(0, 1000), at: Date.now(), ...grant ? { grant } : {} } },
    guard: (current) => {
      if (by === "grant" && current.prior) throw new Error(`A grant never approves ${id}: an earlier attempt (${current.prior}) may have run, so main or the user decides it after checking its target`)
      if (by === "main" && current.coordinator && who && current.coordinator !== who) throw new Error(`${id} belongs to another main session; only its own main or the user decides it`)
      if (by === "user" && policy.approval === "main" && !current.mainUnavailable) throw new Error(`Production approval is main's in this project (${PRODUCTION_FILE} approval: main); you can decide ${id} once main has not answered for ${Math.round(MAIN_UNAVAILABLE_MS / 1000)} s or its model is down`)
    } })
  if (decided?.prior && decided.state === "approved") await annotateAction(workspace, decided.prior, { reconciled: { by, retry: decided.id, note: decided.decision.reason, at: Date.now() } })
  if (decided) return decided
  const current = await readAction(workspace, id)
  throw new Error(`${id} is already ${current?.state ?? "gone"}${current?.decision ? ` (${current.decision.approve ? "approved" : "denied"} by ${current.decision.by}: ${current.decision.reason})` : ""}`)
}

/**
 * Settles the records of callers that are gone: a pending action whose process ended is cancelled,
 * and a started one becomes unknown, as its step may have run. Resolves the records it changed.
 */
export async function recoverActions(workspace) {
  const changed = []
  for (const record of await listActions(workspace)) {
    if (!["pending", "approved", "started"].includes(record.state) || !record.holder || alive(record.holder.pid, record.holder.host)) continue
    const next = record.state === "started"
      ? await moveAction(workspace, record.id, ["started"], "unknown", { note: "Its process ended while the step ran; it may have happened. Check its target before trying it again." })
      : await moveAction(workspace, record.id, ["pending", "approved"], "cancelled", { note: "The call that asked for it ended before it ran" })
    if (next) changed.push(next)
  }
  return changed
}

/**
 * A user's auto-approve grant: { tasks (task ids, or null for main's own steps), categories, dataLoss
 * (true only when the user ticked it), target (a word the step's command or files must contain), until
 * (a time, or null for as long as the tasks run) }. Resolves it with its id. A live grant that
 * covers the same already is the one resolved: the same choice made twice records one grant.
 */
export async function addGrant(workspace, { tasks, categories, dataLoss = false, target = null, until = null, note = null }) {
  if (!Array.isArray(categories) || !categories.length || categories.some((item) => typeof item !== "string")) throw new Error("A grant names the categories it covers")
  if (tasks !== null && (!Array.isArray(tasks) || !tasks.length || tasks.some((item) => !/^task-[a-f0-9]{32}$/.test(item)))) throw new Error("A grant names the tasks it covers, or covers main's own steps")
  if (categories.some((item) => DATA_LOSS.has(item)) && dataLoss !== true) throw new Error("A grant covers data loss only when that is ticked too (dataLoss)")
  const grant = { id: `pg-${randomBytes(6).toString("hex")}`, by: "user", at: Date.now(), tasks, categories: [...new Set(categories)], dataLoss: dataLoss === true,
    target: typeof target === "string" && target.trim() ? target.trim().slice(0, 200) : null, until: Number.isSafeInteger(until) ? until : null, note: note ? String(note).slice(0, 300) : null, revokedAt: null }
  const cover = (item) => JSON.stringify([item.tasks === null ? null : [...new Set(item.tasks)].sort(), [...item.categories].sort(), item.dataLoss, item.target, item.until])
  return locked(workspace, async (folder) => {
    const grants = await readGrantsFile(folder)
    const standing = grants.find((item) => !item.revokedAt && (item.until === null || item.until > Date.now()) && cover(item) === cover(grant))
    if (standing) return standing
    await atomicWrite(path.join(folder, "grants.json"), { version: 1, grants: [...grants, grant].slice(-100) })
    return grant
  })
}

/** Revokes a grant; resolves it, or undefined when there is none such. */
export async function revokeGrant(workspace, id) {
  return locked(workspace, async (folder) => {
    const grants = await readGrantsFile(folder)
    const found = grants.find((grant) => grant.id === id && !grant.revokedAt)
    if (!found) return
    found.revokedAt = Date.now()
    await atomicWrite(path.join(folder, "grants.json"), { version: 1, grants })
    return found
  })
}

/** The grants, revoked and expired ones included (they show in the view as such). */
export async function listGrants(workspace) {
  return readGrantsFile(productionFolder(workspace))
}

/**
 * The live grant that covers an action, or undefined: its task (or main's own step for a grant of
 * null tasks), its category, data loss only when ticked, its target word, and not expired or revoked.
 * A retry of a step whose outcome was lost (prior) is never covered.
 */
export function coveringGrant(grants, action, now = Date.now()) {
  if (action.prior) return
  const task = action.requester?.taskID ?? null
  const text = [action.action?.command, ...action.action?.files ?? []].filter(Boolean).join(" ")
  return grants.find((grant) => !grant.revokedAt && (grant.until === null || grant.until > now)
    && (grant.tasks === null ? task === null && action.requester?.role === "main" : grant.tasks.includes(task))
    && grant.categories.includes(action.risk?.category) && (!DATA_LOSS.has(action.risk?.category) || grant.dataLoss)
    && (!grant.target || text.includes(grant.target)))
}

/**
 * The most recent production actions before a time, newest first, within windowMs: what a health
 * change or an outage was observed after. filter picks the relevant ones (a model server's, a host's).
 */
export async function recentActions(workspace, { before = Date.now(), windowMs = 30 * 60000, filter = () => true, limit = 3 } = {}) {
  return (await listActions(workspace, { limit: 50 })).filter((record) => ["started", "completed", "unknown"].includes(record.state)
    && (record.outcome?.at ?? record.updatedAt) <= before && before - (record.outcome?.at ?? record.updatedAt) <= windowMs && filter(record)).slice(0, limit)
}

/** How an action reads in a line: who did what, redacted. */
export function actionLine(record) {
  const who = record.requester?.role === "coder" ? `${record.requester.agent ?? "a coder"} (task ${record.requester.taskID})` : "main"
  const what = record.kind === "merge" ? `merging ${(record.action.files ?? []).slice(0, 3).join(", ")}` : record.kind === "file" ? `writing ${(record.action.files ?? []).join(", ")}` : `\`${clip(record.action.command ?? "", 120)}\``
  return `${who} ${what}`
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

async function locked(workspace, action) {
  const folder = productionFolder(workspace)
  await mkdir(path.join(folder, "actions"), { recursive: true, mode: 0o700 })
  // NurelCode's state is never committed with the project, whichever feature made .nurel first.
  await writeFile(path.join(workspace, ".nurel", ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  return withLock(path.join(folder, "state.lock"), () => action(folder), { timeoutMs: 15000, operation: "production records" })
}

// Keeps the index of unsettled records: a record joins it while pending, approved or started.
async function reopen(folder, record) {
  const file = path.join(folder, "open.json")
  const ids = await readIndex(folder, file, (each) => !TERMINAL.has(each.state), true)
  const next = TERMINAL.has(record.state) ? ids.filter((id) => id !== record.id) : [...ids.filter((id) => id !== record.id), record.id]
  if (next.length !== ids.length || next.some((id, index) => id !== ids[index])) await atomicWrite(file, { version: 1, ids: next.slice(-200) })
}

async function read(folder, id) {
  const text = await readFile(path.join(folder, `${id}.json`), "utf8").catch(() => undefined)
  if (text === undefined) return
  try {
    const record = JSON.parse(text)
    return record?.version === 1 && record.id === id && ACTION_STATES.includes(record.state) ? record : undefined
  } catch { return undefined }
}

async function write(folder, record) {
  await atomicWrite(path.join(folder, "actions", `${record.id}.json`), record)
}

async function atomicWrite(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

// The ids an index (open.json, keys/<key>.json) lists. A missing one lists none; one that cannot be
// read throws, so it is never written back holding only the newest record (earlier attempts of a
// step would vanish, and a retry would no longer be checked against a lost one). A damaged one (not
// JSON, no id list) is rebuilt from the records `belongs` picks; a writer (aside, under the lock)
// sets it aside beside itself and warns, naming both.
async function readIndex(folder, file, belongs, aside) {
  const text = await readFile(file, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error })
  if (text === undefined) return []
  const ids = parsedIds(text)
  if (ids) return ids
  const rebuilt = (await allRecords(folder)).filter(belongs).sort((a, b) => a.at - b.at).map((record) => record.id)
  if (!aside) return rebuilt
  const kept = `${file}.damaged-${Date.now()}`
  await rename(file, kept)
  await atomicWrite(file, { version: 1, ids: rebuilt })
  process.emitWarning(`The production index ${file} was damaged; it was set aside as ${kept} and rebuilt from the action records`)
  return rebuilt
}

function parsedIds(text) {
  try {
    const ids = JSON.parse(text)?.ids
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined
  } catch { return undefined }
}

async function allRecords(folder) {
  const names = (await readdir(path.join(folder, "actions"))).filter((name) => /^pa-[a-f0-9]{16}\.json$/.test(name))
  return (await Promise.all(names.map((name) => read(path.join(folder, "actions"), name.slice(0, -5))))).filter(Boolean)
}

// The oldest settled records go once there are more than KEEP; pending and running ones stay.
async function prune(folder) {
  const names = (await readdir(path.join(folder, "actions"))).filter((name) => /^pa-[a-f0-9]{16}\.json$/.test(name))
  if (names.length <= KEEP) return
  const records = await allRecords(folder)
  const settled = records.filter((record) => TERMINAL.has(record.state)).sort((a, b) => a.updatedAt - b.updatedAt)
  for (const record of settled.slice(0, names.length - KEEP)) await rm(path.join(folder, "actions", `${record.id}.json`), { force: true })
}

async function readGrantsFile(folder) {
  const text = await readFile(path.join(folder, "grants.json"), "utf8").catch(() => undefined)
  try { return text ? JSON.parse(text).grants ?? [] : [] } catch { return [] }
}
