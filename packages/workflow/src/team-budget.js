import { recordDigest } from "./record-digest.js"
import { createHash } from "node:crypto"
import { lstat } from "node:fs/promises"
import path from "node:path"
import { sendMail } from "./team-mail.js"
import { READ_TOOL } from "./engine/index.js"
import { logTeam } from "./team-log.js"
import { runGit } from "./team-worktree.js"
import { DEFAULT_AGENT_STEPS } from "./registry.js"
import { effortProfile } from "./effort-policy.js"
import { BUDGET_DEFAULTS, budgetCeiling, informationalDeadline, NO_TIME_LIMIT_MS } from "./team-config.js"
import { reviewRequestBudget } from "./team-review-recovery.js"

// A coder's budget is a checkpoint, not a wall. A task starts with its frozen bounds: steps per
// turn, and model requests and tool calls for the whole task (src/team-config.js agentBounds).
// When a turn reaches one of them, its next model request carries a wrap-up (team-transport.js
// dispatch): no more tools in this turn, a text reply saying where it stands. That turn completes
// as a checkpoint (team-broker.js), and NurelCode continues the coder with a fresh turn and one
// more original allowance of requests and tool calls, as long as it made progress since its last
// checkpoint (a new commit, changed files or new distinct tool calls) and continuations remain.
// A coder that stops making progress, uses its continuations (never more than the user's team
// maxContinuations, read at each checkpoint) or reaches the user's ceiling is left idle, its
// uncommitted work committed as WIP on its branch, and main hears why and which commit holds that
// work. The ceiling a task is held to is the user's as the team settings read at that checkpoint,
// kept in its budget record as its confirmed ceiling; when they cannot be read, the last one
// confirmed for it, and with none, no automatic continuation: never a default that may allow more
// than the user set. Main raises or lowers a running task's budget with
// workflow_task_budget, within the user's ceiling (team maxSteps and maxContinuations), and may
// change the effort its coder's next requests ask for (effort), which it does on escalation only:
// some model families reread the whole cached prompt when effort changes. The task's deadline (its
// frozen timeoutMs) stays a hard bound. A library, not a plugin.

export const CHECKPOINTS = ["steps", "requests", "tools"]
// Wrap-up requests one turn may take: a coder that keeps calling tools past them is stopped.
export const WRAP_UPS = 2
// A time window ends this long before the task's time limit, which leaves room to stop the coder,
// commit its work and tell main; a window shorter than both the window setting and MIN_WINDOW_MS
// is not opened. The coder hears WARN_MS before its window ends that it should commit.
export const STOP_MARGIN_MS = 60000
const MIN_WINDOW_MS = 120000
const WARN_MS = 120000
// Distinct tool calls seen at earlier checkpoints, kept to tell a new call from a repeated one.
const SEEN = 256
const DECISIONS = 8
const CLEAN = recordDigest([[], []])

// What a coder reached, as the coder (REACHED) and main (REACHED_BY) read it.
const REACHED = { steps: "your step budget for this turn", requests: "your task's model-request budget", tools: "your task's tool-call budget" }
const REACHED_BY = { steps: "its step budget for a turn", requests: "its task's model-request budget", tools: "its task's tool-call budget" }
// The checkpoint stop a coder's WIP commit names (team-broker.js saveWork), by the stop's reason.
const SAVED_AT = { cap: "continuation budget", "max-continuations": "continuation ceiling", "no-progress": "checkpoint without progress", ceiling: "budget ceiling",
  "unread-settings": "checkpoint while the team settings could not be read" }
// Checkpoint decisions in progress in this process, by store and admission: a status call that asks
// while the turn's own stop is still saving its coder's work waits for that save, never runs another.
const checkpoints = new Map()

// What the turn's last request asks once a budget is reached (team-transport.js appends it); "review"
// is a review's budget (reviewBudgetReached).
export function wrapUpText(kind) {
  if (kind === "review") return "[NurelCode] Your review budget is spent: publish workflow_review_verdict now with what you found; say in findings what you could not check."
  return `[NurelCode] You reached ${REACHED[kind]}. Do not call any tool now. Reply with text only: what you finished, what remains and your next step. NurelCode continues you in a fresh turn with more budget while you make progress.`
}

// A checkpoint is advice only. A reviewer may still need any remaining evidence or tool.
export function reviewCheckpoint(requests, steps, messages) {
  if (requests < 4 || requests >= steps || !Array.isArray(messages)) return
  const calls = messages.flatMap((message) => message?.tool_calls ?? []).filter((call) => call?.function?.name)
  const recent = calls.slice(-3)
  const repeated = recent.length === 3 && recent.every((call) => call.function?.name === recent[0].function?.name
    && ["workflow_review_view", "workflow_review_diff", READ_TOOL, "workflow_image_view"].includes(call.function.name)
    && call.function.arguments === recent[0].function.arguments)
  if (!repeated && (requests % 8 || calls.length < 16)) return
  return `[NurelCode] Review checkpoint · ${requests}/${steps} requests · ${calls.length} tool calls in context. ${repeated ? "The same check ran three times. Change the probe or report the unresolved issue." : "Reuse the patch and captured evidence."} Focus remaining checks on missing coverage and concrete blockers. If ready, publish workflow_review_verdict now. Never approve with required evidence missing.`
}

// A review's budget is its reviewer's steps (its frozen snapshot's steps) of model requests. The
// request that reaches it asks the reviewer to publish its verdict now (wrapUpText("review"), which
// team-transport.js dispatch appends), and from then on the review Instance refuses every tool but
// REVIEW_TOOLS (REVIEW_TOOLS_REFUSED). The runtime's own step limit only backs it up, WRAP_UPS
// requests later (src/team-review-config.js), and the verdict reminder stays the fallback.
export const REVIEW_TOOLS = ["workflow_review_verdict", "workflow_message"]
export const REVIEW_TOOLS_REFUSED = "Not run: your review budget is spent. Publish workflow_review_verdict now with what you found; say in findings what you could not check."

/** Whether a review job's `requests` model requests reached its reviewer's `steps`. */
export function reviewBudgetReached(requests, steps) {
  return requests >= steps
}

/** Whether the review's job, once its input is bound, reached its budget: its tools then run only REVIEW_TOOLS. */
export async function reviewBudgetSpent(store, execution, review) {
  const current = await execution.inspect(review.id)
  const job = current.input?.messageID && await reviewRequestBudget(store, current.review, current.input).catch(() => undefined)
  return Boolean(job) && reviewBudgetReached(job.counters.modelRequests, current.review.reviewer.snapshot.steps)
}

// The refusal a coder's tool call gets once its turn wrapped up or its tool calls ran out.
// What a coder's request carries once its time window nears its end (team-transport.js appends it).
export function windowWarningText(minutes) {
  return `[NurelCode] Your time window for this task ends in about ${minutes} minute${minutes === 1 ? "" : "s"}. Commit your work now with workflow_task_commit, alone in its step (work in progress is fine), then go on: NurelCode gives you a fresh window while you make progress.`
}

export const TOOLS_REFUSED = "Not run: this turn reached its budget. Reply with text only: what you finished, what remains and your next step; NurelCode continues you in a fresh turn with more budget while you make progress. Committing (workflow_task_commit) and submitting are still allowed."

/**
 * The budget a task runs with now: its frozen bounds, as checkpoints and main changed them. Given
 * the user's ceiling, its continuations are held to team maxContinuations, which main cannot raise
 * a task past and the user may have lowered since the task's own budget was set.
 */
export function effectiveBudget(task, record, ceiling) {
  const bounds = task.snapshot.bounds
  return { steps: record?.steps ?? bounds.steps ?? DEFAULT_AGENT_STEPS, modelRequests: record?.modelRequests ?? bounds.modelRequests,
    toolCalls: record?.toolCalls ?? bounds.toolCalls, continuations: Math.min(record?.continuations ?? BUDGET_DEFAULTS.continuations, ceiling?.continuations ?? Infinity),
    used: record?.used ?? 0,
    effort: record?.effort ?? task.snapshot.effort ?? "default",
    // A task frozen before windows existed, or whose window is no shorter than its time limit, works
    // to its time limit without one.
    windowMs: record?.windowMs ?? (bounds.windowMs < bounds.timeoutMs ? bounds.windowMs : null) }
}

