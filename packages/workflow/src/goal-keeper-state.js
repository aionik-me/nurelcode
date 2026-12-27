import { randomUUID } from "node:crypto"
import path from "node:path"
import { goalMet, goalMovedAt, settleGoalReview } from "./goal.js"
import { HOST, processMark } from "./lock.js"
import { evictStale } from "./stale-files.js"
import { MAX_RETRIES, runLimitProblem } from "./relentless-limits.js"

export const GOAL_QUIET_MS = 5 * 60000
export const GOAL_IDLE_ROUNDS = 2
const file = "current.json"

export function runStop(run, keeper, at, { settling = false } = {}) {
  if (!run) return
  if (run.passed) return "This run ended. Check /relentless for the review."
  const state = keeper?.run
  if (!state || !keeper.owner || !run.id || state.id !== run.id || state.sessionID !== run.sessionID || run.sessionID !== keeper.owner.sessionID)
    return "Main’s owner changed. Return to the original session or start a new run."
  if (at < keeper.observedAt || !Number.isSafeInteger(state.used) || !Number.isSafeInteger(state.tokens) || state.used < 0 || state.tokens < 0
    || !Array.isArray(state.events) || !Array.isArray(run.queue) || !Array.isArray(run.completed))
    return "The run limits or clock are invalid."
  if (run.tokenBasis === "uncached" && (!Number.isSafeInteger(state.cacheRead) || state.cacheRead < 0
    || !state.counted || typeof state.counted !== "object" || Array.isArray(state.counted)
    || Object.values(state.counted).reduce((sum, count) => Number.isSafeInteger(count) && count >= 0 ? sum + count : NaN, 0) !== state.tokens))
    return "Saved token counts are inconsistent. Check /relentless before starting a new run."
  const problem = runLimitProblem(run, at)
  if (problem) return problem
  if (run.tokens > 0 && state.tokens >= run.tokens) return "Token budget reached."
  if (run.turns > 0 && state.used >= run.turns && !(settling && keeper.pending && state.used === run.turns)) return "Automatic turn budget reached."
}

function recordUsage(state, usage) {
  state.tokens = usage.tokens
  state.cacheRead = usage.cacheRead
  state.counted = usage.counted
  state.checkedThrough = usage.checkedThrough
}

export function recordRunEvent(state, at, text) {
  state.events = [...state.events, `${new Date(at).toISOString()} · ${text}`].slice(-20)
}

// Real movement, not the ledger revision or receipts of activity: the goal moved (a criterion
// reached more than it ever had, or the user changed it, goalMovedAt), or a task for it was
// admitted, which the task progress breaker bounds (src/goal-focus.js). Main rewriting its plan,
// promising to work, recording one more failing result or starting a background child each wake
// must not buy another pair of automatic turns: that woke main every five minutes for ever.
// Research reports release a slot without a merge. Rephrasing a question can
// launch a new pair, so counting either admission would renew retries forever.
export function keeperProgress(ledger, tasks) {
  return { movedAt: goalMovedAt(ledger), tasks: tasks.filter((task) =>
    task.snapshot.goal?.goal === ledger.goal.id && !task.snapshot.goal.swarm?.question).map((task) => task.id).sort() }
}

function advanced(before, after) {
  if (after.movedAt > before.movedAt) return true
  const known = new Set(before.tasks)
  return after.tasks.some((id) => !known.has(id))
}

