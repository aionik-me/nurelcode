import { recordDigest } from "./record-digest.js"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { creativeModel, modelStrengths, resolveModel, serverKey, physicalKey, goodFor, outputPolicy, DEFAULT_AGENT_STEPS, MAX_TIMEOUT_MS } from "./registry.js"
import { keyReady } from "./keys.js"
import { sameModel } from "./model-identity.js"
import { DEPENDENCY_FOLDERS, taskArtifacts, validateArtifacts, worktreeCache } from "./team-artifacts.js"
import { LESSON_LIMITS, lessonsFor } from "./lessons.js"
import { changedProfiles, profileSettings, reviewEffort, scaledBounds, validateProfiles } from "./task-profiles.js"

// A coder's budget (src/team-budget.js): the continuations a task starts with, and the user's
// ceiling main may raise a running task's budget to. Time alone never stops a coder: a task has a
// time limit only when the user sets team maxTaskMinutes, and a coder a time window (a checkpoint)
// only when the user sets its --timeout-ms; main supervises progress instead (src/team-watch.js).
// stallMinutes: how long a turn may show neither model output nor tool activity between its model
// requests before it counts as stalled and is resumed; a request is held to its own bounds.
export const BUDGET_DEFAULTS = { continuations: 4, maxSteps: 128, maxContinuations: 8, stallMinutes: 10 }
// A task without a time limit: the longest the store records, a deadline nothing reaches in practice.
export const NO_TIME_LIMIT_MS = 2147483647

/** The user's ceiling for every task's budget: team maxSteps, maxContinuations and maxTaskMinutes (null: none). */
export function budgetCeiling(registry) {
  const steps = registry?.team?.maxSteps ?? BUDGET_DEFAULTS.maxSteps
  const continuations = registry?.team?.maxContinuations ?? BUDGET_DEFAULTS.maxContinuations
  // The requests and tool calls agentBounds gives a coder of maxSteps, once to start and once per continuation.
  return { steps, continuations, modelRequests: 2 * steps * (continuations + 1), toolCalls: 8 * steps * (continuations + 1),
    minutes: registry?.team?.maxTaskMinutes ?? null }
}

/**
 * Whether a task's frozen deadline came from the old 30-minute default rather than a limit the
 * user set: such a deadline only informs, and NurelCode lifts it where it can (team-store.js).
 */
export function informationalDeadline(snapshot) {
  return snapshot?.role === "coder" && !Object.hasOwn(snapshot.bounds ?? {}, "timeLimited") && snapshot.bounds?.timeoutMs === TEAM_DEFAULTS.timeoutMs
}

export const TEAM_DEFAULTS = { reviewRounds: 3, rebaseReview: "changed", queueLimit: 8, merge: "auto", setupTimeoutMs: 600000, timeoutMs: 1800000, testConcurrency: 1,
  wrapUpMinutes: 3, outageMinutes: 2, sessionDays: 14 }
const TEAM_KEYS = ["worktreeSetup", "worktreeArtifacts", "worktreeCache", "setupTimeoutMs", "test", "testConcurrency", "reviewRounds", "reviewStallMinutes", "rebaseReview", "queueLimit", "merge", "target", "concurrency", "prefillLimit", "reconcile", "prefer", "rewards", "reviewAngles", "reviewCadence",
  "autoPause", "outageMinutes", "wrapUpMinutes", "maxSteps", "maxContinuations", "maxTaskMinutes", "stallMinutes", "repeatLimit", "cycleLimit", "profiles", "sessionDays",
  "investigationTaskLimit", "buildTaskLimit", "requestTaskRefill"]
// Per-request task start caps (src/team-request-cap.js): one default per mode so the owner can
// change either independently.
export const REQUEST_CAP_REFILLS = ["explicit", "human-message"]
export const REQUEST_CAP_DEFAULTS = { investigationTaskLimit: 4, refill: { investigation: "explicit", build: "human-message" } }
export function requestCapSettings(registry) {
  const team = registry?.team ?? {}
  const coders = Object.values(registry?.specialists ?? {}).filter((specialist) => specialist?.enabled && agentRole(specialist) === "coder").length
  const refill = typeof team.requestTaskRefill === "string"
    ? { investigation: team.requestTaskRefill, build: team.requestTaskRefill }
    : { investigation: team.requestTaskRefill?.investigation ?? REQUEST_CAP_DEFAULTS.refill.investigation,
      build: team.requestTaskRefill?.build ?? REQUEST_CAP_DEFAULTS.refill.build }
  const adaptive = team.buildTaskLimit === undefined && refill.build === "human-message"
  return {
    investigationTaskLimit: team.investigationTaskLimit ?? REQUEST_CAP_DEFAULTS.investigationTaskLimit,
    buildTaskLimit: team.buildTaskLimit ?? Math.max(adaptive ? 4 : 12, coders * 2),
    ...(adaptive ? { adaptiveBuild: true } : {}),
    ...(adaptive && team.investigationTaskLimit === undefined && team.requestTaskRefill === undefined ? { adaptiveGoal: true } : {}),
    refill,
  }
}
const RECONCILE = ["slots", "trust-disconnect", "manual"]
// Review angles (src/review-angles.js): on, off or strict; main's step back comes after `tasks`
// merged tasks, and main hears at most one reminder per `minutes`.
export const REVIEW_ANGLES = ["on", "off", "strict"]
const CADENCE = { tasks: 3, minutes: 30 }
export function angleSettings(registry) {
  const team = registry?.team ?? {}
  return { mode: team.reviewAngles ?? "on", tasks: team.reviewCadence?.tasks ?? CADENCE.tasks, minutes: team.reviewCadence?.minutes ?? CADENCE.minutes }
}

// The behaviours main rewards after spot-checking finished work (src/team-standing.js), by the id
// main names in workflow_reward. The user replaces them with team set --reward.
export const REWARD_DEFAULTS = { tests: "tests that prove the change", "first-pass": "first-pass approval", helpful: "a helpful message to a teammate", focused: "a small focused diff" }
const REWARD_ID = /^[a-z][a-z0-9-]{0,31}$/

// What main may reward, and whether standing picks among free coders; no behaviours turns rewards off.
export function rewardSettings(registry) {
  return { behaviours: registry.team?.rewards?.behaviours ?? REWARD_DEFAULTS, prefer: registry.team?.rewards?.prefer ?? true }
}

export function agentRole(specialist) {
  return specialist.kind === "agent" ? specialist.role ?? "reviewer" : undefined
}

// A task's frozen budget. For coders these are checkpoints, enforced by the team scheduler and
// tools: a turn that reaches one wraps up and is continued while it makes progress (src/team-budget.js).
export function agentBounds(specialist) {
  const steps = specialist.steps ?? DEFAULT_AGENT_STEPS
  return {
    modelRequests: specialist.modelRequests ?? 2 * steps,
    toolCalls: specialist.toolCalls ?? 8 * steps,
    timeoutMs: specialist.timeoutMs ?? TEAM_DEFAULTS.timeoutMs,
  }
}

