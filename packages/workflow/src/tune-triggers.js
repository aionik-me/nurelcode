import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { HOST, alive, isLocal, withLock } from "./lock.js"
import { describeIdentity, modelIdentity } from "./model-identity.js"
import { lookupModel, referenceModel, tuningFolder, tuningHistory } from "./tuning.js"

// When nurelcode tune is suggested: a model the team starts to use (a new model or server, or another
// model serving a gateway role), a change model sync records (src/model-sync.js model-changes.jsonl:
// another model under a name a role uses, or the same model thinking or reading images differently
// now; a rename keeps the model and its overlay), or rough results in what NurelCode already
// records about a model (its coding tasks' outcomes, src/team-outcomes.js, and the timing log's
// requests, tool calls and guard events, src/timing-log.js). A trigger only records a suggestion,
// which main hears of once in a note and the user sees as a notice; tuning itself runs when the user
// runs nurelcode tune, or while nothing runs when the idle policy says so (settings.idle "run"; the
// default "suggest" only suggests). A library, not a plugin.

/**
 * The thresholds of rough results, in one place, each with its reason. A model's numbers count from
 * its last tune on, or from when it took over its name, so results a tune answered, or another model
 * produced, never suggest it.
 */
export const TUNE_THRESHOLDS = {
  // The days of outcomes and timing log a check reads: recent enough to describe how the model and
  // its overlay work now.
  days: 7,
  // Finished coding tasks a model needs before its success rate means anything; the capability card
  // waits for as many (src/team-outcomes.js MIN_SAMPLES).
  minTasks: 5,
  // A model whose tasks merge (or deliver their plan) less often than this fails at something its
  // guidance could change; the team's usual rate on working setups is well above it.
  successBelow: 0.6,
  // Requests a model needs before a rate per request counts, so one bad session is not a trend.
  minRequests: 40,
  // Guard trips per 100 requests: thinking watchdog trips, tool calls written as text (made native
  // or not) and repeat-call reminders. Each is the model working against NurelCode's protocol; a
  // model that knows it trips a guard about once in a hundred requests or less.
  guardsPer100: 5,
  // Tool calls needed before their error rate counts.
  minToolCalls: 40,
  // The share of tool calls that ended in an error: bad arguments, refused calls and the retries
  // validation forces. Some errors are normal exploration; more than this is a model that does not
  // know how the tools want to be called.
  toolErrorRate: 0.15,
  // Replies cut off at their output limit per 100 requests: thinking or writing that ran out of room
  // before acting, which guidance about thinking briefly and acting can change.
  cutOffsPer100: 3,
}

// The idle policy: "suggest" records suggestions only; "run" also tunes a suggested model while
// nothing runs in NurelCode. The user asked for tuning "as needed", so suggesting is the default.
export const IDLE_POLICIES = ["suggest", "run"]
export const TUNE_SETTINGS = { idle: "suggest" }

const stateFile = (registryFile) => path.join(tuningFolder(registryFile), "state.json")
const changesFile = (registryFile) => path.join(path.dirname(registryFile), "model-changes.jsonl")
const settingsFile = (registryFile) => path.join(tuningFolder(registryFile), "settings.json")

/** The tune settings as saved beside the registry, over their defaults. */
export async function readTuneSettings(registryFile) {
  const saved = await readJSON(settingsFile(registryFile)).catch(() => undefined)
  return { ...TUNE_SETTINGS, ...IDLE_POLICIES.includes(saved?.idle) ? { idle: saved.idle } : {} }
}

/** Saves the idle policy (nurelcode tune set --idle suggest|run). */
export async function writeTuneSettings(registryFile, { idle }) {
  if (!IDLE_POLICIES.includes(idle)) throw new Error(`Use --idle ${IDLE_POLICIES.join(" or ")}: suggest records suggestions only, run also tunes a suggested model while nothing runs`)
  await mkdir(tuningFolder(registryFile), { recursive: true, mode: 0o700 })
  await writeJSON(settingsFile(registryFile), { version: 1, idle })
  return readTuneSettings(registryFile)
}

