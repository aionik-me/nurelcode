import { summaryOutputTokens } from "./compaction-cache.js"

export function validateCompaction(settings) {
  if (settings === undefined) return
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("compaction must be an object")
  for (const key of ["auto", "prune"])
    if (settings[key] !== undefined && typeof settings[key] !== "boolean") throw new Error(`compaction.${key} must be boolean`)
  if (settings.reserved !== undefined && (!Number.isSafeInteger(settings.reserved) || settings.reserved < 0))
    throw new Error("compaction.reserved must be a nonnegative safe integer")
  if (settings.cap !== undefined && (!Number.isSafeInteger(settings.cap) || settings.cap < 1))
    throw new Error("compaction.cap must be a positive safe integer")
}

// The runtime's reserve is global. Encode each model's trigger budget in limit.input
// and emit native reserved:0, so a 512K main cannot exhaust a smaller agent.
// This is a trigger threshold, not a tokenizer or a provider admission check.
export function compactionContext(model, provider, verified = false) {
  if (!verified && model.contextMode !== "manual" && (provider?.kind === "ollama" || provider?.contextSource === "llama.cpp")) return undefined
  return model.context ?? 32768
}

// What a server-output model's session keeps free before the runtime compacts it, unless
// compaction.reserved says otherwise: a fifth of its context. A reply cut off past that point
// filled the context (src/cut-off.js).
export const compactionReserve = (context) => Math.ceil(context / 5)

// Each model's trigger budget leaves the summary its own reply room (summaryOutputTokens), so the
// summary's cache-reuse form, the session's cached conversation plus an instruction, still fits where
// the runtime compacts (src/compaction-cache.js summaryFits). A trigger past that point sent every
// summary in plain form, which re-reads everything with each tool result cut to 2,000 characters: a
// 131,072-token model with an 8,192-token output compacted at 122,880, past the 104,857 that fit, and
// a 1,048,576-token one at 1,040,384. The default reserve is the larger of that room and the model's own:
// a server-output model's fifth of its context, a manual-output model's output limit (at most 32,000, as
// the runtime keeps it). Below 80,000 tokens the summary's room (16,000 tokens, up to half the context)
// would take more than a fifth of the context, where working room matters more and a plain summary
// costs little to read: there it takes only a fifth. compaction.reserved, the user's own, replaces
// both; compaction.cap, for metered providers, holds every trigger at or below that many tokens.
export function compactionInput(registry, model, provider, verified = false) {
  const context = compactionContext(model, provider, verified)
  if (context === undefined) return undefined
  const reserved = registry.compaction?.reserved
  if (reserved >= context) throw new Error(`compaction.reserved must be below each active native model's context (${context} tokens)`)
  const input = reserved !== undefined ? context - reserved
    : context - Math.max(model.outputMode === "server" ? compactionReserve(context) : Math.min(outputLimit(model), 32000), Math.min(summaryOutputTokens(context), compactionReserve(context)))
  return Math.min(input, registry.compaction?.cap ?? input)
}

// The prompt size, in tokens, at which the runtime compacts a session on this model, as the runtime
// counts it after each reply: the trigger budget NurelCode gives it (compactionInput). Undefined while
// the context is unknown, when the runtime does not compact by size either, or with automatic
// compaction off.
export function compactionTrigger(registry, model, provider, verified) {
  if (registry.compaction?.auto === false) return undefined
  return compactionInput(registry, model, provider, verified)
}

// Where NurelCode compacts a session as a turn of main's (or a chat agent's) ends, from the point the
// runtime compacts it at mid-turn (compactionTrigger): a turn's room below it, which is a quarter of the
// way there and at most TURN_ROOM. A turn that ended past it is compacted between turns
// (src/cut-off-plugin.js), so the next turn starts with room for a whole turn's work, and no turn starts
// near the top of the context, where a model winds its work down for a context it believes is full and
// nothing compacts it: the runtime's point is not reached, and NurelCode's pruning keeps it from being
// reached (src/generation-runtime.js pruneCutoff). A quarter alone grew with the context: a 524,288-token
// model compacted at 314,572 with 104,858 tokens kept for one turn, where a turn of main's adds about
// 10,000 tokens (measured over 124 turns in December 2026: 90% under 29,000, 99% under 76,000). A turn
// that needs more than its room is compacted mid-turn by the runtime, as before.
export const TURN_ROOM = 64000
export const turnCompactionPoint = (trigger) => trigger === undefined ? undefined : Math.max(Math.floor(trigger * 3 / 4), trigger - TURN_ROOM)

// A new main session's prompt before its first word, as measured on runtime 1.19.4 with NurelCode's
// prompts and tools (29,721 tokens): the estimate where the cache log holds no measurement.
export const SESSION_PREFIX_TOKENS = 30000