// A physical lane: a llama.cpp slot on a server (host:port#slot), or a whole server
// without slots (host:port). URL paths never split one server into two lanes.
export function laneKey(provider, model) {
  return model.slot === undefined ? physicalKey(provider.baseURL) : `${physicalKey(provider.baseURL)}#${model.slot}`
}

// In a team workspace, coder and review worktree Instances take their model, effort and
// generation policy only from their frozen snapshot, applied by the team plugin; root
// plugins configured for the coordinator's models stand aside there.
export async function frozenInstance(workspace, directory) {
  const [root, current] = await Promise.all([realpath(workspace), realpath(directory)])
  return /^\.nurel\/(?:worktrees\/task|reviews\/review)-[a-f0-9]{32}$/.test(path.relative(root, current).split(path.sep).join("/"))
}

export function teamPolicy(registry, provider) {
  const destination = serverKey(provider.baseURL)
  const team = registry.team ?? {}
  return {
    destination,
    concurrency: team.concurrency?.[destination] ?? (provider.kind === "nurel" ? gatewayStreams(provider) : 1),
    prefillLimit: team.prefillLimit?.[destination] ?? 0,
    // A nurel gateway ends a request whose connection ends (src/team-transport.js laneReconcile).
    reconcile: provider.kind === "nurel" ? "trust-disconnect"
      : team.reconcile?.[destination] ?? (provider.contextSource === "llama.cpp" && provider.parallelSlots ? "slots" : "manual"),
  }
}

// Every model of a nurel gateway shares one lane, the gateway, which queues and places each request
// itself (no slot is pinned there): its team concurrency is what the gateway's roles admit at once,
// the parallel streams of each distinct model answering for a role, as the connect document gives
// them, within the scheduler's 16.
function gatewayStreams(provider) {
  const serving = new Map(Object.values(provider.models).filter((model) => model.gateway?.role).map((model) => [model.gateway.serves ?? model.id, model.gateway.streams]))
  return Math.min(16, Math.max(1, [...serving.values()].reduce((sum, streams) => sum + streams, 0)))
}

// A destination's preference (team set --prefer), 0 by default. It only breaks ties between
// servers with the same free capacity (src/team-placement.js); free capacity always wins.
export function preferenceOf(registry, provider) {
  return registry.team?.prefer?.[serverKey(provider.baseURL)] ?? 0
}

// The same model served on other servers, where work may overflow when its own server is full:
// the same model (by what its servers report runs, else the same upstream id: src/model-identity.js),
// with at least its tool use, context and output and the same vision (a
// review runs without compaction, so a smaller context could fail work that fit), one reference
// per server, never a pinned slot (that is its holder's cache), a cloud gateway (its spending is
// the user's choice), a server whose key is not set, or a server where a worker may not run
// beside a coordinator lane. A nurel gateway places its own work on its fleet, so its models
// never overflow, nor take work that overflows.
export function equivalentModels(registry, reference, env = process.env) {
  const own = resolveModel(registry, reference, false)
  if (own.provider.kind === "nurel") return []
  const main = resolveModel(registry, registry.main, false)
  // Offered models and chat agents' models are coordinator lanes; workers never share their server.
  const coordinators = [...Object.entries(registry.providers).flatMap(([id, provider]) => Object.entries(provider.models).filter(([, model]) => model.offered).map(([alias]) => `${id}/${alias}`)),
    ...Object.values(registry.specialists).filter((item) => item.enabled && agentRole(item) === "primary" && item.model).map((item) => item.model)]
    .filter((other) => other !== registry.main).map((other) => physicalKey(resolveModel(registry, other, false).provider.baseURL))
  const candidates = Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models).map(([alias, model]) => ({ reference: `${providerID}/${alias}`, provider, model })))
    .filter((item) => own.model.id && sameModel(own.model, item.model) && item.model.tools === true && covers(own.model, item.model) && item.model.slot === undefined
      && !["openrouter", "openai-images", "nurel"].includes(item.provider.kind) && keyReady(item.provider, env)
      && physicalKey(item.provider.baseURL) !== physicalKey(own.provider.baseURL) && !coordinators.includes(physicalKey(item.provider.baseURL))
      && (main.model.slot === undefined || physicalKey(item.provider.baseURL) !== physicalKey(main.provider.baseURL)))
  return [...new Map(candidates.map((item) => [physicalKey(item.provider.baseURL), item.reference])).values()]
}

// Whether other can do whatever model can: tool use if model has it, the same vision, and at least
// its context (when known) and output.
export function covers(model, other) {
  const output = (value) => value === "unlimited" ? Infinity : value
  const [mine, theirs] = [output(outputPolicy(model).output), output(outputPolicy(other).output)]
  return (model.tools !== true || other.tools === true) && Boolean(model.vision) === Boolean(other.vision)
    && (model.context === undefined || other.context >= model.context)
    && (typeof mine === "number" && typeof theirs === "number" ? theirs >= mine : theirs === mine || theirs === Infinity)
}

// Openings on main's own unpinned server that team workers leave free, so main never queues behind
// work that overflowed there: two once the server runs four or more requests at once, one at three.
// Only when another server serves main's model too, so work can overflow onto main's: one server
// shared by main and its agents keeps sharing every opening, as a reserve would halve its workers.
export function mainReserve(registry) {
  const main = resolveModel(registry, registry.main, false)
  const capacity = teamPolicy(registry, main.provider).concurrency
  const elsewhere = Object.values(registry.providers).some((provider) => provider.kind !== "openai-images" && physicalKey(provider.baseURL) !== physicalKey(main.provider.baseURL)
    && Object.values(provider.models).some((model) => main.model.id && sameModel(main.model, model)))
  return main.model.slot !== undefined || !elsewhere ? 0 : capacity >= 4 ? 2 : capacity === 3 ? 1 : 0
}