export async function readKeeper(store) {
  const record = await store.records("goal-keeper").read(file)
  if (!record) return
  if (record.version !== 1 || !Number.isSafeInteger(record.idleRounds) || record.idleRounds < 0 || record.idleRounds > (record.run ? MAX_RETRIES : GOAL_IDLE_ROUNDS)
    || !Number.isFinite(record.quietSince) || !Number.isFinite(record.observedAt)
    || record.owner && (!/^[\w-]{1,200}$/.test(record.owner.sessionID ?? "") || !/^[\w-]{1,200}$/.test(record.owner.messageID ?? "")
      || !Number.isFinite(record.owner.at) || !Number.isSafeInteger(record.owner.pid) || record.owner.pid < 1
      || typeof record.owner.host !== "string" || typeof record.owner.headless !== "boolean")
    || (record.generation !== undefined || record.progress) && (typeof record.generation !== "string" || !record.progress)
    || record.pending !== undefined && record.pending !== null && (!record.owner || !record.generation
      || !/^[a-f0-9-]{36}$/.test(record.pending.id ?? "") || !/^[\w-]{1,200}$/.test(record.pending.messageID ?? "")
      || record.pending.sessionID !== record.owner.sessionID || !Number.isFinite(record.pending.at)
      || !["reserved", "sent", "uncertain", "refused"].includes(record.pending.status))
    || record.progress && (!Number.isFinite(record.progress.movedAt) || !Array.isArray(record.progress.tasks) || !record.progress.tasks.every((id) => typeof id === "string")))
    throw new Error("Goal keeper state cannot be read; restore its record or give a new direction in main")
  return record
}

export async function keeperView(store, ledger, tasks) {
  const record = await readKeeper(store)
  const reason = runStop(ledger.goal?.relentless, record, Date.now(), { settling: true })
  if (reason && (!ledger.goal.relentless.passed || ledger.completionHold || !goalMet(ledger.criteria))) return { ...record, paused: true, attention: true, note: reason }
  if (!ledger.goal || goalMet(ledger.criteria) && !ledger.completionHold || record?.generation !== `${ledger.goal.id}:${ledger.goal.createdAt}` || !record.progress
    || advanced(record.progress, keeperProgress(ledger, tasks))) return
  return record
}

// Called only for a genuine user message, with the same classifier as goal tools.
// The timestamp comes from that message, not a heartbeat or a synthetic wake.
export function keeperUser(store, { sessionID, messageID, at, headless = false }, now = Date.now()) {
  return store.withStoreLock(async () => {
    const record = await readKeeper(store)
    // A delayed callback can arrive after its ID has rolled out of the recent message list.
    if (record?.owner?.messageID === messageID || record?.seenUsers?.includes(messageID) || record?.owner && at < record.owner.at && now >= record.observedAt) return
    const next = { ...record, version: 1, idleRounds: 0, paused: false, waiting: undefined, manualPause: undefined, attention: false, pending: null, lastCapacity: null, capacitySince: null, note: "", quietSince: now, observedAt: now,
      seenUsers: [...record?.seenUsers ?? [], messageID].slice(-32),
      owner: { sessionID, messageID, at, headless, pid: process.pid, host: HOST, ...processMark() } }
    await store.records("goal-keeper").write(file, next)
    return next
  })
}

