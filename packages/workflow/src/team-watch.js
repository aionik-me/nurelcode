import { recordDigest } from "./record-digest.js"
import { createHash } from "node:crypto"
import { logTeam } from "./team-log.js"
import { effectiveBudget, readBudget } from "./team-budget.js"
import { loadRegistry } from "./registry.js"
import { escalationAdvice } from "./task-profiles.js"
import { learnedModels, readOutcomes } from "./team-outcomes.js"
import { setAsideCommand } from "./team-store.js"
import { equivalentAgents } from "./team-placement.js"
import { OUTAGE } from "./model-outage.js"
import { oneLine } from "./ui/cells.js"
import { openRequest } from "./reply-lifetime.js"
import { transcript } from "./engine/index.js"
import { trackSizes } from "./memory-sizes.js"
import { inferenceCorrelation } from "./production-watch.js"

// Main supervises its coders by their progress, never by the clock. Every workflow_task_commit is
// a milestone (what is done, what comes next, the criteria it covers: its message), and
// workflow_task_status shows a task's milestones, so main looks when it wants. Main hears of a coder
// unasked only when something is wrong, as one [Team watch] note with the evidence and what it
// might do, on its next team wake or tool result, never as a user message:
//   no progress   no commit, file change or new distinct tool call for WATCH.idleRequests requests
//   looping       one failing call, or one failing result, WATCH.repeats times; or one call made
//                 the same way WATCH.sameCalls times in a row in a turn (src/repeat-calls-plugin.js)
//   burning       a WATCH.burnShare of its model-request budget since its last milestone
//   scope         WATCH.refusals writes refused outside its paths
//   stalled       a turn NurelCode found stalled and resumed, again
//   runaway       a process it left running in the background keeps the processor busy for minutes
//                 (src/team-services.js watchLeftovers)
// A kind of note for a task is given once per stretch of evidence and at most once per cooldown.
// No progress, looping and burning notes also say how to escalate (src/task-profiles.js): a higher
// effort while its model has one, a coder on a deeper model, or a split. A coder making steady
// commits produces none, however long it runs. Stalls are judged here too (turnStall): a turn whose
// open model request is past the bound that request itself is held to, and, between its requests, one
// whose coder shows neither model output nor tool activity, and is not waiting for a lane, for team
// stallMinutes. A reviewer's turn is watched by the same activity, kept under its review's id
// (turnActivity, src/team-plugin.js watchReview). The evidence lives in this process; what was said
// lives in the team store. A library, not a plugin.

export const WATCH = { idleRequests: 15, repeats: 3, sameCalls: 5, burnShare: 0.5, refusals: 3, cooldownMs: 20 * 60000 }
const MILESTONES = 50
const LAST = 5

// Each coder's evidence, by task, until its task ends (forgetCoder). Calls and results are kept by
// their digest: a call's signature is its whole input, a written file's content and all.
const signals = new Map()
trackSizes("team-watch", { signals }, (maps) => ({ entries: [...maps.signals.values()].reduce((sum, signal) => sum + signal.seen.size + signal.failures.size
  + signal.repeats.size + signal.refusals.length + signal.last.length + signal.activity.waiting.size + signal.activity.tools.size, 0) }))
function signalsOf(taskID) {
  if (!signals.has(taskID)) signals.set(taskID, { seen: new Set(), failures: new Map(), repeats: new Map(), refusals: [], last: [], progressAt: null, milestoneAt: null, stalls: 0,
    activity: { at: performance.now(), waiting: new Set(), tools: new Set() } })
  return signals.get(taskID)
}

/**
 * A coder's activity, for stall detection: a request waiting for its lane (waiting, with its id) and
 * then sent (sent) or given up (dropped), model output arriving (output), a tool started (tool-start,
 * with its call id) or ended (tool-end). Its time is this process's own clock (performance.now()), which
 * a wall clock set back or forward never moves.
 */