// Active tasks whose declared paths may cover the same files as paths: one pattern's literal part
// (before its first wildcard) equals the other's or is a folder above it, or, when that part ends
// at a wildcard inside a name (src/main*.ts), starts the other's. Tasks without declared paths
// are left out; a warning for every unbounded task would say nothing.
export function pathOverlaps(paths, tasks) {
  const literal = (pattern) => {
    const text = pattern.replace(/\\/g, "/").replace(/^\.\//, "")
    const prefix = text.split(/[*?[{]/)[0]
    return { prefix: prefix.replace(/\/+$/, ""), open: prefix.length < text.length && !prefix.endsWith("/") }
  }
  const starts = (a, b) => b.prefix.startsWith(a.open ? a.prefix : `${a.prefix}/`)
  const covers = (a, b) => a.prefix === b.prefix || a.prefix === "" || b.prefix === "" || starts(a, b) || starts(b, a)
  if (!paths?.length) return []
  return tasks.flatMap((task) => {
    const theirs = task.snapshot && taskPaths(task)
    const shared = theirs?.length ? [...new Set(paths.flatMap((mine) => theirs.filter((other) => covers(literal(mine), literal(other)))))] : []
    return shared.length ? [{ task: task.id, agent: task.agent, title: task.title, paths: shared }] : []
  })
}

/**
 * The paths a task may change: those it started with and those main added since (src/team-paths.js),
 * which the store reads with the task; null where it has no paths of its own.
 */
export function taskPaths(task) {
  const frozen = task.snapshot.permission.taskPaths
  // A task the store did not read carries no grants.
  return frozen === null ? null : [...frozen, ...(task.pathGrants ?? []).flatMap((grant) => grant.paths)]
}

// The team's settings kept per destination (a server by its address, as serverKey gives it), with
// the range of each number; reconcile takes a word.
const DESTINATION_SETTINGS = [["concurrency", [1, 16]], ["prefillLimit", [0, 16]], ["reconcile", undefined], ["prefer", [0, 100]]]

/**
 * The team's settings for destination from go to destination to (a gateway now reached at another
 * address), unless to has its own already: the registry check refuses settings for an address no
 * provider has. Changes registry in place; give it a copy.
 */
export function moveDestination(registry, from, to) {
  for (const [key] of DESTINATION_SETTINGS.filter(([key]) => registry.team?.[key]?.[from] !== undefined)) {
    registry.team[key][to] ??= registry.team[key][from]
    delete registry.team[key][from]
  }
}

export const ASSIGNMENTS = ["auto", "prefer", "require"]

export function validateSpecialties(tags) {
  if (!Array.isArray(tags) || !tags.length || tags.length > 8 || new Set(tags).size !== tags.length ||
    tags.some((tag) => typeof tag !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(tag) || tag === "none"))
    throw new Error("Use 1 to 8 distinct specialty tags of up to 32 lowercase letters, digits or hyphens. Use none alone to clear.")
}

export function validateTeam(registry) {
  for (const [id, specialist] of Object.entries(registry.specialists)) {
    if (specialist.role !== undefined && (specialist.kind !== "agent" || !["coder", "reviewer", "primary"].includes(specialist.role)))
      throw new Error(`Invalid role for ${id}; use coder, reviewer or primary on a native agent`)
    if (specialist.role === "primary" && specialist.background) throw new Error(`${id} is a chat agent (role primary); it talks in the main session, so it cannot be a background agent`)
    if (["specialties", "assignment", "learning"].some((key) => specialist[key] !== undefined)) {
      if (agentRole(specialist) !== "coder") throw new Error(`Specialties, assignment and learning apply only to coders. Check ${id}`)
      if (specialist.specialties !== undefined) validateSpecialties(specialist.specialties)
      if (specialist.assignment !== undefined && !ASSIGNMENTS.includes(specialist.assignment)) throw new Error("Use auto, prefer or require for assignment")
      if (specialist.assignment === "require" && !specialist.specialties?.length) throw new Error(`Give ${id} at least one specialty before choosing Require`)
      if (specialist.learning !== undefined && typeof specialist.learning !== "boolean") throw new Error("Coder learning must be true or false")
    }
    if (specialist.profile !== undefined && (typeof specialist.profile !== "string" || specialist.profile.length > 4000))
      throw new Error(`Invalid profile for ${id}; use text of at most 4000 characters`)
    for (const key of ["paths", "bash"]) {
      if (specialist[key] === undefined) continue
      if (agentRole(specialist) !== "coder") throw new Error(`${key} applies to coders; set role coder for ${id}`)
      requirePatterns(specialist[key], `${key} for ${id}`, key === "paths")
    }
    for (const key of ["timeoutMs", "modelRequests", "toolCalls"])
      if (specialist[key] !== undefined && (specialist.kind !== "agent" || !Number.isSafeInteger(specialist[key]) || specialist[key] <= 0 || specialist[key] > (key === "timeoutMs" ? MAX_TIMEOUT_MS : 100000)))
        throw new Error(`Invalid ${key} for ${id}`)
  }
  const team = registry.team
  if (team === undefined) return
  if (!team || typeof team !== "object" || Array.isArray(team)) throw new Error("team must be an object")
  for (const key of Object.keys(team)) if (!TEAM_KEYS.includes(key)) throw new Error(`Unknown team setting: ${key}`)
  if (team.worktreeArtifacts !== undefined) validateArtifacts(team.worktreeArtifacts)
  if (team.worktreeCache !== undefined) validateArtifacts(team.worktreeCache, "team.worktreeCache")
  for (const key of ["worktreeSetup", "test"])
    if (team[key] !== undefined && (typeof team[key] !== "string" || !team[key].trim() || team[key].length > 2000))
      throw new Error(`Invalid team.${key}; use a command of at most 2000 characters`)
  requireRange(team.setupTimeoutMs, "team.setupTimeoutMs", 1, MAX_TIMEOUT_MS)
  requireRange(team.reviewRounds, "team.reviewRounds", 1, 20)
  // Minutes without reviewer progress before the root calls a review stuck and recovers it.
  requireRange(team.reviewStallMinutes, "team.reviewStallMinutes", 1, 1440)
  if (team.rebaseReview !== undefined && !["changed", "always"].includes(team.rebaseReview)) throw new Error("Invalid team.rebaseReview; use changed or always")
  requireRange(team.testConcurrency, "team.testConcurrency", 1, 16)
  requireRange(team.queueLimit, "team.queueLimit", 1, 64)
  // The user's ceiling for a running task's budget, which main may raise up to (src/team-budget.js).
  requireRange(team.maxSteps, "team.maxSteps", 1, 1000)
  requireRange(team.maxContinuations, "team.maxContinuations", 0, 64)
  requireRange(team.maxTaskMinutes, "team.maxTaskMinutes", 1, 1440)
  requireRange(team.stallMinutes, "team.stallMinutes", 1, 240)
  // The calls in a row one turn may repeat before it is refused (src/repeat-calls-plugin.js): the same
  // call, and the rounds of a cycle of two or three calls.
  requireRange(team.repeatLimit, "team.repeatLimit", 4, 100)
  requireRange(team.cycleLimit, "team.cycleLimit", 3, 50)
  if (team.merge !== undefined && !["auto", "manual"].includes(team.merge)) throw new Error("Invalid team.merge; use auto or manual")
  if (team.target !== undefined && !branchName(team.target)) throw new Error("Invalid team.target branch name")
  if (team.rewards !== undefined) requireRewards(team.rewards)
  // Each task profile's effort and budget and output multipliers (src/task-profiles.js).
  if (team.profiles !== undefined) validateProfiles(team.profiles)
  if (team.reviewAngles !== undefined && !REVIEW_ANGLES.includes(team.reviewAngles)) throw new Error("Invalid team.reviewAngles; use on, off or strict")
  if (team.reviewCadence !== undefined) {
    const cadence = team.reviewCadence
    if (!cadence || typeof cadence !== "object" || Array.isArray(cadence) || !Object.keys(cadence).length || Object.keys(cadence).some((key) => !["tasks", "minutes"].includes(key)))
      throw new Error("team.reviewCadence must be an object with tasks and minutes")
    requireRange(cadence.tasks, "team.reviewCadence.tasks", 1, 50)
    requireRange(cadence.minutes, "team.reviewCadence.minutes", 0, 1440)
  }
  // A team pause's wrap-up time, and whether, and after how many minutes, an outage of every model
  // server the team uses pauses the team (src/team-pause.js).
  if (team.autoPause !== undefined && typeof team.autoPause !== "boolean") throw new Error("Invalid team.autoPause; use true or false")
  requireRange(team.outageMinutes, "team.outageMinutes", 1, 1440)
  requireRange(team.wrapUpMinutes, "team.wrapUpMinutes", 1, 60)
  // How long an ended task's runtime sessions (its coder's, its reviewers') are kept after their last
  // update: a launch deletes them after that (src/session-hygiene-plugin.js).
  // false: kept for good (team set --session-days off).
  if (team.sessionDays !== false) requireRange(team.sessionDays, "team.sessionDays", 1, 3650)
  // Per-request task start caps (src/team-request-cap.js).
  requireRange(team.investigationTaskLimit, "team.investigationTaskLimit", 1, 100)
  requireRange(team.buildTaskLimit, "team.buildTaskLimit", 1, 100)
  if (team.requestTaskRefill !== undefined) requireRequestTaskRefill(team.requestTaskRefill)
  const destinations = new Map(Object.values(registry.providers).map((provider) => [serverKey(provider.baseURL), provider]))
  for (const [key, range] of DESTINATION_SETTINGS) {
    const map = team[key]
    if (map === undefined) continue
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error(`team.${key} must map destinations to values`)
    const servers = new Map()
    for (const [destination, value] of Object.entries(map)) {
      const provider = destinations.get(destination)
      const server = provider && physicalKey(provider.baseURL)
      if (server && servers.has(server) && servers.get(server) !== value) throw new Error(`team.${key} gives one server (${server}) different values`)
      if (server) servers.set(server, value)
      if (!provider) throw new Error(`team.${key} names ${destination}, which is not a configured destination; use the form nurelcode team show prints`)
      if (!range) {
        if (!RECONCILE.includes(value)) throw new Error(`Invalid team.reconcile for ${destination}; use slots, trust-disconnect or manual`)
        if (value === "slots" && provider.contextSource !== "llama.cpp") throw new Error(`team.reconcile slots needs a llama.cpp destination: ${destination}`)
      } else requireRange(value, `team.${key} for ${destination}`, ...range)
    }
  }
}

// The git check-ref-format rules that matter for a local branch name.
function branchName(value) {
  return typeof value === "string" && /^[\w./-]{1,100}$/.test(value) && !value.startsWith("-") && !value.includes("..") && !value.includes("//")
    && value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith("."))
}

function requireRewards(rewards) {
  if (!rewards || typeof rewards !== "object" || Array.isArray(rewards) || Object.keys(rewards).some((key) => !["behaviours", "prefer"].includes(key)))
    throw new Error("team.rewards must be an object with behaviours and prefer")
  if (rewards.prefer !== undefined && typeof rewards.prefer !== "boolean") throw new Error("Invalid team.rewards.prefer; use true or false")
  const behaviours = rewards.behaviours
  if (behaviours === undefined) return
  const valid = behaviours && typeof behaviours === "object" && !Array.isArray(behaviours) && Object.keys(behaviours).length <= 12
    && Object.entries(behaviours).every(([id, text]) => REWARD_ID.test(id) && typeof text === "string" && text.trim() === text && text.length >= 3 && text.length <= 200 && !/[\u0000-\u001f]/.test(text))
  if (!valid) throw new Error("Invalid team.rewards.behaviours; use at most 12 ids (lowercase letters, digits and hyphens) each with a description of 3-200 characters on one line")
}

function requireRequestTaskRefill(value) {
  if (typeof value === "string") {
    if (!REQUEST_CAP_REFILLS.includes(value)) throw new Error("Invalid team.requestTaskRefill; use explicit or human-message")
    return
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length
    || Object.keys(value).some((key) => !["investigation", "build"].includes(key)))
    throw new Error("team.requestTaskRefill must be explicit, human-message, or an object with investigation and build")
  for (const key of ["investigation", "build"])
    if (value[key] !== undefined && !REQUEST_CAP_REFILLS.includes(value[key]))
      throw new Error(`Invalid team.requestTaskRefill.${key}; use explicit or human-message`)
}

function requireRange(value, label, minimum, maximum) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum))
    throw new Error(`Invalid ${label}; use an integer from ${minimum} to ${maximum}`)
}

