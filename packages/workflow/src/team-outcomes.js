import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { readTiming } from "./timing-log.js"
import { TASK_KINDS } from "./task-profiles.js"
import { learnedKey, modelIdentity } from "./model-identity.js"
import { ranExtend } from "./thinking-continuity.js"
import { reviewRoundsUsed } from "./team-review-refunds.js"

// How each finished coding task went, kept once per task (outcomes/<task id>.json) so team stats and
// main's capability card learn which model and profile suit which work: its model, effort and
// profile, tier and kind of work, time, tokens (output and thinking) from the timing log, review
// rounds and how it ended. Written for tasks that ended since the last pass, which the root runs as
// tasks end and team stats runs in full; plain counts and medians, no model. Each pass also adds its
// outcomes to the team's record (learned/outcomes.json): the KEPT newest outcomes, cut to what
// learnedModels reads, which is all a launch reads for main's capability card. A library, not a plugin.

// A pass looks at tasks that ended in the last RECENT_DAYS, newest first, at most BATCH of them, and
// reads at most LOG_DAYS of the timing log for their tokens.
const RECENT_DAYS = 30
const BATCH = 60
const LOG_DAYS = 7
const DAY = 86400000
// The newest outcomes the team's record keeps: those readOutcomes reads by default.
const KEPT = 500
// Gathering looks at this many files at a time and lets the event loop run between them, so a long
// history never holds it, and a signal stops it between them.
const CHUNK = 64
// A model's record by profile counts once it has this many finished tasks of the profile.
export const MIN_SAMPLES = 5
// A model's speed is measured over its newest requests in this many outcomes.
const SPEED_OUTCOMES = 20

/**
 * Records the outcome of each task that ended recently and has none yet, and adds them to the team's
 * record, built first from every recorded outcome when there is none; resolves how many it recorded.
 * signal stops its gathering; once gathered, its few writes finish.
 */
export async function recordOutcomes(store, { now = Date.now(), signal } = {}) {
  const known = new Set(await names(store, "outcomes"))
  if (known.size && !await readLearned(store)) await rebuildLearned(store, signal)
  const ended = await chunked((await names(store, "archive")).filter((name) => !known.has(name)), signal,
    async (name) => ({ name, at: (await stat(path.join(store.directory, "archive", name)).catch(() => undefined))?.mtimeMs }))
  const recent = ended.filter((item) => item.at && now - item.at <= RECENT_DAYS * DAY).sort((left, right) => right.at - left.at).slice(0, BATCH)
  // The archive's write is the task's last transition: when it ended.
  const tasks = (await chunked(recent, signal, async (item) => ({ endedAt: Math.round(item.at), task: await store.task(item.name.slice(0, -5)).catch(() => undefined) })))
    .filter((item) => item.task?.snapshot)
  if (!tasks.length) return 0
  const newest = Math.max(...tasks.map((item) => item.endedAt))
  const oldest = Math.min(...tasks.map((item) => item.task.createdAt))
  const entries = await readTiming(store.workspace, { days: Math.min(LOG_DAYS, Math.ceil((newest - oldest) / DAY) + 1), now: newest, signal,
    keep: (entry) => entry.kind === "model" && typeof entry.session === "string" }).catch((error) => { if (signal?.aborted) throw error; return [] })
  const sessions = Object.groupBy(entries, (entry) => entry.session)
  const outcomes = await chunked(tasks, signal, (item) => outcomeOf(store, item.task, item.endedAt, sessions))
  // The record first: a pass that stops before an outcome below is written records it again.
  await keepLearned(store, outcomes)
  for (const outcome of outcomes) await store.records("outcomes").write(`${outcome.taskID}.json`, outcome)
  return outcomes.length
}

/** Records what ended and rebuilds the team's record from every recorded outcome (nurelcode team stats); resolves readOutcomes. */
export async function refreshOutcomes(store, { now = Date.now() } = {}) {
  await recordOutcomes(store, { now }).catch(() => 0)
  const outcomes = await readOutcomes(store)
  await keepLearned(store, outcomes, { replace: true }).catch(() => undefined)
  return outcomes
}

