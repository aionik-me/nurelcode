import { goodFor, resolveModel } from "./registry.js"
import { effortProfile, effortRank, liveEffortProfile, reachableEffort } from "./effort-policy.js"
import { thinks } from "./output-budget.js"
import { thinkingDialect } from "./generation.js"
import { learnedFor, learnedKey, modelIdentity } from "./model-identity.js"
import { TASK_NOTE_LIMIT } from "./team-admission-hooks.js"

// How hard a task's coder thinks and how much room it gets, chosen per task: a profile names a named
// effort level (src/effort-policy.js) and multipliers for the task's step, request and tool budget
// and for its output budget. Main picks one in workflow_task_start, or NurelCode picks one from the
// task's signals and says why; it is frozen with the task (team-config.js freezeTask). Deep implementation
// can vary effort within its ceiling when changes leave the prompt prefix intact. An explicit
// effort from main (including workflow_task_budget) takes precedence. A library, not a plugin.

export const PROFILES = ["focused", "standard", "deep"]
// The user replaces these with team set --task-profile or main's accepted team.profiles proposal.
// output is a multiplier of the coder's usual output budget, or "room": everything its context
// leaves, within its server's own output limit. focused keeps the usual output: its low effort
// already thinks less, and a reply that reaches a lower cap is cut off mid-thought.
export const PROFILE_DEFAULTS = {
  focused: { effort: "low", budget: 0.5, output: 1 },
  standard: { effort: "default", budget: 1, output: 1 },
  deep: { effort: "max", budget: 1.5, output: "room" },
}
// plan: a read-only investigation or design task whose final reply is a plan, handed to the tasks
// that continue from it (src/team-broker.js); implement: every other task.
export const TASK_KINDS = ["implement", "plan"]
// Reviews follow the risk of what they review: a small change needs a quick look.
const REVIEW_PROFILE = { T0: "focused", T1: "focused", T2: "standard", T3: "deep" }
const LEVEL = /^[a-z][a-z0-9-]{0,31}$/
const DEEP_WORDS = /\b(?:design\w*|architect\w*|investigat\w*|diagnos\w*|root[- ]cause|race condition|deadlock|intermittent|flaky|migrat\w*|redesign|rewrite|algorithm\w*|concurren\w*|security|performance|optimi[sz]\w*|hard bug)\b/i
const QUICK_WORDS = /\b(?:typos?|rename|bump|one[- ]line|small fix|quick fix|config value|lint|formatting|readme|wording|comment)\b/i
const MIN_OUTPUT = 8192

/** The profiles as the user set them (team.profiles), each over its default. */
export function profileSettings(registry) {
  const own = registry?.team?.profiles ?? {}
  return Object.fromEntries(PROFILES.map((name) => [name, { ...PROFILE_DEFAULTS[name], ...own[name] }]))
}

export function validateProfiles(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length)
    throw new Error("team.profiles must map focused, standard or deep to their settings")
  for (const [name, settings] of Object.entries(value)) {
    if (!PROFILES.includes(name)) throw new Error(`Unknown task profile ${name}; use ${PROFILES.join(", ")}`)
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || !Object.keys(settings).length || Object.keys(settings).some((key) => !["effort", "budget", "output"].includes(key)))
      throw new Error(`team.profiles.${name} takes effort, budget and output`)
    if (settings.effort !== undefined && (typeof settings.effort !== "string" || !LEVEL.test(settings.effort)))
      throw new Error(`Invalid team.profiles.${name}.effort; use a named level such as low, high or max, or default`)
    if (settings.budget !== undefined && !multiplier(settings.budget)) throw new Error(`Invalid team.profiles.${name}.budget; use a multiplier from 0.25 to 4`)
    if (settings.output !== undefined && settings.output !== "room" && !multiplier(settings.output))
      throw new Error(`Invalid team.profiles.${name}.output; use a multiplier from 0.25 to 4, or room`)
  }
}

