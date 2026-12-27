import { slotPhase } from "./progress.js"
import { timedFetch } from "./timeout-signal.js"
import { currentKey } from "./keys.js"
import { escapeRegExp } from "./escape-regexp.js"

const entriesOf = (providers) => Array.isArray(providers) ? providers.map(provider => [provider.id, provider]) : Object.entries(providers ?? {})
const kindOf = (provider) => provider.contextSource === "llama.cpp" ? "llama.cpp" : provider.kind
const rootOf = (provider) => provider.baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")
const fresh = (at, now, age) => Number.isFinite(at) && now >= at && now - at <= age
const number = (value) => Number.isFinite(value) && value >= 0
const modelName = (name) => name.split("/").at(-1).includes(":") ? name : `${name}:latest`
const identityMatches = (record, provider) => !record?.baseURL || record.baseURL === provider.baseURL

// How long a request the runtime's server got an answer to says it reaches its provider, while a
// check of it fails only for want of a key where the check ran.
const SERVED_MS = 10 * 60000

// A gateway model's state as a connection state (src/nurel-connect.js gatewayConnection).
const GATEWAY_STATE = { ready: "ready", busy: "ready", loading: "loading", standby: "standby" }

// Inputs are read-only snapshots: registry providers, the workflow roster, the
// existing slot sampler, probe maps, visible SDK messages/request timings, and the launch's
// connection record's servers by host (connections: src/connect-status.js, kept current while the
// session runs). Each provider's state is the newer word of the record's check and this view's own
// probe: ready, loading (a server loading its model, since), connecting (being checked), unreachable
// (error says why) or unchecked (a cloud server, or a launch that checks nothing); health is the
// same as up, down or unknown. A gateway counts its models by state (counts), from its connect
// document as the record read it, else as model sync keeps them in the registry. One that cannot be
// asked for want of its key (src/endpoints.js headers, src/nurel-connect.js) names it (missingKey),
// and its error says so, on machine (src/keys.js keyMachine) when NurelCode runs on another machine
// than the user's: the TUI's set key saves it there. The runtime's own requests count too (usage's
// timing records with an OK status): the server reaching a provider since a check of it failed makes
// it ready, as does one within SERVED_MS while a check fails only for want of a key where it ran (this
// UI, the launcher), which is then a note of that check's, never unreachable.
export function providerStatus({ roster = {}, providers, slotSamples = {}, ollama = {}, health = {}, connections = {}, usage = [], now = Date.now(), slotAge = 3000, machine }) {
  const agents = [...new Map([roster.main, roster.coordinator, ...(roster.specialists ?? [])].filter(Boolean).map(agent => [agent.id, agent])).values()]
  const reports = Array.isArray(usage) ? usage : [...(usage.messages ?? []), ...(usage.timings ?? [])]
  return entriesOf(providers).map(([id, provider]) => {
    const kind = kindOf(provider)
    const sample = slotSamples[id] ?? slotSamples[`${rootOf(provider)}/slots`]
    const current = identityMatches(sample, provider) && fresh(sample?.at, now, slotAge) && Array.isArray(sample.slots)
    const slots = current ? [...new Map(sample.slots.filter(slot => Number.isSafeInteger(slot.id) && slot.id >= 0).map(slot => [slot.id, slot])).values()] : []
    const assigned = agents.filter(agent => agent.reference?.split("/")[0] === id && agent.enabled !== false)
    const ids = [...new Set([...Array.from({ length: provider.parallelSlots ?? 0 }, (_, n) => n), ...assigned.map(agent => agent.slot), ...slots.map(slot => slot.id)])]
      .filter(n => Number.isSafeInteger(n) && n >= 0).sort((a, b) => a - b)
    const phases = new Map(slots.map(slot => {
      const previous = sample.previous?.slots?.find(item => item.id === slot.id)
      return [slot.id, slotPhase(slot, slot.id_task !== undefined ? previous : undefined, sample.at - (sample.previous?.at ?? sample.at))]
    }))
    const generating = slots.filter(slot => phases.get(slot.id)?.phase === "generating")
    const rates = generating.map(slot => phases.get(slot.id).rate)
    const observed = identityMatches(health[id], provider) ? health[id] : undefined
    const liveHealth = fresh(observed?.checkedAt, now, 60000) ? observed : undefined
    const newerSlots = current && (!liveHealth || sample.at > liveHealth.checkedAt)
    const ps = identityMatches(ollama[id], provider) && fresh(ollama[id]?.checkedAt, now, 10000) && Array.isArray(ollama[id].models) ? ollama[id] : undefined
    const reported = reports.filter(report => (report.providerID ?? report.reference?.split("/")[0]) === id)
    const latest = reported.filter(report => report.server && number(report.server.cache_n) && number(report.server.prompt_n))
      .sort((a, b) => (b.endedAt ?? b.at ?? 0) - (a.endedAt ?? a.at ?? 0))[0]?.server
    // A cloud provider has no server counters: its newest reply's own token usage says what the
    // prompt cache served (the runtime's input leaves out the tokens read from or written to it).
    const tokens = kind === "openrouter" ? reported.filter(report => number(report.tokens?.cache?.read) && number(report.tokens?.input))
      .sort((a, b) => (b.time?.completed ?? b.time?.created ?? 0) - (a.time?.completed ?? a.time?.created ?? 0))[0]?.tokens : undefined
    const prompt = tokens ? tokens.input + tokens.cache.read + (number(tokens.cache.write) ? tokens.cache.write : 0) : 0
    const costs = [...new Map(reported.filter(report => number(report.cost)).map((report, index) => [report.id ?? report.messageID ?? `snapshot:${index}`, report.cost])).values()]
    const host = new URL(provider.baseURL).host
    const checked = connections[host]
    const probed = ["up", "down"].includes(liveHealth?.health) && (!Number.isFinite(checked?.checked) || liveHealth.checkedAt >= checked.checked) ? liveHealth : undefined
    // A loading server answers its health with 503 until its weights are in: loading, not down.
    const checkedState = checked?.state === "loading" ? "loading" : newerSlots ? "ready" : probed ? (probed.health === "up" ? "ready" : "unreachable")
      : ["ready", "unreachable", "connecting", "unchecked"].includes(checked?.state) ? checked.state : "unchecked"
    // The record's reason names the URL it asked; a probe's own error says less.
    const error = checkedState === "unreachable" ? checked?.state === "unreachable" && checked.reason ? checked.reason : probed?.error : undefined
    const failedAt = probed?.health === "down" ? probed.checkedAt : checked?.checked
    const keyless = Boolean(provider.apiKeyEnv) && new RegExp(`\\bMissing ${escapeRegExp(provider.apiKeyEnv)}\\b`).test(error ?? "")
    const servedAt = Math.max(...reported.filter(report => report.status >= 200 && report.status < 300 && Number.isFinite(report.endedAt) && report.endedAt <= now).map(report => report.endedAt))
    const served = checkedState === "unreachable" && (keyless ? fresh(servedAt, now, SERVED_MS) : Number.isFinite(servedAt) && servedAt > (failedAt ?? -Infinity))
    const state = served ? "ready" : checkedState
    const missingKey = keyless && !served ? provider.apiKeyEnv : undefined
    const counts = kind === "nurel" ? checked?.counts ?? Object.values(provider.models ?? {}).filter(model => model.gateway && !model.gateway.role)
      .map(model => GATEWAY_STATE[model.gateway.state] ?? "unavailable").reduce((total, word) => ({ ...total, [word]: (total[word] ?? 0) + 1 }), {}) : undefined
    return {
      id, label: provider.label ?? id, kind, host, state,
      health: state === "ready" ? "up" : state === "unreachable" ? "down" : "unknown",
      checkedAt: served ? servedAt : newerSlots ? sample.at : probed?.checkedAt ?? checked?.checked ?? observed?.checkedAt,
      ...(served && keyless ? { note: `a check here has no ${provider.apiKeyEnv}; the server's requests succeed` } : {}),
      ...(state === "unreachable" ? { error: missingKey ? `Missing ${missingKey}${machine ? ` on ${machine}` : ""}` : error } : {}),
      ...(missingKey ? { missingKey } : {}),
      ...(state === "loading" && Number.isFinite(checked?.since) ? { since: checked.since } : {}),
      ...(counts ? { counts } : {}),
      // An OpenRouter account's credit and key limit, as the launch's check last read them.
      ...(checked?.account ? { account: checked.account } : {}),
      slots: kind === "llama.cpp" ? ids.map(n => {
        const slot = slots.find(item => item.id === n)
        const holders = assigned.filter(agent => agent.slot === n).map(agent => agent.id)
        return { n, holder: holders.length ? holders.join(", ") : undefined,
          state: !slot || typeof slot.is_processing !== "boolean" ? "unknown" : !slot.is_processing ? "free" : phases.get(n)?.phase === "prompt" ? "reading" : "busy" }
      }) : [],
      // Several aliases of one Ollama model (a reviewer and a vision helper, say) list it once.
      models: kind === "ollama" ? Object.entries(provider.models ?? {}).map(([key, model]) => ({ name: model.id ?? model.name ?? key,
        loaded: ps && typeof model.id === "string" ? ps.models.some(item => [item.name, item.model].some(name => typeof name === "string" && modelName(name) === modelName(model.id))) : undefined }))
        .filter((model, index, models) => models.findIndex((other) => other.name === model.name) === index) : [],
      // slotAge may allow older samples for occupancy; a rate is only current within 3 s.
      rate: rates.length && rates.every(number) && fresh(sample.at, now, 3000) ? { value: rates.reduce((sum, rate) => sum + rate, 0), definition: "Sum of current generation rates; slot samples within 3 s (tok/s)" } : undefined,
      cache: latest && latest.cache_n + latest.prompt_n > 0 ? { value: latest.cache_n / (latest.cache_n + latest.prompt_n), definition: "Last measured request: cache_n / (cache_n + prompt_n)" }
        : prompt > 0 ? { value: tokens.cache.read / prompt, definition: "Last reply's tokens: cache read / (input + cache read + cache write)" } : undefined,
      spend: costs.length ? { value: costs.reduce((sum, cost) => sum + cost, 0), definition: "Provider-reported cost, visible turns" } : undefined,
    }
  })
}

