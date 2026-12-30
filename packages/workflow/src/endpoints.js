import { readFile, realpath, mkdir, writeFile, stat } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { resolveModel, resolveSpecialist, modelOptions, routingOptions } from "./registry.js"
import { THINKING_CONTROLS, dialectCurrent, thinks } from "./output-budget.js"
import { selfHosted } from "./generation.js"
import { effortLevel, effortProfile, effortOptions, ollamaEffort } from "./effort-policy.js"
import { reasoningUsage } from "./thinking-continuity.js"
import { visionIdentity } from "./vision.js"
import { servedRecord } from "./model-identity.js"
import { fitImage } from "./image-fit.js"
import { checkGateway, connectModels, gatewayFailure, gatewayMessage, gatewayModelNote, readConnect } from "./nurel-connect.js"
import { projectHeaders } from "./project-scope.js"
import { THINKING_REPORT, withoutNativeThinking } from "./thinking-continuity.js"
import { timeBound, timedFetch } from "./timeout-signal.js"
import { currentKey } from "./keys.js"

export function headers(provider, env = process.env) {
  const key = provider.apiKeyEnv ? currentKey(provider.apiKeyEnv, env) : undefined
  if (provider.apiKeyEnv && !key) throw new Error(`Missing ${provider.apiKeyEnv}: save it with nurelcode key set ${provider.apiKeyEnv}, or export it`)
  return { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(provider.kind === "nurel" ? projectHeaders(env) : {}) }
}

// agent: who sends it, named to a nurel gateway on every request (connect kit harness rule 3); a
// request outside any session belongs to this process, as in src/nurel-leases.js. A gateway request
// also asks for the thinking report and carries no native thinking control (src/thinking-continuity.js).
// signal cancels it (a tool call the user stopped); its reason is the error then.
export async function request(provider, route, body, env = process.env, timeoutMs = provider.timeoutMs ?? 180000, transport = fetch, agent = "metadata", signal, { method, headers: extra = {} } = {}) {
  const url = `${provider.baseURL.replace(/\/$/, "")}/${route}`
  const gateway = provider.kind === "nurel"
  const response = await timedFetch(transport, timeoutMs, signal)(url, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { ...headers(provider, env), ...(gateway ? { "X-Nurel-Agent": `nurelcode-${process.pid}/${agent}`, "X-Nurel-Thinking": THINKING_REPORT } : {}),
      ...Object.fromEntries(Object.entries(extra).filter(([name]) => name.toLowerCase() !== "x-nurel-project")) },
    ...(body === undefined ? {} : { body: JSON.stringify(gateway ? withoutNativeThinking(body) : body) }),
    redirect: extra["If-None-Match"] ? "manual" : "error",
  }).catch((error) => {
    if (signal?.aborted) throw signal.reason
    throw new Error(`Cannot reach ${new URL(url).origin}${new URL(url).pathname}: ${error.cause?.code ?? error.message}`, { cause: error })
  })
  if (response.status === 304 && extra["If-None-Match"] && body === undefined) return response
  if (!response.ok && gateway) {
    const failure = await gatewayFailure(response)
    // The status and the delay the gateway asks for stay on the error, for a caller that waits and asks again.
    throw Object.assign(new Error(gatewayMessage({ ...failure, model: body?.model }, provider)), { status: failure.status, ...(failure.code ? { code: failure.code } : {}), ...(failure.job ? { job: failure.job } : {}), ...(failure.retryAfter === undefined ? {} : { retryAfter: failure.retryAfter }) })
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error(`${new URL(url).origin}${new URL(url).pathname}: HTTP ${response.status}`), { status: response.status })
  }
  return response
}