// Paths are worktree-relative globs: no absolute paths, parent segments or NUL bytes.
function requirePatterns(list, label, relative) {
  const valid = Array.isArray(list) && list.length > 0 && list.length <= 64 && list.every((item) => typeof item === "string" && item.trim() === item && item && item.length <= 200 && !item.includes("\0")
    && (!relative || (!item.startsWith("/") && !item.split(/[\\/]/).includes(".."))))
  if (!valid) throw new Error(`Invalid ${label}; use 1-64 ${relative ? "worktree-relative globs without .. segments" : "command patterns"}`)
}
// Enabled native agents, as the coordinator should know them. Sorted so the digest
// and the prompt text do not depend on registry key order.
export function teamRoster(registry) {
  const main = resolveModel(registry, registry.main, false)
  const mainLane = laneKey(main.provider, main.model)
  // Chat agents (role primary) talk with the user in the main session; they are not team members.
  const entries = Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.kind === "agent" && item.model && item.role !== "primary")
    .map(([name, item]) => {
      const selected = resolveModel(registry, item.model, false)
      const strengths = modelStrengths(selected)
      // A pinned slot runs one request at a time; a server without slots runs its configured concurrency.
      // A nurel gateway admits what the models serving its roles take, which the gateway changes during
      // a session: no number, so main's prompt and the roster's digest stay as they were.
      return { name, role: agentRole(item), reference: item.model, destination: serverKey(selected.provider.baseURL),
        lane: laneKey(selected.provider, selected.model), slot: selected.model.slot ?? null,
        capacity: selected.provider.kind === "nurel" ? null : selected.model.slot === undefined ? teamPolicy(registry, selected.provider).concurrency : 1, profile: item.profile ?? item.description ?? "",
        ...(item.specialties?.length ? { specialties: item.specialties, assignment: item.assignment ?? "prefer" } : {}),
        ...(item.learning === false ? { learning: false } : {}),
        // Only when set, so a roster without strengths keeps the digest it always had.
        ...(strengths.length ? { strengths } : {}) }
    }).sort((a, b) => a.name.localeCompare(b.name))
  return entries.map((entry) => ({ ...entry, mainLane: entry.lane === mainLane,
    sharesLaneWith: entries.filter((other) => other !== entry && other.lane === entry.lane).map((other) => other.name) }))
}

export function rosterDigest(roster) {
  return recordDigest(roster).slice(0, 16)
}

function routingNote(entry) {
  return [goodFor(entry), entry.specialties && `${entry.assignment} for ${entry.specialties.join(", ")}`, entry.learning === false && "learning off"]
    .filter(Boolean).map((part) => ` · ${part}`).join("")
}