async function boundedJSON(response) {
  const chunks = []
  const state = { size: 0 }
  for await (const chunk of response.body) {
    state.size += chunk.length
    if (state.size > 1024 * 1024) throw new Error("Provider metadata exceeds 1 MiB")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

// One sampling pass. The visible-only caller owns its timer/AbortController and
// passes the prior result to enforce the 5s ps / 30s health cadence without hidden
// module-global state. No inference, model loading, or cloud probes are issued.
export async function providerProbe({ providers, fetch: transport = fetch, signal, previous = {}, now = Date.now(), env = process.env }) {
  signal?.throwIfAborted()
  const { headers } = await import("./endpoints.js")
  const output = { health: { ...previous.health }, ollama: { ...previous.ollama } }
  const probe = async (id, provider, url, target, interval) => {
    const prior = output[target][id]
    if (identityMatches(prior, provider) && fresh(prior?.checkedAt, now, interval - 1)) return
    try {
      const response = await timedFetch(transport, 5000, signal)(url, { method: "GET", headers: headers(provider, env), redirect: "error" })
      if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`) }
      if (target === "ollama") {
        const payload = await boundedJSON(response)
        if (!Array.isArray(payload.models)) throw new Error("Ollama returned no models array")
        output.ollama[id] = { baseURL: provider.baseURL, checkedAt: now, models: payload.models }
        return
      }
      await response.body?.cancel()
      output.health[id] = { baseURL: provider.baseURL, checkedAt: now, health: "up" }
    } catch (error) {
      signal?.throwIfAborted()
      output[target][id] = { baseURL: provider.baseURL, checkedAt: now, ...(target === "health" ? { health: "down" } : {}),
        error: String(error.cause?.code ?? error.code ?? error.message).replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 400) }
    }
  }
  await Promise.all(entriesOf(providers).flatMap(([id, provider]) => {
    const kind = kindOf(provider)
    if (kind === "llama.cpp") return [probe(id, provider, `${rootOf(provider)}/health`, "health", 30000)]
    if (kind === "ollama") return [probe(id, provider, `${rootOf(provider)}/api/ps`, "ollama", 5000), probe(id, provider, `${rootOf(provider)}/api/version`, "health", 30000)]
    // A nurel gateway says it is up with its hello; the engines behind it are its own to check.
    if (kind === "nurel") return [probe(id, provider, `${rootOf(provider)}/nurel/v1/hello`, "health", 30000)]
    // Another OpenAI-compatible server (vLLM, SGLang, a proxy) answers with its model list; one
    // whose key this process lacks is left to the launch's checks.
    if (kind === "openai-compatible" && (!provider.apiKeyEnv || currentKey(provider.apiKeyEnv, env))) return [probe(id, provider, `${provider.baseURL.replace(/\/+$/, "")}/models`, "health", 30000)]
    return []
  }))
  signal?.throwIfAborted()
  return output
}