/**
 * The models the registry's roles run, by identity (src/model-identity.js modelIdentity): the
 * references that run each, the roles it serves (main, coder, reviewer) and whether a gateway role serves it.
 */
export function roleModels(registry) {
  const uses = [[registry.main, "main"], ...Object.values(registry.specialists).filter((item) => item.enabled && item.kind === "agent" && item.model && ["coder", "reviewer"].includes(item.role ?? "reviewer"))
    .map((item) => [item.model, item.role ?? "reviewer"])]
  return uses.filter(([reference]) => reference).reduce((models, [reference, role]) => {
    const selected = lookupModel(registry, reference)
    const model = selected && modelIdentity(selected.provider, selected.model)
    if (!model) return models
    const known = models.get(model) ?? { model, references: [], roles: [], gateway: false }
    return models.set(model, { ...known, references: [...new Set([...known.references, reference])], roles: [...new Set([...known.roles, role])],
      gateway: known.gateway || Boolean(selected.provider.kind === "nurel" && selected.model.gateway?.role) })
  }, new Map())
}

/**
 * Suggestions for models the roles run that were not run before (state.known) under a reference no
 * role used before (state.references). The first check only learns what runs, so a model in use before
 * tune mode existed is not new; neither is one whose identity model sync records for the first time
 * under a reference already in use, as another model taking over a server's reference is model
 * sync's change record (changeTriggers). A new model a gateway role serves is a switch (cause
 * model-switch) under any reference; any other, a new model.
 */
export function connectTriggers(registry, state = {}) {
  const models = roleModels(registry)
  const references = [...new Set([...models.values()].flatMap((item) => item.references))].sort()
  if (!Array.isArray(state.known)) return { known: [...models.keys()].sort(), references, suggestions: [] }
  const used = Array.isArray(state.references) ? state.references : references
  const fresh = [...models.values()].filter((item) => !state.known.includes(item.model) && (item.gateway || item.references.some((reference) => !used.includes(reference))))
  return { known: [...new Set([...state.known, ...models.keys()])].sort(), references: [...new Set([...used, ...references])].sort(), suggestions: fresh.map((item) => ({ model: item.model, roles: item.roles,
    cause: item.gateway ? "model-switch" : "new-model", reasons: [item.gateway ? `it now serves ${item.references.join(", ")}` : `the team started using it (${item.references.join(", ")})`] })) }
}

/**
 * The model an outcome belongs to: the identity its task froze, else, for one recorded before
 * identities, the model its reference names, unless another model took that name over since.
 */
export function outcomeModel(registry, outcome) {
  if (outcome.identity) return outcome.identity
  const selected = lookupModel(registry, outcome.model)
  return selected && !selected.model.served?.replaced ? modelIdentity(selected.provider, selected.model) : undefined
}

/**
 * Rough results per model the roles run, from outcomes (src/team-outcomes.js) and timing log entries
 * (src/timing-log.js) after the moment its results count from (since, by model: its last tune, or
 * when it took over its name): its numbers and the thresholds they cross, as a suggestion's reasons.
 * A model below every threshold, or without enough to judge, has no reasons.
 */
