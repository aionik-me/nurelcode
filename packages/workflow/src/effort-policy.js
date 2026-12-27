import { identityText } from "./model-identity.js"

/**
 * Whether a model is of a family known to take named reasoning effort, whatever levels may be asked
 * of it here: what says a model thinks (src/output-budget.js thinkingEvidence). A nurel gateway role
 * whose chain publishes no common levels offers none (effortProfile), and is still answered by a model
 * that thinks: its thinking budget and its kept reasoning must not go with the levels.
 */
export function effortFamily(provider, model) {
  if (!model || provider.kind === "openai-images" || model.image) return false
  return Boolean(model.effort ?? builtInEffort(provider, model))
}

// Named effort is a model capability, not a token cap or a prompting instruction.
export function effortProfile(provider, model) {
  if (!model || provider.kind === "openai-images" || model.image) return undefined
  // A nurel gateway role's effort is strictly its eligible chain intersection (src/nurel-connect.js
  // roleEffortOf): when any fallback omits capabilities or the intersection is empty, model.effort
  // is absent and no local family fallback may fabricate levels for the role.
  if (provider.kind === "nurel" && model.gateway?.role && !model.effort) return undefined
  // A profile in the registry replaces the built-in one for a known family, but a family known
  // to reread the whole cached prompt on a change keeps that warning unless it is turned off.
  const known = builtInEffort(provider, model)
  const configured = model.effort ?? known
  if (!configured) return undefined
  return {
    levels: configured.levels,
    default: configured.default,
    transport: configured.transport ?? (provider.kind === "openrouter" ? "openrouter"
      : provider.contextSource === "llama.cpp" ? "llama.cpp" : "openai"),
    // Older Connect deployments cannot qualify a template as cache-stable.
    prefixChanges: configured.prefixChanges ?? (provider.kind === "nurel" || known?.prefixChanges === true),
    ...(configured.kwargs ? { kwargs: configured.kwargs } : {}),
    // Level names the engine maps to another of its levels (high -> xhigh), which may be sent as they are.
    ...(configured.off ? { off: configured.off } : {}),
    ...(configured.aliases ? { aliases: configured.aliases } : {}),
    ...(configured.recommended ? { recommended: configured.recommended } : {}),
  }
}

// The level a request asks a model for: the one set for its agent (nurelcode effort set) when the
// model has it, else the level its profile recommends (a gateway's caps.reasoning.defaultEffort),
// else none, and the server's own default applies.
export function effortLevel(profile, setting) {
  return profile?.levels.includes(setting) ? setting : profile?.recommended
}

// Current effort capabilities for a task's frozen route identity without changing that route
// identity: matches providerID, provider kind/baseURL, alias, upstream model id, and gateway role.
// Falls back to the frozen snapshot's capabilities only when the registry is absent or no longer
// carries that exact route.
export function liveEffortProfile(registry, frozen) {
  const frozenModel = frozen?.provider?.models?.[frozen.alias]
  const fallback = frozenModel ? effortProfile(frozen.provider, frozenModel) : undefined
  if (!registry?.providers || !frozen) return fallback
  const provider = registry.providers[frozen.providerID]
  if (!provider || provider.kind !== frozen.provider?.kind || provider.baseURL !== frozen.provider?.baseURL) return fallback
  const liveModel = provider.models?.[frozen.alias]
  if (!liveModel || liveModel.id !== (frozen.upstreamID ?? frozenModel?.id)) return fallback
  if ((liveModel.gateway?.role ?? null) !== (frozenModel?.gateway?.role ?? null)) return fallback
  return effortProfile(provider, liveModel)
}

// Families whose chat template is known, so /effort works without configuration. The family is
// the model's as its server names it (src/model-identity.js identityText): its weights' file name or
// stated family, and the name it is served by unless another model has taken that name. Direct
// gateway aliases use this fallback when unpublished; gateway roles respect their published
// intersection (effortProfile above).
function builtInEffort(provider, model) {
  const id = identityText(provider, model)
  // GLM-5.3 reads reasoning_effort low or high and treats anything else as max, at the very
  // start of the prompt, so a change rereads the whole cached context.
  if (/glm[-_. ]?5[.-]3\b/i.test(id) || provider.kind === "nurel" && id.split(" ").some((word) => /^glm(?:$|[-_.])/i.test(word)))
    return { levels: ["low", "high", "max"], default: "max", prefixChanges: provider.contextSource === "llama.cpp" }
  // DeepSeek V4 thinks when llama.cpp passes its default enable_thinking; thinking:false turns it
  // off and reasoning_effort "max" adds a preamble before the system prompt. Every level sets
  // thinking itself, so a model body that turns thinking off cannot override high or max.
  if (provider.contextSource === "llama.cpp" && /deepseek[-_. ]?v4/i.test(id))
    return { levels: ["off", "high", "max"], default: "high", prefixChanges: true, kwargs: {
      off: { thinking: false, enable_thinking: false },
      high: { thinking: true, enable_thinking: true },
      max: { thinking: true, enable_thinking: true, reasoning_effort: "max" },
    } }
}

// Ollama lists the thinking levels a model accepts in /api/show (false for off); its
// OpenAI endpoint takes them as reasoning_effort, with "none" for off.
export function ollamaEffort(thinking) {
  if (!Array.isArray(thinking?.values)) return undefined
  const named = (value) => value === false ? "none" : value === true ? "high" : value
  const levels = [...new Set(thinking.values.map(named))].filter((level) => typeof level === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(level) && level !== "default")
  if (levels.length < 2) return undefined
  return { levels, ...(levels.includes(named(thinking.default)) ? { default: named(thinking.default) } : {}), transport: "openai", source: "ollama" }
}