export function renderTeam(registry) {
  const roster = teamRoster(registry)
  if (!roster.length) return []
  return [
    "Team (from the registry at launch; later changes arrive as [Team roster …] notes in user messages):",
    ...roster.map((entry) => `- ${entry.name}: ${entry.role} · ${entry.reference} on ${new URL(entry.destination).host}${entry.slot === null ? "" : ` slot ${entry.slot}`}`
      + `${entry.sharesLaneWith.length ? ` (${sharing(entry)})` : ""}${entry.mainLane ? " (shares your lane)" : ""}`
      + `${entry.profile ? ` · ${entry.profile}` : ""}${routingNote(entry)}`),
  ]
}

// Agents on one lane share its capacity: a slot runs them one at a time, a server without
// slots (SGLang, Ollama, a cloud endpoint) up to its configured concurrency at once.
function sharing(entry) {
  if (entry.capacity === null && entry.slot === null) return `shares the Nurel Connect gateway with ${entry.sharesLaneWith.join(", ")}, which places and queues each request`
  const capacity = entry.capacity ?? 1
  return `shares its ${entry.slot === null ? "server" : "slot"} with ${entry.sharesLaneWith.join(", ")}; ${capacity > 1 ? `up to ${capacity} run at once` : "they run one at a time"}`
}

export function diffRoster(previous, current) {
  const before = new Map(previous.map((entry) => [entry.name, entry]))
  const after = new Set(current.map((entry) => entry.name))
  return {
    added: current.filter((entry) => !before.has(entry.name)),
    removed: previous.filter((entry) => !after.has(entry.name)).map((entry) => entry.name),
    changed: current.filter((entry) => before.has(entry.name))
      .map((entry) => ({ entry, fields: ["role", "reference", "destination", "lane", "slot", "capacity", "profile", "strengths", "specialties", "assignment", "learning", "mainLane", "sharesLaneWith"]
        .filter((key) => JSON.stringify(before.get(entry.name)[key]) !== JSON.stringify(entry[key])) }))
      .filter((item) => item.fields.length),
  }
}

// Coders run in fresh task Instances, so changes apply to new tasks at once; reviewers and other
// native agents are the runtime's own, which takes them up once nothing runs (src/live-config-plugin.js).
export function rosterNotice(version, diff) {
  const applies = (entry) => entry.role === "coder" ? "for new tasks" : "once the team is idle"
  // Current values, so the note can replace what the launch roster said.
  const describe = (entry) => `${entry.role} · ${entry.reference} on ${new URL(entry.destination).host}${entry.slot === null ? "" : ` slot ${entry.slot}`}`
    + `${entry.sharesLaneWith?.length ? ` (${sharing(entry)})` : ""}`
    + `${entry.profile ? ` · ${entry.profile.length > 300 ? `${entry.profile.slice(0, 299)}…` : entry.profile}` : ""}${routingNote(entry)}`
  const parts = [
    ...diff.added.map((entry) => `added ${entry.name} (${describe(entry)}; usable ${applies(entry)})`),
    ...diff.removed.map((name) => `removed ${name}`),
    ...diff.changed.map((item) => `changed ${item.entry.name} (${item.fields.join(", ")}) to ${describe(item.entry)}; applies ${applies(item.entry)}`),
  ]
  return `[Team roster v${version}: ${parts.join("; ")}. Running tasks keep the settings they started with. This note supersedes the launch roster in your instructions.]`
}
// The immutable record a task runs with (schema v1, consumed by the S2 broker). It
// copies the provider entry with only this model, so the broker can register the
// model in a fresh Instance with the normal config conversion. Credentials stay as
// environment-variable names. admission.testing is the project's resolved test settings
// (src/test-tiers.js): frozen here, so a candidate cannot change the commands that judge it.
// admission.standing is the coder's standing brief (src/team-standing.js), as main's rewards
// stood when the task started; its assignment carries it.
// admission.lessons is the project's lessons (src/lessons.js): the coder's and its reviewers'
// shares are frozen here, within the registry's prompt budget and chosen for admission.task (its
// title, prompt and the NurelCode plugins whose tools the coder has) and its paths, and ride on their
// assignments, never in the cached system prompt.
// admission.setup is the project's setup command (.nurel/testing.json setup, null for none): it
// replaces team.worktreeSetup for this project when given. admission.artifacts is its artifact list
// (.nurel/testing.json artifacts), allowed beside team.worktreeArtifacts.
// admission.work is what the task runs with (src/task-profiles.js taskWork): its kind, profile and
// effort, whose level the coder's requests ask for, and the multiplier its budget is frozen with.
// admission.tuning is the coder's guidance from its model's tuning overlay (src/tuning.js
// frozenTuning), frozen like its lessons, so an overlay adopted later reaches its next task.
// admission.items are the brief's frozen items and admission.lineage a follow-up's parent, root,
// generation and the allowances its line consumed (src/team-submission.js). admission.recovery binds
// a history-blocked task's successor to its recovery ({ from, token }).
// admission.godot says the Godot plugin was ready when the task started: its merge gate then checks
// the candidate's Godot projects with the plugin's own runs (src/team-review-checks.js).
// admission.challenge is the task's derivation challenge (src/challenge.js resolveObligation), frozen
// beside godot and outside team.testing, so live adoption of test settings never touches it.
// admission.manifest is the project's asset manifest path when the task's base has one, which its
// coder may never change; admission.assets the assets main named, { manifestSha, targets, files }
// frozen at the base (src/assets.js taskAssets). Each is kept only when given, so other snapshots
// keep the digest they always had.
export function freezeTask(registry, agentName, admission = {}) {
  const specialist = Object.hasOwn(registry.specialists, agentName) ? registry.specialists[agentName] : undefined
  if (!specialist?.enabled || agentRole(specialist) !== "coder") throw new Error(`${agentName} is not an enabled coder`)
  const reference = overflowModel(registry, agentName, admission.model)
  const selected = resolveModel(registry, reference)
  if (selected.model.tools !== true) throw new Error(`${agentName} needs a model with tools: true`)
  const lane = workerLane(registry, agentName, selected)
  if (admission.paths !== undefined) requirePatterns(admission.paths, "task paths", true)
  const team = admission.artifacts?.length ? { ...registry.team, worktreeArtifacts: [...new Set([...registry.team?.worktreeArtifacts ?? [], ...admission.artifacts])] } : registry.team ?? {}
  const policy = teamPolicy(registry, selected.provider)
  const cache = worktreeCache(team)
  return structuredClone({
    version: 1,
    rosterDigest: rosterDigest(teamRoster(registry)),
    agent: agentName,
    role: "coder",
    ...creativeModel(selected) && { creative: true },
    model: {
      reference, providerID: selected.providerID, alias: selected.alias, upstreamID: selected.model.id,
      provider: { ...selected.provider, models: { [selected.alias]: selected.model } },
      destination: policy.destination, lane,
    },
    profile: specialist.profile ?? specialist.description ?? "",
    prompt: specialist.prompt ?? null,
    effort: admission.work ? admission.work.effort.level : registry.effort?.[agentName] ?? null,
    // Only when there is one, so a snapshot frozen without a profile keeps the digest it always had.
    ...(admission.work ? { work: admission.work } : {}),
    ...(admission.routing ? { routing: admission.routing } : {}),
    compaction: { ...registry.compaction, auto: registry.compaction?.auto ?? true },
    permission: { maximumPaths: specialist.paths ?? null, taskPaths: admission.paths ?? null, bash: specialist.bash ?? null, ...(admission.manifest ? { manifest: admission.manifest } : {}) },
    // Time alone never stops a coder. Only what the user sets limits it: team maxTaskMinutes, the
    // task's time limit, which bounds its reviews and gates too and never moves (a candidate approved
    // and tested before it still merges after it), and the agent's --timeout-ms, the coder's time
    // window, a checkpoint inside it (src/team-budget.js).
    bounds: scaledBounds({ ...agentBounds(specialist), ...coderTime(specialist, team), steps: specialist.steps ?? DEFAULT_AGENT_STEPS, setupTimeoutMs: team.setupTimeoutMs ?? TEAM_DEFAULTS.setupTimeoutMs },
      admission.work?.budget, budgetCeiling(registry)),
    team: {
      setup: admission.setup !== undefined ? admission.setup : team.worktreeSetup ?? null, artifacts: taskArtifacts(team, admission.dependencies), ...(cache.length ? { cache } : {}), test: admission.testing ? admission.testing.full : team.test ?? null,
      ...(admission.testing ? { testing: admission.testing } : {}), reviewRounds: team.reviewRounds ?? TEAM_DEFAULTS.reviewRounds,
      rebaseReview: team.rebaseReview ?? TEAM_DEFAULTS.rebaseReview,
      queueLimit: team.queueLimit ?? TEAM_DEFAULTS.queueLimit, merge: team.merge ?? TEAM_DEFAULTS.merge, target: team.target ?? null,
      testConcurrency: team.testConcurrency ?? TEAM_DEFAULTS.testConcurrency, ...(admission.godot ? { godot: true } : {}), ...(admission.assetPolicy ? { assetPolicy: true } : {}), ...(admission.challenge ? { challenge: admission.challenge } : {}),
      concurrency: policy.concurrency, prefillLimit: policy.prefillLimit, reconcile: policy.reconcile,
    },
    // Only when there is one, so a snapshot without rewards keeps the digest it always had.
    ...(admission.standing ? { standing: admission.standing } : {}),
    // The goal criterion the task serves (src/goal-focus.js goalLink): published with the task, so a
    // start that dies after its coder launches still holds its goal admission.
    ...(admission.goal ? { goal: admission.goal } : {}),
    // The verified human request and batch this task charges (src/team-request-cap.js); only when
    // admitted outside an active goal, so other snapshots keep the digest they always had.
    ...(admission.request ? { request: admission.request } : {}),
    // Only when there is one, so a snapshot frozen without an overlay keeps the digest it always had.
    ...(admission.tuning ? { tuning: admission.tuning } : {}),
    // The brief's items with task-owned IDs a partial submission names, and a follow-up's line of
    // tasks (src/team-submission.js); only when there are any, so other snapshots keep their digest.
    ...(admission.items?.length ? { items: admission.items } : {}),
    ...(admission.lineage ? { lineage: admission.lineage } : {}),
    // The history recovery this task continues as its successor (src/team-broker.js startSuccessor):
    // the blocked task and the recovery's token, frozen with the task so its identity survives a crash.
    ...(admission.recovery ? { recovery: admission.recovery } : {}),
    ...(admission.assets ? { assets: admission.assets } : {}),
    ...(admission.lessons ? { lessons: Object.fromEntries(["coder", "reviewer"].map((role) => [role, lessonsFor(admission.lessons, role, { budget: registry.lessons?.prompt ?? LESSON_LIMITS.prompt,
      context: { paths: admission.paths ?? [], prompt: [admission.task?.title, admission.task?.prompt].filter(Boolean).join("\n"), tools: admission.task?.tools ?? [] } })])) } : {}),
  })
}
// A coder task's time: its limit (timeoutMs, NO_TIME_LIMIT_MS unless the user set team
// maxTaskMinutes), its time window (windowMs, only when the user set the agent's --timeout-ms) and
// whether the user limited it at all (timeLimited, which tells it from a deadline frozen by default).
function coderTime(specialist, team) {
  const window = specialist.timeoutMs
  const limit = team.maxTaskMinutes
  return { timeoutMs: limit ? Math.max(Math.round(limit * 60000), window ?? 0) : NO_TIME_LIMIT_MS, ...window ? { windowMs: window } : {}, timeLimited: Boolean(limit || window) }
}