export function roughResults(registry, { outcomes = [], entries = [], since = {} }) {
  const models = roleModels(registry)
  const sessions = new Map(entries.filter((entry) => entry.kind === "model" && entry.session && entry.reference).map((entry) => [entry.session, referenceModel(registry, entry.reference)]))
  return [...models.values()].map((item) => {
    const after = (at) => at > (since[item.model] ?? 0)
    const tasks = outcomes.filter((outcome) => after(outcome.endedAt) && outcomeModel(registry, outcome) === item.model)
    const mine = entries.filter((entry) => after(entry.at) && (entry.reference ? referenceModel(registry, entry.reference) === item.model : sessions.get(entry.session) === item.model))
    const requests = mine.filter((entry) => entry.kind === "model")
    const guards = mine.filter((entry) => entry.kind === "guard" && ["thinking:reissued", "thinking:reported", "tool-call:recovered", "tool-call:unrecovered", "repeat:reminded", "approach:advised"].includes(`${entry.guard}:${entry.outcome}`))
    const calls = mine.filter((entry) => entry.kind === "tool")
    const metrics = { tasks: tasks.length, succeeded: tasks.filter((outcome) => outcome.success).length, requests: requests.length, guards: guards.length,
      cutOffs: requests.filter((entry) => entry.finish === "length").length, toolCalls: calls.length, toolErrors: calls.filter((entry) => entry.outcome === "error").length,
      byGuard: Object.fromEntries(Object.entries(Object.groupBy(guards, (entry) => `${entry.guard}:${entry.outcome}`)).map(([key, list]) => [key, list.length])) }
    const per100 = (count) => Math.round(count / metrics.requests * 1000) / 10
    const reasons = [
      metrics.tasks >= TUNE_THRESHOLDS.minTasks && metrics.succeeded / metrics.tasks < TUNE_THRESHOLDS.successBelow
        && `${metrics.succeeded} of ${metrics.tasks} coding tasks succeeded (below ${TUNE_THRESHOLDS.successBelow * 100}%)`,
      metrics.requests >= TUNE_THRESHOLDS.minRequests && per100(metrics.guards) > TUNE_THRESHOLDS.guardsPer100
        && `${per100(metrics.guards)} guard trips per 100 requests (above ${TUNE_THRESHOLDS.guardsPer100}: ${Object.entries(metrics.byGuard).map(([key, count]) => `${key} ${count}`).join(", ")})`,
      metrics.requests >= TUNE_THRESHOLDS.minRequests && per100(metrics.cutOffs) > TUNE_THRESHOLDS.cutOffsPer100
        && `${per100(metrics.cutOffs)} replies cut off at their output limit per 100 requests (above ${TUNE_THRESHOLDS.cutOffsPer100})`,
      metrics.toolCalls >= TUNE_THRESHOLDS.minToolCalls && metrics.toolErrors / metrics.toolCalls > TUNE_THRESHOLDS.toolErrorRate
        && `${Math.round(metrics.toolErrors / metrics.toolCalls * 100)}% of tool calls ended in an error (above ${TUNE_THRESHOLDS.toolErrorRate * 100}%)`,
    ].filter(Boolean)
    return { model: item.model, roles: item.roles, metrics, reasons }
  })
}

/**
 * The suggestions and what the triggers know, as saved beside the registry: the models known to run
 * (known), when each model's rough results count from (since: its last tune, or when it took over its
 * name) and the newest model-sync change record read (changesRead).
 */
export async function readTuneState(registryFile) {
  const saved = await readJSON(stateFile(registryFile)).catch(() => undefined)
  return { known: Array.isArray(saved?.known) ? saved.known : undefined, ...Array.isArray(saved?.references) ? { references: saved.references } : {}, suggestions: saved?.suggestions && typeof saved.suggestions === "object" ? saved.suggestions : {},
    since: saved?.since && typeof saved.since === "object" ? saved.since : {}, ...typeof saved?.changesRead === "string" ? { changesRead: saved.changesRead } : {},
    ...saved?.running && Number.isSafeInteger(saved.running.pid) ? { running: saved.running } : {}, ...Number.isSafeInteger(saved?.heard) ? { heard: saved.heard } : {} }
}

/**
 * Changes the saved state under its lock: change(state) returns the next one, and what the change
 * resolves is what change put in `result`. Concurrent processes (the launcher, the runtime's note,
 * a tune) each see the other's writes.
 */
