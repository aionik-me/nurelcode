import { compactionTrigger } from "./compaction.js"
import { generationTarget } from "./generation.js"
import { modelIdentity } from "./model-identity.js"
import { referenceModel } from "./tuning.js"
import { ranExtend } from "./thinking-continuity.js"

// How each model's context is kept, decided in one place (contextStrategy), and what its server
// reports about thinking continuity, observed per model from the timing log (thinkingSummary).
// NurelCode compaction works between turns and shrinks the history; a nurel gateway's thinking
// continuity works inside one reply, folding reasoning while the model thinks, when its operator's
// default runs it or a role the user opted in asks for it (src/generation.js thinkingRequests). Both
// stay on: a reply that ran extend tells the runtime the context it leaves, so it is compacted only
// when that is full (src/thinking-continuity.js). The decision point picks one of NurelCode's own
// strategies, and the gateway's reports are recorded and shown (nurelcode generation show, tune
// mode's evidence). A library, not a plugin.

/**
 * A model's context strategy: prune-at-compaction where NurelCode knows where the runtime compacts it
 * (its trigger, src/compaction.js compactionTrigger), runtime-compaction otherwise; with the trigger,
 * and the thinking continuity its gateway advertises (gateway.continuity, src/nurel-connect.js
 * CONTINUITY_CAP) reported beside it. verified: the model's context was read from its server.
 * runtime-compaction: the runtime summarizes a session that fills its context; prune-at-compaction:
 * just before it would, NurelCode prunes old reasoning and long results (src/generation-runtime.js
 * pruneHistory), which can spare the summary.
 */
export function contextStrategy(registry, provider, model, { verified = false }) {
  const trigger = compactionTrigger(registry, model, provider, verified)
  return { strategy: trigger === undefined ? "runtime-compaction" : "prune-at-compaction", ...trigger !== undefined ? { trigger } : {},
    ...model.gateway?.continuity ? { continuity: model.gateway.continuity } : {} }
}

// Report v2 fields whose sum over replies says nothing (a version, a budget, a context size): the
// summary reads them as they are instead.
const UNSUMMED = ["v", "budget", "answer_reserve", "context_tokens"]

/**
 * What a model's requests in the timing log show (entries of kind model whose reference belongs to
 * it, by the caller's belongs), with the inference team's report v2 (contract section 4): how many,
 * how many a server's thinking continuity reported on (by the mode its header named, the replies it
 * acted on, why thinking ended, what X-Nurel-Thinking-Contract granted and where a request fell back,
 * the other numeric fields summed and string fields counted by value), the replies it ran in extend
 * (folds, reasoning generated and carried, excised tokens, budget used, segment cache hits, context
 * tokens), reasoning tokens per reply, cut-offs, compactions (summary requests) and cache reuse. And
 * the comparison the report is for: compactions and watchdog stops per request in sessions with extend
 * replies against the others, and, given outcomes (the model's coding tasks), how many succeeded with
 * and without extend replies.
 */