async function outcomeOf(store, task, endedAt, sessions) {
  const work = task.snapshot.work
  const read = (folder, name) => store.records(folder).read(name).catch(() => undefined)
  const [tier, budget, plan, reviews] = await Promise.all([read("test-tiers", `${task.id}.json`), read("budgets", `${task.id}.json`),
    work?.kind === "plan" ? read("plans", `${task.id}.json`) : undefined, Promise.all((task.reviewHistory ?? []).map((id) => read("reviews", `${id}.json`)))])
  const outcome = task.state === "cancelled" && plan ? "planned" : task.state
  // What ran, whatever it was called (src/model-identity.js), as the task froze it: a record of one
  // model is never another's that took its name.
  const identity = frozenIdentity(task.snapshot.model)
  return { version: 1, taskID: task.id, agent: task.agent, model: task.snapshot.model.reference, ...(identity ? { identity } : {}), kind: work?.kind ?? TASK_KINDS[0], profile: work?.profile ?? null,
    ...await specialtyResult(task, sessions[task.sessionID], read),
    profileBy: work?.by ?? null, ...(work?.adaptive ? { adaptive: true } : {}), effort: task.snapshot.effort ?? null, raised: budget?.effort ?? null, tier: tier?.tier ?? work?.tier ?? null, domain: work?.domain ?? null,
    createdAt: task.createdAt, startedAt: task.startedAt ?? null, endedAt, minutes: round((endedAt - (task.startedAt ?? task.createdAt)) / 60000),
    requests: task.counters.modelRequests, toolCalls: task.counters.toolCalls, reviewRounds: reviewRoundsUsed(task), outcome, success: ["merged", "planned"].includes(outcome),
    usage: [...task.sessionID ? [usageOf(sessions[task.sessionID], "coder", task.snapshot.model.reference, identity)] : [],
      ...reviews.filter((review) => review?.sessionID).map((review) => usageOf(sessions[review.sessionID], "reviewer", review.reviewer?.snapshot?.model?.reference ?? null,
        review.reviewer?.snapshot?.model ? frozenIdentity(review.reviewer.snapshot.model) : undefined))].filter(Boolean) }
}

// A role can change engines between calls. Never give the first model credit for a
// different one's work, or interpret a user cancellation as a failed implementation.
export async function specialtyResult(task, requests, read) {
  const route = task.snapshot.routing
  if (!route?.identity || !route.specialties?.length || task.snapshot.work?.kind === "plan" || task.state === "cancelled") return {}
  if (route.engine && (!requests?.length || requests.some((entry) => {
    const last = Array.isArray(entry.gateway?.attempts) && entry.gateway.attempts.at(-1)
    return !last?.matched || last.dispatched !== "true" || last.model !== route.engine || (last.served?.alias && last.served.alias !== route.engine)
  }))) return {}
  const checks = await Promise.all((task.reviewHistory ?? []).map((id) => read(`review-checks/${id}`, "test.json")))
  const attempts = checks.filter((check) => check?.taskID === task.id && check.plan?.run !== "skip")
    .flatMap((check) => [check, ...(Array.isArray(check.previousAttempts) ? check.previousAttempts : [])])
  const failed = attempts.filter((attempt) => attempt?.status === "failed").length
  // A timeout or broken runner alone is not evidence about the coder's skill.
  if (task.state !== "merged" && !reviewRoundsUsed(task) && !failed) return {}
  return { specialties: route.specialties, specialtyModel: route.identity, failedChecks: failed,
    firstPass: task.state === "merged" && Boolean(task.reviewHistory?.length) && reviewRoundsUsed(task) === 0 && failed === 0 }
}

// The identity of the model a task or review froze ({ provider, alias }).
function frozenIdentity(frozen) {
  return frozen?.provider?.models ? modelIdentity(frozen.provider, frozen.provider.models[frozen.alias]) : undefined
}

// A session's requests in the timing log: their output and thinking tokens, the output that streamed
// with the time it took, which gives the model's speed, and how many replies its gateway ran in extend
// mode (extended), so success with and without server-side thinking continuity can be compared
// (src/context-strategy.js).
function usageOf(entries, role, model, identity) {
  if (!entries?.length) return undefined
  const sum = (list, read) => list.reduce((total, entry) => total + (Number.isFinite(read(entry)) ? read(entry) : 0), 0)
  // Older logs only have first output. A retry's first output is relative to its own send.
  const span = (entry) => entry.outputMs ?? entry.ms - (entry.attemptOffsetMs ?? 0) - entry.firstOutputMs
  const streamed = entries.filter((entry) => !entry.burst && entry.outputTokens > 0 && Number.isFinite(span(entry)) && span(entry) > 0)
  const counted = entries.filter((entry) => Number.isSafeInteger(entry.outputTokens) && entry.outputTokens >= 0)
  const measured = counted.filter((entry) => Number.isSafeInteger(entry.reasoningTokens) && entry.reasoningTokens >= 0
    && entry.reasoningTokens <= entry.outputTokens)
  const extended = entries.filter((entry) => ranExtend(entry.thinking)).length
  return { role, model, ...(identity ? { identity } : {}), requests: entries.length,
    outputRequests: counted.length, output: counted.length ? sum(counted, (entry) => entry.outputTokens) : null,
    thinking: measured.length ? sum(measured, (entry) => entry.reasoningTokens) : null,
    thinkingRequests: measured.length, measuredOutput: sum(measured, (entry) => entry.outputTokens),
    streamedOutput: sum(streamed, (entry) => entry.outputTokens), outputMs: Math.round(sum(streamed, span)), ...(extended ? { extended } : {}) }
}