export async function updateTuneState(registryFile, change) {
  await mkdir(tuningFolder(registryFile), { recursive: true, mode: 0o700 })
  return withLock(`${stateFile(registryFile)}.lock`, async () => {
    const next = await change(await readTuneState(registryFile))
    await writeJSON(stateFile(registryFile), { version: 1, known: next.state.known, references: next.state.references, suggestions: next.state.suggestions, since: next.state.since, changesRead: next.state.changesRead,
      running: next.state.running, heard: next.state.heard })
    return next.result
  }, { operation: "tune-state" })
}

/**
 * Records suggestions: one per model, kept until a tune runs for it. A model already suggested keeps
 * its suggestion (and whether main and the user heard of it), with the newest reasons. Resolves the
 * suggestions that are new.
 */
export async function recordSuggestions(registryFile, { suggestions = [], known, references, since = {}, changesRead, now = Date.now() }) {
  return updateTuneState(registryFile, (state) => {
    const added = suggestions.filter((item) => !state.suggestions[item.model])
    const kept = Object.fromEntries(suggestions.map((item) => [item.model, { ...state.suggestions[item.model] ?? { at: now }, model: item.model, cause: state.suggestions[item.model]?.cause ?? item.cause,
      roles: item.roles, reasons: item.reasons }]))
    return { state: { ...state, known: known ?? state.known, references: references ?? state.references, suggestions: { ...state.suggestions, ...kept }, since: { ...state.since, ...since }, changesRead: changesRead ?? state.changesRead },
      result: added.map((item) => ({ ...kept[item.model] })) }
  })
}

/** Marks suggestions told (main's note) or notified (the user's notice) at now. */
export async function markSuggestions(registryFile, models, mark, now = Date.now()) {
  return updateTuneState(registryFile, (state) => ({ state: { ...state, suggestions: Object.fromEntries(Object.entries(state.suggestions)
    .map(([model, item]) => [model, models.includes(model) ? { ...item, [mark]: now } : item])) }, result: undefined }))
}

/** A tune ran for model: its suggestion goes, and its rough results count from now on. */
export async function clearSuggestion(registryFile, model, now = Date.now()) {
  return updateTuneState(registryFile, (state) => ({ state: { ...state, suggestions: Object.fromEntries(Object.entries(state.suggestions).filter(([key]) => key !== model)),
    since: { ...state.since, [model]: now } }, result: undefined }))
}

/**
 * The tune that runs now, if a living process runs one: { pid, host, model, at }. One tune runs at a
 * time, so idle tunes never pile up on the servers the user's work needs.
 */
export async function runningTune(registryFile) {
  const running = (await readTuneState(registryFile)).running
  return running && alive(running.pid, running.host) ? running : undefined
}

/**
 * Marks a tune of model as running in this process, unless a living one runs (resolved then, and
 * nothing is marked); endTune clears the mark.
 */
export async function startTune(registryFile, model, now = Date.now()) {
  return updateTuneState(registryFile, (state) => state.running && alive(state.running.pid, state.running.host)
    ? { state, result: state.running } : { state: { ...state, running: { pid: process.pid, host: HOST, model, at: now } }, result: undefined })
}

export async function endTune(registryFile) {
  return updateTuneState(registryFile, (state) => ({ state: { ...state, running: isLocal(state.running) ? undefined : state.running }, result: undefined }))
}

/**
 * A short notice for each overlay adopted since the user last heard (a tune the idle policy ran in the
 * background prints to no one), with its undo; marks them heard. The first call only marks, so
 * earlier adoptions are not said again; markOnly marks without saying (the command that adopted one
 * has just said so). Writes only when something is new.
 */