// A read-only reviewer scheduled in team mode: its own lane and policy (or its model's on another
// server, when placement moved it there), with a per-job request budget and deadline; never the
// coordinator's lane. standing is the reviewer's standing brief, carried by its review input. tier is
// the reviewed task's test tier, which sets its effort unless the user set the reviewer's own.
// tuning is the reviewer's guidance and default effort from its model's tuning overlay
// (src/tuning.js frozenTuning, with effort), frozen for this review.
export function freezeReviewer(registry, agentName, model, standing, tier, tuning) {
  const specialist = Object.hasOwn(registry.specialists, agentName) ? registry.specialists[agentName] : undefined
  if (!specialist?.enabled || agentRole(specialist) !== "reviewer") {
    const reviewers = Object.entries(registry.specialists).filter(([, entry]) => entry.enabled && agentRole(entry) === "reviewer").map(([name]) => name).sort()
    throw new Error(`${agentName} is not an enabled reviewer. Enabled reviewers: ${reviewers.join(", ") || "none; ask the coordinator to configure one"}.`)
  }
  const reference = overflowModel(registry, agentName, model)
  const selected = resolveModel(registry, reference)
  const lane = workerLane(registry, agentName, selected)
  const policy = teamPolicy(registry, selected.provider)
  return structuredClone({
    version: 1,
    rosterDigest: rosterDigest(teamRoster(registry)),
    agent: agentName,
    role: "reviewer",
    model: {
      reference, providerID: selected.providerID, alias: selected.alias, upstreamID: selected.model.id,
      provider: { ...selected.provider, models: { [selected.alias]: selected.model } },
      destination: policy.destination, lane,
    },
    profile: specialist.profile ?? specialist.description ?? "",
    prompt: specialist.prompt ?? null,
    effort: reviewEffort(registry, agentName, selected, tier, tuning?.effort),
    compaction: { ...registry.compaction, auto: registry.compaction?.auto ?? true },
    steps: specialist.steps ?? DEFAULT_AGENT_STEPS,
    // Time alone never ends a review, as it never ends a coder. The reviewer's --timeout-ms, when the
    // user set one, is its time window, given again while it makes progress as a coder's is
    // (src/team-review-runner.js watchWindow), and the task's time limit bounds it. The root's
    // watchdog stops a reviewer that shows neither model output nor tool activity (src/team-plugin.js).
    bounds: { modelRequests: agentBounds(specialist).modelRequests, timeoutMs: specialist.timeoutMs ?? NO_TIME_LIMIT_MS },
    team: { concurrency: policy.concurrency, prefillLimit: policy.prefillLimit, reconcile: policy.reconcile },
    ...(standing ? { standing } : {}),
    ...(tuning?.text ? { tuning: { model: tuning.model, version: tuning.version, text: tuning.text } } : {}),
  })
}