export async function json(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 64 * 1024 * 1024) throw new Error("Provider response exceeds 64 MiB")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export async function discover(provider, env = process.env, transport = fetch) {
  // A gateway's models are its roles and aliases, as its connect document lists them for this key.
  if (provider.kind === "nurel") return connectModels((await readConnect(provider, env, transport)).doc, provider.models)
    .map(({ model }) => ({ id: model.id, name: model.name, ...(model.context ? { context: model.context } : {}), state: model.gateway.state }))
  if (provider.kind === "ollama") {
    const native = { ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") }
    const result = await json(await request(native, "api/tags", undefined, env, 8000, transport))
    if (!Array.isArray(result.models)) throw new Error("Ollama returned no models array")
    // A tag's digest says which build it is: one pulled again under the same tag is another model.
    return result.models.map((item) => {
      const served = servedRecord({ digest: item.digest, family: item.details?.family })
      return { id: item.name, name: item.name, ...(served ? { served } : {}) }
    })
  }
  const result = await json(await request(provider, "models", undefined, env, 8000, transport))
  if (!Array.isArray(result.data)) throw new Error("Provider returned no data array from /models")
  // vLLM, SGLang and Radiance report the served context and the weights path; model sync reads both.
  // Each names itself as the owner: adding a llama.cpp server reads it (its slots hold the context),
  // and doctor asks the servers that take a thinking cap per request how they take it. SGLang and
  // Radiance also describe themselves in their server info, read once for the provider.
  const servers = result.data.map((item) => Object.hasOwn(SERVERS, item.owned_by ?? "") ? SERVERS[item.owned_by] : undefined)
  const info = servers.some((server) => ["sglang", "radiance"].includes(server)) ? await serverInfo(provider, env, transport) : undefined
  return Promise.all(result.data.map(async (item, index) => {
    const server = servers[index]
    const reported = [item.max_model_len, item.context_length].find(positive)
    const read = server === "llama.cpp" ? await llamaModel(provider, item.id, env, transport) : server === "sglang" || server === "radiance" ? info?.[server] ?? {} : {}
    // SGLang's KV pool can hold fewer tokens than its --context-length (MiMo's 322,581 under 524,288): no
    // request gets more than the pool.
    const pooled = positive(read.pool) && (!reported || read.pool < reported)
    const context = pooled ? read.pool : reported ?? read.context
    const contextFrom = pooled ? "SGLang KV pool (max_total_num_tokens)" : reported ? `${server ?? "server"} /v1/models` : read.contextFrom
    // What runs under this id, whatever it is called (src/model-identity.js): llama.cpp's weights path
    // with its weights' metadata, SGLang's and vLLM's weights root; and its type as llama.cpp states it.
    const served = servedRecord({ weights: read.weights ?? item.root, meta: server === "llama.cpp" ? item.meta : undefined, thinks: read.thinks, vision: read.vision })
    return { id: item.id, name: item.name ?? item.id, ...(context ? { context, contextFrom } : {}), ...(typeof item.root === "string" ? { root: item.root } : {}),
      ...(server ? { server } : {}), ...(read.reasoning ? { reasoning: read.reasoning } : {}), ...(served ? { served } : {}) }
  }))
}

// What a llama.cpp server gives one model, as metadata: its context per slot (/props
// default_generation_settings.n_ctx, the -c the server was started with divided among its -np
// slots; else the smallest slot in /slots), never meta.n_ctx_train, which is what the weights were
// trained for, and whether its chat template thinks. Its weights file and whether it takes images
// (modalities) say which model it is and what it does. A router's unloaded model is not loaded to
// answer; an unreadable server gives nothing.
async function llamaModel(provider, id, env, transport) {
  const root = { ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") }
  const props = await request(root, `props?model=${encodeURIComponent(id)}&autoload=false`, undefined, env, 8000, transport).then(json).catch(() => undefined)
  const template = typeof props?.chat_template === "string" ? props.chat_template : undefined
  const reasoning = THINKING_TEMPLATE.test(template ?? "") ? { reasoning: "llama.cpp chat template" } : {}
  const type = { ...(typeof props?.model_path === "string" ? { weights: props.model_path } : {}), ...(template ? { thinks: THINKING_TEMPLATE.test(template) } : {}),
    ...(typeof props?.modalities?.vision === "boolean" ? { vision: props.modalities.vision } : {}) }
  if (positive(props?.default_generation_settings?.n_ctx)) return { context: props.default_generation_settings.n_ctx, contextFrom: "llama.cpp /props (per slot)", ...reasoning, ...type }
  const slots = await request(root, `slots?model=${encodeURIComponent(id)}`, undefined, env, 8000, transport).then(json).catch(() => undefined)
  const sizes = Array.isArray(slots) ? slots.map((slot) => slot?.n_ctx).filter(positive) : []
  return { ...(sizes.length ? { context: Math.min(...sizes), contextFrom: "llama.cpp /slots (per slot)" } : {}), ...reasoning, ...type }
}

// A chat template that renders thinking: Qwen, DeepSeek, GLM and MiMo's think tags, Seed's, the
// enable_thinking switch, replayed reasoning_content, Magistral's [THINK] and gpt-oss's analysis
// channel. A template that only mentions them still marks the model thinking, which costs a
// model that does not think nothing: it stops when it is done.
const THINKING_TEMPLATE = /<\/?(?:seed:)?think>|enable_thinking|reasoning_content|\[THINK\]|<\|channel\|>analysis/

// SGLang's and Radiance's server info (SGLang before 0.5 answers /get_server_info only): SGLang's
// KV pool and reasoning parser, Radiance's reasoning capability. SGLang's info also lists its API
// key: only the fields named here are read from it. Unreadable: undefined.
async function serverInfo(provider, env, transport) {
  const root = { ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") }
  const read = (route) => request(root, route, undefined, env, 8000, transport).then(json)
  const info = await read("server_info").catch(() => read("get_server_info")).catch(() => undefined)
  if (!info || typeof info !== "object") return undefined
  return {
    sglang: { pool: [info.max_total_num_tokens, info.internal_states?.[0]?.max_total_num_tokens].find(positive),
      ...(typeof info.reasoning_parser === "string" && info.reasoning_parser ? { reasoning: "SGLang reasoning parser" } : {}) },
    radiance: info.capabilities?.reasoning === true ? { reasoning: "Radiance capabilities" } : {},
  }
}

const SERVERS = { llamacpp: "llama.cpp", radiance: "radiance", sglang: "sglang", vllm: "vllm" }

// Whether a server takes a thinking cap per request for one model, from what it reports about
// itself: Radiance (one model per server) lists its own cap among its request defaults, SGLang its
// strict-thinking switch, llama.cpp its build in that model's props. Metadata only, and a model is
// asked about only once the registry says it thinks. undefined: it takes none; null: unreadable.
export async function inspectThinking(provider, server, modelID, env = process.env, transport = fetch) {
  if (!["radiance", "sglang", "llama.cpp"].includes(server)) return undefined
  // SGLang's server info also lists its API key: only the fields named here are read from it.
  const info = await request({ ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") },
    server === "llama.cpp" ? `props?model=${encodeURIComponent(modelID)}&autoload=false` : "server_info", undefined, env, 8000, transport).then(json).catch(() => null)
  if (!info) return null
  if (server === "sglang") return info.enable_strict_thinking === true && typeof info.reasoning_parser === "string" ? { source: "sglang" } : undefined
  if (server === "llama.cpp") return Number(/^b(\d+)/.exec(info.build_info ?? "")?.[1]) >= 9616 ? { source: "llama.cpp" } : undefined
  const cap = info.request_defaults?.thinking_token_budget
  return info.capabilities?.reasoning === true && Object.hasOwn(info.request_defaults ?? {}, "thinking_token_budget")
    ? { source: "radiance", ...(Number.isSafeInteger(cap) && cap > 0 ? { server: cap } : {}) } : undefined
}

export async function inspectOllama(provider, modelID, env = process.env, transport = fetch) {
  return json(await request({ ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") }, "api/show", { model: modelID }, env, 8000, transport))
}

// Metadata only: never generate, load an Ollama model, or autoload llama.cpp
// router weights. Missing/older metadata means unknown, not text-only.
export async function inspectVision(provider, model, env = process.env, transport = fetch, info) {
  const source = provider.kind === "ollama" ? "Ollama /api/show"
    : provider.kind === "openai-compatible" && provider.contextSource === "llama.cpp" ? "llama.cpp /props" : undefined
  if (!source || !model.id) return undefined
  const identity = visionIdentity(provider, model)
  try {
    const metadata = provider.kind === "ollama" ? info ?? await inspectOllama(provider, model.id, env, transport)
      : await json(await request({ ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") }, `props?model=${encodeURIComponent(model.id)}&autoload=false`, undefined, env, 8000, transport))
    const available = provider.kind === "ollama"
      ? Array.isArray(metadata.capabilities) && metadata.capabilities.every((item) => typeof item === "string") ? metadata.capabilities.includes("vision") : null
      : typeof metadata.modalities?.vision === "boolean" ? metadata.modalities.vision : null
    return { available, source, identity }
  } catch (error) {
    return { available: null, source, identity, error: error.message }
  }
}

// Reassemble fragmented SSE tool arguments, exercising the same wire format
// the OpenAI-compatible SDK consumes rather than accepting nonstreaming only.
export async function streamChat(provider, body, env = process.env, transport = fetch) {
  const response = await request(provider, "chat/completions", { ...body, stream: true }, env, undefined, transport)
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    await response.body?.cancel()
    throw new Error("Chat endpoint did not return text/event-stream")
  }
  const decoder = new TextDecoder()
  let pending = ""
  let text = ""
  let reasoning = ""
  let usage
  let bytes = 0
  let finished = false
  let done = false
  const calls = new Map()
  const consume = (line) => {
    if (!line.startsWith("data:")) return
    const data = line.slice(5).trim()
    if (!data) return
    if (data === "[DONE]") { done = true; return }
    const event = JSON.parse(data)
    if (event.error) throw new Error("Provider returned an SSE error")
    const choice = event.choices?.[0]
    if (choice?.finish_reason) finished = true
    const delta = choice?.delta
    text += delta?.content ?? ""
    reasoning += delta?.reasoning_content ?? delta?.reasoning ?? ""
    if (event.usage) usage = event.usage
    for (const chunk of delta?.tool_calls ?? []) {
      const call = calls.get(chunk.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } }
      if (chunk.id) call.id = chunk.id
      call.function.name += chunk.function?.name ?? ""
      if (chunk.function?.arguments !== undefined && typeof chunk.function.arguments !== "string")
        throw new Error("Tool arguments must be JSON encoded strings")
      call.function.arguments += chunk.function?.arguments ?? ""
      calls.set(chunk.index, call)
    }
  }
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 8 * 1024 * 1024) throw new Error("Probe stream exceeds 8 MiB")
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split("\n")
    pending = lines.pop() ?? ""
    lines.forEach(consume)
  }
  pending += decoder.decode()
  if (pending.trim()) consume(pending)
  if (!done || !finished) throw new Error("Incomplete SSE response (missing finish_reason or [DONE])")
  return { text, reasoning, reasoningTokens: reasoningUsage(usage, Boolean(reasoning)).generated, calls: [...calls.values()] }
}

export async function probeModel(provider, model, env = process.env, transport = fetch) {
  const nonce = `nurel-${randomUUID()}`
  const base = { ...modelOptions(model), model: model.id, max_tokens: model.probeTokens ?? 2048 }
  const messages = [{ role: "user", content: `Reply with this exact marker: ${nonce}` }]
  const chat = await streamChat(provider, { ...base, messages }, env, transport)
  if (!chat.text.includes(nonce)) throw new Error("Streaming chat did not return the requested marker")
  // Reasoning in the reply, or a <think> block a server without a reasoning parser left in its text.
  const reasoned = thought(chat) === "thinks" ? { reasoned: true } : {}
  if (!model.tools) return { streaming: true, ...reasoned }
  const toolMessages = [{ role: "user", content: `Call workflow_echo with value exactly ${nonce}. Do not answer without calling it.` }]
  const tools = [{ type: "function", function: { name: "workflow_echo", description: "Echo a value to verify tool calls", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } } }]
  const result = await streamChat(provider, { ...base, messages: toolMessages, tools, tool_choice: "auto" }, env, transport)
  const call = result.calls[0]
  if (result.calls.length !== 1 || !call?.id || call.function.name !== "workflow_echo" || JSON.parse(call.function.arguments).value !== nonce)
    throw new Error("Streaming tool call failed; check llama.cpp --jinja and the model's chat template")
  const continuation = await streamChat(provider, {
    ...base,
    messages: [...toolMessages, { role: "assistant", content: result.text || null, ...(result.reasoning ? { reasoning_content: result.reasoning } : {}), tool_calls: result.calls }, { role: "tool", tool_call_id: call.id, content: nonce }, { role: "user", content: "Now reply with the exact marker returned by the tool." }],
  }, env, transport)
  if (!continuation.text.includes(nonce)) throw new Error("Model could not consume the tool result")
  return { streaming: true, tools: true, toolResult: true, ...reasoned }
}

// The thinking controls a dialect probe tries on each kind of server, likeliest first; the first that
// turns thinking off ends it. A control not tried stays unknown.
const DIALECT_ORDER = {
  ollama: ["reasoning_effort", "think"],
  "llama.cpp": ["chat_template_kwargs.enable_thinking", "chat_template_kwargs.thinking", "thinking_budget_tokens", "reasoning_effort"],
  sglang: ["chat_template_kwargs.enable_thinking", "chat_template_kwargs.thinking", "custom_params.thinking_budget", "reasoning_effort"],
  radiance: ["thinking_token_budget", "chat_template_kwargs.enable_thinking", "reasoning_effort"],
  other: ["chat_template_kwargs.enable_thinking", "chat_template_kwargs.thinking", "reasoning_effort", "thinking_token_budget", "thinking_budget"],
}

/**
 * Which request field turns a model's thinking off on its server (server: llama.cpp, sglang, radiance,
 * ollama or other), and whether its "off" really does. reasoned: whether doctor's probe reply, sent as
 * NurelCode sends the model's requests, showed thinking; it is the baseline, so a model that showed
 * none costs no request more ({ thinks: false, tried: {} }). Otherwise one short prompt at max_tokens
 * 32 goes with each of its server's controls in turn (DIALECT_ORDER), until a reply answers with no
 * reasoning: { thinks: true, control?, tried }, tried naming what each control did: off, ignored (it
 * still thought) or refused (the server rejected the field). Rejects when the server fails: nothing
 * is known then.
 */
export async function probeDialect(provider, model, server, reasoned, env = process.env, transport = fetch) {
  if (!reasoned) return { thinks: false, tried: {} }
  const options = modelOptions(model)
  const ask = (extra) => streamChat(provider, { ...options, model: model.id, max_tokens: 32, messages: [{ role: "user", content: "Reply with the single word: ready" }], ...extra,
    ...(extra.chat_template_kwargs ? { chat_template_kwargs: { ...options.chat_template_kwargs, ...extra.chat_template_kwargs } } : {}),
    ...(extra.custom_params ? { custom_params: { ...options.custom_params, ...extra.custom_params } } : {}) }, env, transport)
    .then(thought, (error) => /: HTTP 4\d\d$/.test(error.message) ? "refused" : Promise.reject(error))
  const tried = {}
  for (const control of DIALECT_ORDER[server] ?? DIALECT_ORDER.other) {
    const outcome = await ask(THINKING_CONTROLS[control])
    tried[control] = outcome === "off" ? "off" : outcome === "refused" ? "refused" : "ignored"
    if (outcome === "off") return { thinks: true, control, tried }
  }
  return { thinks: true, tried }
}

// What a probe's reply shows: it thought (reasoning, or a <think> block a server left in the text),
// it answered without thinking (off), or it gave nothing.
function thought(chat) {
  if (chat.reasoning.trim() || chat.reasoningTokens > 0 || /^\s*<(?:seed:)?think>/.test(chat.text)) return "thinks"
  return chat.text.trim() ? "off" : "silent"
}

// A restarted llama.cpp server answers 503 "Loading model" until its weights are
// loaded, which can take minutes. Wait for it instead of failing the launch.
export async function waitForLoading(registry, report, { env = process.env, transport = fetch, limitMs = 900000, intervalMs = 3000 } = {}) {
  const references = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.model).map((item) => item.model)]
  const providers = [...new Map(references.map((reference) => resolveModel(registry, reference, false)).filter((selected) => selected.provider.contextSource === "llama.cpp")
    .map((selected) => [selected.provider.baseURL, selected.provider])).values()]
  const started = Date.now()
  const waited = []
  for (const provider of providers) {
    while (Date.now() - started < limitMs && await serverLoading(provider, env, transport)) {
      report(`Waiting for ${new URL(provider.baseURL).host} to finish loading its model (${Math.round((Date.now() - started) / 1000)}s). Press Ctrl-C to cancel.`, !waited.includes(provider))
      if (!waited.includes(provider)) waited.push(provider)
      await delay(intervalMs)
    }
  }
  return waited.length > 0
}

// Only llama.cpp's "Loading model" 503 is worth waiting for; other failures go to doctor's report.
export function serverLoading(provider, env = process.env, transport = fetch) {
  return timedFetch(transport, 5000)(`${provider.baseURL.replace(/\/v1\/?$/, "").replace(/\/$/, "")}/health`, { headers: headers(provider, env) })
    .then(async (response) => response.status === 503 && /loading/i.test(await response.text()), () => false)
}

// only: which resolved models to check (a launch's connector checks one server at a time); all by default.
// probe: true sends each active model doctor's chat probes (nurelcode doctor --probe); "unmetered" only
// probes self-hosted compatible endpoints. Ollama exposes capabilities through /api/show.
// A synthetic chat would load each model and compete with the actual coding request.
export async function doctor(registry, probe = false, env = process.env, transport = fetch, only = () => true) {
  const main = resolveModel(registry, registry.main, false)
  const active = [main, ...Object.entries(registry.specialists).filter(([, item]) => item.enabled).map(([id]) => resolveSpecialist(registry, id))]
  const activeNames = new Set(active.map((item) => `${item.providerID}/${item.alias}`))
  const offered = Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models)
    .filter(([, model]) => model.offered && (provider.kind === "ollama" || provider.kind === "openai-compatible" && provider.contextSource === "llama.cpp"))
    .map(([alias]) => resolveModel(registry, `${providerID}/${alias}`, false)))
  const selected = [...new Map([...active, ...offered].map((item) => [`${item.providerID}/${item.alias}`, item])).values()].filter(only)
  const results = []
  const inventories = new Map()
  const slotInventories = new Map()
  const spare = new Map()
  const shrunk = new Map()
  const modalities = new Map()
  const thinkingCaps = new Map()
  const gateways = new Map()
  // Sequential probes avoid loading several large local models at once.
  for (const item of selected) {
    const name = `${item.providerID}/${item.alias}`
    const metadataOnly = !activeNames.has(name)
    const learned = metadataOnly ? { metadataOnly: true } : {}
    try {
      if (!item.model.id) throw new Error(`No upstream ID selected; run nurelcode discover ${item.providerID} --select-main`)
      // A gateway is checked by its hello and its connect document, never by probing the engines
      // behind it: a model that cannot serve now is reported, not fatal.
      if (item.provider.kind === "nurel") {
        if (!gateways.has(item.providerID)) gateways.set(item.providerID, checkGateway(item.provider, env, transport))
        const warning = gatewayModelNote(await gateways.get(item.providerID), item.provider.models, item.model)
        results.push({ model: name, ok: true, advertised: true, ...(warning ? { warning } : {}), ...(metadataOnly || optional(registry, name) ? { optional: true } : {}) })
        continue
      }
      if (!inventories.has(item.providerID)) inventories.set(item.providerID, await discover(item.provider, env, transport))
      const ids = inventories.get(item.providerID).map((model) => model.id)
      // OpenRouter lists a variant (:nitro, :floor, :online) under its base model (src/catalog.js catalogEntry).
      const known = ids.includes(item.model.id) || item.provider.kind === "openrouter" && ids.includes(item.model.id.replace(/:[a-z][a-z0-9-]{0,31}$/, ""))
      if (!known) throw new Error(`Model ID ${item.model.id} not advertised. Available: ${ids.join(", ")}. Run \`nurelcode models sync\` or let NurelCode update it.`)
      if (item.model.slot !== undefined) {
        if (!slotInventories.has(item.providerID)) {
          const root = { ...item.provider, baseURL: item.provider.baseURL.replace(/\/v1\/?$/, "") }
          slotInventories.set(item.providerID, await json(await request(root, "slots", undefined, env, 8000, transport)))
        }
        const slots = slotInventories.get(item.providerID)
        // More slots than configured is spare capacity, not a broken layout: the pinned
        // ids still exist and are checked below. Only missing capacity is a failure.
        if (!Array.isArray(slots) || slots.length < item.provider.parallelSlots)
          throw new Error(`Server advertises ${Array.isArray(slots) ? slots.length : "no"} llama.cpp slots and ${item.provider.parallelSlots} are configured. Reconfigure before launching.`)
        if (slots.length > item.provider.parallelSlots) spare.set(item.providerID, slots.length)
        const slot = slots.find((slot) => slot.id === item.model.slot)
        if (!slot) throw new Error(`Server does not advertise slot ${item.model.slot}`)
        if (item.model.contextMode === "manual" && !(Number.isSafeInteger(slot.n_ctx) && slot.n_ctx > 1))
          throw new Error(`Slot ${item.model.slot} advertises no usable context (n_ctx ${slot.n_ctx}); cannot verify the configured ${item.model.context}`)
        if (item.model.contextMode === "manual" && slot.n_ctx < item.model.context)
          shrunk.set(`${item.providerID}/${item.alias}`, slot.n_ctx)
      }
      const info = item.provider.kind === "ollama" ? await inspectOllama(item.provider, item.model.id, env, transport) : undefined
      const identity = visionIdentity(item.provider, item.model)
      if (!modalities.has(identity)) modalities.set(identity, await inspectVision(item.provider, item.model, env, transport, info))
      const vision = modalities.get(identity)
      if (vision) learned.vision = vision
      if (item.model.tools && info && !info.capabilities?.includes("tools")) throw new Error("Ollama does not advertise tools support")
      if (item.model.vision && info && !info.capabilities?.includes("vision")) throw new Error("Ollama does not advertise vision support")
      if (item.model.vision && vision?.available === false) throw new Error(`${vision.source} reports no image input; run nurelcode model vision ${name} off or restore the server's vision support`)
      // A thinking model asked to describe an image can spend its whole output budget
      // reasoning and return no description; measured with Qwen3.5 on Ollama.
      const thinking = item.model.vision && !item.model.tools && info?.capabilities?.includes("thinking") && item.model.body?.reasoning_effort === undefined
      // Advertised thinking levels become the model's /effort levels at launch, unless configured
      // by hand. Levels recorded earlier are refreshed when Ollama's list changes.
      const advertised = item.model.effort === undefined || item.model.effort.source === "ollama" ? ollamaEffort(info?.thinking) : undefined
      const observed = { kind: item.provider.kind, baseURL: item.provider.baseURL, id: item.model.id }
      // A successful read without levels retires ones recorded earlier: the model no longer thinks.
      const effort = advertised ? JSON.stringify(advertised) !== JSON.stringify(item.model.effort) && { ...advertised, observed }
        : item.model.effort?.source === "ollama" && info && { observed, remove: true }
      // What the server says about the model's thinking (its chat template, reasoning parser or
      // capabilities, Ollama's capabilities): recorded where the registry does not say itself.
      const listed = inventories.get(item.providerID).find((model) => model.id === item.model.id)
      const shown = listed?.reasoning ?? (info?.capabilities?.includes("thinking") ? "Ollama /api/show" : undefined)
      const reasons = thinks(shown ? { ...item.model, reasoningDetected: { source: shown } } : item.model, item.provider)
      // A thinking model's server may take a thinking cap per request: recorded, or retired once it no longer does.
      const capKey = `${item.providerID}/${item.model.id}`
      if (reasons === true && !thinkingCaps.has(capKey)) thinkingCaps.set(capKey, await inspectThinking(item.provider, listed?.server, item.model.id, env, transport))
      const taken = reasons === true ? thinkingCaps.get(capKey) : null
      const thinkingCap = taken ? JSON.stringify(taken) !== JSON.stringify(item.model.thinking) && { ...taken, observed: { baseURL: item.provider.baseURL, id: item.model.id } }
        : taken === undefined && item.model.thinking && { observed: { baseURL: item.provider.baseURL, id: item.model.id }, remove: true }
      const probing = probe === true || probe === "unmetered" && selfHosted(item.provider)
      const checks = probing && !metadataOnly && !item.model.image ? await probeModel(item.provider, probeTarget(registry, main, item), env, transport) : {}
      // A self-hosted model's thinking dialect, probed after that probe (its reply is the baseline)
      // once per model and server (recorded in the registry, thinkingDialect), on the same slot. A
      // failed probe leaves it unverified and fails nothing.
      const probed = probing && !metadataOnly && !item.model.image && reasons !== false && (selfHosted(item.provider) || item.provider.kind === "ollama") && !dialectCurrent(item.provider, item.model)
        ? await probeDialect(item.provider, probeTarget(registry, main, item), item.provider.kind === "ollama" ? "ollama" : listed?.server ?? (item.provider.contextSource === "llama.cpp" ? "llama.cpp" : "other"),
          checks.reasoned === true, env, transport).catch(() => undefined)
        : undefined
      const dialect = probed && { ...probed, observed: { baseURL: item.provider.baseURL, id: item.model.id } }
      // A probe's reply that carried reasoning shows the model thinks, whatever its server said.
      const evidence = shown ?? (checks.reasoned ? "probe reply" : undefined)
      const reasoning = evidence && item.model.reasoning === undefined && item.model.reasoningDetected?.source !== evidence
        && { source: evidence, observed: { baseURL: item.provider.baseURL, id: item.model.id } }
      const warning = [
        shrunk.has(name) && `Slot ${item.model.slot} allocates ${shrunk.get(name)} tokens and ${item.model.context} are configured; the smaller one is used. nurelcode context --save records it.`,
        spare.has(item.providerID) && `Server advertises ${spare.get(item.providerID)} slots and ${item.provider.parallelSlots} are configured; the extra ones are unused. nurelcode slots configure --slots ${spare.get(item.providerID)} makes them available.`,
        thinking && 'Ollama reports a thinking model; image descriptions can spend the whole output budget thinking. Set its body.reasoning_effort "none" (think: false is ignored on /v1).',
        // Only an undecided setting is worth a note; an explicit off is the user's choice.
        vision?.available === true && item.model.vision === undefined && `Reports image input (not in use); nurelcode model vision ${name} on enables it.`,
      ].filter(Boolean).join(" ")
      // allocated carries the verified slot size to the launch, so a later failed read cannot restore the larger value.
      results.push({ model: name, ok: true, advertised: true, ...learned, ...(warning ? { warning } : {}), ...(shrunk.has(name) ? { allocated: shrunk.get(name) } : {}), ...(effort ? { effort } : {}), ...(thinkingCap ? { thinking: thinkingCap } : {}), ...(reasoning ? { reasoning } : {}), ...(dialect ? { dialect } : {}), ...(metadataOnly || optional(registry, name) ? { optional: true } : {}), ...(item.model.slot !== undefined ? { slot: item.model.slot, slots: item.provider.parallelSlots } : {}), ...checks, ...(item.model.image ? { note: "Image generation needs a real smoke call; inventory alone does not validate generation" } : {}) })
    } catch (error) {
      results.push({ model: name, ok: false, ...learned, error: error.message, ...(error.cause?.code ? { code: error.cause.code } : {}), ...(metadataOnly || optional(registry, name) ? { optional: true } : {}) })
    }
  }
  return results
}

export async function callSpecialist(registry, id, args, workspace, env = process.env, transport = fetch, signal, asked = {}) {
  signal?.throwIfAborted()
  const selected = resolveSpecialist(registry, id)
  if (selected.specialist.kind === "agent") throw new Error("Call native agents through the task tool")
  if (typeof args?.prompt !== "string" || !args.prompt.trim() || args.prompt.length > 100000)
    throw new Error("prompt must be a nonempty string of at most 100000 characters")
  if (selected.specialist.kind === "image") {
    const image = await drawImage(registry, id, args, env, transport, signal)
    signal?.throwIfAborted()
    const filename = await saveArtifact(workspace, `${id}-${randomUUID()}.${image.type.extension}`, image.bytes)
    return { content: [{ type: "text", text: JSON.stringify({ path: filename, mimeType: image.type.mime, model: selected.specialist.model }) }] }
  }
  const body = { ...askedOptions(selected.provider, selected.model, registry.effort?.[id], asked), model: selected.model.id }
  // Several frames of one page can be described together, in order.
  const images = selected.specialist.kind === "vision" ? args.image_paths ?? [args.image_path] : []
  if (selected.specialist.kind === "vision" && (!Array.isArray(images) || !images.length || images.length > 8 || images.some((item) => typeof item !== "string" || !item)))
    throw new Error("image_path (or image_paths, up to 8) is required")
  return { content: [{ type: "text", text: await askModel(selected, body, { system: selected.specialist.prompt, prompt: args.prompt, images, workspace }, env, transport, id, signal) }] }
}

/**
 * Main's own model asked about images (up to 8 files inside the workspace), when it reads images and
 * no vision helper was added (src/vision.js visionBacking). A prompt on main's pinned llama.cpp slot
 * would replace its cached conversation, so the question goes to another slot of that server, as
 * doctor's probe does. Resolves the model's answer.
 */
export async function askMain(registry, prompt, images, workspace, env = process.env, transport = fetch, signal, asked = {}) {
  signal?.throwIfAborted()
  const main = resolveModel(registry, registry.main)
  const model = probeTarget(registry, main, main)
  const body = { ...askedOptions(main.provider, model, registry.effort?.nurel, asked), model: model.id }
  return askModel({ ...main, model }, body, { system: asked.system, prompt, images, workspace }, env, transport, asked.agent ?? "vision", signal)
}

// A model's request options for one of NurelCode's own asks: the effort the user set for it, else
// the one asked (effort: NurelCode's background reads go with low, as one that thinks at its default
// for each frame spends tens of seconds a picture), sent the way its levels take it, or as
// reasoning_effort where it publishes none; and maxTokens, unless its options cap the answer already.
function askedOptions(provider, model, set, { effort, maxTokens } = {}) {
  const profile = effortProfile(provider, model)
  const options = { ...modelOptions(model), ...routingOptions(provider, model) }
  const own = set === undefined && effort
  const leveled = own && profile?.levels.includes(effort) ? effortOptions(profile, effort, options)
    : own && !profile ? { ...options, reasoning_effort: effort } : effortOptions(profile, effortLevel(profile, set), options)
  return { ...leveled, ...(maxTokens && options.max_tokens === undefined ? { max_tokens: maxTokens } : {}) }
}

/**
 * One question with images to the model at reference (provider/alias), as askMain asks main: its
 * text. effort and maxTokens go with it when given (a gateway's @vision thinks through a small
 * allowance and answers nothing: it is asked with effort low and room to answer). An empty answer
 * throws, so it never reads as "nothing wrong".
 */
export async function askModelAt(registry, reference, prompt, images, workspace, env = process.env, transport = fetch, signal, { effort, maxTokens } = {}) {
  signal?.throwIfAborted()
  const selected = resolveModel(registry, reference)
  const model = probeTarget(registry, selected, selected)
  const text = await askModel({ ...selected, model }, { ...modelOptions(model), model: model.id, ...(effort ? { reasoning_effort: effort } : {}), ...(maxTokens ? { max_tokens: maxTokens } : {}) },
    { prompt, images, workspace }, env, transport, "vision", signal)
  if (typeof text !== "string" || !text.trim()) throw new Error(`${reference} answered nothing (it may have spent its allowance thinking)`)
  return text
}

// One question to a chat model, with images read from the workspace as data URLs; the model's text.
async function askModel(selected, body, { system, prompt, images, workspace }, env, transport, agent, signal) {
  signal?.throwIfAborted()
  const content = [{ type: "text", text: prompt }]
  const root = images.length ? await realpath(workspace) : undefined
  for (const image of images) {
    const filename = await realpath(path.resolve(root, image))
    inside(root, filename)
    const info = await stat(filename)
    if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error("Image must be a file no larger than 20 MiB")
    const bytes = await readFile(filename, { signal })
    if (bytes.length > 20 * 1024 * 1024) throw new Error("Image exceeds 20 MiB")
    // A render or screenshot goes at review size, as an agent's own read of it does (src/image-fit.js).
    const type = imageType(bytes)
    const fitted = fitImage(bytes)
    content.push({ type: "image_url", image_url: { url: `data:${fitted?.mime ?? type.mime};base64,${(fitted?.bytes ?? bytes).toString("base64")}` } })
  }
  const result = await json(await request(selected.provider, "chat/completions", {
    // An allowance the caller asked for stands (askModelAt's maxTokens); otherwise the model's own.
    ...body, stream: false, ...(body.max_tokens !== undefined ? {} : Number.isSafeInteger(selected.model.generation?.maxOutputTokens) ? { max_tokens: selected.model.generation.maxOutputTokens }
      : selected.model.outputMode === "server" ? {} : { max_tokens: selected.model.output ?? 4096 }),
    messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content }],
  }, env, undefined, transport, agent, signal))
  signal?.throwIfAborted()
  const choice = result.choices?.[0]
  const text = choice?.message?.content
  if (typeof text !== "string" || !text.trim()) {
    const error = new Error("Specialist returned no text")
    if (choice?.message && !choice.message.refusal && !choice.message.tool_calls?.length
      && [undefined, null, "stop", "length"].includes(choice.finish_reason))
      error.emptyAnswerBudget = body.max_tokens
    throw error
  }
  return text
}