export function noteActivity(taskID, kind, id) {
  const activity = signalsOf(taskID).activity
  activity.at = performance.now()
  if (kind === "waiting") activity.waiting.add(id)
  if (["sent", "dropped"].includes(kind)) activity.waiting.delete(id)
  if (kind === "tool-start") activity.tools.add(id)
  if (kind === "tool-end") activity.tools.delete(id)
}

/**
 * How long a coder has shown no activity at `at`, on this process's clock (performance.now()): 0 while a
 * tool runs or a request waits for its lane.
 */
export function inactiveFor(taskID, at = performance.now()) {
  const activity = signalsOf(taskID).activity
  return activity.waiting.size || activity.tools.size ? 0 : at - activity.at
}

/**
 * Why a coder's turn (its session, sessionID) counts as stalled at `now` (its open request's clock) and
 * `at` (inactiveFor's), in words that follow "Stalled turn: ", or undefined while it works. While the
 * session has a model request open, that request's own bounds decide (src/reply-lifetime.js
 * openRequest), never the minutes: a local server's first prefill may take the 30 minutes its request
 * allows, an extend reply its contract's safety net, and past the bound that would end the request the
 * turn is stalled at once. Between its requests, neither model output nor tool activity, and no request
 * waiting for its lane, for team stallMinutes (minutes).
 */
export function turnStall(taskID, sessionID, minutes, now = Date.now(), at = performance.now()) {
  const quiet = inactiveFor(taskID, at)
  const request = openRequest(sessionID)
  // A running tool or a request waiting for its lane (quiet 0) is work, whatever its open request says.
  if (!quiet) return
  if (request) return request.breach(now)?.why
  if (quiet < minutes * 60000) return
  return `no model output or tool activity for ${minutes} min (team stallMinutes)`
}

/**
 * A turn's activity as a watch that compares its looks reads it: busy while a tool runs or a request
 * waits for its lane, and mark, which moves with each model output and each tool start and end (this
 * process's clock, only ever compared with an earlier mark).
 */
export function turnActivity(id) {
  const activity = signalsOf(id).activity
  return { busy: activity.waiting.size > 0 || activity.tools.size > 0, mark: activity.at }
}

/** A turn starts: its quiet time counts from now. */
export function turnStarted(taskID) {
  signalsOf(taskID).activity.at = performance.now()
}

/** A task or review ended (it can never run again): its coder's or reviewer's evidence goes. */
export function forgetCoder(taskID) {
  signals.delete(taskID)
}

/** A tool call the coder made (signature: its tool and input), and the model requests used then. */
export function noteCall(taskID, { signature, label }, requests) {
  const state = signalsOf(taskID)
  state.progressAt ??= requests
  state.milestoneAt ??= requests
  state.last = [...state.last, label].slice(-LAST)
  const call = digest(signature)
  if (state.seen.has(call)) return
  state.seen.add(call)
  state.progressAt = requests
}

/**
 * A tool call's result: failed or not (key names what failed: the call, or the failing tests), and
 * whether it wrote a file. Editing between attempts is no way out of a loop: a failure is forgotten
 * when it passes or at the next milestone.
 */
export function noteResult(taskID, { key, label, failed = false, wrote = false }, requests) {
  const state = signalsOf(taskID)
  if (wrote) progressed(state, requests)
  const failure = digest(key)
  if (!failed) return state.failures.delete(failure)
  state.failures.set(failure, { label, count: (state.failures.get(failure)?.count ?? 0) + 1 })
}

/**
 * A call the coder made the same way `count` times in a row in one turn (src/repeat-calls-plugin.js),
 * refused calls included: looping once it reaches WATCH.sameCalls, until the next milestone.
 */
export function noteRepeat(taskID, { tool, args, count }) {
  const state = signalsOf(taskID)
  const key = recordDigest([tool, args])
  state.repeats.set(key, { label: callLabel(tool, args), count: Math.max(count, state.repeats.get(key)?.count ?? 0) })
}

