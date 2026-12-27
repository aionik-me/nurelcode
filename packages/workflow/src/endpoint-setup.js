import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { validateRegistry, resolveModel, serverKey } from "./registry.js"
import { discover } from "./endpoints.js"
import { endpointURL, selectModel, unusedName } from "./agents.js"
import { readCatalog, importCatalogModel } from "./catalog.js"
import { moveDestination } from "./team-config.js"
import { GATEWAY_KEY, connectModels, gatewayHello, gatewayRoot, readConnect } from "./nurel-connect.js"

// Adding a model server the user names: what it serves, saved as a provider in the registry, one
// of its models optionally as main. Setup, nurelcode endpoint add and the UI's first-launch dialog
// share it, so a new installation only ever talks to servers its user named.

// The kinds of chat server a user can name.
const KINDS = ["openai-compatible", "ollama", "openrouter", "nurel"]

// A registry for a new setup: the example's agents and settings, and no model server until the
// user names one.
export async function newRegistry() {
  const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  return validateRegistry({ ...example, main: null, providers: {} })
}

// Writes a new registry (newRegistry) at filename when there is none, and whether it did: init, the
// commands that add a server and a first launch in a terminal start one this way. Created only when
// missing, so a registry saved meanwhile is never replaced.
export async function createRegistry(filename) {
  await mkdir(path.dirname(filename), { recursive: true })
  return writeFile(filename, `${JSON.stringify(await newRegistry(), null, 2)}\n`, { flag: "wx", mode: 0o600 })
    .then(() => true, (error) => { if (error.code === "EEXIST") return false; throw error })
}

// Whether a launch has no main model to talk to: none set up yet, or one whose server was never
// asked which model it serves.
export function needsMain(registry) {
  return registry.main === null || !resolveModel(registry, registry.main, false).model.id
}

// Whether main is a server the user never named. Setups before endpoint onboarding started from
// the example registry, whose main is an example server: while its model was never
// discovered, it is that leftover, not the user's server.
export function unnamedMain(registry) {
  const lan = registry.providers.lan
  return registry.main === null || (registry.main === "lan/glm" && lan?.baseURL === "http://192.168.231.21:8080/v1" && lan.models.glm?.id === null)
}

// The kind a server most likely is: OpenRouter by its host, Ollama by its port, otherwise one
// speaking the OpenAI API (llama.cpp, SGLang, vLLM).
export function endpointKind(url) {
  const parsed = new URL(url)
  return parsed.hostname === "openrouter.ai" ? "openrouter" : parsed.port === "11434" ? "ollama" : "openai-compatible"
}

// The provider a server is saved as, from the URL its user typed (http when it names no scheme).
// keyEnv names the variable holding the server's key; OpenRouter's is OPENROUTER_API_KEY unless named.
export function serverProvider({ url, kind, keyEnv }) {
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`
  if (!URL.canParse(address)) throw new Error(`${url.trim()} is not a URL; type one like http://HOST:PORT/v1`)
  const chosen = kind ?? endpointKind(address)
  if (!KINDS.includes(chosen)) throw new Error(`A model server is ${KINDS.join(", ")}; ${chosen} is not one`)
  const key = keyEnv ?? (chosen === "openrouter" ? "OPENROUTER_API_KEY" : undefined)
  const provider = { kind: chosen, baseURL: endpointURL(address, chosen), ...(key ? { apiKeyEnv: key } : {}), timeoutMs: chosen === "openrouter" ? 300000 : 1800000 }
  if (!["http:", "https:"].includes(new URL(provider.baseURL).protocol)) throw new Error(`${url.trim()} is not an http or https address`)
  return provider
}

// What a server serves: the provider as it would be saved, and its models. OpenRouter's public
// catalog lists hundreds of models; only those with tool calling can run NurelCode's agents, so
// only those are kept. A nurel gateway says what it is without a key (src/nurel-connect.js) and
// lists what this person may use in its connect document: its roles and aliases, and the doc
// itself for addEndpoint. The key itself is read from env, never from the caller.
export async function readEndpoint(server, env = process.env, transport = fetch) {
  const provider = serverProvider(server)
  if (provider.kind === "openrouter") return { provider, models: (await readCatalog(provider, transport)).filter((model) => model.tools) }
  const hello = await gatewayHello(provider.baseURL, transport)
  if (provider.kind === "nurel" && !hello) throw new Error(`${gatewayRoot(provider.baseURL)} does not answer as a nurel gateway (GET /nurel/v1/hello)`)
  if (hello) return readGateway(provider, hello, server.keyEnv, env, transport)
  const models = await discover({ ...provider, models: {} }, env, transport)
  if (!models.length) throw new Error(`${provider.baseURL} lists no models; load one on the server and try again`)
  return { provider: models.some((model) => model.server === "llama.cpp") ? { ...provider, contextSource: "llama.cpp" } : provider, models }
}

// A gateway without its key says how to give it one; error.gateway, also on a key the gateway
// refuses, lets a dialog take it on as connect does.
async function readGateway(server, hello, keyEnv = GATEWAY_KEY, env, transport) {
  const root = gatewayRoot(server.baseURL)
  const provider = { kind: "nurel", baseURL: `${root}/v1`, apiKeyEnv: keyEnv, timeoutMs: 1800000, gateway: { id: hello.gateway.id, name: hello.gateway.name ?? hello.gateway.id } }
  if (!env[keyEnv]) throw Object.assign(new Error(`${root} is a nurel gateway (${provider.gateway.name}); it needs your key: paste it with nurelcode connect ${root}, or save it with nurelcode key set ${keyEnv}`),
    { gateway: { ...provider.gateway, keyEnv } })
  const { doc } = await readConnect(provider, env, transport).catch((error) => { throw Object.assign(error, { gateway: { ...provider.gateway, keyEnv } }) })
  return { provider, doc, models: connectModels(doc).map((entry) => entry.model) }
}

