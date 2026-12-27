import { appendFile, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { loadRegistry, projectReader, updateRegistry, slotConflicts, backupRegistry, modelFamily, moveReferences } from "./registry.js"
import { discover } from "./endpoints.js"
import { buildConfig } from "./config.js"
import { currentID } from "./provider-models.js"
import { registryKeyNames } from "./keys.js"
import { GATEWAY_CODES, cachedConnect, connectRefreshDelay, describeGatewayChange, gatewayFailure, gatewayMessage, gatewayRoot, gatewayUpdates, knownRev, noteAnswer, readConnect, roleAnswers, roleServing } from "./nurel-connect.js"
import { fetchInit, transcript } from "./engine/index.js"
import { outputReserve } from "./output-budget.js"
import { describeIdentity, mergedServed, servedChange, weightsName } from "./model-identity.js"
import { visionIdentity } from "./vision.js"
import { timedFetch } from "./timeout-signal.js"
import { escapeRegExp } from "./escape-regexp.js"

// Agents follow what each endpoint actually serves. Each provider's model list is compared
// with the registry; an alias whose upstream model is gone moves to the model its server
// serves now, when that choice is clear, and the agents and council members on it follow.
// A nurel gateway's models follow its connect document instead (src/nurel-connect.js): budgets,
// capabilities, states and the model answering for each role.
// A library, not a plugin: model-sync-plugin.js runs it while NurelCode runs.

// A recheck that a failing request asks for reuses the last one for this long; one a gateway's
// response asks for (a new rev, a role answering with another budget) only for a moment.
const RECHECK_COOLDOWN_MS = 30000
const FORCED_COOLDOWN_MS = 2000
// Words too common to rewrite in descriptions when a model happens to be called that.
const GENERIC = new Set(["model", "default", "local", "chat", "main", "server", "llm", "assistant", "base"])

/**
 * Compares the registry with what each provider serves. Pure.
 * @param {object} registry
 * @param {Record<string, { ok: true, models: { id: string, context?: number, root?: string }[] } | { ok: false, error: string }>} inventories
 */
export function detectModelChanges(registry, inventories) {
  const entries = Object.entries(inventories).filter(([providerID]) => Object.hasOwn(registry.providers, providerID))
  const compared = entries.filter(([, inventory]) => inventory.ok).flatMap(([providerID, inventory]) =>
    Object.entries(registry.providers[providerID].models).filter(([, model]) => model.id)
      .map(([alias, model]) => compare(registry, providerID, alias, model, inventory.models)))
  return {
    updates: compared.flatMap((result) => result.update ? [result.update] : []),
    ambiguous: compared.flatMap((result) => result.ambiguous ? [result.ambiguous] : []),
    unreachable: entries.filter(([, inventory]) => !inventory.ok).map(([provider, inventory]) => ({ provider, error: inventory.error })),
  }
}

// The registry with each update applied: the alias's id, name and context, and the old model's
// name in the descriptions and profiles of the agents and council members on it. Registry keys
// are identities and never change, except a gateway alias the gateway renamed, which main, the
// agents and the council members on it follow. What the user said the old model is good for stays
// with a successor and is dropped for an unrelated model (the update names it). What NurelCode
// learned about a model stays with it under another name and goes when another model takes its
// name; thinking and image input then follow what the server states. Pure.
export function applyModelChanges(registry, updates) {
  const next = structuredClone(registry)
  for (const update of updates) {
    // A gateway update saves the model as its connect document describes it, or removes it.
    if (update.gateway) {
      const key = update.renamed ?? update.alias
      if ((next.providers[update.provider]?.models[key]?.id ?? null) !== update.from) continue
      if (update.renamed) {
        moveReferences(next, update.provider, key, update.alias)
        delete next.providers[update.provider].models[key]
      }
      if (update.model) next.providers[update.provider].models[update.alias] = structuredClone(update.model)
      else delete next.providers[update.provider].models[update.alias]
      setAside(next, update)
      continue
    }
    const provider = next.providers[update.provider]
    const model = provider?.models[update.alias]
    // An update read from an older registry applies only to the model it was read from.
    if (!model || model.id !== update.from) continue
    if (update.from !== update.to) users(next, `${update.provider}/${update.alias}`).forEach((user) => {
      for (const field of ["description", "profile"]) if (typeof user.item[field] === "string") user.item[field] = retext(registry, user.item[field], update.from, update.to)
    })
    // The server's output default, thinking cap and the thinking and image input its checks or replies
    // showed belonged to the previous model; the next launch reads them again.
    if (update.replaced || update.from !== update.to && !update.renamed) {
      for (const key of LEARNED) delete model[key]
      if (model.effort?.source === "ollama") delete model.effort
    }
    if (update.strengthsDropped?.length) delete model.strengths
    model.id = update.to
    // A renamed model's findings were made on it, so they follow its new name.
    if (update.renamed && model.thinkingDialect) model.thinkingDialect.observed.id = update.to
    if (update.renamed && model.visionDetected) model.visionDetected.identity = visionIdentity(provider, model)
    if (update.name !== undefined) model.name = update.name
    if (update.context !== undefined) model.context = update.context
    if (update.contextFrom !== undefined) model.contextFrom = update.contextFrom
    if (update.served) model.served = update.served
    if (update.replaced || update.retyped?.thinks !== undefined) typeThinking(model)
    if (update.replaced || update.retyped?.vision !== undefined) typeVision(provider, model)
    setAside(next, update)
  }
  return next
}

// What NurelCode learned about a model from its server's checks, its replies and probes.
const LEARNED = ["serverOutput", "thinking", "reasoningDetected", "thinkingDialect", "visionDetected"]

// Whether a model thinks, as its server's chat template says now: a template that renders thinking
// shows it (the evidence a launch's check records), one that does not leaves no thinking found
// before, and a probe's findings and the thinking cap are read again.
function typeThinking(model) {
  if (typeof model.served?.thinks !== "boolean") return
  delete model.thinkingDialect
  delete model.thinking
  if (model.served.thinks && typeof model.reasoning !== "boolean") model.reasoningDetected = { source: "llama.cpp chat template" }
  else delete model.reasoningDetected
}

// Whether a model takes images, as its server's metadata says now; a model that no longer does has
// its image input turned off (visionAside names the helpers set aside with it).
function typeVision(provider, model) {
  if (typeof model.served?.vision !== "boolean" || !model.id) return
  model.visionDetected = { available: model.served.vision, source: "llama.cpp /props", identity: visionIdentity(provider, model) }
  if (!model.served.vision && model.vision === true) model.vision = false
}

// The vision helpers an update sets aside (visionOff): off, so what reads images falls back to main's
// own model or to descriptions (src/vision.js visionBacking).
function setAside(registry, update) {
  for (const name of update.visionOff ?? []) if (registry.specialists[name]?.enabled) registry.specialists[name].enabled = false
}

/**
 * Reads every provider's model list (a gateway's connect document) and applies the clear changes
 * to the registry, after a backup, under the registry lock. One unreachable provider never fails
 * the others. Callers provide the keys in env (the CLI loads saved keys first). gatewaysOnly
 * rereads only gateways' documents, as their refresh and their responses ask for; a change of
 * state alone (a model loaded or put on standby) needs no backup.
 * @param {{ filename: string, env?: Record<string, string | undefined>, fetch?: typeof fetch, now?: () => number, timeoutMs?: number, gatewaysOnly?: boolean, dueOnly?: boolean, signal?: AbortSignal }} options
 */
export async function syncModels({ filename, env = process.env, fetch: transport = fetch, now = Date.now, timeoutMs = 5000, gatewaysOnly = false, dueOnly = false, signal }) {
  signal?.throwIfAborted()
  const registry = await loadRegistry(filename)
  const timed = timedFetch(transport, timeoutMs, signal)
  // OpenRouter is a catalog of hosted models, not what one endpoint serves, and NurelCode
  // never downloads model catalogs on its own.
  const checked = gatewaysOnly ? [] : Object.entries(registry.providers).filter(([, provider]) => !["openrouter", "nurel"].includes(provider.kind) && Object.values(provider.models).some((model) => model.id))
  const gateways = Object.entries(registry.providers).filter(([, provider]) => provider.kind === "nurel" && (!dueOnly || connectRefreshDelay(provider, env) <= 0))
  const [inventories, documents] = await Promise.all([checked, gateways].map(async (providers) => Object.fromEntries(await Promise.all(providers.map(async ([providerID, provider]) => [providerID,
    await (provider.kind === "nurel" ? readConnect(provider, env, timed, { signal }).then((read) => ({ ok: true, read })) : discover(provider, env, timed).then((models) => ({ ok: true, models })))
      .catch((error) => ({ ok: false, error: error.message }))])))))
  signal?.throwIfAborted()
  const detect = (current) => [...detectModelChanges(current, inventories).updates,
    ...Object.entries(documents).filter(([providerID, read]) => read.ok && current.providers[providerID]?.kind === "nurel"
      && gatewayRoot(current.providers[providerID].baseURL) === gatewayRoot(registry.providers[providerID].baseURL)
      && current.providers[providerID].apiKeyEnv === registry.providers[providerID].apiKeyEnv)
      .flatMap(([providerID, result]) => {
        const provider = current.providers[providerID]
        const latest = cachedConnect(provider, env, result.read)
        return latest ? gatewayUpdates(current, providerID, latest.doc, roleAnswers(provider, env)) : []
      })]
  const found = detectModelChanges(registry, inventories)
  const unreachable = [...found.unreachable, ...Object.entries(documents).filter(([, read]) => !read.ok).map(([provider, read]) => ({ provider, error: read.error }))]
  const updates = detect(registry)
  if (!updates.length) return { updates, recorded: [], ambiguous: found.ambiguous, unreachable, refused: [], backup: undefined }
  const outcome = { applied: [], refused: [], backup: undefined }
  // Detected again on the file as it is under the lock, so a change saved meanwhile is kept.
  await updateRegistry(filename, async (current) => {
    signal?.throwIfAborted()
    const accepted = detect(current).reduce((state, update) => {
      const candidate = applyModelChanges(state.registry, [update])
      // Only a problem this update brings is its own; one the registry already had is not.
      const problem = launchProblem(candidate, filename)
      return problem && problem !== state.problem ? { ...state, refused: [...state.refused, { ...update, reason: problem }] }
        : { ...state, registry: candidate, problem, applied: [...state.applied, update] }
    }, { registry: current, problem: launchProblem(current, filename), applied: [], refused: [] })
    outcome.applied = accepted.applied
    outcome.refused = accepted.refused
    if (accepted.applied.some((update) => !update.stateOnly && !update.quiet)) outcome.backup = await backupRegistry(filename, "model-sync", now())
    signal?.throwIfAborted()
    return accepted.registry
  }, { machine: true })
  // A first record of what a server runs (quiet) is no change: it is saved, not said or logged. The log
  // says what changed about each model's identity and type, for tuning and the team to read.
  const said = outcome.applied.filter((update) => !update.quiet)
  if (said.length) await appendFile(path.join(path.dirname(filename), "model-changes.jsonl"), said.map((update) =>
    `${JSON.stringify({ at: new Date(now()).toISOString(), provider: update.provider, alias: update.alias, from: update.from, to: update.to, name: update.name, context: update.context,
      strengthsDropped: update.strengthsDropped, notes: update.notes, change: changeKind(update), identity: update.identity, renamed: update.renamed, backup: outcome.backup })}\n`).join(""), { mode: 0o600 })
  return { updates: said, recorded: outcome.applied.filter((update) => update.quiet), ambiguous: found.ambiguous, unreachable, refused: outcome.refused, backup: outcome.backup }
}

// What a change did, in one line for a toast or the models sync command.
export function describeModelChange(update) {
  if (update.gateway) return describeGatewayChange(update)
  const subject = `${update.provider}/${update.alias}`
  const followers = (update.followers ?? update.references).map((item) => item.kind === "council" ? `council member ${item.name}` : item.name)
  const follow = followers.length ? `; ${list(followers)} follow${followers.length === 1 ? "s" : ""} it` : ""
  const strengths = update.strengthsDropped?.length ? ` (strengths ${update.strengthsDropped.join(", ")} dropped: new model)` : ""
  const aside = update.visionOff ? ` Its image input is off${update.visionOff.length ? `, and ${list(update.visionOff)} ${update.visionOff.length === 1 ? "is" : "are"} set aside: images go to main's own model or a description` : ""}.` : ""
  if (update.replaced && update.from === update.to)
    return `${subject} now runs ${describeIdentity(update.identity?.to, update.identity?.from)} under the same name (was ${describeIdentity(update.identity?.from, update.identity?.to)})${follow}${strengths}; what NurelCode learned about the previous model was dropped, and main hears of it with its next message.${aside}`
  if (update.retyped) return `${subject} ${[update.retyped.thinks === true && "thinks now", update.retyped.thinks === false && "no longer thinks",
    update.retyped.vision === true && "takes images now", update.retyped.vision === false && "no longer takes images"].filter(Boolean).join(" and ")}, as its server says${follow}; `
    + `its thinking budget and settings follow from its next request once nothing runs, and main hears of it.${aside}${update.visionOffer ? ` nurelcode model vision ${subject} on lets it read images.` : ""}`
  if (update.renamed) return `${update.provider} now serves ${update.from} as ${update.to}: the same model (${describeIdentity(update.served?.identity)})${follow}, and what NurelCode learned about it still applies.`
  if (update.from === update.to) return `${subject} now has ${update.context} tokens of context, as its server reports; it applies once nothing runs.`
  const stale = update.references.filter((item) => item.staleName).map((item) => item.kind === "council" ? `council member ${item.name}` : `agent ${item.name}`)
  return `${update.provider} now serves ${update.to} (was ${update.from})${follow}`
    + `${strengths}.${stale.length ? ` ${list(stale).replace(/^./, (letter) => letter.toUpperCase())} ${stale.length === 1 ? "is" : "are"} still named after ${update.from}.` : ""}${aside}`
}

// What kind of change an update is, as model-changes.jsonl records it.
function changeKind(update) {
  if (update.renamed) return "renamed"
  if (update.replaced || update.serves) return "replaced"
  if (update.retyped) return "retyped"
  return update.from === update.to ? "updated" : "replaced"
}

// A change model sync found but could not apply, and why.
export function describeRefused(item) {
  return `${item.provider}/${item.alias}: ${item.gateway ? item.notes.join("; ") : item.from === item.to ? `context ${item.context}` : item.to} was not applied: ${item.reason}`
}

export function describeAmbiguous(item) {
  return `${item.provider}/${item.alias}: ${item.from} is no longer served and ${item.available.length ? `the server offers ${item.available.join(", ")}` : "the server lists no models"}; nothing was changed. Choose one with nurelcode agent update NAME --model-id ID.`
}

/**
 * A resumed session's change of model, from the history a request sends (its turn's user message the
 * last user message): { from, to, messageID } when the session's previous turn ran before this
 * runtime started (`startedAt`), on a model `known` lacks (one an older NurelCode version or another
 * runtime used), and this turn on another, which the runtime took from the turn's agent; undefined
 * otherwise. A model changed during this runtime's life (main switched in the session) is no
 * resumed session's. Pure.
 * @param {{ info: object, parts?: object[] }[]} messages
 * @param {Set<string>} known
 * @param {number} startedAt
 */
export function resumedModel(messages, known, startedAt) {
  const turns = messages.filter((message) => transcript.userModel(message))
  if (turns.length < 2) return undefined
  const [previous, current] = turns.slice(-2)
  const [from, to] = [previous, current].map((message) => transcript.userModel(message))
  if (!(previous.info.time?.created < startedAt) || known.has(from) || from === to) return undefined
  return { from, to, messageID: current.info.id }
}

// The one line a resumed session's change of model (resumedModel) shows.
export function describeResumedModel(change) {
  return `This session last used ${change.from}, which the NurelCode registry no longer has; it continues on ${change.to}.`
}

/**
 * Wraps a provider's fetch so a session started before a model change keeps working: a request
 * naming a stale upstream id is sent with the alias's current one, read from the registry
 * (re-read only when the file changes). A server answering that the model does not exist starts
 * a recheck; when that moves the alias, the request is retried once with the new id.
 * @param {typeof fetch} transport
 * @param {{ registry: string, provider: string, models?: Record<string, { id?: string }>, recheck?: () => Promise<unknown> }} options
 */
export function modelFetch(transport, { registry: filename, provider: providerID, models = {}, recheck = () => recheckModels(filename) }) {
  if (!filename) return transport
  const launched = Object.fromEntries(Object.entries(models).filter(([, model]) => typeof model?.id === "string").map(([alias, model]) => [alias, model.id]))
  const read = projectReader(filename)
  return async (url, initial = {}) => {
    const init = await fetchInit(url, initial)
    const body = typeof init.body === "string" && init.method?.toUpperCase() === "POST" ? attempt(() => JSON.parse(init.body)).value : undefined
    if (typeof body?.model !== "string") return transport(url, init)
    const send = (id) => transport(url, id === body.model ? init : { ...init, body: JSON.stringify({ ...body, model: id }) })
    const sent = currentID(await read(), providerID, launched, body.model)
    const response = await send(sent)
    if (!await modelMissing(response)) return response
    await recheck()
    const next = currentID(await read(), providerID, launched, body.model)
    if (next === sent) return response
    await response.body?.cancel()
    return send(next)
  }
}

const rechecks = new Map()
const watchers = new Map()

// One check at a time per registry in this process, and none again soon after: a server that
// keeps answering 404 is asked once, not once per request. Gateways' documents alone
// (gatewaysOnly) are checked on their own schedule; force (a gateway's response said its document
// changed) waits only a moment after the last check. Never rejects.
export function recheckModels(filename, { force = false, refresh = false, signal, ...options } = {}) {
  const key = options.gatewaysOnly ? `${filename}\0gateways` : filename
  const last = rechecks.get(key)
  if (last && !last.controller.signal.aborted && (last.pending && (!force || !last.started)
    || !last.pending && !force && !refresh && performance.now() - last.at < RECHECK_COOLDOWN_MS)) return joinRecheck(last, signal)
  // An invalidation during an HTTP read needs one subsequent read. Further events join that
  // queued check until it starts; they never turn the old response into a fresh one.
  const entry = { pending: true, started: false, at: 0, promise: undefined, controller: new AbortController(), consumers: new Map() }
  entry.promise = Promise.resolve().then(async () => {
    if (last?.pending) await waitForRecheck(last.promise, entry.controller.signal)
    const wait = force && last ? FORCED_COOLDOWN_MS - (performance.now() - last.at) : 0
    if (wait > 0) await timers.setTimeout(wait, undefined, { signal: entry.controller.signal })
    entry.controller.signal.throwIfAborted()
    entry.started = true
    return syncModels({ filename, ...options, signal: entry.controller.signal })
  }).catch((error) => ({ updates: [], ambiguous: [], unreachable: [], refused: [], error: error.message }))
    .then((result) => {
      Object.assign(entry, { pending: false, at: performance.now() })
      for (const [signal, stop] of entry.consumers) signal?.removeEventListener("abort", stop)
      for (const listener of watchers.get(filename) ?? []) Promise.resolve().then(() => listener(result)).catch(() => {})
      return result
    })
  rechecks.set(key, entry)
  return joinRecheck(entry, signal)
}

function joinRecheck(entry, signal) {
  if (!entry.pending || entry.consumers.has(signal)) return entry.promise
  const stop = () => {
    if ([...entry.consumers.keys()].every((consumer) => consumer?.aborted)) entry.controller.abort(signal.reason)
  }
  entry.consumers.set(signal, stop)
  signal?.addEventListener("abort", stop, { once: true })
  if (signal?.aborted) stop()
  return entry.promise
}

function waitForRecheck(promise, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
    if (signal.aborted) stop()
  })
}