/** A call in a few words, for main's notes: the tool and what it touched. */
export function callLabel(tool, args) {
  const subject = transcript.callSubject(tool, args)
  return subject ? `${tool} ${subject.replace(/\s+/g, " ").slice(0, 100)}` : tool
}

/** A write NurelCode refused outside the task's paths (src/team-tools.js scope). */
export function noteRefusal(taskID, reason) {
  const state = signalsOf(taskID)
  state.refusals = [...state.refusals, reason].slice(-10)
}

/** A commit: progress, and the start of the next milestone's stretch. */
export function noteMilestone(taskID, requests) {
  const state = signalsOf(taskID)
  progressed(state, requests)
  state.milestoneAt = requests
  state.failures.clear()
  state.repeats.clear()
  state.refusals = []
}

/** A stalled turn NurelCode resumed; resolves how many in a row, since the coder last made progress. */
export function noteStall(taskID) {
  return ++signalsOf(taskID).stalls
}

function progressed(state, requests) {
  state.progressAt = requests
  state.stalls = 0
}

/**
 * What is wrong with a coder now, from this process's evidence: [{ kind, key, evidence }], key
 * naming the stretch of evidence a note covers. Nothing while it makes progress.
 */
export function anomaliesOf(task, budget) {
  const state = signals.get(task.id)
  if (!state) return []
  const requests = task.counters.modelRequests
  state.progressAt ??= requests
  state.milestoneAt ??= requests
  const found = []
  const idle = requests - state.progressAt
  if (idle >= WATCH.idleRequests) found.push({ kind: "no-progress", key: `${state.progressAt}`, evidence: `${idle} model requests without a commit, a file change or a new tool call` })
  const loop = [...[...state.failures].filter(([, item]) => item.count >= WATCH.repeats).map(([key, item]) => ({ key, count: item.count, evidence: `${item.label} failed ${item.count} times since its last milestone` })),
    ...[...state.repeats].filter(([, item]) => item.count >= WATCH.sameCalls).map(([key, item]) => ({ key: `same:${key}`, count: item.count, evidence: `${item.label} was called the same way ${item.count} times in a row in one turn` }))]
    .sort((a, b) => b.count - a.count)[0]
  if (loop) found.push({ kind: "looping", key: `${state.milestoneAt}:${loop.key}`, evidence: loop.evidence })
  const spent = requests - state.milestoneAt
  if (spent >= Math.max(WATCH.idleRequests, Math.round(budget.modelRequests * WATCH.burnShare)))
    found.push({ kind: "burning", key: `${state.milestoneAt}`, evidence: `${spent} of its ${budget.modelRequests} model requests since its last milestone` })
  if (state.refusals.length >= WATCH.refusals)
    found.push({ kind: "scope", key: digest(state.refusals.join("\n")).slice(0, 16), evidence: `${state.refusals.length} writes refused outside its paths (${clip(state.refusals.at(-1), 160)})` })
  return found
}

const ACTIONS = {
  "no-progress": `look at its milestones with workflow_task_status; send it a narrower next step with workflow_message (urgent: true, intent "request"); or stop it with workflow_task_stop, which saves its work and can be resumed`,
  looping: `tell it what it keeps missing with workflow_message (urgent: true, intent "request"); or stop it with workflow_task_stop`,
  burning: `check its milestones with workflow_task_status; redirect it with workflow_message; or lower or raise its budget with workflow_task_budget`,
  scope: `if the work needs those files, add them to its paths with workflow_task_paths; otherwise tell it with workflow_message to stay within its paths`,
  stalled: `check its server with workflow_agents_status; if it keeps stalling, stop it with workflow_task_stop`,
  runaway: `ask it with workflow_message (urgent: true) whether it still needs that process, and to stop it if not; NurelCode stops it when the task ends`,
}
// The anomalies a deeper effort, model or split may fix; a scope or stall is not about thinking.
const ESCALATE = new Set(["no-progress", "looping", "burning"])
const HEADLINES = { "no-progress": "no progress", looping: "looping", burning: "burning budget without a milestone", scope: "writing outside its paths", stalled: "stalled turns",
  runaway: "a process it left running keeps the processor busy" }