// inspect does bounded SDK reads outside the lock. validate only reads local
// source records under it. Dispatch never runs while holding a metadata lock.
export async function reconcileKeeper(store, { inspect, validate, dispatch, makeMessageID, now = Date.now }) {
  const previous = await readKeeper(store)
  const seen = await inspect(previous)
  if (!seen) return { due: Infinity }
  // A blocked observation cannot dispatch anything. Repeated idle polls of
  // the same barrier need neither a lock generation nor a new timestamp.
  const note = seen.blocked && `Goal ${seen.goal}: ${seen.blocked}`
  if (note && previous?.waiting && previous.note === note && previous.attention === !seen.working
    && previous.generation === seen.generation && !previous.pending && !previous.paused && !previous.run && !seen.run
    && !seen.refill && !seen.direction && !seen.stop && !seen.capacity && now() >= previous.observedAt
    && JSON.stringify(previous.progress) === JSON.stringify(seen.progress)) return { record: previous, due: now() + 10000 }
  const attempt = await store.withStoreLock(async () => {
    const current = await readKeeper(store)
    if (JSON.stringify(current) !== JSON.stringify(previous) || !await validate(seen)) return { due: now() + 10000 }
    const at = now()
    const changed = current?.generation !== seen.generation
    const progress = !changed && current.progress && advanced(current.progress, seen.progress)
    const record = { ...current, version: 1, goal: seen.goal, generation: seen.generation, progress: seen.progress,
      idleRounds: changed || progress ? 0 : current.idleRounds, paused: changed || progress ? false : current.paused,
      pending: changed ? null : current.pending, lastCapacity: changed || progress ? null : current.lastCapacity,
      quietSince: changed || progress || at < current.observedAt ? at : current.quietSince, observedAt: at }
    // Start the quiet period when the blocker clears, even after a restart.
    if (record.waiting && (!seen.blocked || seen.run)) {
      delete record.waiting
      record.quietSince = at
    }
    if (record.manualPause === seen.goal || seen.run && !changed && current.paused) record.paused = true
    if (changed && record.manualPause !== seen.goal) delete record.manualPause
    if (!seen.run) delete record.run
    if (seen.run && current?.run && current.run.id === seen.run.id && Array.isArray(current.run.events)) {
      record.run = structuredClone(current.run)
      if (seen.usage) recordUsage(record.run, seen.usage)
      if (progress) recordRunEvent(record.run, at, `${seen.goal} advanced or started a task.`)
    }
    if (seen.capacity) {
      const continuous = !changed && !progress && current?.capacitySince?.key === seen.capacity.key
        && current.capacitySince.agent === seen.capacity.agent && at >= current.capacitySince.at
      record.capacitySince = continuous ? current.capacitySince : { key: seen.capacity.key, agent: seen.capacity.agent, at }
    }
    if (!seen.capacity && record.capacitySince) record.capacitySince = null
    if (progress && record.pending) record.pending = { ...record.pending, progressed: true }
    const save = async (note, due = Infinity) => {
      record.note = note
      record.attention = record.paused || Boolean(seen.blocked && !seen.working || seen.hold && !record.pending)
      // A quiet sweep must not change the folder signature on every observation.
      const comparable = (value) => value && { ...value, observedAt: 0 }
      if (JSON.stringify(comparable(record)) !== JSON.stringify(comparable(current))) await store.records("goal-keeper").write(file, record)
      return { record, due }
    }
    if (seen.stop) {
      record.paused = true
      return save(seen.stop)
    }
    if (seen.verdict && record.pending?.review && seen.completed === record.pending.messageID) {
      record.pending = null
      record.quietSince = at
      const verdict = seen.verdict
      recordRunEvent(record.run, at, `${seen.goal} · ${verdict.agent} · ${verdict.verdict} · ${verdict.summary}`)
      if (verdict.verdict === "fail") {
        record.run.feedback = verdict
        return save("Independent verification failed. Main will address the findings.", at + 30000)
      }
      const result = await settleGoalReview(store.workspace, { id: seen.run.id, revision: seen.revision, review: verdict, at })
        .then((next) => ({ next }), (error) => ({ error }))
      if (result.error) {
        record.paused = true
        return save(result.error.message)
      }
      delete record.run.feedback
      record.idleRounds = 0
      return result.next ? save(`Verified ${seen.goal}. Starting ${result.next} with the remaining budget.`, at + 10000)
        : save(`Verified ${seen.goal}. ${verdict.summary}`)
    }
    // A turn can record real progress and still explicitly need direction for
    // the remainder. Its checkpoint must survive the progress reset above.
    if (seen.direction && (record.pending ? seen.completed === record.pending.messageID : !seen.completed)) {
      record.paused = true
      record.pending = null
      return save(`Paused for direction: goal ${seen.goal} reported a blocker: ${seen.direction}. Reply in main to continue.`)
    }
    if (record.paused) return save(current.note)
    if (record.pending) {
      // Reconcile the exact synthetic parent. Idle alone does not prove that the
      // runtime accepted, finished, or even saw this particular request.
      if (seen.completed === record.pending.messageID) {
        // Main can correctly decline to split a coupled task while its writer
        // is still working. Keep explicit Relentless accounting unchanged.
        const capacityCheck = record.pending.capacity && seen.working && !record.run
        const progressed = record.pending.progressed
        record.pending = null
        if (!progressed && !capacityCheck) record.idleRounds++
        record.quietSince = at
        if (record.run && !progressed) recordRunEvent(record.run, at, `No progress on ${seen.goal} in turn ${record.run.used}.`)
        if (record.idleRounds >= (seen.run?.retries ?? GOAL_IDLE_ROUNDS)) {
          record.paused = true
          return save(`Paused for direction: goal ${seen.goal} made no progress in ${seen.run?.retries ?? "two"} keeper turns.${seen.hold ? ` ${seen.hold}` : ""} Report the open criteria and blocker; reply in main to continue.`)
        }
      } else {
        if (!seen.blocked && at - record.pending.at >= GOAL_QUIET_MS) {
          record.paused = true
          return save(`Paused for direction: the goal ${seen.goal} wake has no confirmed completed reply. It will not be repeated. Inspect main and reply there to continue.`)
        }
        return save(seen.blocked ? `Goal ${seen.goal}: ${seen.blocked}`
          : `Goal ${seen.goal}: waiting for the keeper turn's recorded reply; no duplicate wake will be sent.`, at + 10000)
      }
    }
    const stop = runStop(seen.run, record, at)
    if (stop) {
      record.paused = true
      return save(stop)
    }
    if (seen.blocked) {
      // Relentless persists each observation to detect a clock rollback
      // across restarts and account for time against the run budget.
      if (seen.run || !record.waiting || record.note !== note) record.quietSince = at
      if (!seen.run) record.waiting = true
      const result = await save(note, at + 10000)
      return seen.refill ? { ...result, refill: seen } : result
    }
    // A confirmed final answer leaves an owner goal ready for a quicker
    // handoff. Keep the conservative fallback for unknown or provisional turns.
    // Research explicitly requests a read-only handoff. Repeating the normal
    // settling period for dispatch, synthesis and audit would add 90s of idle.
    const quiet = seen.run?.research && !seen.hold && !seen.capacity ? 5000 : 30000
    const due = seen.finishedAt || seen.hold || seen.run ? Math.max(record.quietSince, seen.finishedAt ?? 0, record.capacitySince?.at ?? 0) + quiet : record.quietSince + GOAL_QUIET_MS
    if (seen.hold && at < due) return save(`Goal ${seen.goal}: ${seen.hold}`, due)
    if (at < due && seen.capacity) return save(`Goal ${seen.goal} has independent work for ${seen.capacity.agent}. Checking availability again after 30 quiet seconds.`, due)
    if (at < due) return save(`Goal ${seen.goal} is open. Checking again after ${seen.finishedAt || seen.run ? `${quiet / 1000} quiet seconds` : "five quiet minutes"}.`, due)
    // Offer this batch once before waking Main. A successful start changes
    // the next ticket. Without capacity Main takes over on the next sweep.
    if (seen.discovery && record.run && record.run.discovery !== seen.discovery) {
      record.run.discovery = seen.discovery
      return { ...await save(`Goal ${seen.goal} · Looking for available research agents.`, at + 10000), refill: seen }
    }
    const pending = { ...seen.review && { review: seen.review }, ...seen.capacity && { capacity: seen.capacity.key, agent: seen.capacity.agent, milestone: seen.capacity.milestone, criterion: seen.capacity.criterion, idleMs: at - record.capacitySince.at }, id: randomUUID(), messageID: makeMessageID(), sessionID: seen.sessionID, at, status: "reserved" }
    record.pending = pending
    await store.records("goal-keeper-wakes").publish(`${pending.id}.json`, { ...pending, goal: seen.goal, generation: seen.generation })
    // Each wake's record is read only until it settles: ones nothing wrote for STALE_MS go (src/stale-files.js).
    await evictStale(path.join(store.directory, "goal-keeper-wakes"), { keep: [`${pending.id}.json`], now: at })
    await save(`Goal ${seen.goal}: a keeper wake is reserved; its outcome will be recorded.`, at + 10000)
    return { record, seen, pending, due: at + 10000 }
  })
  if (!attempt.pending) return attempt
  // Re-read presence, asks, status and source after reserving, before sending.
  // A failed observation before dispatch is safe to retry. A dispatch with an
  // unknown result must instead keep its reservation to prevent a duplicate.
  const final = await Promise.resolve().then(() => inspect(attempt.record)).catch(() => undefined)
  const allowed = await store.withStoreLock(async () => {
    const current = await readKeeper(store)
    if (current?.pending?.id !== attempt.pending.id) return false
    // A child can finish between reservation and dispatch. Keep that usage
    // even if it cancels this wake and the next sweep cannot see the reply.
    const changed = final?.run && JSON.stringify(current.run) !== JSON.stringify(attempt.record.run)
    if (!changed && final?.usage && current.run?.id === final.run.id) recordUsage(current.run, final.usage)
    const stop = runStop(final?.run, current, now())
    if (!final || changed || final.blocked || final.direction || stop
      || final.review?.key !== attempt.pending.review?.key || final.review?.agent !== attempt.pending.review?.agent
      || final.capacity?.key !== attempt.pending.capacity || final.capacity?.agent !== attempt.pending.agent || final.generation !== attempt.seen.generation || final.source !== attempt.seen.source
      || !await Promise.resolve().then(() => validate(final)).catch(() => false)) {
      await store.records("goal-keeper").write(file, { ...current, pending: null, quietSince: now(),
        ...stop && { paused: true, attention: true },
        note: stop ?? `Goal ${attempt.seen.goal}: activity changed before its keeper wake; it waits for a fresh idle observation.` })
      return false
    }
    if (final.run) {
      current.run.used++
      recordRunEvent(current.run, now(), final.review ? `${final.goal} · Requested final verification from ${final.review.agent}.`
        : final.urgent ? `${final.goal} · Asked Main to handle urgent team mail.`
        : `${final.goal} · ${final.capacity ? "Checked available team capacity." : final.strategy}`)
      await store.records("goal-keeper").write(file, current)
    }
    return true
  })
  if (!allowed) return { due: now() + 10000 }
  const reply = await Promise.resolve().then(() => dispatch(attempt.pending, final)).catch(() => undefined)
  const outcome = reply?.error ? "refused" : reply && typeof reply === "object" && (!attempt.pending.review || reply.child) ? "sent" : "uncertain"
  await store.withStoreLock(async () => {
    const wakes = store.records("goal-keeper-wakes")
    await wakes.write(`${attempt.pending.id}.json`, { ...await wakes.read(`${attempt.pending.id}.json`), status: outcome, settledAt: now() })
    const current = await readKeeper(store)
    if (current?.pending?.id !== attempt.pending.id) return
    await store.records("goal-keeper").write(file, { ...current, ...attempt.pending.capacity && { lastCapacity: attempt.pending.capacity }, pending: { ...current.pending, status: outcome, ...attempt.pending.review && reply?.child && { child: reply.child } },
      paused: outcome !== "sent", attention: outcome !== "sent", note: outcome === "sent" && attempt.pending.review ? `Independent verification by ${attempt.pending.review.agent} in progress.`
        : outcome === "sent" ? `Goal ${current.goal}: the keeper asked main to continue or report its blocker.`
        : `Paused for direction: goal ${current.goal}'s keeper wake was ${outcome}. It will not be repeated; inspect main and reply there to continue.` })
  })
  return { due: now() + 10000, outcome }
}
