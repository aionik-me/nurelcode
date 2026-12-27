import { summaryRoom } from "./compaction-cache.js"
import { effortFamily } from "./effort-policy.js"
import { transcript } from "./engine/index.js"
import { validateRegistry } from "./registry.js"

// Each request's output budget: the most NurelCode asks a model to generate (max_tokens), and how
// much of that it may think, by the role of the agent asking. A library, not a plugin.

// The thinking each role gets by default where a server takes a thinking cap per request, and the
// share kept after it for the answer when a request's room is too small for both: a reply, a
// verdict, a summary, or the files a coder writes in one call. Reviewers get 64K, the cap Ornith's
// server applies by itself: a cap below a server's own can end a review still thinking.
export const OUTPUT_ROLES = {
  coordinator: { thinking: 32768, answer: 16384 },
  coder: { thinking: 16384, answer: 32768 },
  reviewer: { thinking: 65536, answer: 16384 },
  council: { thinking: 32768, answer: 16384 },
  summary: { thinking: 8192, answer: 24576 },
}

// The request field each server takes a per-request thinking cap from, by the server recorded in
// model.thinking: Radiance 1.6, llama.cpp from b9616 (where a request's cap wins over the
// server's) and SGLang 0.5 started with --enable-strict-thinking. Other servers get no cap field.
export const THINKING_FIELDS = { radiance: "thinking_token_budget", "llama.cpp": "thinking_budget_tokens", sglang: "custom_params.thinking_budget" }

// The largest file an agent writes in one call (a coder's answer share): past the thinking a reply may
// do, the most a request asks for where only its server's limit would bound it.
const LARGEST_WRITE = OUTPUT_ROLES.coder.answer

// The context a request leaves free after its prompt and max_tokens: the prompt's size is an
// estimate (characters at about three a token), and a server keeps a little room of its own.
export const outputReserve = (context) => Math.max(2048, Math.ceil(context / 50))

/**
 * One role's budget on one model. By default a request may generate everything its model's context
 * leaves after its prompt (room: true; maxTokens is that room for an empty prompt, and fitOutput
 * takes each request's prompt off it), within the most its server generates (serverOutput, such as
 * llama.cpp --n-predict or a gateway's max_output), and within the thinking the reply may do (its
 * role's cap, which the thinking watchdog also stops an unacting reply at, or the most a gateway's
 * extend grants) and the largest file an agent writes in one call after it: a turn that thinks as long
 * as it may is never cut, while a runaway reply on a server with a huge limit (a gateway's 262,144) is
 * stopped at that cap, a fixed one, instead of holding the server for hours. A cap the user set (the
 * registry's generation settings, or a manual-output model's own output) is the budget instead,
 * keeping the role's share of thinking (manual). thinking is the cap that applies, field the request
 * field that sets it where the server takes one. provider, the model's server, tells whether a
 * model the registry does not mark thinks (thinks).
 * Registry overrides: generation.roles[role] first, then generation for every role, each with
 * maxOutputTokens and thinkingTokens (a number, or "server" for the server's own limit).
 */