/** One image drawn by an image helper (an enabled image specialist) for args.prompt and args.size: { bytes, type }. */
export async function drawImage(registry, id, args, env = process.env, transport = fetch, signal) {
  const selected = resolveSpecialist(registry, id)
  const profile = effortProfile(selected.provider, selected.model)
  const body = { ...effortOptions(profile, effortLevel(profile, registry.effort?.[id]), modelOptions(selected.model)), model: selected.model.id }
  return requestImage(selected.provider, { ...body, prompt: args.prompt, ...(args.size ? { size: args.size } : {}) }, env, transport, id, signal)
}

/**
 * One image from an images endpoint: OpenAI's images/generations (an openai-images provider, or a
 * nurel gateway's @image role) or OpenRouter's images, asked for one image as base64. body carries
 * the model and prompt. Resolves { bytes, type } (PNG, JPEG or WebP).
 */
/**
 * A file sent to a nurel gateway's file store (the Nurel video contract's POST /v1/files): form, a
 * FormData whose file part streams from disk, goes as multipart/form-data under the provider's key,
 * naming agent. Resolves the store's answer ({ id, bytes, … }); a refusal throws in the gateway's words.
 */
export async function upload(provider, route, form, env = process.env, timeoutMs = 600000, transport = fetch, agent = "upload", signal) {
  const url = `${provider.baseURL.replace(/\/$/, "")}/${route}`
  const { "Content-Type": _json, ...auth } = headers(provider, env)
  const response = await timedFetch(transport, timeoutMs, signal)(url, {
    method: "POST", body: form, redirect: "error",
    headers: { ...auth, ...(provider.kind === "nurel" ? { "X-Nurel-Agent": `nurelcode-${process.pid}/${agent}` } : {}) },
  }).catch((error) => {
    if (signal?.aborted) throw signal.reason
    throw new Error(`Cannot reach ${new URL(url).origin}${new URL(url).pathname}: ${error.cause?.code ?? error.message}`, { cause: error })
  })
  if (!response.ok && provider.kind === "nurel") throw new Error(gatewayMessage(await gatewayFailure(response), provider))
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`${new URL(url).origin}${new URL(url).pathname}: HTTP ${response.status}`)
  }
  return json(response)
}