/**
 * Wraps a nurel gateway's fetch, under modelFetch. A request's output cap stays within the budget
 * the registry has for its model now (model sync keeps the connect document's there), so a model
 * that shrank since the session started is not asked for more than it takes. A response whose
 * X-Nurel-Rev differs from the document this process read, or whose role answered with a model of
 * another budget (X-Nurel-Model), has the document read again. What a role's response says answered
 * it is kept (noteAnswer): one that makes another model serve the role than the registry has
 * (roleServing) is saved by that reread. A gateway error keeps its status,
 * code and headers, which the request path's retries go by, and gets a message saying what the
 * user can do (src/nurel-connect.js gatewayMessage).
 * @param {typeof fetch} transport
 * @param {{ registry: string, provider: string, recheck?: () => Promise<unknown>, env?: Record<string, string | undefined> }} options
 */
export function gatewayFetch(transport, { registry: filename, provider: providerID, recheck = () => recheckModels(filename, { gatewaysOnly: true, force: true }), env = process.env }) {
  const read = projectReader(filename)
  // The model that answered each role last: only a new one is worth a reread, as a pool may name
  // its member, whose budget differs from the pool's.
  const answers = new Map()
  return async (url, initial = {}) => {
    const init = await fetchInit(url, initial)
    const provider = (await read())?.providers?.[providerID]
    if (provider?.kind !== "nurel") return transport(url, init)
    const body = typeof init.body === "string" && init.method?.toUpperCase() === "POST" ? attempt(() => JSON.parse(init.body)).value : undefined
    const model = typeof body?.model === "string" ? Object.values(provider.models).find((item) => item.id === body.model) : undefined
    // The room the model's context leaves after this request's prompt, as src/output-budget.js
    // estimates it, within its server's own output limit. With too little room the gateway's
    // engine bounds the reply itself.
    const room = model?.context ? model.context - Math.ceil(init.body.length / 3) - outputReserve(model.context) : Infinity
    // -1 (llama.cpp's unlimited n_predict) and 0 bound nothing, as src/output-budget.js reads them.
    const cap = Math.min(model?.serverOutput > 0 ? model.serverOutput : Infinity, room)
    const over = ["max_tokens", "max_completion_tokens"].filter((key) => Number.isSafeInteger(body?.[key]) && body[key] > cap)
    const capped = Object.fromEntries(over.map((key) => [key, cap]))
    const fitted = room < 4096 && over.length ? Object.fromEntries(Object.entries(body).filter(([key]) => !over.includes(key))) : { ...body, ...capped }
    const response = await transport(url, over.length ? { ...init, body: JSON.stringify(fitted) } : init)
    const rev = Number(response.headers.get("x-nurel-rev") ?? NaN)
    const role = model?.gateway?.role
    const named = response.headers.get("x-nurel-model")
    const answered = role ? Object.values(provider.models).find((item) => item.id === named) : undefined
    const switched = answered && answered.context !== model.context && answers.get(model.id) !== answered.id
    if (answered) answers.set(model.id, answered.id)
    const doc = cachedConnect(provider, env)?.doc
    const moved = role && noteAnswer(provider, role, named, rev, env) && doc && roleServing(doc, role, roleAnswers(provider, env)[role])?.alias !== model.gateway.serves
    if (Number.isSafeInteger(rev) && rev !== knownRev(provider, env) || switched || moved) void recheck()
    // The effort level the gateway sent on to the engine (X-Nurel-Effort; none when the request named
    // none) and the model that answered, for the effort picker to show what really applied.
    if (model && response.ok) noteEffort(filename, model.id, { sent: response.headers.get("x-nurel-effort") ?? null, answered: named ?? null })
    if (response.ok) return response
    const sent = await response.clone().json().catch(() => undefined)
    if (typeof sent?.error?.code !== "string" || !GATEWAY_CODES.includes(sent.error.code)) return response
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    const message = gatewayMessage({ ...await gatewayFailure(response), ...(typeof body?.model === "string" ? { model: body.model } : {}) }, provider)
    return new Response(JSON.stringify({ ...sent, error: { ...sent.error, message } }), { status: response.status, statusText: response.statusText, headers })
  }
}