export function outputBudget(model, role, provider) {
  if (!Object.hasOwn(OUTPUT_ROLES, role)) throw new Error(`Unknown output role ${role}; use ${Object.keys(OUTPUT_ROLES).join(", ")}`)
  const own = model.generation?.roles?.[role] ?? {}
  const maxSetting = own.maxOutputTokens ?? model.generation?.maxOutputTokens
  const thinkingSetting = own.thinkingTokens ?? model.generation?.thinkingTokens
  const reasons = thinks(model, provider)
  const manual = model.outputMode !== "server" && Number.isSafeInteger(model.output)
  // Radiance refuses a cap for a model whose thinking it cannot count: only thinking models get one.
  // A nurel gateway caps thinking itself (its operator's mode, or a role's X-Nurel-Thinking budget),
  // and a native cap field would make it stand aside (src/thinking-continuity.js): it gets none.
  const field = reasons === true && thinkingSetting !== "server" && provider?.kind !== "nurel" ? THINKING_FIELDS[model.thinking?.source] : undefined
  const server = model.thinking?.server
  // More headroom for Main is a ceiling, never a target. Require a measured
  // output allowance for both reasoning and a full answer, even on long jobs.
  const context = model.context ?? 32768
  const large = role === "coordinator" && !manual && maxSetting === undefined && thinkingSetting === undefined
    && reasons === true && context >= 131072 && model.serverOutput >= 65536 + OUTPUT_ROLES.coordinator.answer
    && (server ?? Infinity) >= 65536 && (model.gateway?.thinking?.ceilings?.budget ?? Infinity) >= 65536
  const defaults = large ? { ...OUTPUT_ROLES[role], thinking: 65536 } : OUTPUT_ROLES[role]
  // Where no request can lower it, the server's own cap is what applies, and the budget holds it.
  const thinking = reasons !== true ? 0 : Number.isSafeInteger(thinkingSetting) ? thinkingSetting
    : field ? Math.min(defaults.thinking, server ?? defaults.thinking) : server ?? defaults.thinking
  const capped = field ? { field } : {}
  // A summary cut while thinking has no text, so it fails and the session stays full: with nothing
  // to cap the thinking of a model that thinks, or may, a summary asks for no max_tokens, and its
  // request already leaves room.
  if (maxSetting === "server" || reasons !== false && !field && !manual && role === "summary" && !Number.isSafeInteger(maxSetting)) return { maxTokens: undefined, thinking, ...capped }
  const share = thinking + defaults.answer
  if (Number.isSafeInteger(maxSetting) || manual) {
    const maxTokens = Number.isSafeInteger(maxSetting) ? maxSetting : Math.min(model.output, role === "summary" ? summaryRoom(context) : Infinity)
    // A smaller budget keeps the role's share of thinking, so an answer still fits after it.
    return { maxTokens, thinking: maxTokens < share ? Math.floor(thinking * maxTokens / share) : thinking, ...capped, ...(manual ? { manual } : {}) }
  }
  // A summary keeps to the room compaction leaves it (src/compaction-cache.js).
  const maxTokens = Math.max(1, Math.min(context - outputReserve(context), model.serverOutput > 0 ? model.serverOutput : Infinity, role === "summary" ? summaryRoom(context) : Infinity))
  // The most its reply may think: the cap that applies, as for a model that thinks where nothing says
  // (the watchdog's threshold), or more where a gateway's extend grants it. A role whose thinking the
  // user left to the server is never capped short of its room.
  const view = model.gateway?.thinking
  const thought = Math.max(reasons === true ? thinking : reasons === false ? 0 : Number.isSafeInteger(thinkingSetting) ? thinkingSetting : server ?? defaults.thinking,
    reasons === false ? 0 : view?.ceilings?.budget ?? view?.defaults?.budget ?? 0)
  const ceiling = role === "summary" || thinkingSetting === "server" ? Infinity : thought + LARGEST_WRITE
  if (maxTokens > ceiling) return { maxTokens: ceiling, thinking, ...capped }
  return { maxTokens, thinking: maxTokens < share ? Math.floor(thinking * maxTokens / share) : thinking, answer: defaults.answer, room: true, ...capped }
}

// The cap a role's requests ask within, for reading what cut a reply off (src/cut-off.js): output,
// a cap the user set or the server's own output limit, and room when past it a request asks for
// what its context leaves, so a reply cut short of every cap filled the context once its usage
// reached the point where the runtime compacts, and short of that point a limit its server keeps did.
export function outputCap(budget, model) {
  if (!budget.room) return { output: budget.maxTokens }
  return { ...(model.serverOutput > 0 ? { output: model.serverOutput } : {}), room: true }
}

// Every role's budget on one model, for the generation plugin's policy.
export const outputBudgets = (model, provider) => Object.fromEntries(Object.keys(OUTPUT_ROLES).map((role) => [role, outputBudget(model, role, provider)]))

// Whether a model thinks: true, false, or undefined when nothing says. The registry's reasoning
// setting is the user's word and wins; otherwise a Nurel Connect gateway's caps (model.gateway
// .reasoning), what a server or a reply showed (model.reasoningDetected, recordReasoning) or named
// reasoning effort (src/effort-policy.js: levels a gateway publishes, a known family such as GLM,
// which a nurel gateway's role answered by GLM takes, or levels the user set) say it does. A model
// that thinks gets the thinking cap its server takes and keeps its earlier reasoning; one nothing
// knows about is budgeted as generously as one that thinks, since a cut turn is what costs.
export function thinks(model, provider) {
  if (typeof model.reasoning === "boolean") return model.reasoning
  return thinkingEvidence(model, provider) ? true : undefined
}

// What says whether a model thinks (thinks), in a few words; undefined when nothing does.
export function thinkingEvidence(model, provider) {
  if (typeof model.reasoning === "boolean") return `registry (reasoning: ${model.reasoning})`
  if (model.gateway?.reasoning === true) return "Nurel Connect caps.reasoning"
  if (model.reasoningDetected) return model.reasoningDetected.source
  if (provider && effortFamily(provider, model)) return "named effort levels"
  return undefined
}

// The output role of a registry agent: a chat agent talks as the coordinator does, a coder codes,
// and every other agent reviews, investigates or checks.
export const outputRole = (specialist) => ({ primary: "coordinator", coder: "coder" })[specialist.role] ?? "reviewer"

// The role of the agent a request is for, by its name; summaries are the runtime's compaction agent.
export const roleOf = (agent, roles = {}) => agent === transcript.summaryAgent ? "summary" : Object.hasOwn(roles, agent ?? "") ? roles[agent] : "coordinator"