/** A task's budget record (budgets/<task id>.json), checked against the task; undefined before its first change. */
export async function readBudget(store, task) {
  return checkedBudget(await store.records("budgets").read(`${task.id}.json`), task)
}

export function checkedBudget(record, task) {
  if (record === undefined) return
  const count = (value, minimum = 0) => value === undefined || Number.isSafeInteger(value) && value >= minimum
  const whole = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum
  if (record?.version !== 1 || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest
    || !count(record.steps, 1) || !count(record.modelRequests, 1) || !count(record.toolCalls, 1) || !count(record.continuations) || !count(record.used)
    || record.turn !== undefined && (typeof record.turn?.key !== "string" || !count(record.turn.start))
    || record.limit !== undefined && (typeof record.limit?.turn !== "string" || !CHECKPOINTS.includes(record.limit.kind) || !count(record.limit.count, 1))
    || record.tools !== undefined && typeof record.tools !== "string"
    || record.baseline !== undefined && (!Array.isArray(record.baseline?.seen) || typeof record.baseline.files !== "string")
    || record.decisions !== undefined && !Array.isArray(record.decisions)
    || !count(record.windowMs, 1)
    || record.effort !== undefined && (typeof record.effort !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(record.effort))
    || record.window !== undefined && (!count(record.window?.start) || !count(record.window.endsAt) || typeof record.window.files !== "string")
    || record.ceiling !== undefined && (!whole(record.ceiling?.steps, 1) || !whole(record.ceiling.continuations) || !whole(record.ceiling.modelRequests, 1)
      || !whole(record.ceiling.toolCalls, 1) || record.ceiling.minutes !== null && !(Number.isFinite(record.ceiling.minutes) && record.ceiling.minutes > 0) || !whole(record.ceiling.at))
    || record.stopped !== undefined && (!["deadline", "main"].includes(record.stopped?.kind) || typeof record.stopped.reason !== "string"))
    throw new Error(`Damaged budget record for task ${task.id}`)
  return record
}

const blank = (task) => ({ version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest })

/**
 * The user's ceiling as the team settings read now: { ceiling } (team-config.js budgetCeiling), or
 * { unread } with why read() failed. A failed read never becomes the default ceiling: the guard,
 * views and the runtime's backup step limit then use the task's confirmed ceiling.
 */
export function readTeamCeiling(read) {
  return Promise.resolve().then(read).then((registry) => ({ ceiling: budgetCeiling(registry), registry }), (error) => ({ unread: clip(String(error?.message ?? error), 300) }))
}

/** What a task is held to while the team settings cannot be read (unread): its confirmed ceiling, or, with none, no continuation. */
export function unreadCeilingText(confirmed, unread) {
  return `NurelCode could not read the team settings (${unread}), so ${confirmed
    ? `the task is held to the last ceiling NurelCode confirmed for it, at ${clock(confirmed.at)}: team maxSteps ${confirmed.steps}, maxContinuations ${confirmed.continuations}`
    : "no ceiling was ever confirmed for this task, and its next checkpoint stops it without continuing it"}`
}

/**
 * Keeps the user's ceiling (team-config.js budgetCeiling) as a task's admission read it: its
 * confirmed ceiling until a checkpoint or window end reads the team settings again.
 */
export async function confirmCeiling(store, task, ceiling) {
  const records = store.records("budgets")
  await store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    await records.write(`${task.id}.json`, { ...checkedBudget(await records.read(`${task.id}.json`), latest) ?? blank(latest), ceiling: { ...ceiling, at: Date.now() } })
  })
}

/**
 * The budget step for one coder model request, inside the scheduler's store lock: the turn it
 * belongs to (its admission and runner claim, so a resumed turn starts counting again, as the
 * runtime does), and whether it must wrap up. Returns { kind, record, refused }: kind is the
 * budget it reached ("steps", "requests", "tools") or undefined; record is what to save, or
 * undefined when nothing changed; refused says the turn ignored WRAP_UPS wrap-ups already.
 * runtimeNotice says the runtime itself appended its step-limit notice to this request.
 */
export function requestBudget(task, saved, { owner, assistantID, compaction = false, runtimeNotice = false, now = Date.now() }) {
  const budget = effectiveBudget(task, saved)
  const key = `${owner?.activeAdmissionID ?? null}:${owner?.token ?? null}`
  const start = saved?.turn?.key === key ? saved.turn.start : task.counters.modelRequests
  const limit = saved?.limit?.turn === key ? saved.limit : undefined
  const used = task.counters.modelRequests
  // A context compaction past the request budget is refused: it would let a turn grow without bound.
  if (compaction && used >= budget.modelRequests) return { kind: "requests", refused: true, compaction: true }
  const kind = compaction ? undefined
    : used + 1 >= budget.modelRequests ? "requests"
      : saved?.tools === key ? "tools"
        : runtimeNotice || used - start + 1 >= budget.steps ? "steps" : undefined
  // A retried request of the same assistant step is the same wrap-up, not another one.
  const again = Boolean(limit) && typeof assistantID === "string" && limit.assistantID === assistantID
  if (kind && !again && (limit?.count ?? 0) >= WRAP_UPS) return { kind, refused: true }
  // Once per window, a request close to its end asks the coder to commit.
  const window = saved?.window
  const warn = !compaction && window && !window.warned && window.endsAt > now && window.endsAt - now <= WARN_MS
    ? Math.max(1, Math.round((window.endsAt - now) / 60000)) : undefined
  if (!kind && !warn && saved?.turn?.key === key) return {}
  return { kind, ...warn ? { warn } : {}, record: { ...saved ?? blank(task), turn: { key, start }, ...warn ? { window: { ...window, warned: true } } : {},
    ...kind ? { limit: { turn: key, admissionID: owner?.activeAdmissionID ?? null, assistantID: assistantID ?? null, kind, count: again ? limit.count : (limit?.count ?? 0) + 1 } } : {} } }
}

/**
 * A coder tool call's budget step, inside the tool admission lock: refused once its turn wrapped
 * up or the task's tool calls ran out; record marks the turn so its next request wraps up.
 */
export function toolBudget(task, saved, turn) {
  if (saved?.limit?.turn === turn) return { refused: true }
  if (task.counters.toolCalls < effectiveBudget(task, saved).toolCalls) return {}
  return { refused: true, ...saved?.tools === turn ? {} : { record: { ...saved ?? blank(task), tools: turn } } }
}

/**
 * Which checkpoint a coder's final reply is: the budget its last request wrapped up for, when
 * that request was answered by this final; undefined for an ordinary final.
 */
export async function finalCheckpoint(store, task, admissionID, assistantID) {
  const limit = (await readBudget(store, task))?.limit
  return limit?.admissionID === admissionID && limit.assistantID === assistantID ? limit.kind : undefined
}

/**
 * What happens at a checkpoint, from the budget, the progress baseline of the last checkpoint and
 * the evidence now ({ head, base, files, calls: [{ signature, label }] }): "continue" with the next
 * budget, or "stop" with its reason: max-continuations (the user's ceiling on continuations), cap
 * (the task's own continuations), no-progress, or ceiling (no requests or tool calls left under the
 * user's ceiling). counters are the task's, base its frozen bounds, ceiling the user's
 * (team-config.js budgetCeiling).
 */
export function checkpointDecision({ budget, baseline, evidence, counters, base, ceiling }) {
  const { progress, next } = progressed(baseline, evidence)
  // The user's team maxContinuations holds whatever the task's own budget says.
  if (budget.used >= Math.min(budget.continuations, ceiling.continuations))
    return { action: "stop", reason: budget.used >= ceiling.continuations ? "max-continuations" : "cap", baseline: next }
  if (!progress) return { action: "stop", reason: "no-progress", repeated: repeated(evidence.calls), baseline: next }
  // Each continuation leaves at least one original allowance of requests and tool calls ahead.
  const modelRequests = Math.min(ceiling.modelRequests, Math.max(budget.modelRequests, counters.modelRequests + base.modelRequests))
  const toolCalls = Math.min(ceiling.toolCalls, Math.max(budget.toolCalls, counters.toolCalls + base.toolCalls))
  if (modelRequests <= counters.modelRequests || toolCalls <= counters.toolCalls) return { action: "stop", reason: "ceiling", baseline: next }
  return { action: "continue", used: budget.used + 1, modelRequests, toolCalls, baseline: next }
}

