import { request, json } from "./endpoints.js"
import { validateRegistry, loadRegistry, updateRegistry, backupRegistry, tokenPrice } from "./registry.js"
import { keyReady, loadKeys } from "./keys.js"

export const OPENROUTER_PROVIDER = Object.freeze({
  kind: "openrouter", baseURL: "https://openrouter.ai/api/v1",
  apiKeyEnv: "OPENROUTER_API_KEY", timeoutMs: 300000,
})

export function catalogProvider(registry, providerID = "openrouter") {
  const provider = registry?.providers && Object.hasOwn(registry.providers, providerID) ? registry.providers[providerID] : undefined
  if (provider && provider.kind !== "openrouter") throw new Error(`${providerID} is not an OpenRouter provider`)
  if (!provider && providerID !== "openrouter") throw new Error(`Unknown OpenRouter provider: ${providerID}`)
  return provider ?? { ...OPENROUTER_PROVIDER, models: {} }
}

// Shared by the CLI and any future catalog UI; injectable transport keeps tests offline.
export async function catalogCommand(filename, providerID, upstreamID, options = {}, env = process.env, transport = fetch) {
  if (!upstreamID && (options.alias !== undefined || options.offer !== undefined)) throw new Error("--alias and --offer apply to catalog import")
  if (upstreamID && ["free", "tools", "vision", "search", "limit", "sort", "context", "reasoning"].some((key) => options[key] !== undefined))
    throw new Error("Catalog filters apply to browsing; import uses the exact upstream ID")
  if (upstreamID && !/^[a-z][a-z0-9-]{0,47}$/.test(options.alias ?? "")) throw new Error("Import requires --alias NAME (1-48 lowercase letters, digits or hyphens, starting with a letter)")
  filterCatalog([], options) // Reject invalid filters before making a request.
  const current = await loadRegistry(filename).catch((error) => { if (!upstreamID && error.code === "ENOENT") return undefined; throw error })
  const provider = catalogProvider(current, providerID)
  if (upstreamID && options.offer && provider.apiKeyEnv) await loadKeys([provider.apiKeyEnv], env)
  if (upstreamID && options.offer && !keyReady(provider, env))
    throw new Error(`Set ${provider.apiKeyEnv} before --offer, or import without --offer and run model offer later`)
  const models = await readCatalog(provider, transport)
  if (!upstreamID) return { provider: providerID, ...filterCatalog(models, options) }
  const model = catalogEntry(models, upstreamID)
  if (!model) throw new Error(`Model not advertised by ${providerID}: ${upstreamID}`)
  await updateRegistry(filename, (latest) => {
    const destination = catalogProvider(latest, providerID)
    if (destination.baseURL !== provider.baseURL || destination.apiKeyEnv !== provider.apiKeyEnv)
      throw new Error("The provider changed while browsing; retry the import")
    return importCatalogModel(latest, providerID, model, options.alias, { offered: options.offer === true })
  }, { machine: true })
  return { model: `${providerID}/${options.alias}`, id: model.id, offered: options.offer === true,
    next: options.offer ? "Restart once so main (/models) and messages can switch to it."
      : `Set ${provider.apiKeyEnv ?? "provider authentication"}, then use model offer ${providerID}/${options.alias}, model select, or agent add --model to assign it.` }
}

/**
 * The catalogue entry for an upstream id: its own, else, for a variant OpenRouter routes the same
 * model by (:nitro, :floor, :online, any :word the catalogue does not list as its own entry, as it
 * does :free), the base model's metadata under the variant's id, which requests keep sending.
 */
export function catalogEntry(models, id) {
  const exact = models.find((item) => item.id === id)
  if (exact) return exact
  const variant = /^(.+):([a-z][a-z0-9-]{0,31})$/.exec(id)
  const base = variant && models.find((item) => item.id === variant[1])
  return base ? { ...base, id, name: `${base.name} (${variant[2]})` } : undefined
}

