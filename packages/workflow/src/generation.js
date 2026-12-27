import { resolveModel, validateRegistry } from "./registry.js"
import { OUTPUT_ROLES, THINKING_FIELDS, dialectCurrent, outputBudget, outputReserve, thinkingEvidence, thinks } from "./output-budget.js"
import { THINKING_MODES, THINKING_REPORT } from "./thinking-continuity.js"

// The chat template variables that keep earlier turns' reasoning in the rendered prompt: Qwen 3.6
// reads preserve_thinking, GLM 4.7 and later read clear_thinking. Templates that read neither
// ignore both. Without them the template drops every earlier reply's reasoning at each new user
// message (NurelCode's notes, mail and reminders are user messages too), so the server must read
// the conversation again from the first reply on.
export const KEEP_REASONING = { preserve_thinking: true, clear_thinking: false }

// keep: ask the template to keep earlier reasoning; template: leave it to the template. A
// reasoning model on a self-hosted OpenAI-compatible server (llama.cpp, SGLang, vLLM) whose
// reasoning NurelCode replays keeps it by default; Ollama and hosted APIs, which may refuse
// unknown request fields, apply their own templates unless the registry says keep.
export function templateReasoning(provider, model) {
  return model.generation?.templateReasoning ?? (thinks(model, provider) === true && selfHosted(provider)
    && model.generation?.reasoningRetention !== "current-turn" ? "keep" : "template")
}

// An OpenAI-compatible server the user runs: llama.cpp, one marked unmetered, or one on this
// machine or a private network (loopback, RFC 1918, link-local, CGNAT/Tailscale, ULA, .local).
// A nurel gateway fronts the user's own fleet and passes each request body to its engine as sent.
export function selfHosted(provider) {
  if (provider.kind === "nurel") return true
  if (provider.kind !== "openai-compatible") return false
  if (provider.contextSource === "llama.cpp" || provider.unmetered === true) return true
  const host = new URL(provider.baseURL).hostname.toLowerCase().replace(/^\[|\]$/g, "")
  const octets = host.split(".").map(Number)
  if (octets.length === 4 && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255))
    return [10, 127].includes(octets[0]) || octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 || octets[0] === 192 && octets[1] === 168
      || octets[0] === 169 && octets[1] === 254 || octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127
  return host === "localhost" || host === "::1" || /^f[cd][0-9a-f]{2}:|^fe80:/.test(host) || !host.includes(".") && !host.includes(":")
    || /\.(local|lan|internal|home|localhost)$/.test(host)
}

// The thinking a reply always gets before the thinking watchdog may stop it, whatever its role's limit.
const WATCH_FLOOR = 4096

/**
 * The reasoning tokens each role's reply may stream before it acts, where nothing else bounds them: a
 * model that thinks, or may, on the user's own server, which takes no thinking cap per request (the
 * watchdog applies only to a request sent without one, so also where a server refused the cap it was
 * found to take, and stands aside for a reply a gateway runs in extend). Each is the thinking the role
 * asks for (roleThinking). Summaries, and a role whose thinking the user left to a server that
 * publishes no ceiling, are not watched; undefined for a model that is not. src/thinking-watch.js
 * stops and asks again.
 */
export function thinkingWatch(provider, model) {
  if (thinks(model, provider) === false || !(selfHosted(provider) || provider.kind === "ollama")) return undefined
  return Object.fromEntries(Object.keys(OUTPUT_ROLES).filter((role) => role !== "summary")
    .flatMap((role) => roleThinking(provider, model, role).map((tokens) => [role, tokens])))
}

/**
 * The thinking one role's reply may do, as one decision for both what a role opted in to extend asks
 * its gateway for (budget=) and where the watchdog stops a reply its gateway did not run in extend
 * (an image request on a relay that cannot guard it, or an offer past its fold range): [tokens], or []
 * for none. The user's number (at least WATCH_FLOOR); with thinkingTokens server, the offer's ceiling
 * from its connect thinking view, else none; a role opted in to extend on an offer that lists it,
 * the offer's default; any other, its role's budget (src/output-budget.js).
 */