// The model an agent's work is frozen with: its own, or the same model on another server that
// placement chose because its own server was full (equivalentModels).
function overflowModel(registry, agentName, model) {
  const own = registry.specialists[agentName].model
  if (model === undefined || model === own) return own
  if (!equivalentModels(registry, own).includes(model)) throw new Error(`${model} does not serve ${agentName}'s model on another server where work may overflow`)
  return model
}

// Workers never run on the coordinator's lane, and share its server only once main is pinned.
function workerLane(registry, agentName, selected) {
  const problem = laneProblem(registry, agentName, selected)
  if (problem) throw new Error(problem)
  return laneKey(selected.provider, selected.model)
}

// Why an agent cannot have a lane beside the coordinator, if it cannot. A launch skips such a
// reviewer (save validation names it) instead of failing outright.
export function laneProblem(registry, agentName, selected = resolveModel(registry, registry.specialists[agentName].model)) {
  const main = resolveModel(registry, registry.main, false)
  if (main.model.slot !== undefined && physicalKey(main.provider.baseURL) === physicalKey(selected.provider.baseURL)
    && (selected.model.slot === undefined || selected.model.slot === main.model.slot))
    return `${agentName} would run on the coordinator's lane ${laneKey(main.provider, main.model)}; give it its own slot or destination`
  if (main.model.slot === undefined && selected.model.slot !== undefined && physicalKey(main.provider.baseURL) === physicalKey(selected.provider.baseURL))
    return `${agentName} uses slot ${selected.model.slot} on ${new URL(selected.provider.baseURL).host}, but the main model there has no slot; pin the main model first with nurelcode slots configure`
}

export function teamReport(registry) {
  const team = registry.team ?? {}
  const ceiling = budgetCeiling(registry)
  const rewards = rewardSettings(registry)
  const angles = angleSettings(registry)
  const destinations = [...new Map(Object.values(registry.providers).filter((provider) => provider.kind !== "openai-images")
    .map((provider) => [serverKey(provider.baseURL), provider])).values()]
  return [
    ...(teamRoster(registry).length ? renderTeam(registry) : ["No native agents are enabled."]),
    "",
    `Worktree setup: ${team.worktreeSetup ?? "none"} (timeout ${team.setupTimeoutMs ?? TEAM_DEFAULTS.setupTimeoutMs} ms; a project's .nurel/testing.json setup replaces it there, with the same timeout)`,
    `Worktree artifacts: ${team.worktreeArtifacts?.length ? team.worktreeArtifacts.join(", ") : "none declared"}; dependency folders a setup or test fills (${DEPENDENCY_FOLDERS.join(", ")}, at any depth such as web/node_modules) are always allowed unless the project tracks them, other output a test leaves that the project's .gitignore ignores is removed after the run, and every other extra file is refused`,
    ...((team.worktreeSetup || team.test) && !team.worktreeArtifacts?.length
      ? ["Setup/test commands that create other outputs (a build folder, say) need them declared with --artifact."] : []),
    `Worktree cache: ${worktreeCache(team).length ? worktreeCache(team).join(", ") : "none"} (${team.worktreeCache === undefined ? "the artifacts that name node_modules; " : ""}kept in a coder's worktree for its next task, whose setup is skipped while the setup command and manifests are unchanged)`,
    `Test command: ${team.test ?? "none"} (the full suite unless a project's .nurel/testing.json sets one; detection fills in the rest, and each task's test tier picks what the gate runs: nurelcode testing show)`,
    `Concurrent test gates: ${team.testConcurrency ?? TEAM_DEFAULTS.testConcurrency} · failed checks retry once on the same candidate`,
    `Content rejections: ${team.reviewRounds ?? TEAM_DEFAULTS.reviewRounds} · queue limit: ${team.queueLimit ?? TEAM_DEFAULTS.queueLimit} · merge: ${team.merge ?? TEAM_DEFAULTS.merge}${team.target ? ` · target branch: ${team.target}` : ""}`,
    `Coder budget ceiling: ${ceiling.steps} steps a turn, ${ceiling.continuations} continuations (main may raise a running task's budget up to this; a coder that reaches its budget while making progress is continued ${BUDGET_DEFAULTS.continuations} times by default)`,
    `Coder time: ${ceiling.minutes ? `each new task's time limit is ${ceiling.minutes} min` : "no time limit: time alone never stops a coder; main hears of one only when it stops making progress"} · a turn without model output or tool activity for ${team.stallMinutes ?? BUDGET_DEFAULTS.stallMinutes} min between its model requests is stalled and resumed`,
    `Rebase review: ${team.rebaseReview ?? TEAM_DEFAULTS.rebaseReview} (${team.rebaseReview === "always" ? "every rebased candidate is reviewed again" : "identical clean patches keep approval"}; fresh tests always run)`,
    team.sessionDays === false ? "Ended tasks' sessions: kept for good (no launch deletes them)" : `Ended tasks' sessions: kept ${team.sessionDays ?? TEAM_DEFAULTS.sessionDays} days after their last update, then deleted at a launch`,
    `Team pause: coders get ${team.wrapUpMinutes ?? TEAM_DEFAULTS.wrapUpMinutes} min to wrap up · auto-pause ${team.autoPause === false ? "off" : `after ${team.outageMinutes ?? TEAM_DEFAULTS.outageMinutes} min with every model server unreachable, resuming when one answers`}`,
    Object.keys(rewards.behaviours).length
      ? `Rewards: ${Object.entries(rewards.behaviours).map(([id, text]) => `${id} (${text})`).join(", ")} · standing picks among free coders: ${rewards.prefer ? "on" : "off"}`
      : "Rewards: off (main records no rewards or concerns)",
    `Task profiles: ${Object.entries(profileSettings(registry)).map(([name, settings]) => `${name} effort ${settings.effort}, budget ×${settings.budget}, output ${settings.output === "room" ? "room" : `×${settings.output}`}`).join(" · ")} (main picks one per task, or NurelCode does from its tier and brief; reviews use configured effort or Connect role recommendations before tier defaults)`,
    `Review angles: ${angles.mode} (${{ on: "a visual task's first review and its coder get the checklist once", off: "no checklists or reminders", strict: "every review answers each angle; a visual task's coder gets the checklist once" }[angles.mode]})${angles.mode === "off" ? "" : ` · main: a step back after ${angles.tasks} merged task${angles.tasks === 1 ? "" : "s"}, ${angles.minutes ? `at most one reminder per ${angles.minutes} minute${angles.minutes === 1 ? "" : "s"}` : "no cooldown"}`}`,
    "Destinations:",
    ...destinations.map((provider) => {
      const policy = teamPolicy(registry, provider)
      return `  ${policy.destination}: concurrency ${policy.concurrency}, prefill limit ${policy.prefillLimit || "off"}, reconcile ${policy.reconcile}${preferenceOf(registry, provider) ? `, prefer ${preferenceOf(registry, provider)}` : ""}`
    }),
    "",
  ].join("\n")
}