/**
 * A request body with max_tokens and the thinking cap from its budget. context and size (the
 * request's characters, at charsPerToken) keep a server-mode budget inside the room the prompt
 * leaves: SGLang refuses a request whose prompt and max_tokens exceed its context, and llama.cpp
 * and Radiance stop there.
 */
export function fitOutput(body, budget, { context, size, charsPerToken = 3 } = {}) {
  if (!budget) return body
  const room = context && size ? context - Math.ceil(size / charsPerToken) - outputReserve(context) : Infinity
  // A manual-output model keeps its own cap, shrunk to the room but never below 1024 tokens. With
  // too little room for a server-mode budget, the server's own limit, the rest of its context,
  // applies rather than a cap that would cut a tool call short.
  const max = budget.maxTokens === undefined ? undefined : budget.manual ? Math.min(budget.maxTokens, Math.max(1024, room))
    : room < 4096 ? undefined : Math.min(budget.maxTokens, room)
  // Thinking keeps its share of a request whose room is smaller than the role's thinking and answer.
  const whole = budget.room ? budget.thinking + budget.answer : budget.maxTokens
  const thinking = max !== undefined && max < whole ? Math.floor(budget.thinking * max / whole) : budget.thinking
  const cap = !budget.field ? {} : budget.field === "custom_params.thinking_budget" ? { custom_params: { ...body.custom_params, thinking_budget: thinking } } : { [budget.field]: thinking }
  return { ...without(body, ["max_tokens", "max_completion_tokens"]), ...(max !== undefined ? { max_tokens: max } : {}), ...cap }
}

// Server and model pairs that refused a thinking cap field in this process: later requests leave it out.
const REFUSED = new Set()
// Servers and models that refused chat_template_kwargs (the switches that keep earlier reasoning).
const TEMPLATE_REFUSED = new Set()
const TEMPLATE_REFUSAL = /chat_template_kwargs|preserve_thinking|clear_thinking/
const THINKING_REFUSAL = /thinking_token_budget|thinking_budget|custom_params/
// SGLang refuses max_tokens over its window outright ("max_completion_tokens is too large"), and
// prompt plus max_tokens over it ("exceeds the model's maximum context length"); llama.cpp says the latter
// its own way. Each is retried once without max_tokens.
const CONTEXT_REFUSAL = /maximum context length|exceeds the available context size|max_completion_tokens is too large/i

/**
 * Sends a request (as JSON, to send) with its role's budget, and once more if the server refused
 * a field NurelCode set; a refusal comes before any prompt is read. A thinking cap the server does
 * not take after all (model.thinking is read at launch) is left out, at the budget of a server
 * that takes none (uncapped), for the rest of the process on that server and model (key). Prompt
 * plus max_tokens over a server-mode model's context (the prompt's size is an estimate) drops
 * max_tokens. Template switches (chat_template_kwargs) a server refuses are left out the same way.
 * Resolves to the response, the JSON sent and its max_tokens.
 */
export async function sendBudgeted(send, body, { key, budget, uncapped = budget && { ...budget, field: undefined }, limits, prepare }) {
  const capped = !REFUSED.has(key)
  const templated = body.chat_template_kwargs !== undefined && !TEMPLATE_REFUSED.has(key)
  const attempt = async (value) => {
    // Final validation sees the budget actually sent, on the initial request
    // and on a retry whose accepted fields/output allowance may differ.
    const prepared = prepare ? await prepare(value) : { body: value }
    const wire = JSON.stringify(prepared.body)
    return { response: prepared.response ?? await send(wire), wire, body: prepared.body, maxTokens: prepared.body.max_tokens }
  }
  const first = fitOutput(templated || body.chat_template_kwargs === undefined ? body : without(body, ["chat_template_kwargs"]), capped ? budget : uncapped, limits)
  const sent = await attempt(first)
  if (sent.response.status !== 400) return sent
  const text = await sent.response.clone().text().catch(() => "")
  const thinking = capped && Boolean(budget?.field) && THINKING_REFUSAL.test(text)
  const context = !budget?.manual && first.max_tokens !== undefined && CONTEXT_REFUSAL.test(text)
  const template = templated && TEMPLATE_REFUSAL.test(text)
  if (!thinking && !context && !template) return sent
  await sent.response.body?.cancel().catch(() => {})
  if (thinking) REFUSED.add(key)
  if (template) TEMPLATE_REFUSED.add(key)
  const retry = thinking ? fitOutput(template ? without(body, ["chat_template_kwargs"]) : body, uncapped, limits) : template ? without(first, ["chat_template_kwargs"]) : first
  return attempt(context ? without(retry, ["max_tokens"]) : retry)
}

const without = (body, keys) => Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key)))