/**
 * Main's [Team watch] note for an anomaly of a task, queued for main's next team wake or tool
 * result: once per stretch of evidence (anomaly.key) and kind, and at most once per cooldown.
 * Resolves the queued text, or undefined when nothing is said.
 */
export async function escalate(store, task, anomaly, { now = Date.now(), advice } = {}) {
  const records = store.records("watch")
  const prior = (await records.read(`${task.id}.json`).catch(() => undefined))?.notes?.[anomaly.kind]
  if (prior?.key === anomaly.key || prior && now - prior.at < WATCH.cooldownMs) return
  const state = signals.get(task.id)
  const milestone = (await readMilestones(store, task.id)).at(-1)
  const text = `[Team watch] ${task.agent} task ${task.id} (${clip(task.title, 120)}): ${HEADLINES[anomaly.kind]}. ${anomaly.evidence}; last calls: ${state?.last.length ? state.last.join("; ") : "none seen"}; last milestone: ${milestone ? `"${clip(milestone.message, 160)}" (${milestone.commit.slice(0, 12)})` : "none yet"}. Suggested: ${ACTIONS[anomaly.kind]}.${advice && ESCALATE.has(anomaly.kind) ? ` ${advice}` : ""}`
  return store.withStoreLock(async () => {
    const record = await records.read(`${task.id}.json`).catch(() => undefined) ?? { version: 1, taskID: task.id, notes: {} }
    const latest = record.notes[anomaly.kind]
    if (latest?.key === anomaly.key || latest && now - latest.at < WATCH.cooldownMs) return
    await records.write(`${task.id}.json`, { ...record, notes: { ...record.notes, [anomaly.kind]: { key: anomaly.key, at: now } } })
    const box = store.records("watch-notes")
    const name = `${digest(task.coordinator.sessionID)}.json`
    const queued = await box.read(name).catch(() => undefined) ?? { version: 1, sessionID: task.coordinator.sessionID, pending: [] }
    await box.write(name, { ...queued, pending: [...queued.pending, { taskID: task.id, kind: anomaly.kind, text, at: now }].slice(-20) })
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `Watch: ${task.agent} ${HEADLINES[anomaly.kind]}: ${anomaly.evidence}` }).catch(() => undefined)
    return text
  })
}

/**
 * Looks at a coder after something happened, and queues main's note for each new anomaly. registry
 * is the registry's file, read only when there is an anomaly, for how to escalate.
 */
export async function watchCoder(store, taskID, { registry } = {}) {
  const task = await store.task(taskID)
  if (!["running", "fixing"].includes(task.state)) return []
  const record = await readBudget(store, task).catch(() => undefined)
  const anomalies = anomaliesOf(task, effectiveBudget(task, record))
  const advice = registry && anomalies.some((anomaly) => ESCALATE.has(anomaly.kind))
    ? await loadRegistry(registry, store.workspace).then(async (loaded) => escalationAdvice(loaded, task, { raised: record?.effort, learned: learnedModels(await readOutcomes(store).catch(() => []), loaded) }), () => undefined)
    : undefined
  const notes = []
  for (const anomaly of anomalies) {
    const text = await escalate(store, task, anomaly, { advice })
    if (text) notes.push(text)
  }
  return notes
}

/**
 * Main's [Team watch] note for each task record that cannot be read (src/team-store.js taskRecords),
 * which the root's sweeps carry on without: queued for the given main sessions' next team wake or tool
 * result, once while the record stays damaged, and again only if it is damaged anew after it read or
 * was set aside. Nothing is noted while no session is given, so the next sweep tries again. Resolves the
 * sessions told now.
 */