// The registry with the server as a provider, each model under an alias named after it; a server
// already set up keeps its provider and gains the models it lacks. main, an upstream id among the
// models, becomes the main model. Returns the registry, the provider's name and the references
// of the models, in the order given. A nurel gateway's models come from its connect document (doc,
// as readEndpoint read it): every role and alias, each kept under its registry name and updated.
// A gateway set up already at another address (its host on another network) moves to this one,
// every provider of it (moved: their names, and the hosts they left), with everything on them.
export function addEndpoint(registry, { name, provider, models, main, doc }) {
  const next = structuredClone(registry)
  const same = activeProviders(next, provider)
  const known = same[0]
  if (name && known && name !== known) throw new Error(`${provider.baseURL} is set up already, as ${known}; add its models there by leaving out the name`)
  const moved = same.filter((id) => serverKey(next.providers[id].baseURL) !== serverKey(provider.baseURL))
  const left = [...new Set(moved.map((id) => next.providers[id].baseURL))]
  for (const id of moved) next.providers[id].baseURL = provider.baseURL
  for (const before of left.filter((url) => !Object.values(next.providers).some((other) => serverKey(other.baseURL) === serverKey(url))))
    moveDestination(next, serverKey(before), serverKey(provider.baseURL))
  if (name && !known && Object.hasOwn(next.providers, name)) throw new Error(`${name} already names ${next.providers[name].baseURL}; choose another name`)
  if (name && !/^[a-z][a-z0-9-]{0,47}$/.test(name)) throw new Error(`Invalid name: ${name}; use lowercase letters, digits, hyphens`)
  const providerID = known ?? name ?? unusedName({ ...next.disabledProviders, ...next.providers }, providerName(provider))
  // Own names only: constructor, say, is a name like any other, not Object's.
  if (!Object.hasOwn(next.providers, providerID)) next.providers[providerID] = { ...provider, models: {} }
  const target = next.providers[providerID]
  if (provider.apiKeyEnv) target.apiKeyEnv = provider.apiKeyEnv
  if (provider.gateway) target.gateway = provider.gateway
  if (provider.kind === "nurel" && !doc) throw new Error(`Read ${provider.baseURL}'s connect document before adding the gateway`)
  const references = provider.kind === "nurel" ? connectModels(doc, target.models).map((entry) => {
    target.models[entry.name] = { ...target.models[entry.name], ...entry.model }
    return [entry.model.id, `${providerID}/${entry.name}`]
  }) : models.map((model) => {
    const existing = Object.keys(target.models).find((alias) => target.models[alias].id === model.id)
    if (existing) return [model.id, `${providerID}/${existing}`]
    const alias = unusedName(target.models, aliasOf(model.id))
    // OpenRouter's catalog says what each model takes and returns; catalog import reads it.
    target.models[alias] = provider.kind === "openrouter" ? importCatalogModel(next, providerID, model, alias).providers[providerID].models[alias]
      : { id: model.id, name: model.name ?? model.id, tools: true, context: model.context ?? 32768, ...(model.contextFrom ? { contextFrom: model.contextFrom } : {}), outputMode: "server" }
    return [model.id, `${providerID}/${alias}`]
  })
  const chosen = main === undefined ? undefined : references.find(([id]) => id === main)?.[1]
  if (main !== undefined && !chosen) throw new Error(`${main} is not among the models added from ${provider.baseURL}`)
  return { registry: chosen ? selectModel(next, chosen) : validateRegistry(next), provider: providerID, models: references.map(([, reference]) => reference),
    ...moved.length ? { moved: { providers: moved, from: left.map((url) => new URL(url).host) } } : {} }
}

/**
 * The providers already set up for a server, the one it is saved as first: a gateway's by the id its
 * hello gives (provider.gateway), so the same gateway is found at whatever address it answers now;
 * otherwise, and for a gateway saved before its id was kept, the one at its address.
 */
export function knownProviders(providers, provider) {
  const same = provider.gateway ? Object.keys(providers).filter((id) => providers[id].kind === "nurel" && providers[id].gateway?.id === provider.gateway.id) : []
  return same.length ? same : Object.keys(providers).filter((id) => providers[id].kind === provider.kind && serverKey(providers[id].baseURL) === serverKey(provider.baseURL)).slice(0, 1)
}

// Check before loading a saved key and again under the write lock.
export function activeProviders(registry, provider) {
  const same = knownProviders(registry?.providers ?? {}, provider)
  const disabled = knownProviders(registry?.disabledProviders ?? {}, provider)[0]
  if (!same.length && disabled) throw new Error(`Enable ${disabled} in /providers before reconnecting it`)
  return same
}

// A provider's name: OpenRouter and Ollama by kind, a named host by its first label, this machine
// as local, and any other address as server.
function providerName(provider) {
  if (provider.kind !== "openai-compatible") return provider.kind
  const host = new URL(provider.baseURL).hostname
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) return "local"
  const label = host.split(".")[0].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  return /^[a-z]/.test(label) && !host.startsWith("[") ? label : "server"
}

// A model's alias: its id without path, file suffix or default tag, in registry name characters.
function aliasOf(id) {
  const slug = id.split("/").at(-1).replace(/\.gguf$/i, "").replace(/:latest$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  return /^[a-z]/.test(slug) ? slug : `model-${slug}`.replace(/-+$/, "").slice(0, 40)
}