const multiplier = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0.25 && value <= 4

/**
 * --task-profile NAME=effort:LEVEL,budget:N,output:N|room (repeat, or ";" between them), NAME=default
 * or default alone: the team.profiles the change leaves, undefined for none. The registry check
 * validates the result.
 */
export function changedProfiles(current, values) {
  const items = (Array.isArray(values) ? values : [values]).flatMap((value) => String(value).split(";")).map((item) => item.trim()).filter(Boolean)
  if (!items.length) throw new Error("Use --task-profile NAME=effort:LEVEL,budget:N,output:N|room, NAME=default or default")
  if (items.includes("default")) {
    if (items.length !== 1) throw new Error("Use --task-profile default alone")
    return undefined
  }
  const next = structuredClone(current ?? {})
  for (const item of items) {
    const split = item.indexOf("=")
    const name = item.slice(0, split).trim()
    if (split < 1 || !PROFILES.includes(name)) throw new Error(`Use --task-profile NAME=SETTINGS with NAME one of ${PROFILES.join(", ")}: ${item}`)
    if (item.slice(split + 1).trim() === "default") {
      delete next[name]
      continue
    }
    next[name] = { ...next[name], ...Object.fromEntries(item.slice(split + 1).split(",").map((pair) => {
      const [key, value = ""] = pair.split(":").map((part) => part.trim())
      if (!["effort", "budget", "output"].includes(key)) throw new Error(`Unknown task profile setting ${key || pair}; use effort, budget or output`)
      return [key, key === "effort" || value === "room" ? value : Number(value)]
    })) }
  }
  return Object.keys(next).length ? next : undefined
}

/**
 * What a new task runs with (snapshot.work): its kind, profile and why, its effort and who chose it,
 * and its budget and output multipliers. input: main's profile, effort and kind, the task's tier
 * (main's, else the suggested one), title, prompt, domain ("3d", "game", "web-game", "ui" or "code"), plan (the plan task it
 * builds from) and tuned (the coder's defaults from its model's tuning overlay: profile, effort).
 * selected is the coder's resolved model.
 */
export function taskWork(registry, agentName, selected, input) {
  const kind = input.kind ?? TASK_KINDS[0]
  const choice = chooseProfile({ ...input, kind, tuned: input.tuned?.profile })
  const settings = profileSettings(registry)[choice.profile]
  const levels = effortProfile(selected.provider, selected.model)
  const automatic = selected.provider.kind === "nurel" && selected.model.gateway?.role && !registry.team?.profiles?.[choice.profile]?.effort
  const target = kind === "plan" && !input.profile ? "medium"
    : choice.profile === "standard" && selected.model.gateway?.role === "coder" && !levels?.recommended ? "low" : undefined
  // A gateway may map medium to high or disable thinking at low. Only use
  // canonical, thinking-enabled levels for an automatic reduction.
  const profileLevel = automatic && target && levels?.levels.includes(target) && !levels.aliases?.[target] && !levels.off?.includes(target)
    ? target : settings.effort
  const effort = taskEffort(levels, { explicit: input.effort, user: registry.effort?.[agentName], tuned: input.tuned?.effort, profileLevel })
  const adaptive = kind === "implement" && choice.profile === "deep" && effort.by === "profile"
    && registry.team?.profiles?.deep?.effort === undefined && adaptiveLevels(levels, effort.level)
  return { kind, ...(adaptive ? { adaptive: true } : {}), profile: choice.profile, by: choice.by, reason: choice.reason, domain: input.domain ?? "code", ...(input.tier ? { tier: input.tier } : {}),
    effort, budget: settings.budget, output: settings.output, ...(input.plan ? { plan: input.plan } : {}) }
}