/**
 * The launch's warning when main's model compacts between turns (turnCompactionPoint) at or below what
 * a new session's prompt alone takes: every turn of main's would end past that point and be compacted,
 * and no summary can make room. The prompt is the newest new session's main measured on that model in
 * the cache log (src/prefix-trace.js), read only for a model whose point is small enough to matter,
 * else SESSION_PREFIX_TOKENS. Undefined when the point is past it or unknown.
 */
export async function sessionPrefixWarning(registry, workspace) {
  if (typeof registry.main !== "string") return undefined
  const providerID = registry.main.split("/", 1)[0]
  const provider = registry.providers?.[providerID]
  const model = provider?.models?.[registry.main.slice(providerID.length + 1)]
  const point = model && turnCompactionPoint(compactionTrigger(registry, model, provider))
  if (point === undefined || point >= SESSION_PREFIX_TOKENS * 2) return undefined
  const { readCacheLog } = await import("./prefix-trace.js")
  const measured = (await readCacheLog(workspace, { days: 30 }).catch(() => [])).findLast((entry) => entry.agent === "nurel" && entry.cause === "new-session"
    && entry.reference === registry.main && Number.isSafeInteger(entry.total) && entry.total > 0)?.total
  const prompt = measured ?? SESSION_PREFIX_TOKENS
  if (prompt < point) return undefined
  const count = (tokens) => tokens.toLocaleString("en-US")
  return { text: `Main's model ${registry.main} has a ${count(compactionContext(model, provider))}-token context${model.context === undefined ? " (not set, so assumed)" : ""}, `
    + `and a new session's prompt alone takes ${measured ? `${count(prompt)} tokens (measured)` : `about ${count(prompt)} tokens (estimated)`}: past ${count(point)}, where NurelCode compacts between turns, `
    + "so every turn would be compacted and no summary can make room.", fix: "Choose a model with a larger context with /models, or set this one's context to what its server allows." }
}

// The output limit the runtime holds a model's reply to (limit.output), which a manual-output model's
// trigger budget keeps free (compactionInput).
export function outputLimit(model) {
  if (Number.isSafeInteger(model.generation?.maxOutputTokens)) return model.generation.maxOutputTokens
  if (model.outputMode === "server") return model.serverOutput > 0 ? model.serverOutput : model.context ?? 32768
  return model.output ?? 8192
}

export function compactionReport(registry) {
  const references = new Set([registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.kind === "agent").map((item) => item.model)])
  return {
    auto: registry.compaction?.auto ?? true,
    prune: registry.compaction?.prune ?? false,
    reserved: registry.compaction?.reserved ?? "default",
    ...(registry.compaction?.cap !== undefined ? { cap: registry.compaction.cap } : {}),
    models: Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models).flatMap(([alias, model]) => {
      const reference = `${providerID}/${alias}`
      if (!references.has(reference)) return []
      const context = compactionContext(model, provider)
      const input = compactionInput(registry, model, provider)
      // Use the launch policy for both numbers. A configured input limit
      // still exists when automatic compaction is disabled.
      const midTurnAt = compactionTrigger(registry, model, provider)
      const thresholds = { midTurnAt: midTurnAt ?? null, betweenTurnsAt: turnCompactionPoint(midTurnAt) ?? null }
      if (context === undefined) return [{ model: reference, ...thresholds, context: "discovered at launch", input: registry.compaction?.reserved === undefined
        ? "discovered context minus the summary's room and the model's output reserve"
        : `discovered context minus ${registry.compaction.reserved}`, reserve: registry.compaction?.reserved ?? "model default after discovery" }]
      return [{ model: reference, context, input, reserve: context - input, ...thresholds }]
    })),
  }
}

export function updateCompaction(registry, values) {
  if (values.auto === undefined && values.reserve === undefined) throw new Error("Use compaction set --auto on|off and/or --reserve TOKENS|default")
  const candidate = structuredClone(registry)
  candidate.compaction ??= {}
  if (values.auto !== undefined) {
    if (!["on", "off"].includes(values.auto)) throw new Error("--auto must be on or off")
    candidate.compaction.auto = values.auto === "on"
  }
  if (values.reserve === "default") delete candidate.compaction.reserved
  if (values.reserve !== undefined && values.reserve !== "default") {
    if (!/^\d+$/.test(values.reserve)) throw new Error("--reserve must be a nonnegative integer or default")
    candidate.compaction.reserved = Number(values.reserve)
  }
  validateCompaction(candidate.compaction)
  // Check effective active budgets before the writer saves the candidate.
  compactionReport(candidate)
  return candidate
}