export async function requestImage(provider, body, env = process.env, transport = fetch, agent = "image", signal, { key, limitMs = 900000, progress = () => {} } = {}) {
  const payload = { ...body, n: 1, ...(provider.kind === "openrouter" ? {} : { response_format: "b64_json" }) }
  // A nurel gateway's image is a job. Past its wait it answers 504 image_pending (202 without a key)
  // with the job's id: NurelCode then polls the job (GET /v1/images/{id}) until it is done and fetches
  // its picture, never sending the request again. A full queue (429) is asked again with the same key.
  const started = Date.now()
  // limitMs bounds the whole request, its first answer and the picture's download as well as the polls.
  const bound = timeBound(limitMs)
  const caller = signal
  signal = caller ? AbortSignal.any([caller, bound.signal]) : bound.signal
  try {
    return await imageOnce()
  } catch (error) {
    if (bound.signal.aborted && !caller?.aborted) throw new Error(`The image request did not finish within ${Math.round(limitMs / 100) / 10} s; it may still finish on the gateway, and the same request asked again collects it`, { cause: error })
    throw error
  } finally { bound.clear() }
  async function imageOnce() {
  const route = provider.kind === "openrouter" ? "images" : "images/generations"
  const ask = async () => {
    for (;;) {
      const answer = await request(provider, route, payload, env, undefined, transport, agent, signal, key ? { headers: { "Idempotency-Key": key } } : {}).catch((error) => error)
      if (!(answer instanceof Error)) return answer.status === 202 ? { pending: await json(answer).then((read) => read.nurel ?? read) } : { result: await json(answer) }
      if (answer.code === "image_pending" && answer.job) return { pending: { id: answer.job, status: "in_progress" }, wait: answer.retryAfter }
      const wait = Math.max(1, answer.retryAfter ?? 5) * 1000
      if (!(key && answer.status === 429) || Date.now() + wait > started + limitMs) throw answer
      await delay(wait, undefined, { signal })
    }
  }
  const asked = await ask()
  const result = asked.result ?? await pollImage(provider, asked.pending, asked.wait, { env, transport, agent, signal, deadline: started + limitMs, progress })
  const encoded = result.data?.[0]?.b64_json
  if (typeof encoded !== "string" || !encoded) throw new Error("Image endpoint must return data[0].b64_json; URL-only responses are unsupported")
  const bytes = Buffer.from(encoded, "base64")
  // A nurel gateway keeps each image it draws as an asset, which a later request may name instead of sending it.
  const asset = result.nurel?.result?.asset_id
  return { bytes, type: imageType(bytes), ...(typeof asset === "string" && /^ast_[0-9a-f]{8,64}$/.test(asset) ? { assetId: asset } : {}) }
  }
}