// Never invent a level, turn thinking off, or switch a template that re-reads the prefix.
// Recheck the exact route at sampling time in case a gateway has changed its levels.
export function adaptiveLevels(profile, ceiling) {
  return profile && !profile.prefixChanges && ["high", "xhigh", "max"].includes(ceiling)
    && [ceiling, "low", "high"].every((level) => profile.levels.includes(level))
    && !profile.aliases?.low && !profile.aliases?.high && !profile.off?.includes("low") && !profile.off?.includes("high") && !profile.kwargs
}

/**
 * The profile for a task: main's, or one picked from its kind, tier, domain and brief, with the
 * reason. tuned, the coder's default profile from its model's tuning overlay, replaces standard
 * where nothing in the task asks for a quicker or deeper one.
 */
export function chooseProfile({ profile, kind, tier, title = "", prompt = "", domain, plan, tuned }) {
  if (profile) return { profile, by: "main", reason: "set by main" }
  const picked = (name, reason) => ({ profile: name, by: "nurelcode", reason })
  if (kind === "plan") return picked("deep", "a plan task thinks the work through before others build it")
  if (domain === "3d") return picked("deep", "3D asset work")
  if (tier === "T3") return picked("deep", "test tier T3, cross-cutting or risky")
  if (plan) return picked("focused", `it builds one part of plan task ${plan}`)
  const text = `${title}\n${prompt}`
  // A design heading or a reference to an existing design is common in implementation briefs.
  const hard = DEEP_WORDS.exec(text.replace(/\bdesign(?=\s*[:\n]|\s+(?:notes|spec|reference|guidelines|doc|tokens)\b)|\b(?:the|existing|provided|current) design\b/gi, " "))
  if (hard) return picked("deep", `the brief says "${hard[0]}"`)
  if (tier === "T0") return picked("focused", "test tier T0, docs or config")
  const quick = QUICK_WORDS.exec(text)
  if (quick) return picked("focused", `the brief says "${quick[0]}"`)
  if (tier === "T1" && prompt.length <= 1500) return picked("focused", "test tier T1 and a short brief")
  if (tuned) return picked(tuned, "its model's tuning sets it as the default")
  return picked("standard", tier ? `test tier ${tier}` : "no signal for a quicker or deeper task")
}

/**
 * The effort level a task asks its model for: main's explicit one, else the one the user set for the
 * agent (nurelcode effort set), else its model's tuning overlay's, else its profile's. A level the
 * model lacks becomes the highest it has below it (reachableEffort); level null is the model's own
 * default. by names who chose it.
 */
export function taskEffort(levels, { explicit, user, tuned, profileLevel }) {
  if (explicit !== undefined && (typeof explicit !== "string" || !LEVEL.test(explicit))) throw new Error("effort must be a named level such as low, high or max, or default")
  const asked = explicit !== undefined ? { level: explicit, by: "main" } : user ? { level: user, by: "user" } : tuned ? { level: tuned, by: "tuning" }
    : { level: profileLevel ?? "default", by: "profile" }
  if (asked.level === "default") return { level: null, by: asked.by, asked: "default" }
  if (!levels) return { level: null, by: asked.by, asked: asked.level, note: "its model has no named effort levels, so it runs at its own default" }
  const level = reachableEffort(levels, asked.level)
  if (level === asked.level) return { level, by: asked.by, asked: asked.level }
  return { level: level === "default" ? null : level, by: asked.by, asked: asked.level,
    note: level === "default" ? `its model has no level at or below ${asked.level}, so it runs at its own default` : `${level} is its model's nearest level` }
}

/**
 * A reviewer follows explicit settings, then its Connect role, then tuning or tier defaults.
 * Null leaves the request at its model's default.
 */