// What the last response for each gateway model said about effort, kept beside the registry
// (effort-seen.json) for the picker in every process; written a moment after the last change.
const seen = { pending: new Map(), timer: undefined }
function noteEffort(filename, modelID, entry) {
  seen.pending.set(`${filename}\0${modelID}`, { filename, modelID, ...entry, at: Date.now() })
  clearTimeout(seen.timer)
  seen.timer = setTimeout(() => {
    const byFile = Map.groupBy(seen.pending.values(), (item) => item.filename)
    seen.pending.clear()
    for (const [file, items] of byFile) void effortSeenUpdate(file, items).catch(() => {})
  }, 1000)
  seen.timer.unref?.()
}

async function effortSeenUpdate(filename, items) {
  const file = path.join(path.dirname(filename), "effort-seen.json")
  const held = await readFile(file, "utf8").then(JSON.parse).catch(() => ({}))
  for (const item of items) held[item.modelID] = { sent: item.sent, answered: item.answered, at: item.at }
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(held)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

/** What the last response for each gateway model said about effort: { [model id]: { sent, answered, at } }. */
export async function effortSeen(filename) {
  return readFile(path.join(path.dirname(filename), "effort-seen.json"), "utf8").then(JSON.parse).catch(() => ({}))
}

// The gateway's event stream (/nurel/v1/events) belongs to the request path, which follows its
// agents' leases there. It hands each event here too: connect.changed and role.changed (a role's
// model or budget changed) mean the connect document changed, so it is read again at once. Other
// events are not model sync's. A role.changed without a budget keeps the last one known.
export function gatewayEvent(filename, event, options = {}) {
  if (!["connect.changed", "role.changed"].includes(event?.type)) return Promise.resolve(undefined)
  return recheckModels(filename, { ...options, gatewaysOnly: true, force: true })
}

// Every recheck result for this registry in this process, until the returned function is called.
export function watchModelChanges(filename, listener) {
  if (!watchers.has(filename)) watchers.set(filename, new Set())
  watchers.get(filename).add(listener)
  return () => watchers.get(filename).delete(listener)
}

// One alias against what its server lists. Under its id the server may run another model now
// (replaced: its weights, digest or metadata differ) or the same one with another type (retyped:
// it thinks or takes images no longer, or now). Gone from the list, the same model may be served
// under another name (renamed: its identity is listed under another id), else a clear successor
// replaces it.
function compare(registry, providerID, alias, model, served) {
  const reference = `${providerID}/${alias}`
  const listed = served.find((item) => item.id === model.id)
  if (listed) {
    const context = reportedContext(model, listed)
    const change = servedChange(model.served, listed.served)
    if (context === model.context && !change) return {}
    return { update: { provider: providerID, alias, from: model.id, to: model.id, name: model.name, context,
      ...(listed.contextFrom && context === listed.context ? { contextFrom: listed.contextFrom } : {}), references: [],
      ...(change ? { served: mergedServed(model.served, listed.served, change.replaced && (model.served?.identity ?? model.id)), ...change,
        ...identityFollowers(registry, reference, model, listed.served, change) } : {}) } }
  }
  const models = registry.providers[providerID].models
  // The same model under another name, unless another alias already names that one.
  const same = model.served?.identity ? served.filter((item) => item.served?.identity === model.served.identity && !Object.values(models).some((other) => other.id === item.id)) : []
  if (same.length === 1) return { update: { provider: providerID, alias, from: model.id, to: same[0].id, name: renamed(registry, registry.providers[providerID], model, same[0].id),
    context: positive(same[0].context) ? reportedContext(model, same[0]) : model.context, ...(positive(same[0].context) && same[0].contextFrom ? { contextFrom: same[0].contextFrom } : {}),
    references: references(registry, reference, model.id, same[0].id), renamed: true, served: mergedServed(model.served, same[0].served) } }
  // A server's only model replaces a missing one, unless another alias already names it: then
  // a model was removed from a server that held several (an Ollama library), not swapped.
  const claimed = served.length === 1 && Object.values(models).some((item) => item.id === served[0].id)
  const chosen = served.length === 1 && !claimed ? served[0] : successor(model.id, served)
  if (!chosen) return { ambiguous: { provider: providerID, alias, from: model.id, available: served.map((item) => item.id) } }
  return { update: { provider: providerID, alias, from: model.id, to: chosen.id, name: renamed(registry, registry.providers[providerID], model, chosen.id),
    context: reportedContext(model, chosen), ...(chosen.contextFrom && reportedContext(model, chosen) === chosen.context ? { contextFrom: chosen.contextFrom } : {}),
    references: references(registry, reference, model.id, chosen.id),
    // Another model: what was kept by its name alone no longer describes it.
    served: mergedServed(model.served, chosen.served ?? {}, model.served?.identity ?? model.id), replaced: true, ...visionAside(registry, reference, model, chosen.served),
    // Strengths belong to the model the user judged; a successor of its family keeps them.
    ...(model.strengths?.length && !successor(model.id, [chosen]) ? { strengthsDropped: model.strengths } : {}) } }
}

// Who follows a model whose identity or type changed under its name, and what the change sets aside:
// strengths the user gave another model, and the vision helpers of one that no longer takes images.
function identityFollowers(registry, reference, model, served, change) {
  if (change.quiet) return {}
  // A file name as generic as model.gguf names no family.
  const family = (identity) => weightsName(identity) && !GENERIC.has(modelFamily(weightsName(identity))) ? modelFamily(weightsName(identity)) : ""
  const kept = change.replaced && family(model.served?.identity).length >= 3 && family(model.served.identity) === family(served.identity)
  return { followers: users(registry, reference).map((user) => ({ kind: user.kind, name: user.name })), ...visionAside(registry, reference, model, served),
    ...(change.retyped?.vision === true && model.vision !== true ? { visionOffer: true } : {}),
    ...(change.replaced ? { identity: { from: model.served?.identity, to: served.identity } } : {}),
    ...(change.replaced && model.strengths?.length && !kept ? { strengthsDropped: model.strengths } : {}) }
}

// A model whose server says it takes no images has its image input turned off, and the vision helpers
// on it are set aside, so images go to main's own model or a description instead of a request that fails.
function visionAside(registry, reference, model, served) {
  if (served?.vision !== false || model.vision !== true) return {}
  return { visionOff: Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.kind === "vision" && item.model === reference).map(([name]) => name) }
}