// An image job polled until it ends (after wait seconds, then as its eta says, 1-10 s), its picture then
// fetched: { data: [{ b64_json }], nurel: the job }. A job that failed throws its typed error.
async function pollImage(provider, job, wait, { env, transport, agent, signal, deadline, progress }) {
  const id = encodeURIComponent(job.id)
  for (let current = job, pause = Math.max(1, wait ?? 2); ; ) {
    progress(current)
    if (current.status === "completed") {
      const picture = Buffer.from(await (await request(provider, `images/${id}/content`, undefined, env, 120000, transport, agent, signal)).arrayBuffer())
      return { data: [{ b64_json: picture.toString("base64") }], nurel: current }
    }
    if (["failed", "cancelled", "expired"].includes(current.status)) throw Object.assign(new Error(`The image job ${job.id} ${current.status}${current.error?.message ? `: ${current.error.message}` : ""}`), { code: current.error?.code, terminal: true })
    if (Date.now() + pause * 1000 > deadline) throw new Error(`The image job ${job.id} did not finish in time (last: ${current.status}); it may still finish on the gateway, and the same request asked again collects it`)
    await delay(pause * 1000, undefined, { signal })
    const read = await json(await request(provider, `images/${id}`, undefined, env, 30000, transport, agent, signal))
    current = { ...(read.nurel ?? read), id: job.id }
    pause = Math.min(10, Math.max(1, Number(current.eta_seconds) / 2 || 2))
  }
}