// Public metadata only. Never forward a chat key to the catalog, and never probe a model.
export async function readCatalog(provider = OPENROUTER_PROVIDER, transport = fetch) {
  if (provider.kind !== "openrouter") throw new Error("Catalog browsing requires an OpenRouter provider")
  const result = await json(await request({ ...provider, apiKeyEnv: undefined }, "models", undefined, {}, 8000, transport))
  if (!Array.isArray(result.data)) throw new Error("OpenRouter returned no data array from /models")
  return result.data.map((item) => {
    if (!item || typeof item.id !== "string" || !item.id.trim()) throw new Error("OpenRouter returned a model without an ID")
    const parameters = Array.isArray(item.supported_parameters) ? item.supported_parameters.filter((value) => typeof value === "string") : []
    const input = Array.isArray(item.architecture?.input_modalities) ? item.architecture.input_modalities : []
    const output = Array.isArray(item.architecture?.output_modalities) ? item.architecture.output_modalities : []
    const prompt = tokenPrice(item.pricing?.prompt)
    const completion = tokenPrice(item.pricing?.completion)
    return {
      id: item.id, name: typeof item.name === "string" ? item.name : item.id,
      context_length: positive(item.context_length) ? item.context_length : null,
      pricing: item.pricing ?? {}, supported_parameters: parameters,
      architecture: { input_modalities: input, output_modalities: output },
      top_provider: item.top_provider ?? {},
      free: prompt === 0 && completion === 0 && ["request", "image"].every((key) => item.pricing?.[key] === undefined || tokenPrice(item.pricing[key]) === 0),
      tools: parameters.includes("tools"), vision: input.includes("image"),
      reasoning: parameters.includes("reasoning") || Boolean(item.reasoning && typeof item.reasoning === "object"),
      ...(item.reasoning && typeof item.reasoning === "object" ? { reasoningOptions: item.reasoning } : {}),
      // The date OpenRouter retires the model, when it announced one.
      ...(typeof item.expiration_date === "string" && item.expiration_date ? { expiration_date: item.expiration_date } : {}),
      pricePerMillion: { input: prompt === null ? null : prompt * 1000000, output: completion === null ? null : completion * 1000000 },
    }
  })
}

export function filterCatalog(models, options = {}) {
  const limit = Number(options.limit ?? 30)
  const context = Number(options.context ?? 0)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("--limit must be an integer from 1 to 1000")
  if (!Number.isSafeInteger(context) || context < 0) throw new Error("--context must be a nonnegative token count")
  if (options.sort !== undefined && !["name", "context", "price"].includes(options.sort)) throw new Error("--sort must be name, context or price")
  const search = String(options.search ?? "").toLowerCase()
  const matching = models.filter((model) => (!options.free || model.free)
    && (!options.tools || model.tools) && (!options.vision || model.vision) && (!options.reasoning || model.reasoning)
    && (!context || model.context_length >= context)
    && (!search || `${model.id} ${model.name}`.toLowerCase().includes(search)))
  if (options.sort) matching.sort((a, b) => options.sort === "context"
    ? (b.context_length ?? 0) - (a.context_length ?? 0) || a.id.localeCompare(b.id)
    : options.sort === "price" ? (a.pricePerMillion.input ?? Infinity) - (b.pricePerMillion.input ?? Infinity) || a.id.localeCompare(b.id)
      : a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return { total: matching.length, models: matching.slice(0, limit) }
}

// Import is explicit and never replaces an alias, changes main, or activates an agent.
// Offering it to /models is a separate opt-in because that requires a chat credential.
export function importCatalogModel(registry, providerID, model, alias, { offered = false } = {}) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(alias ?? "")) throw new Error("--alias needs 1-48 lowercase letters, digits or hyphens, starting with a letter")
  const provider = catalogProvider(registry, providerID)
  if (Object.hasOwn(provider.models, alias)) throw new Error(`${providerID}/${alias} already exists; choose another --alias`)
  if (!positive(model.context_length)) throw new Error(`${model.id} advertises no usable context limit`)
  if (!model.architecture.input_modalities.includes("text") || !model.architecture.output_modalities.includes("text"))
    throw new Error("Import supports text/chat models; image, audio and embedding generation need their own integration")
  if (offered && !model.tools) throw new Error("Only models advertising tool calling can be offered; browse with --tools")
  const next = structuredClone(registry)
  next.providers[providerID] ??= { ...provider, models: {} }
  const fields = catalogFields(model)
  if (!fields) throw new Error(`${model.id} advertises no usable input/output context`)
  next.providers[providerID].models[alias] = {
    id: model.id, name: model.name, tools: model.tools, vision: model.vision, reasoning: model.reasoning,
    context: fields.context, contextMode: "manual", output: fields.output, outputMode: "manual", ...(offered ? { offered: true } : {}),
    ...(fields.effort ? { effort: fields.effort } : {}), catalog: fields.catalog,
  }
  return validateRegistry(next)
}

/**
 * Brings every model of an OpenRouter provider to the catalogue as it is now (nurelcode catalog
 * openrouter refresh, and models sync --catalog): its context, output budget, prices and advertised
 * effort levels (catalogFields; levels set by hand stay). A model OpenRouter retires (expiration_date)
 * or no longer lists is named in warnings, and one it no longer lists is left as it was. One public
 * catalogue request; the registry is backed up before a change. A context or output set by hand (one
 * that differs from the catalogue's value saved with the alias) stays unless `reset`. Resolves
 * { updated, kept, warnings }: updated, each changed alias with what changed; kept, each alias with
 * the values set by hand it kept.
 */