// A manual context is the user's choice: the server can lower it to what it allows, never raise
// it. Otherwise the server's value is recorded. Only a reported context counts.
function reportedContext(model, listed) {
  if (!positive(listed.context)) return model.context
  return model.contextMode === "manual" && positive(model.context) ? Math.min(model.context, listed.context) : listed.context
}

// Among several served models, only one of the same family is a clear successor: the same name
// once version numbers are left out (ornith, ornith-1.5, ornith-v2), by id or weights root.
function successor(id, served) {
  const family = modelFamily(id)
  if (family.length < 3) return undefined
  const matches = served.filter((item) => modelFamily(item.id) === family || (typeof item.root === "string" && modelFamily(item.root) === family))
  return matches.length === 1 ? matches[0] : undefined
}

// The old name with the new model in it, or "<model> on <host>" when it never named the model.
function renamed(registry, provider, model, to) {
  if (model.name === undefined) return undefined
  const text = retext(registry, model.name, model.id, to)
  return text !== model.name ? text : `${displayName(registry, to)} on ${hostLabel(provider.baseURL)}`
}

function references(registry, reference, from, to) {
  const family = modelFamily(from)
  return users(registry, reference).map((user) => ({ kind: user.kind, name: user.name,
    fields: ["description", "profile"].filter((field) => typeof user.item[field] === "string" && retext(registry, user.item[field], from, to) !== user.item[field]),
    // The key is an identity and stays; the UI can suggest renaming one named after the old model.
    staleName: family.length >= 3 && user.name.includes(family) }))
}