export function reviewEffort(registry, agentName, selected, tier, tuned) {
  const user = registry.effort?.[agentName]
  if (user) return user
  const profile = effortProfile(selected.provider, selected.model)
  const name = REVIEW_PROFILE[tier]
  // A test tier describes required evidence. It cannot override a qualified
  // role default. Keep explicit per-agent and custom profile choices intact.
  const override = registry.team?.profiles?.[name]?.effort
  if (override) return taskEffort(profile, { profileLevel: override }).level
  if (selected.provider.kind === "nurel" && selected.model.gateway?.role && profile?.recommended
    && effortRank(profile, profile.recommended) >= 0) return profile.recommended
  if (tuned) return taskEffort(profile, { tuned }).level
  return name ? taskEffort(profile, { profileLevel: profileSettings(registry)[name].effort }).level : null
}

/** A coder's frozen bounds under a budget multiplier: steps within the user's ceiling, never below a working minimum. */
export function scaledBounds(bounds, scale, ceiling) {
  if (!scale || scale === 1) return bounds
  return { ...bounds, steps: Math.min(ceiling.steps, Math.max(4, Math.round(bounds.steps * scale))),
    modelRequests: Math.max(8, Math.round(bounds.modelRequests * scale)), toolCalls: Math.max(16, Math.round(bounds.toolCalls * scale)) }
}

/**
 * A coder's output budget (src/output-budget.js outputBudget) under its profile: a multiplier of
 * the usual budget, never below MIN_OUTPUT nor above what the model may generate, or room, all its
 * context leaves within its server's own output limit. A cap the user set (a manual output model,
 * or generation maxOutputTokens) is never raised, and a budget the server decides stays its.
 */
export function scaledOutput(budget, output, model) {
  if (!budget || budget.maxTokens === undefined || output === undefined || output === 1) return budget
  const user = model.generation?.roles?.coder?.maxOutputTokens ?? model.generation?.maxOutputTokens
  const context = model.context ?? 32768
  // A budget that already asks for its room keeps it; a user's cap or a manual output is the ceiling.
  const ceiling = budget.room || budget.manual || user !== undefined ? budget.maxTokens
    : Math.max(budget.maxTokens, Math.min(context - Math.max(2048, Math.ceil(context / 50)), model.serverOutput > 0 ? model.serverOutput : Infinity))
  const base = budget.room ? budget.thinking + (budget.answer ?? 32768) : budget.maxTokens
  const maxTokens = output === "room" ? ceiling : Math.min(ceiling, Math.max(MIN_OUTPUT, Math.round(base * output)))
  if (maxTokens === budget.maxTokens) return budget
  // A fixed cap now, so a request's room only lowers it (fitOutput); thinking keeps its share of
  // the budget, and a server's own thinking cap still bounds it.
  const fixed = Object.fromEntries(Object.entries(budget).filter(([key]) => key !== "room"))
  return { ...fixed, maxTokens, thinking: Math.min(Math.round(budget.thinking * maxTokens / base), model.thinking?.server ?? Infinity, maxTokens) }
}

/**
 * The note a coder's assignment carries about its profile and effort; for a plan task, how to deliver
 * its plan; and for a task that builds from a plan task, that plan (its plans record), as its planner
 * wrote it. The note is one admission note, so it fits TASK_NOTE_LIMIT: a plan's numbered steps come
 * last, so a plan is whole up to that bound, and only a longer one is cut at its end, saying so.
 */