function roleThinking(provider, model, role) {
  const setting = model.generation?.roles?.[role]?.thinkingTokens ?? model.generation?.thinkingTokens
  const view = provider.kind === "nurel" ? model.gateway?.thinking : undefined
  if (setting === "server") return [view?.ceilings?.budget ?? view?.defaults?.budget].filter(Number.isSafeInteger)
  if (setting === undefined && extendOffered(provider, model, role)) return [view.defaults?.budget ?? view.ceilings?.budget].filter(Number.isSafeInteger)
  return [Math.max(WATCH_FLOOR, outputBudget({ ...model, thinking: undefined, reasoning: true }, role, provider).thinking)]
}

const gatewayMode = (model, role) => model.generation?.roles?.[role]?.thinkingGateway ?? model.generation?.thinkingGateway
const extendOffered = (provider, model, role) => provider.kind === "nurel" && gatewayMode(model, role) === "extend" && Boolean(model.gateway?.thinking?.modes.includes("extend"))

// The roles that may ask a gateway for thinking continuity: a summary must finish within the room
// compaction leaves it, so it never does.
const THINKING_ROLES = ["coordinator", "coder", "reviewer", "council"]

/**
 * What each role's requests to a nurel gateway model send as X-Nurel-Thinking (the inference team's
 * contract, section 2.2), from the role's setting (generation.roles[role].thinkingGateway, else the
 * model's): { mode, header } for a role the user opted in whose mode the offer allows, { mode, why }
 * for one it does not, and nothing for a role left at the default, whose requests ask for the report
 * alone (v=2, src/nurel-leases.js) so an operator's mode runs. extend asks for the thinking the user
 * set as its budget (a number, or the offer's ceiling for thinkingTokens server), and with none set
 * names no budget, so the offer's default runs, with scope=answer, so max_tokens bounds the answer
 * alone, and the wall clock the user set (thinkingWall). guard, observe and off ask for their mode. A
 * request can always ask for observe or off; extend and guard only where the offer's view lists them.
 * Every header keeps v=2. Nothing for a model on any other server.
 */
export function thinkingRequests(provider, model) {
  if (provider.kind !== "nurel") return {}
  const view = model.gateway?.thinking
  return Object.fromEntries(THINKING_ROLES.flatMap((role) => {
    const own = model.generation?.roles?.[role] ?? {}
    const mode = gatewayMode(model, role)
    if (!mode) return []
    if (["extend", "guard"].includes(mode) && !view?.modes.includes(mode))
      return [[role, { mode, why: `the gateway does not offer ${mode} on this model now (${view ? `modes ${view.modes.join(", ")}` : "it publishes no thinking policy for it"}), so its requests ask for the report alone` }]]
    if (mode !== "extend") return [[role, { mode, header: `${THINKING_REPORT}; mode=${mode}` }]]
    const budget = (own.thinkingTokens ?? model.generation?.thinkingTokens) === undefined ? [] : roleThinking(provider, model, role)
    const wall = own.thinkingWall ?? model.generation?.thinkingWall
    return [[role, { mode, header: [THINKING_REPORT, "mode=extend", ...budget.map((tokens) => `budget=${tokens}`), "scope=answer", ...wall ? [`wall=${wall}`] : []].join("; ") }]]
  }))
}

/**
 * The generation plugin's thinking policy for a nurel gateway model: the X-Nurel-Thinking header each
 * opted-in role sends (thinkingRequests), or undefined when no role sends one. A reply's safety net is
 * not here: the reply's own lifetime reads it from the response and the serving offer
 * (src/reply-lifetime.js), and every guard reads that lifetime.
 */
export function gatewayThinkingPolicy(provider, model) {
  const headers = Object.fromEntries(Object.entries(thinkingRequests(provider, model)).filter(([, item]) => item.header).map(([role, item]) => [role, item.header]))
  return Object.keys(headers).length ? { headers } : undefined
}