export async function noteDamagedRecords(store, damaged, sessionIDs) {
  const records = store.records("watch")
  const key = (item) => `${item.name}\n${item.reason}`
  const told = async () => (await records.read("damaged.json").catch(() => undefined))?.told ?? []
  const prior = await told()
  if (damaged.every((item) => prior.includes(key(item))) && prior.every((item) => damaged.some((current) => key(current) === item))) return []
  return store.withStoreLock(async () => {
    const latest = await told()
    const telling = sessionIDs.length ? damaged.filter((item) => !latest.includes(key(item))) : []
    // Keys of records no longer damaged go, so a record damaged again is told again.
    await records.write("damaged.json", { version: 1, told: [...latest.filter((item) => damaged.some((current) => key(current) === item)), ...telling.map(key)] })
    if (!telling.length) return []
    const now = Date.now()
    const notes = telling.map((item) => ({ kind: "damaged-record", text: `[Team watch] The task record ${oneLine(item.name)} cannot be read (${oneLine(item.reason).slice(0, 300)}), `
      + `so the team carries on with its other tasks and leaves that one. Set the record aside: ${setAsideCommand(item.name)}`, at: now }))
    const box = store.records("watch-notes")
    for (const sessionID of sessionIDs) {
      const name = `${digest(sessionID)}.json`
      const queued = await box.read(name).catch(() => undefined) ?? { version: 1, sessionID, pending: [] }
      await box.write(name, { ...queued, pending: [...queued.pending, ...notes].slice(-20) })
    }
    await logTeam(store.directory, { type: "note", from: "root", detail: `Watch: ${telling.map((item) => `the task record ${oneLine(item.name)} cannot be read (${oneLine(item.reason).slice(0, 300)})`).join("; ")}` }).catch(() => undefined)
    return sessionIDs
  })
}

/**
 * Main's [Team watch] note for a model an outage has kept failing for OUTAGE.noticeMs
 * (src/model-outage.js): the coders waiting on it and what main can do, since a coder whose model is
 * down cannot ask main itself. waits: waitingOn(model), since: outageSince(model), registry: the
 * registry, for the equivalent coders on another model. Queued for the main sessions those coders'
 * tasks belong to, once per outage. Resolves the text, or undefined when nothing is said.
 */
export async function noteLongOutage(store, waits, since, { registry, now = Date.now() } = {}) {
  const coders = waits.filter((wait) => wait.taskID && wait.coordinator)
  if (!coders.length || !Number.isSafeInteger(since) || now - since < OUTAGE.noticeMs) return
  const model = coders[0].model
  const key = `${model.reference}\n${since}`
  const records = store.records("watch")
  const told = async () => (await records.read("outages.json").catch(() => undefined))?.told ?? []
  if ((await told()).includes(key)) return
  const others = registry ? [...new Set(coders.flatMap((wait) => equivalentAgents(registry, wait.agent)))]
    .filter((agent) => registry.specialists[agent]?.model !== model.reference && !coders.some((wait) => wait.agent === agent)) : []
  const unanswered = coders.filter((wait) => wait.outage?.kind === "unanswered")
  const text = unanswered.length
    ? `[Team watch] No gateway reply for ${unanswered.map((wait) => wait.agent + " task " + wait.taskID).join(", ")} on ${model.reference}. Delivery is unconfirmed. Check the network path and gateway before changing models. NurelCode is still managing recovery.`
    : `[Team watch] ${model.name} (${model.reference}) has failed every try since ${new Date(since).toTimeString().slice(0, 5)} (${Math.round((now - since) / 60000)} min): `
    + `${coders.map((wait) => `${wait.agent} task ${wait.taskID} (${clip(wait.title, 120)}, ${wait.tries} failed ${wait.tries === 1 ? "try" : "tries"})`).join("; ")} ${coders.length === 1 ? "waits" : "wait"} for it, and NurelCode continues `
    + `${coders.length === 1 ? "it" : "each"} as soon as it serves again. Suggested: move a task to an equivalent coder on another model (${others.length ? others.join(", ") : "none is configured"}): `
    + `workflow_task_stop saves its work, then workflow_task_cancel it and workflow_task_start that coder with continue_from: its id; or ask the user to pause the team (/team pause); or keep waiting, which needs nothing.`
    // A production step that could stop a model server, shortly before, is named; never as the cause (src/production-watch.js).
    + await inferenceCorrelation(store.workspace, since)
  return store.withStoreLock(async () => {
    const latest = await told()
    if (latest.includes(key)) return
    await records.write("outages.json", { version: 1, told: [...latest, key].slice(-50) })
    const box = store.records("watch-notes")
    for (const sessionID of new Set(coders.map((wait) => wait.coordinator))) {
      const name = `${digest(sessionID)}.json`
      const queued = await box.read(name).catch(() => undefined) ?? { version: 1, sessionID, pending: [] }
      await box.write(name, { ...queued, pending: [...queued.pending, { kind: "outage", text, at: now }].slice(-20) })
    }
    await logTeam(store.directory, { type: "note", from: "root", detail: `Watch: ${model.name} has failed since ${new Date(since).toTimeString().slice(0, 5)}; ${coders.map((wait) => wait.agent).join(", ")} wait for it` }).catch(() => undefined)
    return text
  })
}