/** The recorded outcomes, newest first; a damaged record is skipped. signal stops the reading. */
export async function readOutcomes(store, { limit = KEPT, signal } = {}) {
  const records = await chunked(await names(store, "outcomes"), signal, (name) => store.records("outcomes").read(name).catch(() => undefined))
  return records.filter((record) => record?.version === 1 && typeof record.model === "string" && Number.isSafeInteger(record.endedAt))
    .sort(newestFirst).slice(0, limit)
}

/**
 * What the team learned per model: its speed (output tokens a second while streaming, over its newest
 * outcomes) and, for each profile it finished at least MIN_SAMPLES coding tasks of, the tasks, median
 * minutes, median review rounds and the share that succeeded (merged, or a plan delivered). Each model
 * is keyed by its identity (learnedKey): an outcome recorded before identities counts for the model its
 * reference names in registry while no other model has taken that name since (served.replaced), and
 * otherwise stays under its reference, which no lookup reads (src/model-identity.js learnedFor).
 */
export function learnedModels(outcomes, registry) {
  const keyOf = (item) => item.identity ? learnedKey(item.identity) : legacyKey(registry, item.model)
  const usage = outcomes.flatMap((outcome) => outcome.usage ?? []).filter((item) => item.model && item.outputMs > 0).map((item) => ({ ...item, key: keyOf(item) }))
  const keyed = outcomes.map((outcome) => ({ ...outcome, key: keyOf(outcome) }))
  const models = [...new Set([...keyed.map((outcome) => outcome.key), ...usage.map((item) => item.key)])].sort()
  return Object.fromEntries(models.flatMap((model) => {
    const measured = usage.filter((item) => item.key === model).slice(0, SPEED_OUTCOMES)
    const output = measured.reduce((total, item) => total + item.streamedOutput, 0)
    const time = measured.reduce((total, item) => total + item.outputMs, 0)
    const profiles = Object.fromEntries(Object.entries(Object.groupBy(keyed.filter((outcome) => outcome.key === model && outcome.profile), (outcome) => outcome.profile))
      .filter(([, list]) => list.length >= MIN_SAMPLES).map(([profile, list]) => [profile, summary(list)]))
    const learned = { ...(time > 0 ? { speed: Math.round(output / time * 1000) } : {}), ...(Object.keys(profiles).length ? { profiles } : {}) }
    return Object.keys(learned).length ? [[model, learned]] : []
  }))
}

// Where an outcome without an identity counts: the model its reference names, unless another model
// has taken that name since.
function legacyKey(registry, reference) {
  const split = reference?.indexOf("/") ?? -1
  const provider = registry?.providers?.[reference.slice(0, split)]
  const model = split > 0 ? provider?.models?.[reference.slice(split + 1)] : undefined
  const identity = model && !model.served?.replaced ? modelIdentity(provider, model) : undefined
  return identity ? learnedKey(identity) : reference
}

/** Outcomes by model and profile, for team stats: every pair with at least one finished task. */
export function outcomeTable(outcomes) {
  return Object.entries(Object.groupBy(outcomes, (outcome) => `${outcome.model}\u0000${outcome.profile ?? "-"}`)).map(([key, list]) => {
    const coder = list.flatMap((outcome) => (outcome.usage ?? []).filter((item) => item.role === "coder"))
    return { model: key.split("\u0000")[0], profile: key.split("\u0000")[1], ...summary(list),
      output: median(coder.filter((item) => item.outputRequests === undefined || item.outputRequests === item.requests).map((item) => item.output)),
      thinking: median(coder.filter((item) => item.thinkingRequests === undefined || item.thinkingRequests === item.requests).map((item) => item.thinking)) }
  }).sort((left, right) => left.model.localeCompare(right.model) || left.profile.localeCompare(right.profile))
}

/** The effectiveness section of nurelcode team stats. */
export function formatOutcomes(rows) {
  if (!rows.length) return []
  const number = (value) => value === null ? "-" : value.toLocaleString("en-US")
  return ["Effectiveness by model and profile (finished tasks; medians per task):",
    `  ${"model".padEnd(32)}${"profile".padEnd(10)}${"tasks".padStart(6)}${"ok".padStart(6)}${"min".padStart(7)}${"rounds".padStart(8)}${"output".padStart(9)}${"thinking".padStart(10)}`,
    ...rows.map((row) => `  ${row.model.slice(0, 31).padEnd(32)}${row.profile.padEnd(10)}${String(row.tasks).padStart(6)}${`${row.success}%`.padStart(6)}${number(row.minutes).padStart(7)}${number(row.rounds).padStart(8)}${number(row.output).padStart(9)}${number(row.thinking).padStart(10)}`),
    "ok: merged, or a plan delivered. output and thinking: the coder's tokens. A profile of - is a task started before profiles.", ""]
}