// "none" clears a command or branch, "default" clears a number or a destination entry.
export function updateTeam(registry, options) {
  const team = { ...(registry.team ?? {}) }
  let changed = false
  if (options["rebase-review"] !== undefined) {
    changed = true
    if (options["rebase-review"] === "default") delete team.rebaseReview
    else team.rebaseReview = options["rebase-review"]
  }
  if (options.artifact !== undefined) {
    changed = true
    const patterns = options.artifact
    if (!Array.isArray(patterns) || patterns.includes("none") && patterns.length !== 1) throw new Error("Use --artifact none alone to clear artifact paths")
    if (patterns[0] === "none") delete team.worktreeArtifacts
    else team.worktreeArtifacts = [...new Set(patterns)]
  }
  if (options.cache !== undefined) {
    changed = true
    const patterns = options.cache
    if (!Array.isArray(patterns) || patterns.some((pattern) => ["none", "default"].includes(pattern)) && patterns.length !== 1)
      throw new Error("Use --cache none or --cache default alone")
    if (patterns[0] === "default") delete team.worktreeCache
    else team.worktreeCache = patterns[0] === "none" ? [] : [...new Set(patterns)]
  }
  if (options["auto-pause"] !== undefined) {
    changed = true
    if (!["on", "off", "default"].includes(options["auto-pause"])) throw new Error("Use --auto-pause on, off or default")
    if (options["auto-pause"] === "default") delete team.autoPause
    else team.autoPause = options["auto-pause"] === "on"
  }
  if (options["review-angles"] !== undefined) {
    changed = true
    if (options["review-angles"] === "default") delete team.reviewAngles
    else team.reviewAngles = options["review-angles"]
  }
  // --review-cadence TASKS/MINUTES: a step back after TASKS merged tasks, and at most one main
  // reminder per MINUTES; TASKS alone keeps the minutes.
  if (options["review-cadence"] !== undefined) {
    changed = true
    const value = options["review-cadence"]
    const match = /^(\d{1,4})(?:\/(\d{1,5}))?$/.exec(value)
    if (value !== "default" && !match) throw new Error("Use --review-cadence TASKS/MINUTES, such as 3/30, or default")
    if (value === "default") delete team.reviewCadence
    else team.reviewCadence = { ...team.reviewCadence, tasks: Number(match[1]), ...match[2] === undefined ? {} : { minutes: Number(match[2]) } }
  }
  if (options["task-profile"] !== undefined) {
    changed = true
    const profiles = changedProfiles(team.profiles, options["task-profile"])
    if (profiles) team.profiles = profiles
    else delete team.profiles
  }
  if (options.reward !== undefined || options["reward-prefer"] !== undefined) {
    changed = true
    const rewards = Object.fromEntries(Object.entries({ ...team.rewards, ...rewardOptions(options) }).filter(([, value]) => value !== undefined))
    if (Object.keys(rewards).length) team.rewards = rewards
    else delete team.rewards
  }
  for (const [option, key] of [["worktree-setup", "worktreeSetup"], ["test", "test"], ["target", "target"], ["merge", "merge"]]) {
    if (options[option] === undefined) continue
    changed = true
    if (options[option] === "none" && key !== "merge") delete team[key]
    else team[key] = options[option]
  }
  for (const [option, key] of [["setup-timeout-ms", "setupTimeoutMs"], ["review-rounds", "reviewRounds"], ["queue-limit", "queueLimit"], ["test-concurrency", "testConcurrency"],
    ["max-steps", "maxSteps"], ["max-continuations", "maxContinuations"], ["max-task-minutes", "maxTaskMinutes"], ["stall-minutes", "stallMinutes"],
    ["outage-minutes", "outageMinutes"], ["wrap-up-minutes", "wrapUpMinutes"], ["session-days", "sessionDays"], ["repeat-limit", "repeatLimit"], ["cycle-limit", "cycleLimit"]]) {
    if (options[option] === undefined) continue
    changed = true
    if (options[option] === "default") delete team[key]
    else team[key] = option === "session-days" && options[option] === "off" ? false : Number(options[option])
  }
  for (const [option, key, parse] of [["concurrency", "concurrency", Number], ["prefill-limit", "prefillLimit", Number], ["reconcile", "reconcile", String], ["prefer", "prefer", Number]]) {
    for (const assignment of options[option] ?? []) {
      changed = true
      const split = assignment.lastIndexOf("=")
      if (split < 1) throw new Error(`Use --${option} DESTINATION=VALUE`)
      const destination = URL.canParse(assignment.slice(0, split)) ? serverKey(assignment.slice(0, split)) : undefined
      if (!destination) throw new Error(`Invalid destination in --${option} ${assignment}`)
      if (key === "reconcile" && !["default", "trust-disconnect"].includes(assignment.slice(split + 1))
        && Object.values(registry.providers).some((provider) => provider.kind === "nurel" && serverKey(provider.baseURL) === destination))
        throw new Error(`${destination} is a nurel gateway, which ends a request when its connection ends; its lane always uses trust-disconnect`)
      const map = { ...(team[key] ?? {}) }
      if (assignment.slice(split + 1) === "default") delete map[destination]
      else map[destination] = parse(assignment.slice(split + 1))
      if (Object.keys(map).length) team[key] = map
      else delete team[key]
    }
  }
  if (!changed) throw new Error("Use team set with at least one option; see nurelcode team set -h")
  const candidate = structuredClone(registry)
  if (Object.keys(team).length) candidate.team = team
  else delete candidate.team
  return candidate
}

// --reward ID=DESCRIPTION (repeat; replaces the list), none (rewards off) or default; --reward-prefer
// on, off or default. Only the options given change; the registry check validates the result.
function rewardOptions(options) {
  const prefer = options["reward-prefer"]
  if (prefer !== undefined && !["on", "off", "default"].includes(prefer)) throw new Error("Use --reward-prefer on, off or default")
  const list = options.reward
  if (list !== undefined && (!Array.isArray(list) || list.some((item) => ["none", "default"].includes(item)) && list.length !== 1))
    throw new Error("Use --reward none or --reward default alone")
  // undefined is the default, which the caller removes.
  return {
    ...(list === undefined ? {} : { behaviours: list[0] === "default" ? undefined : list[0] === "none" ? {} : Object.fromEntries(list.map((item) => {
      const split = item.indexOf("=")
      if (split < 1) throw new Error(`Use --reward ID=DESCRIPTION, such as --reward "tests=tests that prove the change"`)
      return [item.slice(0, split).trim(), item.slice(split + 1).trim()]
    })) }),
    ...(prefer === undefined ? {} : { prefer: prefer === "default" ? undefined : prefer === "on" }),
  }
}