export function validateThinking(value) {
  if (value === undefined) return
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(THINKING_FIELDS, value.source)
    || Object.keys(value).some((key) => !["source", "server"].includes(key))
    || value.server !== undefined && (!Number.isSafeInteger(value.server) || value.server <= 0))
    throw new Error("thinking must name the server that takes a thinking cap (radiance, llama.cpp or sglang) and, optionally, its own cap in tokens")
}

// What showed that models think, where the registry does not say (reasoning): a checked launch's
// read of the server (doctor's reasoning results), a probe's reply or a session's (the generation
// plugin). Each is recorded on its model, as observed on its server, until the model or its server
// changes (src/model-sync.js, src/agents.js remove it).
export function recordReasoning(registry, discovered) {
  const candidate = structuredClone(registry)
  discovered.forEach((item) => {
    const provider = candidate.providers[item.model.slice(0, item.model.indexOf("/"))]
    const model = provider?.models[item.model.slice(item.model.indexOf("/") + 1)]
    if (!model || provider.baseURL !== item.reasoning.observed.baseURL || model.id !== item.reasoning.observed.id || typeof model.reasoning === "boolean") return
    model.reasoningDetected = { source: item.reasoning.source }
  })
  return validateRegistry(candidate)
}

// The request fields that may turn a self-hosted model's thinking off, each with its "off" value (a
// budget field's is 0, so a server that reads 0 as no limit shows it ignored rather than working). A
// probed launch finds which one takes effect for a model on its server (src/endpoints.js probeDialect).
export const THINKING_CONTROLS = {
  "chat_template_kwargs.enable_thinking": { chat_template_kwargs: { enable_thinking: false } },
  "chat_template_kwargs.thinking": { chat_template_kwargs: { thinking: false } },
  reasoning_effort: { reasoning_effort: "none" },
  think: { think: false },
  thinking_token_budget: { thinking_token_budget: 0 },
  thinking_budget_tokens: { thinking_budget_tokens: 0 },
  thinking_budget: { thinking_budget: 0 },
  "custom_params.thinking_budget": { custom_params: { thinking_budget: 0 } },
}
const CONTROL_OUTCOMES = ["off", "ignored", "refused"]

// A model's thinking dialect as a probe found it on its server (observed): whether it thinks as
// NurelCode asks it, the control that turned that off (control), and what each tried control did.
export function validateDialect(value) {
  if (value === undefined) return
  const tried = value?.tried
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.thinks !== "boolean" || Object.keys(value).some((key) => !["thinks", "control", "tried", "observed"].includes(key))
    || !tried || typeof tried !== "object" || Array.isArray(tried) || Object.entries(tried).some(([key, outcome]) => !Object.hasOwn(THINKING_CONTROLS, key) || !CONTROL_OUTCOMES.includes(outcome))
    || value.control !== undefined && (!value.thinks || tried[value.control] !== "off") || value.control === undefined && Object.values(tried).includes("off")
    || !value.observed || typeof value.observed !== "object" || Object.keys(value.observed).some((key) => !["baseURL", "id"].includes(key))
    || typeof value.observed.baseURL !== "string" || typeof value.observed.id !== "string")
    throw new Error("thinkingDialect must record what a probe found: whether the model thinks, the control that turned its thinking off, what each tried control did, and the server and model it was found on")
}

// Whether a model's recorded dialect was found on its server and model as they are now; a probed
// launch probes again otherwise.
export const dialectCurrent = (provider, model) => model.thinkingDialect?.observed.baseURL === provider.baseURL && model.thinkingDialect.observed.id === model.id

// Thinking dialects a probed launch found (doctor's dialect results): each recorded on its model, as
// observed on its server, the way reasoningDetected is.
export function recordDialect(registry, discovered) {
  const candidate = structuredClone(registry)
  discovered.forEach((item) => {
    const provider = candidate.providers[item.model.slice(0, item.model.indexOf("/"))]
    const model = provider?.models[item.model.slice(item.model.indexOf("/") + 1)]
    if (!model || provider.baseURL !== item.dialect.observed.baseURL || model.id !== item.dialect.observed.id) return
    model.thinkingDialect = item.dialect
  })
  return validateRegistry(candidate)
}

// Thinking caps the servers take, as a checked launch read them (doctor's thinking results): each
// is recorded on its model, or removed once the model's server no longer takes one.
export function recordThinking(registry, discovered) {
  const candidate = structuredClone(registry)
  discovered.forEach((item) => {
    const { observed, remove, ...thinking } = item.thinking
    const provider = candidate.providers[item.model.slice(0, item.model.indexOf("/"))]
    const model = provider?.models[item.model.slice(item.model.indexOf("/") + 1)]
    if (!model || provider.baseURL !== observed.baseURL || model.id !== observed.id) return
    if (remove) delete model.thinking
    if (!remove) model.thinking = thinking
  })
  return validateRegistry(candidate)
}