/** Whether main has watch notes queued (its next tool result carries them), without taking them. */
export async function watchNotesQueued(store, sessionID) {
  return Boolean((await store.records("watch-notes").read(`${digest(sessionID)}.json`).catch(() => undefined))?.pending?.length)
}

/** Main's queued watch notes, taken once: the text for its next team wake or tool result, or undefined. */
export async function takeWatchNotes(store, sessionID) {
  const box = store.records("watch-notes")
  const name = `${digest(sessionID)}.json`
  if (!(await box.read(name).catch(() => undefined))?.pending?.length) return
  return store.withStoreLock(async () => {
    const queued = await box.read(name).catch(() => undefined)
    if (!queued?.pending?.length) return
    await box.write(name, { ...queued, pending: [] })
    return queued.pending.map((note) => note.text).join("\n")
  })
}

/** A milestone: a commit of the task (NurelCode's own WIP included), with its message's first lines. */
export async function recordMilestone(store, task, { commit, message, files = [], by = "coder" }) {
  const records = store.records("milestones")
  await store.withStoreLock(async () => {
    const record = await records.read(`${task.id}.json`).catch(() => undefined) ?? { version: 1, taskID: task.id, entries: [] }
    if (record.entries.some((entry) => entry.commit === commit)) return
    const entry = { at: Date.now(), commit, message: clip(String(message ?? "").trim().split("\n").filter(Boolean).slice(0, 3).join(" · "), 500), files: files.length,
      requests: task.counters.modelRequests, by }
    await records.write(`${task.id}.json`, { ...record, entries: [...record.entries, entry].slice(-MILESTONES) })
  })
  noteMilestone(task.id, task.counters.modelRequests)
}

/** A task's milestones, oldest first. */
export async function readMilestones(store, taskID) {
  return (await store.records("milestones").read(`${taskID}.json`).catch(() => undefined))?.entries ?? []
}

/** A task's milestones as workflow_task_status shows them: the newest few, one line each. */
export async function milestoneTimeline(store, task, count = 10) {
  return (await readMilestones(store, task.id)).slice(-count).map((entry) =>
    `${new Date(entry.at).toISOString().slice(0, 16).replace("T", " ")} UTC · ${entry.commit.slice(0, 12)} · ${entry.files} file${entry.files === 1 ? "" : "s"} · ${entry.requests} requests used${entry.by === "nurelcode" ? " · saved by NurelCode" : ""}: ${entry.message}`)
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex")
}

function clip(text, length) {
  const value = String(text ?? "")
  return value.length > length ? `${value.slice(0, length - 1)}…` : value
}