export function workNote(work, plan) {
  if (!work) return undefined
  const effort = work.adaptive ? `adaptive effort up to ${work.effort.level}` : work.effort.level ? `effort ${work.effort.level}` : "its model's default effort"
  const chosen = work.by === "main" ? "main chose it" : `NurelCode chose it: ${work.reason}`
  const style = { focused: "Keep it tight: make the change, check it, then commit and submit; explore only what the change needs.",
    deep: work.adaptive ? "Start with a small inspection. Use the results to decide the next edit or check. Spend deeper reasoning on difficult decisions and failed checks. Verify the result before submitting." : "Take the time to think it through: read what the change touches and weigh the alternatives and edge cases before you edit.", standard: "" }[work.profile]
  const planning = work.kind === "plan"
    ? " This is a plan task: investigate and design, and change nothing. Edits, commits, test runs and submissions are refused; Bash is for reading and running checks, and nothing you change is kept. End your turn with the plan as your final reply, in markdown: the goal, what you found (with file:line), the design, then numbered implementation steps, each small enough for one focused task, with the files it touches and how to verify it. NurelCode hands that reply to the tasks main starts from it."
    : ""
  const note = `Work profile: ${work.profile}, ${effort} (${chosen}).${style ? ` ${style}` : ""}${planning}`
  if (!plan) return note
  const head = `${note}\n\nThis task builds from the plan of ${plan.agent}'s plan task ${plan.taskID} (${clip(plan.title, 200)}). Do the part your assignment names; the plan:\n\n`
  const cut = "\n[… the rest of the plan was cut; ask main with workflow_message for a part you need]"
  const room = TASK_NOTE_LIMIT - head.length
  return plan.plan.length <= room ? `${head}${plan.plan}` : `${head}${plan.plan.slice(0, room - cut.length)}${cut}`
}

/**
 * What a [Team watch] note suggests for a coder without progress, looping or burning its budget:
 * a higher effort for its next requests while its model has one, a coder on a deeper or different
 * model, and splitting the task. raised is the effort main set since it started; learned is the
 * team's record by model (src/team-outcomes.js learnedModels).
 */
export function escalationAdvice(registry, task, { raised, learned = {} } = {}) {
  const frozen = task.snapshot.model
  const levels = liveEffortProfile(registry, frozen)
  // "default" runs the model's own default level.
  const current = [raised, task.snapshot.effort].find((level) => level && level !== "default") ?? levels?.recommended ?? levels?.default
  // Without a known current level, the model's highest is the step up.
  const next = levels && (current ? ranked(levels).find((level) => effortRank(levels, level) > effortRank(levels, current)) : ranked(levels).at(-1))
  const work = task.snapshot.work
  const options = [
    next && `raise its effort for its next requests with workflow_task_budget effort "${next}"${levels.prefixChanges ? " (its model rereads the cached prompt once when effort changes)" : ""}`,
    deeperCoder(registry, task, levels, learned),
    `split it: cancel it, then start focused tasks for its parts, the first with continue_from "${task.id}"`,
  ].filter(Boolean)
  return `It runs ${work?.profile ?? "standard"} at ${current ? `effort ${current}` : "its model's default effort"}. To escalate: ${options.join("; or ")}.`
}

// Another enabled coder whose model thinks deeper (a higher top effort level, or thinking where this
// one does not) or has the better record on deep tasks; the best of them, as a suggestion.
function deeperCoder(registry, task, levels, learned) {
  const mine = { top: levels ? topRank(levels) : -1, thinks: thinks(task.snapshot.model.provider.models[task.snapshot.model.alias], task.snapshot.model.provider) === true,
    deep: learned[learnedKey(modelIdentity(task.snapshot.model.provider, task.snapshot.model.provider.models[task.snapshot.model.alias]))]?.profiles?.deep?.success ?? -1 }
  const candidates = Object.entries(registry.specialists).filter(([name, item]) => name !== task.agent && item.enabled && item.kind === "agent" && item.role === "coder" && item.model
    && item.model !== task.snapshot.model.reference).flatMap(([name, item]) => {
    const selected = resolveModel(registry, item.model, false)
    const own = effortProfile(selected.provider, selected.model)
    const theirs = { top: own ? topRank(own) : -1, thinks: thinks(selected.model, selected.provider) === true, deep: learnedFor(learned, registry, item.model)?.profiles?.deep?.success ?? -1 }
    const why = [theirs.deep >= 0 && theirs.deep > mine.deep ? `${theirs.deep}% of its deep tasks succeeded` : undefined,
      theirs.thinks && !mine.thinks ? "it thinks" : undefined, theirs.top > mine.top && own ? `effort up to ${ranked(own).at(-1)}` : undefined].filter(Boolean)
    return why.length ? [{ name, reference: item.model, why, score: [theirs.deep, Number(theirs.thinks), theirs.top] }] : []
  }).sort((a, b) => b.score[0] - a.score[0] || b.score[1] - a.score[1] || b.score[2] - a.score[2] || a.name.localeCompare(b.name))
  const best = candidates[0]
  return best && `hand it to ${best.name} (${best.reference}: ${best.why.join(", ")}): cancel it with workflow_task_cancel (its work is saved), then workflow_task_start agent "${best.name}" profile "deep" continue_from "${task.id}"`
}

