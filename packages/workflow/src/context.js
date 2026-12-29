import { randomUUID } from "node:crypto"
import { readFile, rename, writeFile } from "node:fs/promises"
import { request, json } from "./endpoints.js"
import { resolveModel, resolveSpecialist, outputPolicy } from "./registry.js"

// The serving allocation is authoritative. A GGUF/Modelfile training limit
// does not prove that the backend allocated that much KV cache.
// load: a caller about to use an Ollama model loads it first. Ollama unloads idle models, and
// only a loaded model reports the context it was given; loading generates no tokens.
export async function detectContext(selected, env = process.env, transport = fetch, options = {}) {
  const provider = { ...selected.provider, baseURL: selected.provider.baseURL.replace(/\/v1\/?$/, "") }
  if (selected.provider.kind === "ollama") {
    const loaded = async () => (await json(await request(provider, "api/ps", undefined, env, 8000, transport))).models
      ?.find((item) => item.name === selected.model.id || item.model === selected.model.id)
    const found = await loaded() ?? (options.load
      ? await request(provider, "api/generate", { model: selected.model.id, keep_alive: options.keepAlive ?? "30m" }, env, 300000, transport).then(json).then(loaded,
        (error) => { throw new Error(`Ollama could not load ${selected.model.id} (${error.message}); check that it exists (ollama list) and fits in memory`) })
      : undefined)
    if (!positive(found?.context_length)) throw new Error(options.load
      ? `Ollama did not load ${selected.model.id}; check that it exists (ollama list) and fits in memory, or set a manual context`
      : "No loaded context_length; load/probe this model first or set a manual context")
    return { context: found.context_length, source: "Ollama /api/ps" }
  }
  if (selected.provider.contextSource !== "llama.cpp") throw new Error("No runtime context source configured")
  const query = `?model=${encodeURIComponent(selected.model.id)}`
  // Unpinned requests can use any slot; pinned aliases use their own allocation.
  // These values are already per slot, not a shared total to divide.
  const slots = await request(provider, `slots${query}`, undefined, env, 8000, transport).then(json).catch(() => null)
  const readProps = () => request(provider, `props${query}`, undefined, env, 8000, transport).then(json).catch(() => null)
  // A server that answers neither /slots nor /props is not llama.cpp, whatever the registry says.
  const notLlama = () => new Error(`${selected.providerID ?? "This provider"} (${new URL(selected.provider.baseURL).host}) answers neither /slots nor /props, so it is not a llama.cpp server (SGLang, vLLM and Radiance answer neither): remove contextSource, parallelSlots and slot from it in the registry and give its model a manual context`)
  const allocations = selected.model.slot === undefined ? slots : Array.isArray(slots) ? slots.filter((slot) => slot.id === selected.model.slot) : null
  if (selected.model.slot !== undefined && (!allocations?.length || !positive(allocations[0].n_ctx))) {
    if (slots === null && !await readProps()) throw notLlama()
    throw new Error(`Cannot verify context for pinned slot ${selected.model.slot}`)
  }
  const usableSlots = Array.isArray(allocations) && allocations.length && allocations.every((item) => positive(item.n_ctx))
  // Slot params can describe a request (including our own probe's token cap).
  // Only /props describes the server defaults; never infer output from slots.
  const props = !usableSlots || selected.model.outputMode === "server" ? await readProps() : null
  if (slots === null && !props) throw notLlama()
  const context = usableSlots ? Math.min(...allocations.map((item) => item.n_ctx)) : props?.default_generation_settings?.n_ctx
  if (!positive(context)) throw new Error("Server /props has no valid per-slot n_ctx; set a manual context")
  const predict = props?.default_generation_settings?.params?.n_predict
  const output = Number.isSafeInteger(predict) && predict >= -1 ? {
    output: predict === -1 ? "unlimited" : predict,
    outputSource: "llama.cpp /props default n_predict",
    serverOutput: predict,
  } : { output: "server-default", outputSource: "Not advertised; no client generation cap" }
  return {
    context, source: usableSlots ? "llama.cpp /slots (per slot)" : "llama.cpp /props",
    ...(selected.model.slot !== undefined ? { slot: selected.model.slot } : {}),
    slots: usableSlots ? slots.length : props.total_slots,
    ...(selected.model.outputMode === "server" ? output : {}),
  }
}