// Whether the evidence shows progress since baseline: a new commit, changed files, or two new
// distinct tool calls (one new call repeated over and over is a loop). next is the next baseline.
function progressed(baseline, evidence) {
  const seen = new Set(baseline?.seen ?? [])
  const added = [...new Set(evidence.calls.map((call) => call.signature).filter((signature) => !seen.has(signature)))]
  return { progress: evidence.head !== (baseline?.head ?? evidence.base) || evidence.files !== (baseline?.files ?? CLEAN) || added.length >= 2,
    next: { head: evidence.head, files: evidence.files, seen: [...seen, ...added].slice(-SEEN) } }
}

// The call made most often, when it was made more than twice.
function repeated(calls) {
  const counts = new Map()
  for (const call of calls) counts.set(call.signature, { label: call.label, count: (counts.get(call.signature)?.count ?? 0) + 1 })
  const top = [...counts.values()].sort((a, b) => b.count - a.count)[0]
  return top?.count > 2 ? top : undefined
}

/**
 * A checkpoint turn completed (its admission's checkpoint): decide once, under the store lock,
 * keyed by the admission. A continuation is the coder's next turn, which the broker starts with its
 * text (checkpointContinuation). A stop commits the coder's uncommitted work once (save, the
 * broker's saveWork, which waits for the tools that could still write) and is an urgent notice to
 * main, delivered once, that names that commit or why there is none. messages() reads the coder's
 * stored transcript; ceiling is the user's (team-config.js budgetCeiling). current() says the turn
 * is still the task's latest and its task still accepts it. Resolves the decision ({ action,
 * reason, body }), or undefined when the turn is no longer current.
 */
export function continueAtCheckpoint(settings, task, admission) {
  const key = `${settings.store.directory}\0${admission.id}`
  if (!checkpoints.has(key)) checkpoints.set(key, decideCheckpoint(settings, task, admission).finally(() => checkpoints.delete(key)))
  return checkpoints.get(key)
}

async function decideCheckpoint({ store, messages, ceiling, unread, current, save, defer }, task, admission) {
  const records = store.records("budgets")
  const decided = (record) => record?.decisions?.find((item) => item.admissionID === admission.id)
  const prior = await readBudget(store, task)
  if (decided(prior)?.messageID || decided(prior)?.action === "continue") return decided(prior)
  if (!decided(prior) && !await current()) return
  const evidence = decided(prior) ? undefined : await progressEvidence(task, messages, prior?.baseline?.at ?? 0)
  const plan = await store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    const saved = checkedBudget(await records.read(`${task.id}.json`), latest)
    if (decided(saved)) return decided(saved)
    if (!evidence || !await current()) return
    const at = Date.now()
    // The user's ceiling as read now becomes the task's confirmed ceiling; when the team settings
    // cannot be read, the last one confirmed for it holds, and with none it is not continued.
    const held = ceiling ? { ...ceiling, at } : saved?.ceiling
    const failed = ceiling ? undefined : clip(unread ?? "they were not read", 300)
    const budget = effectiveBudget(latest, saved, held)
    const decision = held ? checkpointDecision({ budget, baseline: saved?.baseline, evidence, counters: latest.counters, base: latest.snapshot.bounds, ceiling: held })
      : { action: "stop", reason: "unread-settings", baseline: progressed(saved?.baseline, evidence).next }
    // A stop's notice is written once its coder's work is saved (saveAtStop), from what it keeps here.
    const entry = { admissionID: admission.id, action: decision.action, reason: decision.reason ?? null, at, ...decision.action === "continue"
      ? { body: continuation(admission.checkpoint, evidence, { ...budget, ...decision }) }
      : { state: state(evidence), ...decision.repeated ? { repeated: decision.repeated } : {}, ceiling: held ?? null, ...failed ? { unread: failed } : {} } }
    await records.write(`${task.id}.json`, { ...saved ?? blank(latest), ...ceiling ? { ceiling: held } : {},
      ...decision.action === "continue" ? { used: decision.used, modelRequests: decision.modelRequests, toolCalls: decision.toolCalls } : {},
      baseline: { ...decision.baseline, at }, decisions: [...saved?.decisions ?? [], entry].slice(-DECISIONS) })
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${task.agent} reached ${REACHED_BY[admission.checkpoint]}; ${decision.action === "continue"
      ? `NurelCode continues it (${decision.used} of ${budget.continuations})` : `NurelCode stopped continuing it (${decision.reason})`}${failed ? `; the team settings could not be read (${failed}), so ${held
      ? `NurelCode used the last ceiling it read for this task, at ${clock(held.at)} (team maxContinuations ${held.continuations})` : "with no ceiling ever read for this task it was not continued automatically"}` : ""}` }).catch(() => undefined)
    return entry
  })
  if (!plan || plan.action === "continue" || plan.messageID) return plan
  const notice = plan.saved ? plan : await saveAtStop({ store, ceiling, current, save }, task, admission)
  if (!notice?.body || notice.messageID) return notice
  // A stop the broker hands off (its ceiling handoff, src/team-submission.js) is told once that
  // handoff settled, in its words (settleStop).
  if (defer?.(notice)) return notice
  return settleStop(store, task, admission, { beforeSend: current })
}

/**
 * Main's one notice for a checkpoint stop, delivered once and kept with its decision. handoff, when
 * given, is what the broker's ceiling handoff did, kept with the decision before the notice goes,
 * with body as main reads it then; a decision that kept one already sends what it kept. Resolves
 * the decision, with messageID once delivered.
 */
export async function settleStop(store, task, admission, { body, handoff, beforeSend }) {
  const records = store.records("budgets")
  const decided = (record) => record?.decisions?.find((item) => item.admissionID === admission.id)
  const notice = await store.withStoreLock(async () => {
    const saved = checkedBudget(await records.read(`${task.id}.json`), await store.task(task.id))
    const entry = decided(saved)
    if (!entry || !handoff || entry.handoff) return entry
    const kept = { ...entry, handoff, body }
    await records.write(`${task.id}.json`, { ...saved, decisions: saved.decisions.map((item) => item === entry ? kept : item) })
    return kept
  })
  if (!notice?.body || notice.messageID) return notice
  const coordinator = await store.actor({ sessionID: task.coordinator.sessionID, directory: task.coordinator.directory })
  const sent = await sendMail(store, coordinator, { to: "coordinator", intent: "finding", urgent: true, body: notice.body },
    { noticeTask: task.id, deliveryKey: createHash("sha256").update(`budget-stop:${task.id}:${admission.id}`).digest("hex"), beforeSend })
  if (!sent?.id) return notice
  await store.withStoreLock(async () => {
    const saved = checkedBudget(await records.read(`${task.id}.json`), await store.task(task.id))
    if (!decided(saved)) return
    await records.write(`${task.id}.json`, { ...saved, decisions: saved.decisions.map((item) => item.admissionID === admission.id ? { ...item, messageID: sent.id } : item) })
  })
  return { ...notice, messageID: sent.id }
}

/**
 * Main's one notice for a coder the ceiling handoff took over (notice: its stop as saveAtStop kept
 * it; outcome: what the handoff did): its mapped checkpoint submitted for ordinary review on its
 * behalf, or, with no mapping, the stop as before and the handoff NurelCode proposes.
 */
export function handoffText(task, kind, notice, outcome) {
  if (!outcome.commit) return `${notice.body} NurelCode submitted nothing (${outcome.why}): its work stays banked, and NurelCode proposes a handoff with every item open. If the coder should not go on with this task, cancel it with workflow_task_cancel, then start workflow_task_start continue_from: "${task.id}", which brings in its banked work and the open items.`
  return `Automatic team notice: ${task.agent} task ${task.id} (${clip(task.title, 500)}) reached ${REACHED_BY[kind]} mid-work, and NurelCode did not continue it: ${notice.why ?? notice.reason}. ${notice.work ?? ""} Its coder's own commits mapped ${outcome.shipped.join(", ")} ("Items:" lines) on that exact checkpoint, so NurelCode submitted it for ordinary review on the coder's behalf, marked as NurelCode's (candidate ${outcome.commit.slice(0, 12)}): shipped ${outcome.shipped.join(", ")}, and its other ${outcome.gaps} item${outcome.gaps === 1 ? "" : "s"} declared as gaps. Its reviewer and the exact-candidate gate still decide. ${task.snapshot.team.merge === "auto" ? "The team reviews and merges it as usual" : "Start its review with workflow_task_review"}; once it merges, its gaps stay open as one follow-up NurelCode starts from the current main. Nothing needs cancelling or reissuing.`
}