export function validateGeneration(value, model = {}) {
  if (value === undefined) return
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("generation must be an object")
  for (const key of Object.keys(value))
    if (!["reasoningRetention", "templateReasoning", "repetitionGuard", "maxOutputTokens", "thinkingTokens", "thinkingGateway", "thinkingWall", "roles", "sampling"].includes(key)) throw new Error(`Unknown generation setting: ${key}`)
  if (value.reasoningRetention !== undefined && !["all", "current-turn"].includes(value.reasoningRetention)) throw new Error("reasoningRetention must be all or current-turn")
  if (value.templateReasoning !== undefined && !["keep", "template"].includes(value.templateReasoning)) throw new Error("templateReasoning must be keep or template")
  if (value.repetitionGuard !== undefined && typeof value.repetitionGuard !== "boolean") throw new Error("repetitionGuard must be boolean")
  validateBudget(value, model, "")
  if (value.roles !== undefined) {
    if (!value.roles || typeof value.roles !== "object" || Array.isArray(value.roles)) throw new Error("generation.roles must map output roles to budgets")
    for (const [role, budget] of Object.entries(value.roles)) {
      if (!Object.hasOwn(OUTPUT_ROLES, role)) throw new Error(`Unknown output role ${role}; use ${Object.keys(OUTPUT_ROLES).join(", ")}`)
      if (!budget || typeof budget !== "object" || Array.isArray(budget) || !Object.keys(budget).length
        || Object.keys(budget).some((key) => !["maxOutputTokens", "thinkingTokens", "thinkingGateway", "thinkingWall"].includes(key)))
        throw new Error(`generation.roles.${role} must set maxOutputTokens, thinkingTokens, thinkingGateway and/or thinkingWall`)
      if (role === "summary" && (budget.thinkingGateway !== undefined || budget.thinkingWall !== undefined))
        throw new Error("A summary never asks a gateway for thinking continuity: it must finish within the room compaction leaves it. Set --thinking-gateway for coordinator, coder, reviewer or council")
      validateBudget(budget, model, `roles.${role}.`)
    }
  }
  if (value.sampling === undefined) return
  if (!value.sampling || typeof value.sampling !== "object" || Array.isArray(value.sampling)) throw new Error("sampling must be an object")
  for (const [key, number] of Object.entries(value.sampling)) {
    if (!["temperature", "topP", "topK", "minP"].includes(key)) throw new Error(`Unknown sampling setting: ${key}`)
    if (!Number.isFinite(number) || number < 0 || number > (key === "temperature" ? 2 : key === "topK" ? Number.MAX_SAFE_INTEGER : 1)
      || (key === "topK" && !Number.isSafeInteger(number)) || (key === "topP" && number === 0)) throw new Error(`Invalid sampling.${key}`)
  }
}

// "server" leaves the limit to the server: no max_tokens, or no thinking cap field. A model that
// is not in server output mode always sends its output cap.
function validateBudget(budget, model, prefix) {
  if (budget.maxOutputTokens !== undefined && budget.maxOutputTokens !== "server" && (!Number.isSafeInteger(budget.maxOutputTokens) || budget.maxOutputTokens <= 0))
    throw new Error(`${prefix}maxOutputTokens must be a positive integer or server`)
  if (budget.maxOutputTokens === "server" && model.outputMode !== "server") throw new Error(`${prefix}maxOutputTokens server requires a model configured with outputMode: server`)
  if (budget.thinkingTokens !== undefined && budget.thinkingTokens !== "server" && (!Number.isSafeInteger(budget.thinkingTokens) || budget.thinkingTokens < 0))
    throw new Error(`${prefix}thinkingTokens must be a nonnegative integer or server`)
  if (budget.thinkingGateway !== undefined && !THINKING_MODES.includes(budget.thinkingGateway))
    throw new Error(`${prefix}thinkingGateway must be ${THINKING_MODES.join(", ")}`)
  if (budget.thinkingWall !== undefined && (!Number.isSafeInteger(budget.thinkingWall) || budget.thinkingWall <= 0 || budget.thinkingWall > 86400))
    throw new Error(`${prefix}thinkingWall must be a whole number of seconds from 1 to 86400`)
}

export function generationTarget(registry, target = "main") {
  if (target === "main" || target === "nurel") return resolveModel(registry, registry.main, false)
  if (target.includes("/")) return resolveModel(registry, target, false)
  const specialist = Object.hasOwn(registry.specialists, target) ? registry.specialists[target] : undefined
  if (!specialist) throw new Error(`Unknown generation target: ${target}`)
  return resolveModel(registry, specialist.model, false)
}