function users(registry, reference) {
  return [...Object.entries(registry.specialists).filter(([, item]) => item.model === reference).map(([name, item]) => ({ kind: "agent", name, item })),
    ...Object.entries(registry.council?.members ?? {}).filter(([, member]) => member.model === reference).map(([name, member]) => ({ kind: "council", name, item: member }))]
}

// Whole-word mentions of the old model, by id or as the registry writes it, become the new
// model's. A new name that extends the old one ("Ornith" to "Ornith 1.5") is not doubled.
function retext(registry, text, from, to) {
  const forms = [from, ...displayForms(registry, from)].filter((form) => form.length >= 3 && !GENERIC.has(form.toLowerCase()))
  if (!forms.length) return text
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${[...new Set(forms)].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_-])`, "giu")
  const next = displayName(registry, to)
  return text.replace(pattern, (match, offset) => next.length > match.length && text.slice(offset, offset + next.length).toLowerCase() === next.toLowerCase() ? match
    : match === from ? to : next)
}

// How the registry already writes a model: the start of an alias name that spells the id's
// letters and digits ("Qwen 3.6" in "Qwen 3.6 on .45" for qwen36), else the id made readable.
function displayForms(registry, id) {
  const compact = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, "")
  const named = Object.values(registry.providers).flatMap((provider) => Object.values(provider.models))
    .map((model) => /^(.+?) on \S/.exec(model.name ?? "")?.[1]).filter((prefix) => prefix && compact(prefix) === compact(stem(id)))
  return [...new Set([...named, stem(id).split(/[-_\s]+/).filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ")])]
}

function displayName(registry, id) {
  return displayForms(registry, id)[0]
}

function stem(id) {
  return id.split("/").at(-1).replace(/\.gguf$/i, "").replace(/:latest$/, "")
}

// Where names already say a model runs: ".45" for a LAN address, else the host name.
function hostLabel(baseURL) {
  const host = new URL(baseURL).hostname
  if (host === "localhost" || host.startsWith("127.")) return "localhost"
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) ? `.${host.split(".").at(-1)}` : host
}

// What would keep a registry from saving or launching, so one bad update is reported and the
// others still apply. Keys only need to exist here: each is a placeholder, never a real value.
function launchProblem(registry, filename) {
  const keys = Object.fromEntries(registryKeyNames(registry).map((name) => [name, "placeholder"]))
  return attempt(() => buildConfig(structuredClone(registry), filename, path.dirname(filename), keys)).error?.message ?? slotConflicts(registry)[0]
}

function attempt(action) {
  try {
    return { value: action() }
  } catch (error) {
    return { error }
  }
}

// A server that no longer serves a model answers 404, or 400/422 naming the unknown model.
async function modelMissing(response) {
  if (response.status === 404) return true
  if (![400, 422].includes(response.status)) return false
  const text = await response.clone().text().catch(() => "")
  return /model/i.test(text) && /not (?:found|exist|available|served|loaded)|does not exist|unknown|invalid/i.test(text)
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 1
}

function list(items) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}