/**
 * Keeps NurelCode's own commit of a coder's work (a bank) from counting as the coder's progress: a
 * checkpoint baseline, or an open time window, that stood at the worktree as it was before the save
 * (before, worktreeState) moves to the worktree after it. A baseline the coder already moved past
 * is left alone: that progress is real.
 */
export async function shiftBaseline(store, task, before, after) {
  if (!before || !after) return
  const records = store.records("budgets")
  await store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    const saved = checkedBudget(await records.read(`${task.id}.json`), latest)
    const at = (mark) => mark?.head === before.head && mark.files === before.files
    if (!at(saved?.baseline) && !at(saved?.window)) return
    await records.write(`${task.id}.json`, { ...saved, ...at(saved.baseline) ? { baseline: { ...saved.baseline, head: after.head, files: after.files } } : {},
      ...at(saved.window) ? { window: { ...saved.window, head: after.head, files: after.files } } : {} })
  })
}

/**
 * The work of a coder NurelCode stopped continuing, committed as WIP on its branch while its turn is
 * still the task's latest, and the stop's notice, which names what was saved; both kept with the
 * decision, so a later call neither saves again nor tells main something else. The save's commit
 * becomes the progress baseline, so a coder main lets go on is not judged on NurelCode's own
 * commit. Resolves the decision with its notice, or undefined when the turn is no longer current.
 */
async function saveAtStop({ store, ceiling, current, save }, task, admission) {
  if (!await current()) return
  const records = store.records("budgets")
  const entry = (await readBudget(store, task))?.decisions?.find((item) => item.admissionID === admission.id)
  if (!entry || entry.saved) return entry
  const saved = await save(SAVED_AT[entry.reason]).catch((error) => ({ error: error.message }))
  const worktree = saved.commit ? await worktreeState(task).catch(() => undefined) : undefined
  return store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    const record = checkedBudget(await records.read(`${task.id}.json`), latest)
    const kept = record?.decisions?.find((item) => item.admissionID === admission.id)
    if (!kept || kept.saved) return kept
    // The ceiling the decision held the task to; a decision kept before it was recorded uses the one read now.
    const held = kept.ceiling === undefined ? ceiling ?? record.ceiling : kept.ceiling
    const budget = effectiveBudget(latest, record, held)
    const notice = { ...kept, saved: { commit: saved.commit ?? null, files: saved.files?.length ?? 0, error: saved.error ? clip(saved.error, 600) : null },
      body: stopNotice(latest, admission.checkpoint, kept, budget, held, saved), why: stopWhy(kept, budget, held), work: savedText(latest, saved) }
    await records.write(`${task.id}.json`, { ...record, decisions: record.decisions.map((item) => item === kept ? notice : item),
      ...worktree && record.baseline?.at === kept.at ? { baseline: { ...record.baseline, head: worktree.head, files: worktree.files } } : {} })
    return notice
  })
}

/**
 * The text of the coder's next turn when its last completed input (admission) was a checkpoint
 * that NurelCode continues; undefined otherwise. The broker admits it once: the new input moves the
 * runner past this admission, so the checkpoint is no longer the task's latest.
 */
export async function checkpointContinuation(store, task, admission) {
  if (!admission?.checkpoint) return
  const record = await readBudget(store, task)
  // A coder stopped since (by main, or at its time window) goes on only when main resumes or messages it.
  if (record?.stopped) return
  const decided = record?.decisions?.find((item) => item.admissionID === admission.id)
  return decided?.action === "continue" ? decided.body : undefined
}

/**
 * Progress evidence for a task at a checkpoint: its worktree's HEAD and a fingerprint of its
 * changed files (status, size and modification time), and the tool calls of its turns since
 * `since` (a checkpoint's time), each with a signature of its tool and input.
 */
export async function progressEvidence(task, messages, since = 0) {
  const worktree = await worktreeState(task)
  return { ...worktree, calls: callsSince(await messages(), since) }
}

// The tool calls a transcript's replies made after since, each by its tool and input (signature).
function callsSince(transcript, since) {
  return transcript.filter((message) => message.info?.role === "assistant" && (message.info.time?.created ?? 0) > since)
    .flatMap((message) => (message.parts ?? []).filter((part) => part.type === "tool" && ["completed", "error"].includes(part.state?.status)))
    .map((part) => ({ signature: recordDigest([part.tool, part.state.input ?? null]).slice(0, 32), label: `${callLabel(part)}${part.state.status === "error" ? " (failed)" : ""}` }))
}