const ranked = (profile) => profile.levels.filter((item) => effortRank(profile, item) >= 0).toSorted((a, b) => effortRank(profile, a) - effortRank(profile, b))
const topRank = (profile) => Math.max(-1, ...profile.levels.map((level) => effortRank(profile, level)))

/**
 * Main's capability card: one line per model the team's coders and reviewers run on, built once at
 * launch from the registry, the gateway's caps and the team's record (learned, by model identity;
 * src/team-outcomes.js), which a reload repeats, so the prompt stays the same for the session. A
 * Nurel Connect role is served by whichever model the gateway gives it, which can change during the
 * session: its line says so instead of naming that model's thinking, effort and context, and main
 * hears of each change in a note (src/model-sync-plugin.js).
 */
export function capabilityCard(registry, learned = {}) {
  const agents = Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.kind === "agent" && item.model && (item.role ?? "reviewer") !== "primary")
  const lines = Object.entries(Object.groupBy(agents, ([, item]) => item.model)).sort(([left], [right]) => left.localeCompare(right)).map(([reference, list]) => {
    const selected = resolveModel(registry, reference, false)
    const levels = effortProfile(selected.provider, selected.model)
    // The record of the model that runs under the reference now, never one that had its name before.
    const known = learnedFor(learned, registry, reference)
    const thinking = thinks(selected.model, selected.provider)
    const role = selected.provider.kind === "nurel" ? selected.model.gateway?.role : undefined
    const served = role ? [`served by whatever @${role} serves now (a note says when that changes, with its context and effort levels)`]
      : [thinking === true ? "thinks" : thinking === false ? "no thinking" : "thinking unknown", thinking !== false ? thinkingDialect(selected.provider, selected.model).card : undefined,
        levels ? `effort ${levels.levels.join("|")}${levels.recommended ?? levels.default ? `, default ${levels.recommended ?? levels.default}` : ""}${levels.prefixChanges ? " (a change rereads its cached prompt)" : ""}` : "no effort levels"]
    const facts = [...served, known?.speed ? `${known.speed} tok/s` : "speed not measured yet", !role && selected.model.context ? `${tokens(selected.model.context)} context` : undefined, goodFor(selected) || undefined]
    const record = PROFILES.flatMap((name) => {
      const stats = known?.profiles?.[name]
      return stats ? [`${name}: ${stats.tasks} tasks, median ${stats.minutes} min, ${stats.rounds} review round${stats.rounds === 1 ? "" : "s"}, ${stats.success}% succeeded`] : []
    })
    const roles = Object.entries(Object.groupBy(list, ([, item]) => item.role ?? "reviewer")).map(([role, items]) => `${role} ${items.map(([name]) => name).join(", ")}`).join("; ")
    return `- ${reference} (${roles}): ${facts.filter(Boolean).join("; ")}${record.length ? ` · ${record.join(" · ")}` : ""}`
  })
  return lines.length ? ["Capability card (fixed for this session; a model's record by profile appears once it has finished 5 such tasks):", ...lines] : []
}

const tokens = (count) => count >= 1048576 && count % 1048576 === 0 ? `${count / 1048576}M` : count >= 1024 ? `${Math.round(count / 1024)}K` : String(count)

function clip(text, length) {
  const value = String(text ?? "")
  return value.length > length ? `${value.slice(0, length - 1)}…` : value
}