export function validateEffortSettings(settings) {
  if (settings === undefined) return
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("effort must be a map of agent names to levels")
  for (const [role, level] of Object.entries(settings))
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(role) || typeof level !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(level))
      throw new Error(`Invalid effort setting for ${role}`)
}

export function validateEffortProfile(profile) {
  if (profile === undefined) return
  if (!profile || typeof profile !== "object" || Array.isArray(profile) || !Array.isArray(profile.levels) || !profile.levels.length
    || profile.levels.some((level) => typeof level !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(level) || level === "default")
    || new Set(profile.levels).size !== profile.levels.length)
    throw new Error("Model effort needs a nonempty list of unique named levels")
  if (profile.off !== undefined && (!Array.isArray(profile.off) || profile.off.some((item) => !profile.levels.includes(item)))) throw new Error("Model effort off must list supported levels")
  if (profile.default !== undefined && !profile.levels.includes(profile.default)) throw new Error("Model effort default must be a supported level")
  if (profile.recommended !== undefined && !profile.levels.includes(profile.recommended)) throw new Error("Model effort recommended must be a supported level")
  if (profile.transport !== undefined && !["llama.cpp", "openai", "openrouter"].includes(profile.transport)) throw new Error("Unknown effort transport")
  if (profile.prefixChanges !== undefined && typeof profile.prefixChanges !== "boolean") throw new Error("effort.prefixChanges must be boolean")
  if (profile.source !== undefined && profile.source !== "ollama") throw new Error("effort.source can only be ollama, for levels recorded from the server")
  if (profile.kwargs === undefined) return
  if (!profile.kwargs || typeof profile.kwargs !== "object" || Array.isArray(profile.kwargs)) throw new Error("effort.kwargs must map levels to chat template variables")
  for (const [level, values] of Object.entries(profile.kwargs)) {
    if (!profile.levels.includes(level)) throw new Error(`effort.kwargs names ${level}, which is not one of the effort levels`)
    if (!values || typeof values !== "object" || Array.isArray(values) || !Object.keys(values).length
      || Object.values(values).some((value) => value !== null && !["string", "number", "boolean"].includes(typeof value)))
      throw new Error(`effort.kwargs.${level} must be a nonempty object of chat template variables with plain values`)
  }
}

// The order effort levels rise in, for an escalation's next level and the thinking watchdog's lower
// one; a level not named here keeps its place in the model's own list.
const RANK = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]
export function effortRank(profile, level) {
  const effective = profile.aliases?.[level] ?? level
  if (["off", "none"].includes(effective) || profile.off?.includes(level) || profile.off?.includes(effective)) return -1
  return RANK.includes(effective) ? RANK.indexOf(effective) * 100 : profile.levels.indexOf(effective)
}

// Rank by what the engine executes. Prefer a canonical name on a tie, but only
// send names the gateway publishes for this route.
export function lowerEffort(levels, level, profile = { levels }) {
  const rank = (name) => effortRank(profile, name)
  return levels.filter((item) => rank(item) >= 0 && rank(item) < rank(level))
    .toSorted((a, b) => rank(b) - rank(a) || Number(Boolean(profile.aliases?.[a])) - Number(Boolean(profile.aliases?.[b])))[0]
}

// The level a run asks a model for: a named level it lacks becomes the nearest it has below that
// which still thinks (a council member at max on a model whose top level is xhigh runs at xhigh, one
// at xhigh on a model whose top is high at high), and a model without such a level runs at its
// default, rather than the request failing.
export function reachableEffort(profile, level) {
  if (profile?.levels.includes(level)) return level
  if (!profile || !RANK.includes(level)) return "default"
  return lowerEffort(profile.levels.filter((item) => RANK.includes(item)), level, profile) ?? "default"
}

export function effortOptions(profile, level, options = {}) {
  if (level === undefined || level === "default") return options
  if (!profile) throw new Error("This model has no verified effort profile; configure its supported levels first")
  if (!profile.levels.includes(level)) throw new Error(`Unsupported effort ${level}; choose ${profile.levels.join(", ")} or default`)
  if (profile.transport === "openrouter") return { ...options, reasoning: { ...options.reasoning, effort: level } }
  // A level can name the exact variables its chat template reads, such as thinking:false
  // (DeepSeek) or enable_thinking:false (Qwen3), where a reasoning_effort would be ignored.
  // It then sends only those: an effort from model body defaults would contradict it.
  if (profile.kwargs?.[level]) {
    const mapped = { ...options, chat_template_kwargs: { ...options.chat_template_kwargs, ...profile.kwargs[level] } }
    delete mapped.reasoning_effort
    delete mapped.reasoningEffort
    if (!Object.hasOwn(profile.kwargs[level], "reasoning_effort")) delete mapped.chat_template_kwargs.reasoning_effort
    return mapped
  }
  return {
    ...options, reasoning_effort: level,
    ...(profile.transport === "llama.cpp" ? { chat_template_kwargs: { ...options.chat_template_kwargs, reasoning_effort: level } } : {}),
  }
}

export function effortLabel(profile, level) {
  if (level && level !== "default") return `${level}${!profile?.levels.includes(level) ? ` (not applied: ${profile ? `the model takes ${profile.levels.join(", ")}` : "the model publishes no levels"}, so it uses its own default)` : profile.aliases?.[level] ? ` (the model runs it as ${profile.aliases[level]})` : ""}`
  return profile ? `default${profile.recommended ? ` (asks for ${profile.recommended})` : profile.default ? ` (model ${profile.default})` : ""}` : "unsupported"
}