export function thinkingSummary(entries, belongs, outcomes) {
  const requests = entries.filter((entry) => entry.kind === "model" && belongs(entry.reference))
  const reported = requests.filter((entry) => entry.thinking)
  const usage = reported.flatMap((entry) => entry.thinking.usage ? [entry.thinking.usage] : [])
  const totals = usage.flatMap((item) => Object.entries(item)).reduce((sum, [key, value]) => typeof value === "number" && !UNSUMMED.includes(key) ? { ...sum, [key]: (sum[key] ?? 0) + value } : sum, {})
  const values = usage.flatMap((item) => Object.entries(item)).filter(([, value]) => ["string", "boolean"].includes(typeof value)).map(([key, value]) => `${key}=${value}`)
  const reasoning = requests.map((entry) => entry.reasoningTokens).filter((value) => Number.isSafeInteger(value) && value >= 0).sort((a, b) => a - b)
  const input = requests.reduce((sum, entry) => sum + (Number.isFinite(entry.inputTokens) ? entry.inputTokens : 0), 0)
  const cached = requests.reduce((sum, entry) => sum + (Number.isFinite(entry.cachedTokens) ? entry.cachedTokens : 0), 0)
  const sum = (list, read) => list.reduce((total, item) => total + (Number.isFinite(read(item)) ? read(item) : 0), 0)
  const extended = requests.filter((entry) => ranExtend(entry.thinking))
  const reports = extended.flatMap((entry) => entry.thinking.usage ? [entry.thinking.usage] : [])
  const measured = extended.filter((entry) => Number.isSafeInteger(entry.reasoningTokens) && entry.reasoningTokens >= 0)
  const segments = reports.flatMap((report) => Array.isArray(report.segments) ? report.segments : [])
  const contexts = reports.map((report) => report.context_tokens).filter(Number.isFinite).sort((a, b) => a - b)
  const contracts = reported.flatMap((entry) => entry.thinking.contract ? [entry.thinking.contract] : [])
  // Sessions with a reply its gateway ran in extend, against the rest: their requests, compactions
  // and replies the thinking watchdog stopped.
  const sessions = new Set(extended.map((entry) => entry.session).filter(Boolean))
  const side = (inside) => {
    const mine = requests.filter((entry) => sessions.has(entry.session) === inside)
    return { requests: mine.filter((entry) => !entry.summary).length, compactions: mine.filter((entry) => entry.summary).length, watchdog: mine.filter((entry) => entry.watchdog).length }
  }
  const tasks = (inside) => {
    const mine = (outcomes ?? []).filter((outcome) => (outcome.usage ?? []).some((item) => item.extended > 0) === inside)
    return { tasks: mine.length, succeeded: mine.filter((outcome) => outcome.success).length }
  }
  return {
    requests: requests.length,
    // Acted: the report names what the gateway changed (v2's action), or a v1 server sent its "acted" comment.
    thinking: { reported: reported.length, modes: count(reported.map((entry) => entry.thinking.mode ?? "unnamed")),
      acted: reported.filter((entry) => entry.thinking.usage?.action && entry.thinking.usage.action !== "none" || entry.thinking.events?.some((event) => event.event === "acted")).length,
      stops: count(usage.map((report) => report.stop_reason).filter((value) => typeof value === "string")),
      granted: count(contracts.map((contract) => contract.mode ?? "unnamed")),
      fellBack: count(contracts.filter((contract) => contract.requested && contract.requested !== contract.mode).map((contract) => `${contract.requested} -> ${contract.mode ?? "unnamed"}`)),
      usage: totals, values: count(values) },
    extend: { replies: extended.length, folds: sum(reports, (report) => report.folds), reasoning: { generated: measured.length || !extended.length ? sum(measured, (entry) => entry.reasoningTokens) : null,
      ...(measured.length < extended.length ? { measured: measured.length } : {}), carried: sum(reports, (report) => report.reasoning_tokens?.carried) },
      excised: reports.flatMap((report) => Object.entries(report.excised_tokens ?? {})).reduce((total, [key, value]) => ({ ...total, [key]: (total[key] ?? 0) + value }), {}),
      budgetUsed: sum(reports, (report) => report.budget_used), segments: { count: segments.length, prompt: sum(segments, (item) => item.prompt), cached: sum(segments, (item) => item.cached) },
      contextTokens: { median: quantile(contexts, 0.5) ?? null, p90: quantile(contexts, 0.9) ?? null } },
    reasoningTokens: { replies: reasoning.length, median: quantile(reasoning, 0.5) ?? null, p90: quantile(reasoning, 0.9) ?? null },
    cutOffs: requests.filter((entry) => entry.finish === "length").length,
    compactions: requests.filter((entry) => entry.summary).length,
    cacheReuse: input ? Math.round(cached / input * 100) / 100 : null,
    comparison: { extend: side(true), other: side(false), ...(outcomes ? { tasks: { extend: tasks(true), other: tasks(false) } } : {}) },
  }
}

/**
 * The context section of nurelcode generation show for target (main or an agent): its strategy, as a
 * launch with the context limits read last time (discovered) decides it, and what its requests over
 * the last days of the timing log (entries) and its coding tasks (outcomes, src/team-outcomes.js) show.
 */
export function contextReport(registry, target, entries, discovered = new Set(), outcomes) {
  const selected = generationTarget(registry, target)
  const reference = `${selected.providerID}/${selected.alias}`
  return { ...contextStrategy(registry, selected.provider, selected.model, { verified: discovered.has(reference) }),
    observed: thinkingSummary(entries, (candidate) => candidate === reference, outcomes?.filter((outcome) => outcome.model === reference)) }
}