export async function syncContext(registry, providerID, env = process.env, transport = fetch, options = {}) {
  // Offered models are discovered too: a model the user can switch to needs its real
  // allocation, and an unreachable one falls back like any other failed discovery.
  const active = [resolveModel(registry, registry.main), ...Object.entries(registry.specialists)
    .filter(([, item]) => item.enabled && item.kind !== "image").map(([id]) => resolveSpecialist(registry, id)),
    ...Object.entries(registry.providers).flatMap(([id, provider]) => Object.entries(provider.models)
      .filter(([, model]) => model.offered && model.id).map(([alias]) => resolveModel(registry, `${id}/${alias}`)))]
  const selected = [...new Map(active.map((item) => [`${item.providerID}/${item.alias}`, item])).values()]
    .filter((item) => !providerID || item.providerID === providerID)
  const results = []
  for (const item of selected) {
    const model = `${item.providerID}/${item.alias}`
    if (item.model.contextMode === "manual" || (item.provider.kind !== "ollama" && item.provider.contextSource !== "llama.cpp")) {
      const allocated = item.model.contextMode === "manual" && item.provider.contextSource === "llama.cpp"
        ? await detectContext(item, env, transport).then((detected) => detected.context, () => undefined) : undefined
      // Weighed against the manual ceiling, not a lower allocation a cache applied: one read now that
      // the ceiling fits is saved too, so the next launch no longer starts from the old one.
      const ceiling = item.model[MANUAL_CEILING] ?? item.model.context ?? 32768
      if (Number.isSafeInteger(allocated)) {
        item.model.context = Math.min(allocated, ceiling)
        results.push({ model, context: item.model.context, source: allocated < ceiling ? "llama.cpp /slots (below the configured context)" : "llama.cpp /slots (the configured context fits)", ...outputPolicy(item.model) })
        continue
      }
      results.push({ model, context: item.model.context ?? 32768, source: "configured", ...outputPolicy(item.model) })
      continue
    }
    try {
      // A scripted run needs Main’s actual allocation before building the prompt.
      // Never evict Main just to inspect an idle specialist.
      const detected = await detectContext(item, env, transport, { load: options.loadMain && model === registry.main, keepAlive: "5m" })
      item.model.context = detected.context
      if (item.model.outputMode === "server") item.model.serverOutput = detected.serverOutput ?? null
      results.push({ model, ...detected, ...outputPolicy(item.model),
        ...(detected.outputSource && item.model.generation?.maxOutputTokens === undefined ? { outputSource: detected.outputSource } : {}) })
    } catch (error) {
      results.push({ model, context: item.model.context ?? 32768, source: "configured fallback", ...outputPolicy(item.model), error: error.message })
    }
  }
  return results
}

// The limits a launch last read from its servers, so the next launch can start the TUI with them
// before any server answers. An entry applies only while everything its read depended on is
// unchanged; a server restarted with another allocation is caught by the launch's own read.
// Returns the models given a cached limit, which the launch treats as discovered.
export async function cachedContexts(file, registry) {
  const models = (await readFile(file, "utf8").then(JSON.parse).catch(() => undefined))?.models ?? {}
  return new Set(Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models).flatMap(([alias, model]) => {
    const entry = models[`${providerID}/${alias}`]
    if (!entry || entry.identity !== contextIdentity(provider, model) || !positive(entry.context)) return []
    // A manual context is a ceiling: the server's allocation only ever lowers it. The ceiling is kept
    // beside it (a symbol, never saved or copied) for syncContext to weigh a fresh read against.
    if (model.contextMode === "manual") model[MANUAL_CEILING] ??= model.context ?? 32768
    model.context = model.contextMode === "manual" ? Math.min(model[MANUAL_CEILING], entry.context) : entry.context
    if (entry.serverOutput !== undefined) model.serverOutput = entry.serverOutput
    return [`${providerID}/${alias}`]
  })))
}

// Records what syncContext read from the servers (not configured values or failed reads), written whole.
export async function saveContexts(file, registry, results) {
  const previous = (await readFile(file, "utf8").then(JSON.parse).catch(() => undefined))?.models ?? {}
  const read = Object.fromEntries(results.filter((item) => !item.error && !item.source.startsWith("configured")).map((item) => {
    const [providerID, alias] = item.model.split("/")
    const provider = registry.providers[providerID]
    const model = provider.models[alias]
    return [item.model, { identity: contextIdentity(provider, model), context: item.context, ...(model.serverOutput !== undefined ? { serverOutput: model.serverOutput } : {}) }]
  }))
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify({ version: 1, models: { ...previous, ...read } }, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

// Everything a context read depends on except the limits it reads (the key travels by name only),
// with what runs under the model's name where its server reported it: another model swapped in under
// that name has another allocation.
function contextIdentity(provider, model) {
  return JSON.stringify([provider.baseURL, provider.kind, provider.contextSource, provider.apiKeyEnv, model.id, model.slot, model.contextMode, model.outputMode,
    ...(model.served?.identity ? [model.served.identity] : [])])
}

function positive(value) { return Number.isSafeInteger(value) && value > 1 }
const MANUAL_CEILING = Symbol("manual context")