export function generationReport(registry, target = "main") {
  const selected = generationTarget(registry, target)
  const model = selected.model
  const reasons = thinks(model, selected.provider)
  const context = model.context ?? 32768
  const room = Math.min(context - outputReserve(context), model.serverOutput > 0 ? model.serverOutput : Infinity)
  return {
    target, model: `${selected.providerID}/${selected.alias}`,
    // Where each number below comes from.
    context: { tokens: context, source: contextSource(selected) },
    ...(model.serverOutput !== undefined && model.serverOutput !== null ? { serverOutput: { tokens: model.serverOutput, source: outputSource(selected) } } : {}),
    thinks: { value: reasons ?? "unknown", source: thinkingEvidence(model, selected.provider) ?? "nothing says; budgeted as generously as a thinking model" },
    reasoningRetention: model.generation?.reasoningRetention ?? "all",
    templateReasoning: templateReasoning(selected.provider, model),
    repetitionGuard: model.generation?.repetitionGuard ?? true,
    maxOutputTokens: model.generation?.maxOutputTokens ?? (model.outputMode !== "server" && Number.isSafeInteger(model.output) ? model.output : "each role's thinking and one large file, within the model's room (budgets)"),
    thinkingTokens: model.generation?.thinkingTokens ?? "role defaults",
    // Whether a request can set the thinking cap, as the model's server reported at launch. A nurel
    // gateway caps thinking itself and gets no native cap field (src/thinking-continuity.js).
    thinkingCap: selected.provider.kind === "nurel" ? "the gateway's: its operator's thinking mode applies, or the budget of a role opted in with generation set --role ROLE --thinking-gateway MODE; NurelCode sends no native thinking field to a gateway, only X-Nurel-Thinking"
      : model.thinking ? `set per request (${THINKING_FIELDS[model.thinking.source]}, ${model.thinking.source})${model.thinking.server ? `; the server's own cap is ${model.thinking.server}` : ""}`
      : reasons === false ? "not a thinking model" : "not settable per request on this server: a reply may think as long as its room allows, and summaries are not capped",
    // Which request field turns its thinking off on this server, as a probe found it, or unverified.
    thinkingDialect: thinkingDialect(selected.provider, model).report,
    // The most a request may generate by default: the context less the prompt and a reserve, within
    // the server's own output limit.
    room: { tokens: room, reserve: outputReserve(context), note: "less each request's prompt" },
    // What each kind of agent on this model asks for: max_tokens, and the thinking cap within it.
    budgets: Object.fromEntries(Object.keys(OUTPUT_ROLES).map((role) => {
      const budget = outputBudget(model, role, selected.provider)
      const set = budget.manual || (model.generation?.roles?.[role]?.maxOutputTokens ?? model.generation?.maxOutputTokens) !== undefined
      const maxTokens = budget.maxTokens === undefined ? "server" : budget.room ? `up to the model's room (${budget.maxTokens} tokens now)`
        : set ? budget.maxTokens : `${budget.maxTokens} (the thinking it may do and the largest file an agent writes in one call, below the model's room)`
      return [role, { maxTokens, thinking: budget.field || !budget.thinking ? budget.thinking : model.thinking?.server ? `${model.thinking.server} (the server's own cap)` : "not capped per request", ...(budget.field ? { sent: budget.field } : {}) }]
    })),
    ...(model.generation?.roles ? { roles: model.generation.roles } : {}),
    sampling: model.generation?.sampling ?? {},
    thinkingWatch: watchReport(selected.provider, model, reasons),
    ...(selected.provider.kind === "nurel" ? { thinkingGateway: gatewayThinking(selected.provider, model) } : {}),
  }
}

// What a gateway offer's thinking policy allows, as its connect thinking view published it
// (src/nurel-connect.js THINKING_VIEW): the modes this key may select, the mode and limits a request
// without a mode gets, and the ceilings every request is clamped to; and what each role's requests
// send (thinkingRequests). What the gateway granted is the context section's (contract headers).
function gatewayThinking(provider, model) {
  const view = model.gateway?.thinking
  const requests = thinkingRequests(provider, model)
  return { offer: view ? { modes: view.modes, defaultMode: view.defaultMode ?? "unnamed", ...(view.defaults ? { defaults: view.defaults } : {}), ...(view.ceilings ? { ceilings: view.ceilings } : {}),
    ...(view.progress !== undefined ? { progressSeconds: view.progress } : {}) } : "no thinking policy published for this model: the gateway runs no thinking continuity on it",
  roles: Object.fromEntries(THINKING_ROLES.map((role) => [role, requests[role]?.header ? `X-Nurel-Thinking: ${requests[role].header}`
    : requests[role] ? `${requests[role].mode} set, not sent: ${requests[role].why}`
      : `X-Nurel-Thinking: ${THINKING_REPORT} (the operator's mode; opt in with generation set --role ${role} --thinking-gateway extend)`])) }
}