/** A task worktree's HEAD and a fingerprint of its changed files (status, size and modification time). */
export async function worktreeState(task) {
  const git = async (args) => (await runGit(task.worktree, args)).toString("utf8").replace(/\r?\n$/, "")
  const head = await git(["rev-parse", "HEAD"])
  const subject = await git(["log", "-1", "--format=%s"]).catch(() => "")
  // Porcelain v1 with -z: "XY path", and a rename's source path as the next entry.
  const entries = (await runGit(task.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toString("utf8").split("\0").filter(Boolean)
  const changed = []
  for (let index = 0; index < entries.length; index++) {
    changed.push(entries[index].slice(3))
    if (/^[RC]/.test(entries[index])) index++
  }
  const stats = await Promise.all(changed.slice(0, 200).map(async (file) => {
    const info = await lstat(path.join(task.worktree, file)).catch(() => undefined)
    return [file, info?.size ?? -1, info?.mtimeMs ?? -1]
  }))
  return { head, subject, base: task.baseCommit, changed, files: changed.length ? recordDigest([entries, stats]) : CLEAN }
}

function callLabel(part) {
  const input = part.state?.input ?? {}
  const detail = input.command ?? input.filePath ?? input.script ?? input.path ?? input.pattern ?? input.message
  return typeof detail === "string" ? `${part.tool} ${clip(detail.replace(/\s+/g, " "), 80)}` : part.tool
}

function state(evidence) {
  const calls = evidence.calls.slice(-5).map((call) => call.label)
  return [`last tool calls: ${calls.length ? calls.join("; ") : "none"}`,
    `files changed and not committed: ${evidence.changed.length ? `${evidence.changed.slice(0, 10).join(", ")}${evidence.changed.length > 10 ? ` and ${evidence.changed.length - 10} more` : ""}` : "none"}`,
    `last commit: ${evidence.head === evidence.base ? "none yet on this task" : `${evidence.head.slice(0, 12)} "${clip(evidence.subject, 120)}"`}`].join("; ")
}

function continuation(kind, evidence, budget) {
  return `Automatic team continuation ${budget.used} of ${budget.continuations}: you reached ${REACHED[kind]}; continue from where you stopped, with all your tools available again. Your last state: ${state(evidence)}. This task now allows ${budget.modelRequests} model requests and ${budget.toolCalls} tool calls in all. When the change is complete, call workflow_task_commit alone in one step, then workflow_review_request (or workflow_task_done) alone in the next step.`
}

// Main's notice for a coder NurelCode stopped continuing (decision: the stop as decideCheckpoint
// kept it), with what saving its uncommitted work did (saved, from the broker's saveWork).
function stopNotice(task, kind, decision, budget, ceiling, saved) {
  const why = stopWhy(decision, budget, ceiling)
  const settings = decision.unread && decision.reason !== "unread-settings" ? unreadNote(ceiling, decision.unread) : ""
  const work = saved.error
    ? `NurelCode could not commit its uncommitted work (${clip(saved.error, 600)}), so its uncommitted files are only in its worktree ${task.worktree}, not on branch ${task.branch}.`
    : savedText(task, saved)
  const where = saved.error
    ? "it is idle. Until those files are committed, a restart, cleanup or reassignment can lose them: workflow_task_stop commits them now that it is idle"
    : `it is idle and its work is on branch ${task.branch}`
  // Main cannot raise continuations past the user's ceiling (budgetChange refuses): only the user can.
  const next = {
    "max-continuations": `Raising that ceiling is the user's decision: workflow_task_budget cannot raise continuations past it, so ask the user, who can with nurelcode team set --max-continuations N. You may still continue it yourself: send it workflow_message (urgent: true, intent "request") with its next step, after raising model_requests or tool_calls with workflow_task_budget where it used them up; its next checkpoint stops it again unless the ceiling was raised. Or cancel it with workflow_task_cancel.`,
    "unread-settings": `You may still continue it yourself: send it workflow_message (urgent: true, intent "request") with its next step. Once the team settings read again (the user can check them with nurelcode team show), NurelCode continues it automatically at its checkpoints as usual. Or cancel it with workflow_task_cancel.`,
  }[decision.reason] ?? `To let it go on, raise its budget with workflow_task_budget (continuations, and model_requests or tool_calls where it used them up; within the user's ceiling), then send it workflow_message (urgent: true, intent "request") with its next step; or cancel it with workflow_task_cancel.`
  return `Automatic team notice: ${task.agent} task ${task.id} (${clip(task.title, 500)}) reached ${REACHED_BY[kind]} and NurelCode did not continue it: ${why}.${settings}${decision.state ? ` Its last state: ${decision.state}.` : ""} ${work} It has used ${task.counters.modelRequests} of ${budget.modelRequests} model requests, ${task.counters.toolCalls} of ${budget.toolCalls} tool calls and ${budget.used} of ${budget.continuations} continuations; ${where}. ${next}`
}

// Why NurelCode stopped continuing a coder at a checkpoint, as a clause of main's notice.
function stopWhy(decision, budget, ceiling) {
  return {
    cap: `all ${budget.continuations} automatic continuations are used`,
    "max-continuations": `${ceilingName(ceiling, decision.unread)} allows ${ceiling?.continuations} automatic continuation${ceiling?.continuations === 1 ? "" : "s"} per task (team maxContinuations ${ceiling?.continuations}) and it has used ${budget.used}`,
    "no-progress": `it made no new commit, file change or new tool call since its last checkpoint${decision.repeated ? ` (it repeated ${decision.repeated.label} ${decision.repeated.count} times)` : ""}`,
    ceiling: `its budget is at ${ceilingName(ceiling, decision.unread)} (team maxSteps ${ceiling?.steps}, maxContinuations ${ceiling?.continuations}); ask the user, who can raise it with nurelcode team set --max-steps N or --max-continuations N`,
    "unread-settings": `NurelCode could not read the team settings (${decision.unread}) and never read a ceiling for this task, so it did not continue it automatically`,
  }[decision.reason]
}

// Whose ceiling a stop names: the user's, as the team settings read now, or, when they could not be
// read (unread), the last one NurelCode read for the task, which it never calls the user's. A stop
// with none (unread-settings) says so in its own words.
function ceilingName(ceiling, unread) {
  if (!unread) return "the user's ceiling"
  return ceiling ? `the last ceiling NurelCode read for this task (at ${clock(ceiling.at)})` : "no ceiling NurelCode read for this task"
}

// What a stop decided while the team settings could not be read says about the ceiling it used.
function unreadNote(ceiling, unread) {
  return ` NurelCode could not read the team settings (${unread}), so it used the last ceiling it read for this task, at ${clock(ceiling.at)}: team maxSteps ${ceiling.steps}, maxContinuations ${ceiling.continuations}. The user's ceiling as set then applies once the settings read again.`
}

/**
 * Main's change to a task's budget (workflow_task_budget): steps per turn, continuations, model
 * requests and tool calls in all. Returns { record } to save, or { refused } with the reason: a
 * value above the user's ceiling (main asks the user) or below what the task already used.
 */
export function budgetChange(task, saved, change, ceiling, now = Date.now(), options = {}) {
  const budget = effectiveBudget(task, saved)
  const keys = [["steps", "steps", 1], ["continuations", "continuations", 0], ["model_requests", "modelRequests", 1], ["tool_calls", "toolCalls", 1], ["minutes", "minutes", 1]]
  const given = keys.filter(([option]) => change[option] !== undefined)
  if (!given.length && change.effort === undefined) return { refused: "Give at least one of steps, continuations, model_requests, tool_calls, minutes or effort." }
  const effort = change.effort === undefined ? undefined : effortChange(task, change.effort, options)
  if (effort?.refused) return effort
  // A window is the user's choice (the agent's --timeout-ms): main may move one, never add one.
  if (change.minutes !== undefined && !budget.windowMs) return { refused: "This task has no time window: time alone never stops it (no --timeout-ms is set for its coder), so there is nothing to change. Watch its progress with workflow_task_status instead." }
  for (const [option, key, minimum] of given) {
    const value = change[option]
    if (!Number.isSafeInteger(value) || value < minimum) return { refused: `${option} must be a whole number of at least ${minimum}.` }
    if (value > (key === "minutes" ? ceiling.minutes ?? 1440 : ceiling[key])) return { refused: `${option} ${value} is above the user's ceiling of ${key === "minutes" ? ceiling.minutes ?? 1440 : ceiling[key]} (${{ steps: "team maxSteps", continuations: "team maxContinuations", minutes: "team maxTaskMinutes" }[key] ?? "from team maxSteps and maxContinuations"}). Ask the user: they can raise it with nurelcode team set --${{ continuations: "max-continuations", minutes: "max-task-minutes" }[key] ?? "max-steps"} N.` }
  }
  const { minutes: length, ...next } = Object.fromEntries(given.map(([option, key]) => [key, change[option]]))
  // A new window length also moves the open window's end: that many minutes from now, within the task's time limit.
  if (length !== undefined) {
    next.windowMs = length * 60000
    if (saved?.window && task.deadlineAt) next.window = { ...saved.window, endsAt: windowEnd(task, { ...saved, windowMs: next.windowMs }, now), warned: false }
  }
  if (next.modelRequests !== undefined && next.modelRequests <= task.counters.modelRequests) return { refused: `model_requests must be above the ${task.counters.modelRequests} this task already used.` }
  if (next.toolCalls !== undefined && next.toolCalls <= task.counters.toolCalls) return { refused: `tool_calls must be above the ${task.counters.toolCalls} this task already used.` }
  if (next.continuations !== undefined && next.continuations < budget.used) return { refused: `continuations must be at least the ${budget.used} already used.` }
  return { record: { ...saved ?? blank(task), ...next, ...effort } }
}

// The effort a running coder's next requests ask for: one of its model's named levels, or default
// for the level it started with when still supported (otherwise the model's own default).
function effortChange(task, level, options = {}) {
  const frozen = task.snapshot.model
  const levels = Object.hasOwn(options, "effortProfile") ? options.effortProfile : effortProfile(frozen.provider, frozen.provider.models[frozen.alias])
  if (typeof level !== "string" || level !== "default" && !levels?.levels.includes(level))
    return { refused: levels ? `effort must be one of its model's levels (${levels.levels.join(", ")}) or default.` : "Its model has no named effort levels; it runs at its own default." }
  if (level !== "default") return { effort: level }
  const starting = task.snapshot.effort
  const valid = typeof starting === "string" && starting !== "default" && Boolean(levels?.levels.includes(starting))
  return { effort: valid ? starting : "default" }
}

/** When a time window opened now ends: a window's length later, never past the task's time limit less its stop margin. */
export function windowEnd(task, saved, now = Date.now()) {
  const limit = task.deadlineAt - Math.min(STOP_MARGIN_MS, Math.floor(task.snapshot.bounds.timeoutMs / 10))
  const length = effectiveBudget(task, saved).windowMs
  return length ? Math.min(now + length, limit) : limit
}

/**
 * The coder's time window for the turn about to start: the open one, or a fresh one when none is
 * open, with the worktree's state as its progress baseline. A fresh window clears an earlier
 * deadline stop: a coder works again only when main resumed or messaged it, or a new input came.
 */
export async function openWindow(store, task) {
  const records = store.records("budgets")
  const prior = await readBudget(store, task)
  // Without a window (the default: time alone never stops a coder) a turn only clears an earlier stop.
  if (!effectiveBudget(task, prior).windowMs || !task.deadlineAt) return prior?.stopped ? stopRecord(store, task, undefined) : undefined
  if (prior?.window?.endsAt > Date.now() && !prior.stopped) return prior.window
  const state = prior?.window?.endsAt > Date.now() ? undefined : await worktreeState(task)
  return store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    const saved = checkedBudget(await records.read(`${task.id}.json`), latest)
    const now = Date.now()
    const { stopped, ...kept } = saved ?? blank(latest)
    // A window main reopened (workflow_task_budget minutes) after the stop is the one the turn runs in.
    const window = saved?.window?.endsAt > now || !state ? saved?.window
      : { start: now, endsAt: windowEnd(latest, saved, now), head: state.head, files: state.files, warned: false }
    if (window !== saved?.window || stopped) await records.write(`${task.id}.json`, { ...kept, ...window ? { window } : {} })
    return window
  })
}