export async function refreshCatalog(filename, providerID = "openrouter", transport = fetch, now = Date.now(), { reset = false } = {}) {
  const provider = catalogProvider(await loadRegistry(filename), providerID)
  const models = await readCatalog(provider, transport)
  const outcome = { updated: [], kept: [], warnings: [] }
  await updateRegistry(filename, async (current) => {
    const target = catalogProvider(current, providerID)
    if (target.baseURL !== provider.baseURL) throw new Error("The provider changed while the catalogue was read; refresh again")
    const next = structuredClone(current)
    outcome.updated = []
    outcome.kept = []
    outcome.warnings = []
    for (const [alias, model] of Object.entries(next.providers[providerID]?.models ?? {}).filter(([, item]) => item.id)) {
      const reference = `${providerID}/${alias}`
      const entry = catalogEntry(models, model.id)
      if (!entry) {
        outcome.warnings.push(`${reference}: OpenRouter no longer lists ${model.id}, so its requests will fail; import another (nurelcode catalog openrouter --search NAME) and move what uses it.`)
        continue
      }
      const retires = entry.expiration_date && Date.parse(entry.expiration_date)
      if (retires) outcome.warnings.push(`${reference}: OpenRouter ${retires <= now ? "retired" : "retires"} ${model.id} on ${entry.expiration_date}; import a successor before then and move what uses it.`)
      const fields = positive(entry.context_length) ? catalogFields(entry) : undefined
      if (!fields) {
        outcome.warnings.push(`${reference}: OpenRouter advertises no usable context for ${model.id} now; its settings were left as they were.`)
        continue
      }
      // A context or output that differs from what the catalogue said when it was last saved was set by
      // hand, and stays, unless reset takes the catalogue's.
      const saved = model.catalog?.top_provider && positive(model.catalog.context_length) ? catalogFields({ ...model.catalog, reasoningOptions: model.catalog.reasoning }) : undefined
      const kept = reset || !saved ? [] : ["context", "output"].filter((field) => model[field] !== undefined && model[field] !== saved[field] && model[field] !== fields[field])
      const changes = [
        !kept.includes("context") && model.context !== fields.context && `context ${model.context ?? "unset"} → ${fields.context}`,
        !kept.includes("output") && model.output !== fields.output && `output ${model.output ?? "unset"} → ${fields.output}`,
        JSON.stringify(model.catalog?.pricing) !== JSON.stringify(fields.catalog.pricing) && "prices",
        (model.effort === undefined || model.effort.transport === "openrouter") && JSON.stringify(model.effort) !== JSON.stringify(fields.effort) && `effort ${fields.effort ? fields.effort.levels.join(", ") : "none advertised"}`,
      ].filter(Boolean)
      Object.assign(model, { catalog: fields.catalog }, kept.includes("context") ? {} : { context: fields.context, contextMode: "manual" },
        kept.includes("output") ? {} : { output: fields.output, outputMode: "manual" })
      if (kept.length) outcome.kept.push({ model: reference, id: model.id, kept: kept.map((field) => `${field} ${model[field]} (the catalogue's: ${fields[field]})`) })
      if (model.effort === undefined || model.effort.transport === "openrouter") {
        if (fields.effort) model.effort = fields.effort
        else delete model.effort
      }
      if (changes.length) outcome.updated.push({ model: reference, id: model.id, changes })
    }
    if (outcome.updated.length) await backupRegistry(filename, "catalog-refresh", now)
    return validateRegistry(next)
  }, { machine: true })
  return outcome
}

// The output budget an import gives a model whose top provider names no completion maximum.
export const FALLBACK_OUTPUT = 16384

/**
 * What a catalogue entry sets on an imported alias, at import and at each refresh: its context (the
 * smaller of the model's and its top provider's), its output budget (the top provider's completion
 * maximum, else FALLBACK_OUTPUT, within half the context so a prompt always has room), its effort
 * levels and the source metadata, original per-token price strings included. Undefined for an entry
 * whose context leaves no room for both.
 */
export function catalogFields(model) {
  const context = Math.min(model.context_length, positive(model.top_provider.context_length) ? model.top_provider.context_length : model.context_length)
  if (!(context >= 2)) return undefined
  const effort = catalogEffort(model.reasoningOptions)
  return {
    context, output: Math.min(Math.floor(context / 2), positive(model.top_provider.max_completion_tokens) ? model.top_provider.max_completion_tokens : FALLBACK_OUTPUT),
    ...(effort ? { effort } : {}),
    catalog: { context_length: model.context_length, pricing: model.pricing, supported_parameters: model.supported_parameters,
      architecture: model.architecture, top_provider: model.top_provider,
      ...(model.reasoningOptions ? { reasoning: model.reasoningOptions } : {}), ...(model.expiration_date ? { expiration_date: model.expiration_date } : {}) },
  }
}