/**
 * What tune mode's evidence says about a model's server (continuity.md), from its timing-log entries
 * and its coding tasks (outcomes, the model's own), or no lines when it reported nothing: the report
 * v2 summary per model and the comparison it is for (fewer compactions and watchdog stops at equal
 * task success).
 */
export function continuityLines(registry, model, entries, outcomes = []) {
  const advertised = Object.values(registry.providers).flatMap((provider) => Object.values(provider.models).filter((item) => modelIdentity(provider, item) === model && item.gateway?.continuity)
    .map((item) => item.gateway.continuity))[0]
  const summary = thinkingSummary(entries, (reference) => referenceModel(registry, reference) === model, outcomes)
  if (!advertised && !summary.thinking.reported) return []
  const listed = (counts) => Object.entries(counts).map(([key, value]) => `${key} ${value}`).join(", ")
  const per100 = (count, requests) => requests ? `${Math.round(count / requests * 1000) / 10} per 100 requests` : "no requests"
  const side = (label, item) => `${label}: ${item.requests} requests, ${item.compactions} compactions (${per100(item.compactions, item.requests)}), ${item.watchdog} watchdog stops (${per100(item.watchdog, item.requests)})`
  const extend = summary.extend
  const tasks = summary.comparison.tasks
  return [
    advertised ? `The gateway advertises server thinking continuity: ${advertised.mode}, version ${advertised.version}.` : "The gateway advertises no server thinking continuity.",
    `Of ${summary.requests} requests, ${summary.thinking.reported} carried a thinking continuity report (${listed(summary.thinking.modes) || "none"}), and it acted on ${summary.thinking.acted}.`,
    ...extend.replies ? [`Replies the gateway ran in extend: ${extend.replies}, with ${extend.folds} folds; reasoning generated ${extend.reasoning.generated ?? "unknown"}${extend.reasoning.measured === undefined ? "" : ` (${extend.reasoning.measured}/${extend.replies} replies)`}, carried ${extend.reasoning.carried}; excised ${listed(extend.excised) || "none"}; budget used ${extend.budgetUsed}; `
      + `prompt-cache hits ${extend.segments.cached} of ${extend.segments.prompt} segment prompt tokens over ${extend.segments.count} segments; context tokens median ${extend.contextTokens.median ?? "unknown"}, 90th percentile ${extend.contextTokens.p90 ?? "unknown"}.`] : [],
    ...Object.keys(summary.thinking.stops).length ? [`Why thinking ended: ${listed(summary.thinking.stops)}.`] : [],
    ...Object.keys(summary.thinking.granted).length ? [`Granted by X-Nurel-Thinking-Contract: ${listed(summary.thinking.granted)}${Object.keys(summary.thinking.fellBack).length ? `; fell back from what was asked: ${listed(summary.thinking.fellBack)}` : ""}.`] : [],
    `${side("Sessions with extend replies", summary.comparison.extend)}; ${side("other sessions", summary.comparison.other)}.`,
    ...tasks && tasks.extend.tasks + tasks.other.tasks ? [`Coding tasks with extend replies: ${tasks.extend.succeeded} of ${tasks.extend.tasks} succeeded; without: ${tasks.other.succeeded} of ${tasks.other.tasks}.`] : [],
    ...Object.keys(summary.thinking.usage).length ? [`Summed usage.nurel_thinking fields: ${listed(summary.thinking.usage)}.`] : [],
    ...Object.keys(summary.thinking.values).length ? [`Other usage.nurel_thinking values: ${Object.entries(summary.thinking.values).map(([key, value]) => `${key} (${value})`).join(", ")}.`] : [],
    `Reasoning tokens per reply: median ${summary.reasoningTokens.median ?? "unknown"}, 90th percentile ${summary.reasoningTokens.p90 ?? "unknown"}; ${summary.cutOffs} replies cut off; ${summary.compactions} compactions; cache reuse ${summary.cacheReuse ?? "unknown"}.`,
  ]
}

const count = (items) => Object.fromEntries(Object.entries(Object.groupBy(items, (item) => item)).map(([key, list]) => [key, list.length]))

function quantile(sorted, fraction) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] : undefined
}