/** Records why a task was stopped (main's stop or its window), or clears it (stopped undefined). */
export async function stopRecord(store, task, stopped) {
  const records = store.records("budgets")
  return store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    const { stopped: prior, ...saved } = checkedBudget(await records.read(`${task.id}.json`), latest) ?? blank(latest)
    if (!prior && !stopped) return
    await records.write(`${task.id}.json`, { ...saved, ...stopped ? { stopped } : {} })
  })
}

/**
 * The end of a coder's time window, while its turn runs: a fresh window (a continuation) when it
 * made progress in this one and a continuation and the time to the task's limit remain; otherwise
 * the record says it stopped, and why. Resolves { action: "extend" } or { action: "stop", reason
 * (cap, max-continuations, no-progress, task-limit), window, evidence, repeated }. A window main
 * moved past now goes on. ceiling is the user's (team-config.js budgetCeiling), read at each
 * window's end, whose team maxContinuations holds the task's continuations; unread says why the
 * team settings could not be read, and then, as at a checkpoint, the last ceiling confirmed for the
 * task holds, and with none the coder gets no fresh window (unread-settings).
 */
export async function windowCheckpoint({ store, messages, ceiling, unread }, task) {
  const records = store.records("budgets")
  const prior = (await readBudget(store, task))?.window
  if (!prior || prior.endsAt > Date.now() + 1000) return { action: "extend" }
  const evidence = await progressEvidence(task, messages, prior.start)
  return store.withStoreLock(async () => {
    const latest = await store.task(task.id)
    const saved = checkedBudget(await records.read(`${task.id}.json`), latest)
    const window = saved?.window
    const now = Date.now()
    if (!window || window.endsAt > now + 1000) return { action: "extend" }
    const held = ceiling ? { ...ceiling, at: now } : saved.ceiling
    const failed = ceiling ? undefined : clip(unread ?? "they were not read", 300)
    const confirmed = ceiling ? { ceiling: held } : {}
    const budget = effectiveBudget(latest, saved, held)
    const endsAt = windowEnd(latest, saved, now)
    const follows = windowFollows({ head: window.head, files: window.files, seen: saved.baseline?.seen }, evidence, { endsAt, windowMs: budget.windowMs, now })
    const reason = !held ? "unread-settings" : budget.used >= budget.continuations ? (budget.used >= held.continuations ? "max-continuations" : "cap") : follows.reason
    const note = failed ? `; the team settings could not be read (${failed}), so ${held ? `NurelCode used the last ceiling it read for this task, at ${clock(held.at)} (team maxContinuations ${held.continuations})` : "with no ceiling ever read for this task it gave no fresh window"}` : ""
    if (!reason) {
      await records.write(`${task.id}.json`, { ...saved, ...confirmed, used: budget.used + 1, baseline: { ...follows.next, at: now },
        window: { start: now, endsAt, head: evidence.head, files: evidence.files, warned: false } })
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${task.agent}'s time window ended while it was making progress; NurelCode gave it a fresh window to ${clock(endsAt)} (continuation ${budget.used + 1} of ${budget.continuations})${note}` }).catch(() => undefined)
      return { action: "extend", endsAt }
    }
    await records.write(`${task.id}.json`, { ...saved, ...confirmed, baseline: { ...follows.next, at: now }, stopped: { kind: "deadline", reason, at: now, window: { start: window.start, endsAt: window.endsAt } } })
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${task.agent}'s time window ended; NurelCode stops it (${reason})${note}` }).catch(() => undefined)
    return { action: "stop", reason, window, evidence, budget, repeated: repeated(evidence.calls), ceiling: held, ...failed ? { unread: failed } : {} }
  })
}

/**
 * Whether a time window, a coder's (windowCheckpoint) or a reviewer's (reviewerWindow), is followed by
 * a fresh one: only when its worker made progress in it (progressed, since baseline) and a fresh one,
 * ending at endsAt (never past its task's time limit), still fits. Resolves { reason, next }: reason
 * (no-progress, task-limit) when no fresh window follows; next, the progress baseline for the next one.
 */
export function windowFollows(baseline, evidence, { endsAt, windowMs, now = Date.now() }) {
  const { progress, next } = progressed(baseline, evidence)
  return { reason: !progress ? "no-progress" : endsAt - now < Math.min(windowMs ?? Infinity, MIN_WINDOW_MS) ? "task-limit" : undefined, next }
}

/**
 * The end of a reviewer's time window (its --timeout-ms, a time the user set), decided as a coder's
 * is (windowFollows) on the tool calls its transcript shows since the window began (since): its
 * read-only checkout never changes. seen: the calls of its earlier windows; due: when this window
 * ends, so a fresh one ends a window later, never past its task's time limit.
 */
export function reviewerWindow(review, transcript, { since, seen, due, now = Date.now() }) {
  const windowMs = review.reviewer.snapshot.bounds.timeoutMs
  const evidence = { head: review.candidate.commit, base: review.candidate.commit, files: CLEAN, calls: callsSince(transcript, since) }
  return windowFollows({ head: evidence.head, files: CLEAN, seen }, evidence, { endsAt: Math.min(due + windowMs, review.taskDeadlineAt), windowMs, now })
}

/**
 * A team pause gives a coder's open time window back the time the pause took (src/team-pause.js),
 * never past its task's time limit less its stop margin; resolves the window, or undefined.
 */
export async function creditWindow(store, taskID, ms) {
  const records = store.records("budgets")
  return store.withStoreLock(async () => {
    const task = await store.task(taskID)
    const saved = checkedBudget(await records.read(`${taskID}.json`), task)
    if (!saved?.window || !Number.isSafeInteger(ms) || ms < 1 || !task.deadlineAt) return
    const limit = task.deadlineAt - Math.min(STOP_MARGIN_MS, Math.floor(task.snapshot.bounds.timeoutMs / 10))
    const window = { ...saved.window, endsAt: Math.min(saved.window.endsAt + ms, Math.max(limit, saved.window.endsAt)) }
    await records.write(`${taskID}.json`, { ...saved, window })
    return window
  })
}

const minutes = (ms) => Math.round(ms / 60000)
// A length of time as a notice says it: seconds under a minute, else minutes.
const span = (ms) => ms < 60000 ? `${Math.round(ms / 1000)} s` : `${minutes(ms)} min`
// A time as main and the user read it in a notice or status.
export function clock(ms) {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`
}

/**
 * Main's one notice for a coder its time window stopped (windowCheckpoint): the limit, what was
 * measured, the setting, what NurelCode committed (saved, from team-worktree.js commitWork, or
 * an error) and the exact next step.
 */
export function deadlineStopText(task, stop, saved, ceiling) {
  // The ceiling the window's end held the task to, which may be the last one read for it.
  const held = stop.ceiling ?? ceiling
  const why = {
    "no-progress": `without progress in that window: no new commit, file change or new tool call${stop.repeated ? ` (it repeated ${stop.repeated.label} ${stop.repeated.count} times)` : ""}`,
    cap: `with all ${stop.budget.continuations} of its continuations used`,
    "max-continuations": `and ${ceilingName(held, stop.unread)} allows it no more fresh windows (team maxContinuations ${held?.continuations}; it has used ${stop.budget.used})`,
    "unread-settings": `and NurelCode could not read the team settings (${stop.unread}) and never read a ceiling for this task, so it gave it no fresh window`,
    "task-limit": `and no fresh window fits before the task's time limit at ${clock(task.deadlineAt)}`,
  }[stop.reason]
  const length = stop.budget.windowMs
  const next = stop.reason === "task-limit"
    ? `It cannot run past its time limit (${span(task.snapshot.bounds.timeoutMs)} from its start: team maxTaskMinutes when it started, or the agent's --timeout-ms if longer). To go on, cancel it with workflow_task_cancel and start a new task with workflow_task_start continue_from: "${task.id}", which starts from this saved work.`
    : `workflow_task_resume continues it in a fresh window${{ cap: " once you raise continuations with workflow_task_budget",
      "max-continuations": "; it gets no further fresh window after that one unless the user raises team maxContinuations (nurelcode team set --max-continuations N), which is the user's decision: workflow_task_budget cannot raise continuations past it",
      "unread-settings": "; once the team settings read again (the user can check them with nurelcode team show), NurelCode gives it fresh windows while it makes progress" }[stop.reason]
      ?? "; give it a clear next step with workflow_message if it was stuck"} (workflow_task_budget minutes sets the window${held?.minutes ? `, up to team maxTaskMinutes ${held.minutes}` : ""}); or cancel it with workflow_task_cancel.`
  const settings = stop.unread && stop.reason !== "unread-settings" ? unreadNote(held, stop.unread) : ""
  return `Task deadline reached: ${task.agent} task ${task.id} (${clip(task.title, 300)}) reached the end of its time window (${span(length)}, from the agent's --timeout-ms or workflow_task_budget minutes; ${clock(stop.window.start)} to ${clock(stop.window.endsAt)}) ${why}.${settings} ${savedText(task, saved)} It is stopped, not ended; its work stays on branch ${task.branch}. Next: ${next}`
}