/** Writes bytes as a new file under the workspace's .nurel/artifacts and resolves its path. */
export async function saveArtifact(workspace, name, bytes) {
  const filename = path.join(await artifactsFolder(workspace), name)
  await writeFile(filename, bytes, { flag: "wx", mode: 0o600 })
  return filename
}

/** The workspace's .nurel/artifacts by its real path, created, refused when a link leads it out. */
export async function artifactsFolder(workspace) {
  const root = await realpath(workspace)
  // Check each component before creating children: .nurel can be a symlink.
  const state = path.join(root, ".nurel")
  await mkdir(state, { recursive: true })
  inside(root, await realpath(state))
  const directory = path.join(state, "artifacts")
  await mkdir(directory, { recursive: true })
  inside(root, await realpath(directory))
  return realpath(directory)
}

// A model only optional specialists use (for example a local vision server) must not
// block launch when offline; its tool stays registered and reports the failure when called.
function optional(registry, reference) {
  const users = Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.model === reference)
  return registry.main !== reference && users.length > 0 && users.every(([id, item]) => item.optional === true && id !== registry.defaultAgent)
}

// A smoke prompt replaces a slot's cached conversation. Probe the shared weights
// through another slot, preferably an unassigned one, so the coordinator's prefix survives.
function probeTarget(registry, main, item) {
  if (item.model.slot === undefined || item.providerID !== main.providerID || item.model.slot !== main.model.slot) return item.model
  const assigned = new Set(Object.values(registry.specialists).filter((specialist) => specialist.enabled && specialist.model)
    .map((specialist) => resolveModel(registry, specialist.model, false)).filter((selected) => selected.providerID === main.providerID)
    .map((selected) => selected.model.slot))
  const slots = Array.from({ length: item.provider.parallelSlots }, (_, slot) => slot).filter((slot) => slot !== main.model.slot)
  return { ...item.model, slot: slots.find((slot) => !assigned.has(slot)) ?? slots.at(-1) }
}

export function inside(root, filename) {
  const relative = path.relative(root, filename)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error("Image path is outside the workspace")
}

/** A PNG, JPEG or WebP image's { mime, extension } from its bytes; anything else throws. */
export function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { mime: "image/png", extension: "png" }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mime: "image/jpeg", extension: "jpg" }
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return { mime: "image/webp", extension: "webp" }
  throw new Error("Only PNG, JPEG, and WebP image bytes are supported")
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 1
}