/**
 * The team's record for main's capability card at launch (learnedModels): one read of the record that
 * passes keep (recordOutcomes). Without one yet it is built from the recorded outcomes, a chunk at a
 * time. undefined without a store, or once timeoutMs passes, which stops that build too, so a launch
 * is never held up and leaves no work behind.
 */
export async function launchRecord(workspace, { timeoutMs = 1500, registry } = {}) {
  const { existingStore } = await import("./live-config.js")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const gaveUp = new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }))
  const work = (async () => {
    const store = await existingStore(workspace)
    if (!store || controller.signal.aborted) return undefined
    const learned = await readLearned(store)
    if (controller.signal.aborted) return undefined
    return learnedModels(learned ?? await rebuildLearned(store, controller.signal), registry)
  })()
  return Promise.race([work.catch(() => undefined), gaveUp]).finally(() => {
    clearTimeout(timer)
    controller.abort()
  })
}

// The team's record: its outcomes, newest first, or undefined without a usable one.
export async function readLearned(store) {
  const saved = await store.records("learned").read("outcomes.json").catch(() => undefined)
  return saved?.version === 1 && Array.isArray(saved.outcomes) ? saved.outcomes : undefined
}

async function rebuildLearned(store, signal) {
  return keepLearned(store, await readOutcomes(store, { signal }), { replace: true, signal })
}

// Adds outcomes to the team's record, keeping the KEPT newest, each cut to what learnedModels reads;
// replace builds it from them alone. Under the store lock, so passes in two processes both count; a
// signal aborted by the time it holds the lock writes nothing.
function keepLearned(store, outcomes, { replace = false, signal } = {}) {
  signal?.throwIfAborted()
  return store.withStoreLock(async () => {
    signal?.throwIfAborted()
    const added = outcomes.map((outcome) => ({ taskID: outcome.taskID, endedAt: outcome.endedAt, model: outcome.model, ...(outcome.identity ? { identity: outcome.identity } : {}), profile: outcome.profile,
      ...(outcome.specialtyModel ? { specialties: outcome.specialties, specialtyModel: outcome.specialtyModel,
        firstPass: outcome.firstPass, failedChecks: outcome.failedChecks, output: outcome.usage?.find((item) => item.role === "coder" && item.outputRequests === item.requests)?.output } : {}),
      success: outcome.success, minutes: outcome.minutes, reviewRounds: outcome.reviewRounds,
      usage: (outcome.usage ?? []).map((item) => ({ model: item.model, ...(item.identity ? { identity: item.identity } : {}), streamedOutput: item.streamedOutput, outputMs: item.outputMs })) }))
    const kept = [...new Map([...(replace ? [] : await readLearned(store) ?? []), ...added].map((outcome) => [outcome.taskID, outcome])).values()]
      .sort(newestFirst).slice(0, KEPT)
    await store.records("learned").write("outcomes.json", { version: 1, outcomes: kept })
    return kept
  })
}

// Maps items CHUNK at a time, letting the event loop run before each chunk; signal stops it there.
async function chunked(items, signal, map) {
  const results = []
  // Files already opened can outlive a launch timeout. Keep cancellable batches small.
  const size = signal ? 8 : CHUNK
  for (let start = 0; start < items.length; start += size) {
    await timers.setImmediate(undefined, { signal })
    signal?.throwIfAborted()
    results.push(...await Promise.all(items.slice(start, start + size).map(map)))
  }
  return results
}

// Newest first; outcomes that ended in the same millisecond in task order, so the record and the
// outcomes it is cut from list them alike.
const newestFirst = (left, right) => right.endedAt - left.endedAt || left.taskID.localeCompare(right.taskID)

function summary(list) {
  return { tasks: list.length, success: Math.round(list.filter((outcome) => outcome.success).length / list.length * 100),
    minutes: median(list.map((outcome) => outcome.minutes)), rounds: median(list.map((outcome) => outcome.reviewRounds)) }
}

function median(values) {
  const numbers = values.filter(Number.isFinite).toSorted((left, right) => left - right)
  if (!numbers.length) return null
  const middle = Math.floor(numbers.length / 2)
  return round(numbers.length % 2 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2)
}

const round = (value) => Math.round(value * 10) / 10

const names = (store, folder) => readdir(path.join(store.directory, folder)).then((list) => list.filter((name) => /^task-[a-f0-9]{32}\.json$/.test(name)), () => [])