/**
 * A model's thinking dialect as a probe found it on its server and model as they are now
 * (src/endpoints.js probeDialect): the request field that turns its thinking off, that no field
 * tried does, or that it showed no thinking as asked; unverified wherever no such probe says. card is
 * a few words for main's capability card (none while unverified, which gives main nothing to act on),
 * report the sentence generation show gives.
 */
export function thinkingDialect(provider, model) {
  const dialect = dialectCurrent(provider, model) ? model.thinkingDialect : undefined
  const tried = dialect && Object.entries(dialect.tried).map(([control, outcome]) => `${control} ${outcome}`).join(", ")
  if (!dialect) return { card: undefined, report: `unverified: ${provider.kind === "nurel" ? "a Nurel Connect gateway's engines are not probed"
    : !(selfHosted(provider) || provider.kind === "ollama") ? "a hosted API is not probed" : "a probed launch on this server finds it (nurelcode --probe, or a scripted run on an unpinned registry)"}` }
  if (!dialect.thinks) return { card: "no thinking seen when probed", report: "it showed no thinking as NurelCode asks it (probed)" }
  if (dialect.control) return { card: `thinking off via ${dialect.control}`, report: `${dialect.control} turns its thinking off (probed: ${tried})` }
  return { card: "no tried control turns thinking off", report: `none of the controls the probe tried turns its thinking off (${tried})` }
}

// What the thinking watchdog does on this model, in generation show.
function watchReport(provider, model, reasons) {
  const watch = thinkingWatch(provider, model)
  if (!watch) return reasons === false ? "off: not a thinking model" : "off: not a server of the user's own (a hosted API bounds its own thinking)"
  const inspection = provider.kind === "nurel" ? ` After an inspection, Main's automatic low-effort guard can use the coder allowance (up to ${OUTPUT_ROLES.coder.thinking} tokens) and keep low effort on retry.` : ""
  return { ...watch, note: `${model.thinking ? "Applies only to a request its server refused the thinking cap for. " : ""}A reply that streams more reasoning than its role's number here before its first text or tool call is stopped and asked once more, with advice to think briefly and act and, where the model has effort levels that leave its prompt alone, one level lower; a second time in a row is reported. Plans and fixed deep tasks are exempt. Adaptive deep tasks use this guard for inspection, checks and submission.${inspection}` }
}

// Where a model's context comes from, in a few words: the user's own (manual), a gateway's connect
// document, the server read model sync recorded (contextFrom), or the registry as saved.
export function contextSource(selected) {
  if (selected.model.contextMode === "manual") return "configured (manual; a server only lowers it)"
  if (selected.provider.kind === "nurel") return "Nurel Connect context.window"
  if (selected.model.contextFrom) return selected.model.contextFrom
  if (selected.provider.contextSource === "llama.cpp") return "registry as saved (a checked launch reads llama.cpp's per-slot context)"
  return selected.model.context ? "registry" : "default (32768)"
}

// Where a model's server output limit comes from.
function outputSource(selected) {
  if (selected.provider.kind === "nurel") return "Nurel Connect context.max_output"
  return selected.provider.contextSource === "llama.cpp" ? "llama.cpp /props n_predict" : "registry"
}