export async function adoptionNotices(registryFile, { markOnly = false, now = Date.now() } = {}) {
  const heard = (await readTuneState(registryFile)).heard
  const recent = heard === undefined ? [] : (await tuningHistory(registryFile)).filter((entry) => entry.at > heard)
  const fresh = recent.filter((entry) => ["adopted", "held"].includes(entry.event)
    && !recent.some((other) => other.event === "probed" && other.model === entry.model && other.version === entry.version))
  const probes = recent.filter((entry) => entry.event === "probed")
  if (heard === undefined || fresh.length || probes.length || markOnly) await updateTuneState(registryFile, (state) => ({ state: { ...state, heard: Math.max(state.heard ?? 0, now) }, result: undefined }))
  const notices = probes.map((entry) => entry.status === "passed"
    ? `Replay passed for ${entry.model} v${entry.version}.${entry.held ? ` Use nurelcode tune adopt --model ${entry.model} to apply it.` : ""}`
    : `Tuning v${entry.version} for ${entry.model} regressed on ${entry.regressions.join(", ")}. ${entry.rolledBack ? "The previous configuration was restored." : "The candidate was rejected."}`)
  return markOnly ? [] : notices.concat(fresh.map((entry) => entry.event === "held"
    ? `Tuning v${entry.version} was made for ${entry.model} while idle (${entry.roles.join(", ")}) and is not applied: nothing has probed it. Adopt it with nurelcode tune adopt --model ${entry.model}, or leave it.`
    : `Tuning v${entry.version} was adopted for ${entry.model} (pending its probe; ${entry.roles.join(", ")}); it applies from the next session. Undo it with nurelcode tune undo --model ${entry.model}.`))
}

/**
 * Suggestions from model sync's change records (model-changes.jsonl, as src/model-sync.js writes them
 * with change and identity): another model the team did not run before (known) now runs under a name a
 * role uses (replaced), or the same model's type changed (retyped). A gateway role that switches back
 * to a model it served before brings nothing new, and a rename keeps the model, and its overlay with
 * it, so neither suggests anything. since: from when a new model's rough results count, by identity.
 */
export function changeTriggers(registry, changes, known = []) {
  const models = [...roleModels(registry).values()]
  const found = changes.filter((change) => ["replaced", "retyped"].includes(change.change)).flatMap((change) => {
    const reference = `${change.provider}/${change.alias}`
    const item = models.find((entry) => entry.references.includes(reference))
    if (!item || change.change === "replaced" && known.includes(item.model)) return []
    const reason = change.change === "retyped" ? `${reference} thinks or reads images differently now, as its server says`
      : change.identity?.to ? `another model now runs as ${reference} (${describeIdentity(change.identity.to, change.identity.from)}, was ${describeIdentity(change.identity.from, change.identity.to)})`
      : `${reference} ${change.notes?.[0] ?? `now runs ${change.to} (was ${change.from})`}`
    return [{ suggestion: { model: item.model, roles: item.roles, cause: change.change === "replaced" ? "model-switch" : "retyped", reasons: [reason] },
      ...change.change === "replaced" && Number.isFinite(Date.parse(change.at)) ? { since: [item.model, Date.parse(change.at)] } : {} }]
  })
  return { suggestions: [...new Map(found.map((item) => [item.suggestion.model, item.suggestion])).values()], since: Object.fromEntries(found.flatMap((item) => item.since ? [item.since] : [])) }
}

/** model sync's change records newer than after (an ISO time), oldest first; a damaged line is skipped. */
export async function readModelChanges(registryFile, after = "") {
  const text = await readFile(changesFile(registryFile), "utf8").catch(() => "")
  return text.split("\n").flatMap((line) => {
    try { return line ? [JSON.parse(line)] : [] } catch { return [] }
  }).filter((change) => typeof change.at === "string" && change.at > after)
}

/**
 * The cheap triggers, checked against the registry as it is (two small files): model sync's change
 * records since the last check, then models a role started to use. The first check only learns what
 * runs and what was recorded. Records new suggestions and resolves every pending one.
 */