/**
 * What OpenRouter's catalogue says of the model `id` that an alias made by its id alone (agent add
 * --url, setup's main) takes, as catalog import saves it: catalogFields, read from `provider`'s
 * catalogue (a free GET without a key). Undefined when the catalogue cannot be read or does not list
 * the model: the alias then keeps the plain defaults.
 */
export async function catalogModelFields(provider, id, transport = fetch) {
  return readCatalog(provider, transport).then((models) => {
    const model = catalogEntry(models, id)
    return model && catalogFields(model)
  }, () => undefined)
}

function positive(value) { return Number.isSafeInteger(value) && value > 0 }
function catalogEffort(reasoning) {
  if (!reasoning || reasoning.supported_efforts === undefined) return undefined
  // OpenRouter explicitly defines null as all effort levels, unlike an omitted field:
  // https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
  const advertised = reasoning.supported_efforts === null ? ["max", "xhigh", "high", "medium", "low", "minimal", "none"] : reasoning.supported_efforts
  if (!Array.isArray(advertised) || !advertised.length || advertised.some((level) => typeof level !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(level) || level === "default")) return undefined
  const levels = [...new Set(advertised)].filter((level) => !reasoning.mandatory || level !== "none")
  if (!levels.length) return undefined
  return { transport: "openrouter", levels, ...(levels.includes(reasoning.default_effort) ? { default: reasoning.default_effort } : {}) }
}

// The routing CLI's options (nurelcode routing set), each the routing field it sets.
export const ROUTING_OPTIONS = { order: "order", only: "only", ignore: "ignore", "allow-fallbacks": "allow_fallbacks", "provider-sort": "sort",
  "data-collection": "data_collection", zdr: "zdr", "max-price": "max_price" }

/**
 * Sets OpenRouter provider routing on an openrouter provider (every model of it) or one model
 * (target: PROVIDER or PROVIDER/ALIAS), and a model's fallbacks, from the routing CLI's option
 * values: lists comma-separated, on|off, a sort or data policy as OpenRouter names it, max-price as
 * prompt=USD,completion=USD; default removes a field. The registry validates the result.
 */
export function updateRouting(registry, target, values) {
  const split = target.indexOf("/")
  const providerID = split < 0 ? target : target.slice(0, split)
  const provider = Object.hasOwn(registry.providers, providerID) ? registry.providers[providerID] : undefined
  if (!provider) throw new Error(`Unknown provider: ${providerID}`)
  if (provider.kind !== "openrouter") throw new Error(`${providerID} is not an OpenRouter provider; routing applies to OpenRouter's`)
  const alias = split < 0 ? undefined : target.slice(split + 1)
  if (alias !== undefined && !Object.hasOwn(provider.models, alias)) throw new Error(`Unknown model alias: ${target}`)
  const given = Object.keys(ROUTING_OPTIONS).filter((key) => values[key] !== undefined)
  if (!given.length && values.fallbacks === undefined) throw new Error(`Name what to set: ${Object.keys(ROUTING_OPTIONS).map((key) => `--${key}`).join(", ")} or --fallbacks`)
  if (values.fallbacks !== undefined && alias === undefined) throw new Error("--fallbacks belong to one model: name it as PROVIDER/ALIAS")
  const next = structuredClone(registry)
  const owner = alias === undefined ? next.providers[providerID] : next.providers[providerID].models[alias]
  const routing = given.reduce((fields, key) => {
    const value = values[key].trim()
    const field = ROUTING_OPTIONS[key]
    if (value === "default") return Object.fromEntries(Object.entries(fields).filter(([name]) => name !== field))
    return { ...fields, [field]: routingValue(key, value) }
  }, owner.routing ?? {})
  if (Object.keys(routing).length) owner.routing = routing
  else delete owner.routing
  const fallbacks = values.fallbacks?.trim()
  if (fallbacks === "default") delete owner.fallbacks
  else if (fallbacks !== undefined) owner.fallbacks = fallbacks.split(",").map((item) => item.trim()).filter(Boolean)
  return validateRegistry(next)
}

// One routing option's value as its field takes it; what is not a valid value stays for the registry
// to refuse with its reason.
function routingValue(key, value) {
  if (["order", "only", "ignore"].includes(key)) return value.split(",").map((item) => item.trim()).filter(Boolean)
  if (["allow-fallbacks", "zdr"].includes(key)) return value === "on" ? true : value === "off" ? false : value
  if (key !== "max-price") return value
  return Object.fromEntries(value.split(",").map((pair) => {
    const at = pair.indexOf("=")
    return [pair.slice(0, at).trim(), at < 0 || !pair.slice(at + 1).trim() ? NaN : Number(pair.slice(at + 1))]
  }))
}