// What NurelCode's own commit of a stopped coder's work did, in a sentence.
export function savedText(task, saved) {
  if (saved?.error) return `Its uncommitted work could not be committed (${clip(saved.error, 600)}) and is still in its worktree ${task.worktree}.`
  const outside = (saved?.outside?.length ? ` ${saved.outside.length} changed file${saved.outside.length === 1 ? "" : "s"} outside its paths stayed uncommitted: ${saved.outside.slice(0, 5).join(", ")}.` : "")
    + (saved?.held?.length ? ` ${saved.held.length} file${saved.held.length === 1 ? "" : "s"} in a dependency folder or that may hold credentials stayed uncommitted: ${saved.held.slice(0, 5).join(", ")}.` : "")
  if (!saved?.commit) return `It had no uncommitted work to save.${outside}`
  return `NurelCode committed its uncommitted work as WIP ${saved.commit.slice(0, 12)} (${saved.files.length} file${saved.files.length === 1 ? "" : "s"}: ${saved.files.slice(0, 5).join(", ")}${saved.files.length > 5 ? ", …" : ""}).${outside}`
}

/** The task's time limit as a stop names it: measured, its setting, and the next step. */
export function taskLimitText(task, saved) {
  return `Task time limit reached: ${task.agent} task ${task.id} started at ${clock(task.startedAt ?? task.createdAt)}, and its limit of ${span(task.snapshot.bounds.timeoutMs)} (team maxTaskMinutes when it started, or the agent's --timeout-ms if longer) passed at ${clock(task.deadlineAt)}; nothing extends it.${saved ? ` ${savedText(task, saved)}` : ""} Next: start a new task with workflow_task_start continue_from: "${task.id}"; it starts from the work on branch ${task.branch}.`
}

/** NurelCode's own wait for a runtime answer ran out: not a task limit. */
export function waitText(operation, ms) {
  return `NurelCode stopped waiting for the runtime's ${operation} answer after ${Math.round(ms / 1000)} s. That is NurelCode's own wait, not a task limit; the coder may still be running. Next: workflow_task_status shows whether it still runs; resume it with workflow_task_resume once it shows interrupted.`
}

/**
 * Durable projection of an active checkpoint stop: when a running or fixing coder without a
 * candidate is idle right after a completed checkpoint turn whose budget decision was "stop".
 * Any newer admitted input (advancing runner.nextSequence), a submitted candidate, or a new write
 * epoch clears it automatically. Resolves null when no checkpoint stop is active.
 */
export async function activeCheckpointStop(store, task, { runner, admission, budget } = {}) {
  if (!task || !["running", "fixing"].includes(task.state) || task.candidate) return null
  const record = runner ?? await store.records("runners").read(`${task.id}.json`).catch(() => undefined)
  if (!record || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest
    || record.status !== "idle" || record.activeAdmissionID !== null || !Number.isSafeInteger(record.nextSequence) || record.nextSequence <= 1
    || (record.writeEpoch ?? 0) !== task.writeEpoch) return null
  const saved = budget ?? await readBudget(store, task).catch(() => undefined)
  if (!saved?.decisions?.length) return null
  const latest = admission ?? await (async () => {
    const folder = store.records(`admissions/${task.id}`)
    const names = await folder.list({ namesOnly: true }).catch(() => [])
    for (const name of names) {
      const candidate = await folder.read(name).catch(() => undefined)
      if (candidate?.payload?.sequence === record.nextSequence - 1) return candidate
    }
    return undefined
  })()
  if (!latest || latest.status !== "completed" || latest.stage !== "frozen" || latest.completionOutcome !== "unsubmitted"
    || !latest.checkpoint || (latest.payload?.writeEpoch ?? 0) !== task.writeEpoch) return null
  const decision = saved.decisions.find((item) => item.admissionID === latest.id)
  if (decision?.action !== "stop") return null
  return {
    admissionID: latest.id,
    sequence: latest.payload.sequence,
    writeEpoch: task.writeEpoch,
    checkpoint: latest.checkpoint,
    reason: decision.reason,
    at: decision.at,
    ...(decision.saved?.commit ? { savedCommit: decision.saved.commit } : {}),
    ...(decision.saved?.error ? { saveError: decision.saved.error } : {}),
    ...(decision.state ? { lastState: decision.state } : {}),
    ...(decision.repeated ? { repeated: decision.repeated } : {}),
  }
}

/**
 * Checks whether a task stopped at a checkpoint has enough remaining budget for an explicit resume
 * turn. An effort-only or ineffective budget change does not satisfy an exhausted counter or
 * continuation cap. Returns { ok: true, budget, held } or { refused }.
 */
export function checkpointResumeCheck(task, saved, ceiling, stop, now = Date.now()) {
  if (!task || !["running", "fixing"].includes(task.state) || task.candidate)
    return { refused: `Task ${task?.id ?? ""} is no longer waiting at a checkpoint stop.` }
  if (Number.isSafeInteger(task.deadlineAt) && now >= task.deadlineAt)
    return { refused: `Task ${task.id}'s time limit passed; cancel it and start a new task with continue_from: "${task.id}".` }
  const held = ceiling ?? saved?.ceiling
  const budget = effectiveBudget(task, saved, held)
  if (task.counters.modelRequests >= budget.modelRequests)
    return { refused: `Cannot resume after checkpoint stop (${stop.reason}): model_requests (${task.counters.modelRequests}/${budget.modelRequests}) are exhausted. Raise model_requests with workflow_task_budget first, or cancel the task.` }
  if (task.counters.toolCalls >= budget.toolCalls)
    return { refused: `Cannot resume after checkpoint stop (${stop.reason}): tool_calls (${task.counters.toolCalls}/${budget.toolCalls}) are exhausted. Raise tool_calls with workflow_task_budget first, or cancel the task.` }
  const allowedContinuations = held ? Math.min(budget.continuations, held.continuations) : budget.continuations
  if (stop.reason === "unread-settings" && !ceiling)
    return { refused: "Cannot resume after checkpoint stop (unread-settings): team settings still cannot be read. Check nurelcode team show, or send workflow_message (urgent: true, intent \"request\") with explicit next instructions." }
  if (stop.reason === "max-continuations" && (!held || budget.used >= allowedContinuations))
    return { refused: `Cannot resume after checkpoint stop (max-continuations): team maxContinuations (${held?.continuations ?? 0}) is still reached (${budget.used} of ${allowedContinuations} used). Ask the user to raise it with nurelcode team set --max-continuations N (and raise continuations with workflow_task_budget if needed), or send workflow_message (urgent: true, intent "request") with explicit next instructions, or cancel the task.` }
  if (stop.reason === "cap" && budget.used >= allowedContinuations)
    return { refused: `Cannot resume after checkpoint stop (cap): continuations (${budget.used} of ${allowedContinuations} used) are still exhausted. Raise continuations with workflow_task_budget first, or send workflow_message (urgent: true, intent "request") with explicit next instructions, or cancel the task.` }
  if (stop.reason === "ceiling" && (!held || budget.used >= allowedContinuations))
    return { refused: `Cannot resume after checkpoint stop (ceiling): the task is still at the user's continuation ceiling (${budget.used} of ${allowedContinuations} used). Ask the user to raise team maxContinuations, or send workflow_message (urgent: true, intent "request"), or cancel the task.` }
  return { ok: true, budget, held }
}