export async function checkConnectTriggers(registryFile, registry, now = Date.now()) {
  const state = await readTuneState(registryFile)
  const changes = await readModelChanges(registryFile, state.changesRead)
  // The newest record read, wherever it stands in the file: records out of order never move it back.
  const newest = [state.changesRead, ...changes.map((change) => change.at)].filter(Boolean).toSorted().at(-1)
  const changed = Array.isArray(state.known) ? changeTriggers(registry, changes, state.known) : { suggestions: [], since: {} }
  const found = connectTriggers(registry, state)
  const suggestions = [...changed.suggestions, ...found.suggestions.filter((item) => !changed.suggestions.some((other) => other.model === item.model))]
  if (suggestions.length || JSON.stringify(found.known) !== JSON.stringify(state.known) || JSON.stringify(found.references) !== JSON.stringify(state.references) || newest !== state.changesRead)
    await recordSuggestions(registryFile, { suggestions, known: found.known, references: found.references, since: changed.since, changesRead: newest, now })
  return Object.values((await readTuneState(registryFile)).suggestions)
}

/**
 * Every trigger, rough results included, from the workspace's team record and timing log: records
 * new suggestions and resolves them. Reads up to TUNE_THRESHOLDS.days of the log, so it runs in the
 * background (the launcher starts it once the terminal UI is up).
 */
export async function evaluateTriggers({ registryFile, registry, workspace, now = Date.now() }) {
  const { existingStore } = await import("./live-config.js")
  const { readOutcomes } = await import("./team-outcomes.js")
  const { readTiming } = await import("./timing-log.js")
  const store = await existingStore(workspace).catch(() => null)
  const outcomes = store ? await readOutcomes(store).catch(() => []) : []
  const entries = await readTiming(workspace, { days: TUNE_THRESHOLDS.days, now, keep: (entry) => ["model", "guard", "tool"].includes(entry.kind) }).catch(() => [])
  const before = new Set(Object.keys((await readTuneState(registryFile)).suggestions))
  await checkConnectTriggers(registryFile, registry, now)
  const state = await readTuneState(registryFile)
  const rough = roughResults(registry, { outcomes, entries, since: state.since }).filter((item) => item.reasons.length && !state.suggestions[item.model])
    .map((item) => ({ model: item.model, roles: item.roles, cause: "rough-results", reasons: item.reasons }))
  await recordSuggestions(registryFile, { suggestions: rough, now })
  return Object.values((await readTuneState(registryFile)).suggestions).filter((item) => !before.has(item.model))
}

/** Main's one short note about suggestions it was not told of yet; "" for none. */
export function suggestionNote(suggestions) {
  if (!suggestions.length) return ""
  return `[NurelCode] Tuning is suggested for ${suggestions.map((item) => `${describeIdentity(item.model)} (${item.reasons[0]})`).join("; ")}. The user runs it with nurelcode tune; mention it if it bears on the work.`
}

/** The user's notice for one suggestion: why, and the command that tunes the model. */
export function suggestionNotice(suggestion, registry) {
  const reference = [...roleModels(registry).values()].find((item) => item.model === suggestion.model)?.references[0]
  return `Tuning suggested for ${describeIdentity(suggestion.model)}: ${suggestion.reasons.join("; ")}. Run nurelcode tune${reference ? ` --model ${reference}` : ""} (it reads runs recorded with nurelcode run --record .nurel/records/NAME); nurelcode tune show lists suggestions.`
}

/**
 * The suggestion the idle policy tunes now, or undefined: with policy run, while nothing runs
 * (working false) and no tune runs (running), the oldest suggestion not attempted yet, so a tune that
 * could not run (no recorded evidence, say) is not started again and again.
 */
export function idleTuneDue(settings, suggestions, { working, running }) {
  if (settings.idle !== "run" || working || running) return undefined
  return suggestions.filter((item) => !item.attemptedAt).sort((left, right) => left.at - right.at)[0]
}

async function readJSON(file) {
  const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  return text === undefined ? undefined : JSON.parse(text)
}

async function writeJSON(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}