export function updateGeneration(registry, target, values) {
  const candidate = structuredClone(registry)
  const selected = generationTarget(candidate, target)
  if (selected.model.image || selected.provider.kind === "openai-images") throw new Error("Generation controls require a chat model")
  const settings = selected.model.generation ?? {}
  const sampling = { ...settings.sampling }
  const mapping = { temperature: "temperature", "top-p": "topP", "top-k": "topK", "min-p": "minP" }
  // --thinking-gateway ROLE=MODE names its role as --role does.
  const named = values["thinking-gateway"]?.includes("=") ? values["thinking-gateway"].split("=") : undefined
  if (named && values.role !== undefined && values.role !== named[0]) throw new Error(`--thinking-gateway ${values["thinking-gateway"]} names role ${named[0]}, but --role names ${values.role}`)
  const role = named?.[0] ?? values.role
  if (role !== undefined && !Object.hasOwn(OUTPUT_ROLES, role)) throw new Error(`--role must be one of ${Object.keys(OUTPUT_ROLES).join(", ")}`)
  if (role !== undefined && [...Object.keys(mapping), "reasoning-retention", "repetition-guard"].some((flag) => values[flag] !== undefined))
    throw new Error("--role applies only to --max-output, --thinking, --thinking-gateway and --thinking-wall")
  // The X-Nurel-Thinking a role's requests send is a gateway's alone (thinkingRequests).
  const gateway = { thinkingGateway: named?.[1] ?? values["thinking-gateway"], thinkingWall: values["thinking-wall"] }
  if ((gateway.thinkingGateway !== undefined || gateway.thinkingWall !== undefined) && selected.provider.kind !== "nurel")
    throw new Error("--thinking-gateway and --thinking-wall apply to a model on a Nurel Connect gateway (nurelcode connect); no other server reads X-Nurel-Thinking")
  if (gateway.thinkingGateway !== undefined && ![...THINKING_MODES, "default"].includes(gateway.thinkingGateway))
    throw new Error(`--thinking-gateway must be ${THINKING_MODES.join(", ")} or default, optionally as ROLE=MODE`)
  if (gateway.thinkingWall !== undefined && gateway.thinkingWall !== "default" && !/^\d+$/.test(gateway.thinkingWall))
    throw new Error("--thinking-wall needs a whole number of seconds or default")
  let changed = false
  for (const [flag, key] of Object.entries(mapping)) {
    if (values[flag] === undefined) continue
    changed = true
    if (values[flag] === "default") delete sampling[key]
    else {
      if (!values[flag].trim()) throw new Error(`--${flag} needs a number or default`)
      sampling[key] = Number(values[flag])
    }
  }
  if (values["reasoning-retention"] !== undefined) { changed = true; settings.reasoningRetention = values["reasoning-retention"] }
  if (values["template-reasoning"] !== undefined) {
    changed = true
    if (!["keep", "template", "default"].includes(values["template-reasoning"])) throw new Error("--template-reasoning must be keep, template or default")
    if (values["template-reasoning"] === "default") delete settings.templateReasoning
    else settings.templateReasoning = values["template-reasoning"]
  }
  if (values["repetition-guard"] !== undefined) {
    changed = true
    if (!["on", "off"].includes(values["repetition-guard"])) throw new Error("--repetition-guard must be on or off")
    settings.repetitionGuard = values["repetition-guard"] === "on"
  }
  // A role's own budget, or the one every role on this model uses.
  const budget = role ? { ...settings.roles?.[role] } : settings
  for (const [flag, key] of [["max-output", "maxOutputTokens"], ["thinking", "thinkingTokens"]]) {
    if (values[flag] === undefined) continue
    changed = true
    if (values[flag] === "default") delete budget[key]
    else if (values[flag] === "server") {
      if (key === "maxOutputTokens" && selected.model.outputMode !== "server") throw new Error("--max-output server requires a model configured with outputMode: server")
      budget[key] = "server"
    } else {
      if (!values[flag].trim()) throw new Error(`--${flag} needs a number of tokens, server or default`)
      budget[key] = Number(values[flag])
    }
  }
  for (const [key, value] of Object.entries(gateway)) {
    if (value === undefined) continue
    changed = true
    if (value === "default") delete budget[key]
    else budget[key] = key === "thinkingWall" ? Number(value) : value
  }
  if (!changed) throw new Error("generation set requires at least one generation option")
  if (role) {
    settings.roles = { ...settings.roles, [role]: budget }
    if (!Object.keys(budget).length) delete settings.roles[role]
    if (!Object.keys(settings.roles).length) delete settings.roles
  }
  settings.sampling = sampling
  selected.model.generation = settings
  return validateRegistry(candidate)
}