/** Explicit result note for workflow_task_budget, leading with a still-stopped notice when applicable. */
export function budgetChangeNote(task, record, ceiling, args, checkpointStop, now = Date.now()) {
  if (checkpointStop) {
    const check = checkpointResumeCheck(task, record, ceiling, checkpointStop, now)
    return check.ok
      ? `Task ${task.id} is still stopped at its checkpoint (${checkpointStop.reason}) and did not resume automatically; call workflow_task_resume with task_id "${task.id}" to continue it now.`
      : `Task ${task.id} is still stopped at its checkpoint (${checkpointStop.reason}); ${check.refused}`
  }
  if (task.phase === "stopped" || record?.stopped)
    return `Task ${task.id} is still stopped (${record?.stopped?.reason ?? "stopped"}) and did not resume automatically; call workflow_task_resume with task_id "${task.id}" to continue it now.`
  return `Steps${args.effort !== undefined ? " and effort" : ""} apply from the coder's next request, continuations from its next checkpoint, minutes to its open window now (or to its next turn's window) when it has one. A coder stopped at its time window or checkpoint goes on with workflow_task_resume (or workflow_message with urgent: true, intent "request" for explicit next instructions).`
}

/** Explicit fresh turn prompt admitted when main resumes a checkpoint-stopped coder. */
export function checkpointResumeText(task, stop, budget) {
  const saved = stop.savedCommit ? ` Your prior uncommitted work was saved at ${stop.savedCommit.slice(0, 12)} on branch ${task.branch}.` : ""
  return `Main explicitly resumed this task after its ${REACHED_BY[stop.checkpoint] ?? "checkpoint"} stop (${stop.reason}).${saved} Remaining budget: ${budget.modelRequests - task.counters.modelRequests} model requests, ${budget.toolCalls - task.counters.toolCalls} tool calls (${budget.steps} steps per turn). Check git status and any inbox mail, continue the remaining work, commit, and submit for review when ready.`
}

/**
 * Every limit of a running task in plain words, for workflow_task_status: what it is, the value
 * now, the setting that controls it, and what happens when it is reached. record is the task's
 * budget record, ceiling the user's; when the team settings could not be read (unread), ceiling is
 * the task's confirmed one, which its checkpoints hold it to, or none.
 */
export function taskLimits(task, record, ceiling, unread, checkpointStop) {
  const budget = effectiveBudget(task, record)
  const window = record?.window
  // The continuations its checkpoints allow: none while no ceiling is known.
  const held = Math.min(budget.continuations, ceiling?.continuations ?? 0)
  const setting = (value) => !ceiling ? "unknown (the team settings could not be read)" : unread ? `${value} (last confirmed)` : value
  const stoppedNote = record?.stopped
    ? `at ${clock(record.stopped.at)}: ${record.stopped.kind === "main" ? `main stopped it (${record.stopped.reason})` : `its time window ended (${record.stopped.reason})`}; workflow_task_resume continues it`
    : checkpointStop
      ? `at ${clock(checkpointStop.at)}: checkpoint stop (${checkpointStop.reason}) — coder is idle${checkpointStop.savedCommit ? `, work banked at ${checkpointStop.savedCommit.slice(0, 12)}` : ""}; raise any exhausted budget with workflow_task_budget and continue with workflow_task_resume or workflow_message (urgent: true, intent "request")`
      : undefined
  return {
    ...unread ? { ceiling: `${unreadCeilingText(ceiling, unread)}.` } : {},
    timeWindow: budget.windowMs ? `${span(budget.windowMs)} windows (the agent's --timeout-ms, set by the user; workflow_task_budget minutes changes it${ceiling?.minutes ? `, up to team maxTaskMinutes ${setting(ceiling.minutes)}` : ""})${window ? `; this one ${window.endsAt > Date.now() ? "runs" : "ran"} ${clock(window.start)} to ${clock(window.endsAt)}` : ""}. At a window's end a coder that made progress gets a fresh one (a continuation); otherwise it stops, resumable, with its uncommitted work committed as WIP.`
      : "none: time alone never stops this coder (no --timeout-ms is set for it); main hears of it only when it stops making progress",
    timeLimit: !task.deadlineAt ? "starts when the task first runs"
      : task.deadlineAt - (task.startedAt ?? task.createdAt) >= NO_TIME_LIMIT_MS ? "none: no team maxTaskMinutes is set, so time alone never ends it"
        : informationalDeadline(task.snapshot) ? `an old default deadline, ${clock(task.deadlineAt)}, kept only because its reviews were admitted under it; when it passes its work is saved and continue_from goes on from it`
          : `ends ${clock(task.deadlineAt)}, ${span(task.snapshot.bounds.timeoutMs)} after its start (team maxTaskMinutes when it started, or the agent's --timeout-ms if longer); nothing extends it, and its reviews and merge gate must finish before it; a candidate approved and tested by then still merges after it`,
    steps: `${budget.steps} model requests per turn (the agent's --steps; workflow_task_budget steps, up to team maxSteps ${setting(ceiling?.steps)}); a turn that reaches it wraps up and is continued while it makes progress`,
    modelRequests: `${task.counters.modelRequests} of ${budget.modelRequests} used (the agent's --model-requests; each continuation adds its first allowance; workflow_task_budget model_requests)`,
    toolCalls: `${task.counters.toolCalls} of ${budget.toolCalls} used (the agent's --tool-calls; each continuation adds its first allowance; workflow_task_budget tool_calls)`,
    continuations: `${budget.used} of ${held} used (workflow_task_budget continuations, up to team maxContinuations ${setting(ceiling?.continuations)}${held < budget.continuations ? `, which holds this task's ${budget.continuations} to ${held}` : ""})`,
    setup: task.sessionID ? "done: its coder session exists"
      : `its setup command may run ${span(task.snapshot.bounds.setupTimeoutMs)} (team setupTimeoutMs) from when it starts; one that runs longer is stopped, and its coder starts with its output. A wait for a machine slot, or a restart, never ends the task`,
    ...stoppedNote ? { stopped: stoppedNote } : {},
  }
}

/**
 * What a task that continues an ended one (workflow_task_start continue_from) is told came into its
 * worktree, by its salvage record's status: applied, partial (the files that did not apply are its
 * coder's to redo) or failed (none came in).
 */
export function salvageNote(record, from) {
  const title = `task ${from.id} (${clip(from.title, 200)})`
  const at = record.commit ? record.commit.slice(0, 12) : from.branch
  const outside = record.outside?.length ? ` ${record.outside.length} of its files are outside your paths and were left out: ${record.outside.slice(0, 5).join(", ")}. If any are required, message Main before rebuilding missing files.` : ""
  if (record.error) return `This task continues ${title}, whose work is on branch ${from.branch}${record.commit ? ` at commit ${at}` : ""}. It did not come into your worktree (${record.error}): read what you need with git show ${at}:PATH and redo it here.${outside}`
  // A record from before carries went file by file has no rejected list.
  const rejected = record.rejected ?? []
  const redo = rejected.length ? ` ${rejected.length} of its files did not come in, as ${rejected.length === 1 ? "it no longer applies" : "they no longer apply"} here, and your worktree keeps its own version: ${rejected.slice(0, 20).map((item) => `${item.file} (${clip(item.reason, 200)})`).join(", ")}${rejected.length > 20 ? `, and ${rejected.length - 20} more (git diff --stat ${at} shows where your worktree differs from that work)` : ""}. Read what you need with git show ${at}:PATH and redo it here.` : ""
  if (record.status === "failed") return `This task continues ${title}, whose work is on branch ${from.branch}: none of it came into your worktree.${redo}${outside}`
  if (!record.files?.length) return `This task continues ${title}, which left no committed work within your paths.${outside}`
  return `This task continues ${title}: ${record.status === "partial" || record.outside?.length ? "part of its" : "its"} committed work is already in your worktree, uncommitted (${record.files.length} file${record.files.length === 1 ? "" : "s"}: ${record.files.slice(0, 10).join(", ")}${record.files.length > 10 ? ", …" : ""}).${redo} Check it, finish the task, then commit.${outside}`
}

function clip(text, length) {
  const value = String(text ?? "")
  return value.length > length ? `${value.slice(0, length - 1)}…` : value
}
