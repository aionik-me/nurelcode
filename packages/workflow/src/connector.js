import { randomUUID } from "node:crypto"
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { resolveModel, updateRegistry, watchRegistry } from "./registry.js"
import { discover, doctor, serverLoading } from "./endpoints.js"
import { checkGateway, gatewayConnection, gatewayCounts, gatewayRoot } from "./nurel-connect.js"
import { syncContext, saveContexts } from "./context.js"
import { compactionContext } from "./compaction.js"
import { runtimeWarning } from "./runtime.js"
import { recordEffort } from "./effort.js"
import { recordVision } from "./vision.js"
import { recordDialect, recordThinking } from "./output-budget.js"
import { candidates, checkWarnings, launchNotes, reachable, unusable } from "./launch-choice.js"
import { syncModels, describeModelChange, describeAmbiguous, describeRefused } from "./model-sync.js"
import { seedDefaultCouncil } from "./council-defaults.js"
import { councilMembers } from "./council-config.js"
import { finishConnection, markModel, markServer } from "./connect-status.js"
import { keyReady, keysVersion } from "./keys.js"
import { accountProblem, readAccount } from "./openrouter.js"
import { alive } from "./lock.js"
import { measureStarts, saveStartCost, startCostFile, startCostWarning, startTargets } from "./start-cost.js"
import { timedFetch } from "./timeout-signal.js"

// The checks a launch used to finish before its TUI appeared (waiting out loading servers, doctor,
// context limits and the runtime version), and model sync, run here while the TUI is up, in the
// nurelcode process that launched it. That process already holds the registry, the keys and the
// runtime path, and it outlives the TUI to release slot leases; a server plugin would start the
// checks again in every runtime instance (coder worktrees, frozen reviewers) and compete with the
// runtime while it starts. Progress goes only to the record the TUI reads (src/connect-status.js):
// the TUI owns the terminal, so nothing is written there. After the launch's checks the same
// process keeps the record current until the session ends (watchConnections).

// Kinds whose server lists what it serves (a gateway in its connect document); a cloud catalog is
// never downloaded to check a model. OpenRouter is checked by its account for the key instead
// (src/openrouter.js readAccount), which costs nothing, once its key is set (accounted).
const LISTED = ["openai-compatible", "ollama", "nurel"]
const accounted = (provider, env) => provider.kind === "openrouter" && Boolean(provider.apiKeyEnv) && keyReady(provider, env)

// The agents the record follows: the coordinator and every enabled specialist with a model.
export function connectionAgents(registry) {
  return [["nurel", registry.main], ...Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.model).map(([id, item]) => [id, item.model])]
    .filter(([, model]) => typeof model === "string" && selection(registry, model))
    .map(([id, model]) => ({ id, model, server: hostOf(resolveModel(registry, model, false).provider.baseURL) }))
}

// Every configured server, by host: checked unless only cloud catalogs are there, or OpenRouter
// without its key.
export function connectionServers(registry, env = process.env) {
  const providers = Object.values(registry.providers)
  return [...new Set(providers.map((provider) => hostOf(provider.baseURL)))]
    .map((host) => ({ host, checked: providers.some((provider) => hostOf(provider.baseURL) === host && (LISTED.includes(provider.kind) || accounted(provider, env))) }))
}

// The models the record follows, by reference: main's, each enabled agent's and each enabled council
// member's, with their server, their name and what a check of them depends on (identity: the
// server, the upstream model and, on a gateway, what its connect document said last, which model
// sync keeps in the registry).
export function followedModels(registry) {
  const references = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled).map((item) => item.model),
    ...councilMembers(registry).filter((member) => member.enabled).map((member) => member.model)]
  return new Map(references.filter((reference) => typeof reference === "string" && selection(registry, reference)).map((reference) => {
    const selected = resolveModel(registry, reference, false)
    return [reference, { server: hostOf(selected.provider.baseURL), name: selected.model.name ?? selected.model.id,
      identity: JSON.stringify([selected.provider.baseURL, selected.provider.kind, selected.provider.apiKeyEnv, selected.model.id, selected.model.gateway?.state, selected.model.gateway?.serves]) }]
  }))
}

// Brings the record to a registry saved since (an agent's model changed from the agent manager or
// the CLI, an agent turned on or off, a model sync or a gateway's event): a model new to it, or
// whose identity differs from identities (what the record was checked against), is connecting
// again; models and agents nothing uses any more leave it, servers set up since join it, and an
// unusable main model it no longer has is forgotten. Returns the hosts to check at once, the
// identities now, and whether anything the TUI shows changed.
export function followRegistry(record, registry, identities = new Map(), now = Date.now()) {
  const before = JSON.stringify([record.servers, record.models, record.agents, record.main])
  const followed = followedModels(registry)
  const hosts = new Set()
  for (const [reference, item] of followed) {
    if (record.models[reference] && identities.get(reference) === item.identity) continue
    record.models[reference] = { server: item.server, state: "connecting", since: now, name: item.name }
    hosts.add(item.server)
  }
  for (const reference of Object.keys(record.models).filter((reference) => !followed.has(reference))) delete record.models[reference]
  record.agents = Object.fromEntries(connectionAgents(registry).map((agent) => [agent.id, { model: agent.model, ...record.models[agent.model] }]))
  const servers = connectionServers(registry)
  for (const server of servers.filter((item) => !record.servers[item.host])) {
    record.servers[server.host] = { state: server.checked ? "connecting" : "unchecked", since: now }
    if (server.checked) hosts.add(server.host)
  }
  for (const host of Object.keys(record.servers).filter((host) => !servers.some((item) => item.host === host))) delete record.servers[host]
  if (record.main && record.main.model !== registry.main) delete record.main
  const changed = JSON.stringify([record.servers, record.models, record.agents, record.main]) !== before
  if (changed) record.updated = now
  return { hosts, identities: new Map([...followed].map(([reference, item]) => [reference, item.identity])), changed }
}

// One record per running launch, by pid; records of launches that ended without removing theirs
// are removed here.
export async function connectionFile(workspace, pid = process.pid) {
  const directory = path.join(workspace, ".nurel", "connect")
  await mkdir(directory, { recursive: true })
  await Promise.all((await readdir(directory)).filter((name) => /^\d+\.json$/.test(name) && !alive(Number(name.slice(0, -5))))
    .map((name) => rm(path.join(directory, name), { force: true })))
  return path.join(directory, `${pid}.json`)
}

// Writes are queued, each one whole (a temporary file renamed over the record), so the TUI never
// reads half a record and an older state never lands after a newer one. close() removes the
// record once the writes before it land; nothing is written after it.
export function connectionPublisher(file) {
  const state = { queue: Promise.resolve(), closed: false }
  const publish = (record) => {
    if (state.closed) return state.queue
    const text = `${JSON.stringify(record)}\n`
    state.queue = state.queue.then(async () => {
      const temporary = `${file}.${randomUUID()}.tmp`
      await writeFile(temporary, text, { mode: 0o600 })
      await rename(temporary, file)
    }).catch(() => {})
    return state.queue
  }
  publish.close = () => {
    state.closed = true
    return state.queue.then(() => rm(file, { force: true }))
  }
  return publish
}

// discovered: the models whose context the session started with as read (from the cache), so a
// limit read now that differs from it is reported. signal ends every request when the session does.
// Checks that fail outright still finish the record, so the TUI stops showing agents connecting.
// starts (true, or { file, measure } in place of the defaults) also times a few program starts
// beside the checks (src/start-cost.js): the result is published as soon as it is known and kept
// beside the registry; the record finishes only after it, so the launch's one toast of warnings tells it.
export async function connectAgents(options) {
  const starts = options.starts ? checkStarts(options).catch(() => {}) : Promise.resolve()
  const outcome = await checkAgents(options).catch((error) => {
    if (options.signal?.aborted) return
    for (const reference of Object.keys(options.record.models).filter((reference) => options.record.models[reference].state === "connecting"))
      markModel(options.record, reference, "unreachable", { reason: `not checked: ${error.message}` })
    return { warnings: launchNotes("models", [`Connecting to your agents stopped: ${error.message}`]) }
  })
  await starts
  if (!outcome || options.signal?.aborted) return
  finishConnection(options.record, outcome)
  await options.publish(options.record)
}

// Optional: a measurement that fails or a file that cannot be written leaves the launch as it was.
async function checkStarts({ record, publish, starts, filename, env = process.env, signal }) {
  const measured = await (starts.measure ?? (async () => measureStarts(await startTargets(env))))().catch(() => undefined)
  if (!measured || signal?.aborted) return
  const warning = startCostWarning(measured)
  record.starts = { at: measured.at, slowMs: measured.slowMs, targets: measured.targets.map((target) => ({ name: target.name, file: target.file,
    ...(Number.isFinite(target.ms) ? { ms: target.ms } : { error: target.error }) })), ...(warning ? { warning } : {}) }
  record.updated = Date.now()
  publish(record)
  await saveStartCost(starts.file ?? startCostFile(filename), measured).catch(() => {})
}

async function checkAgents({ registry, record, publish, filename, executable, discovered = new Set(), probe = false, env = process.env, signal, transport = fetch, intervalMs = 2000, limitMs = 900000, retryMs = [2000, 5000] }) {
  const fetcher = (url, init = {}) => transport(url, { ...init, signal: AbortSignal.any([init.signal, signal].filter(Boolean)) })
  const runtime = runtimeWarning(executable, path.join(path.dirname(filename), "runtime-version.json"))
  const check = (host) => checkServer({ registry, host, record, publish, env, fetcher, signal, probe, intervalMs, limitMs, retryMs })
  const hosts = [...new Set(Object.values(registry.providers).map((provider) => hostOf(provider.baseURL)))]
  // A probe is a real chat request: one server at a time, as doctor probes one model at a time.
  const results = probe ? await hosts.reduce(async (done, host) => [...await done, ...await check(host)], Promise.resolve([]))
    : (await Promise.all(hosts.map(check))).flat()
  if (signal?.aborted) return
  // What the checks learned beside each model's own note (checkWarnings), all of it about the models.
  const warnings = []
  // Advertised effort levels, image evidence, thinking caps and the thinking dialect a probe found,
  // recorded as a checked launch records them.
  const learned = results.filter((item) => item.effort || item.vision || item.thinking || item.dialect)
  if (learned.length) await updateRegistry(filename, (current) => recordDialect(recordThinking(recordVision(recordEffort(current, learned.filter((item) => item.effort)), learned.filter((item) => item.vision)),
    learned.filter((item) => item.thinking)), learned.filter((item) => item.dialect)), { machine: true })
    .catch((error) => warnings.push(`Model capabilities for ${learned.map((item) => item.model).join(", ")} were not recorded: ${error.message}`))
  // Aliases whose server now serves another model follow it; the session's requests name the new
  // model from here on (model-sync-plugin.js), so the agents on them stay usable.
  const synced = await syncModels({ filename, env, fetch: fetcher }).catch((error) => ({ updates: [], ambiguous: [], refused: [], error }))
  if (synced.error) warnings.push(`Model sync failed: ${synced.error.message}`)
  // A registry without a council gets the default three, once (council-defaults.js). Their models
  // join the configuration at the next launch, like any member added while running.
  const seeded = await seedDefaultCouncil({ filename, env, transport: fetcher }).catch((error) => { warnings.push(`The default council was not set up: ${error.message}`) })
  if (seeded) warnings.push(`Council set up: ${councilMembers(seeded).map((member) => `${member.name} on ${member.model}`).join(", ")}. It takes part from the next launch; change it in /council.`)
  const updates = synced.updates.filter((update) => update.from !== update.to)
  for (const update of updates.filter((update) => record.models[`${update.provider}/${update.alias}`]))
    markModel(record, `${update.provider}/${update.alias}`, "changed", { from: update.from, to: update.to })
  warnings.push(...synced.updates.map(describeModelChange), ...synced.ambiguous.map(describeAmbiguous), ...synced.refused.map(describeRefused))
  // A model sync moved explains its failed check; the record says it changed instead.
  const changed = new Set(updates.map((update) => `${update.provider}/${update.alias}`))
  const checked = results.filter((item) => !changed.has(item.model))
  // Main cannot be used when its check failed, or when its server or gateway says it cannot serve
  // (a gateway's model offline or not offered, which doctor only notes).
  const reason = unusable(checked).find((item) => item.model === registry.main)?.error
    ?? (["unreachable", "unavailable"].includes(record.models[registry.main]?.state) ? record.models[registry.main].reason : undefined)
  // The models that could replace an unusable main one, each server asked once and briefly.
  const main = reason && { model: registry.main, reason, choices: (await reachable(candidates(registry, checked, env), (provider) =>
    discover(provider, env, timedFetch(fetcher, 2500)).then((models) => models.map((model) => model.id), () => undefined)))
    .map((option) => ({ reference: option.reference, name: option.name, destination: option.destination })) }
  // A gateway that answers at another address than one of its providers has (a connect at its new
  // address before connect moved the team): the connect that moves them all there. Only said: the
  // registry changes when the user connects.
  const gateways = Object.entries(registry.providers).filter(([, provider]) => provider.kind === "nurel" && provider.gateway?.id)
  warnings.push(...gateways.filter(([, provider]) => record.servers[hostOf(provider.baseURL)]?.state === "unreachable").flatMap(([id, provider]) => {
    const answering = gateways.find(([, other]) => other.gateway.id === provider.gateway.id && record.servers[hostOf(other.baseURL)]?.state === "ready")
    return answering ? [`${id} (${hostOf(provider.baseURL)}) is unreachable, but the same gateway ${provider.gateway.name ?? provider.gateway.id} answers at ${hostOf(answering[1].baseURL)} for ${answering[0]}: `
      + `/connect ${gatewayRoot(answering[1].baseURL)} moves the team there.`] : []
  }))
  // An OpenRouter account that cannot pay: every request there would be refused (402).
  warnings.push(...Object.entries(registry.providers).filter(([, provider]) => provider.kind === "openrouter")
    .flatMap(([id, provider]) => record.servers[hostOf(provider.baseURL)]?.account ? [accountProblem(id, record.servers[hostOf(provider.baseURL)].account)].filter(Boolean) : []))
  if (main?.choices.length) warnings.push(`Models that answered instead of ${main.model}: ${main.choices.map((option) => `${option.reference} (${option.name})`).join(", ")}.`)
  // The read updates the copy it is given; the session's own registry stays as it started.
  const fresh = structuredClone(registry)
  const limits = await syncContext(fresh, undefined, env, fetcher)
  if (signal?.aborted) return
  await saveContexts(path.join(path.dirname(filename), "context-cache.json"), fresh, limits).catch((error) => warnings.push(`Context limits were not saved for the next start: ${error.message}`))
  // The session's limits were fixed when it started: a limit read only now applies from the next start.
  const read = limits.filter((item) => !item.error && !item.source.startsWith("configured")).map((item) => {
    const selected = resolveModel(registry, item.model, false)
    return { ...item, used: compactionContext(selected.model, selected.provider, discovered.has(item.model)) }
  }).filter((item) => item.used !== item.context)
  const unknown = read.filter((item) => item.used === undefined)
  if (unknown.length && registry.compaction?.auto !== false)
    warnings.push(`Context limits for ${unknown.map((item) => item.model).join(", ")} were read after this session started; automatic compaction uses them from the next start.`)
  warnings.push(...read.filter((item) => item.used !== undefined).map((item) => `${item.model}'s server now allocates ${item.context.toLocaleString("en-US")} tokens and this session started with ${item.used.toLocaleString("en-US")}; restart nurelcode to use the new limit.`))
  const version = await runtime
  return { warnings: [...launchNotes("session", [version]), ...checkWarnings(registry, checked, env), ...launchNotes("models", warnings)], main }
}

// One server's check, at launch and whenever the session needs it again: a llama.cpp server still
// loading is waited for (its /health asked every intervalMs, up to limitMs), then doctor checks the
// models on it (a prompt only when the launch asked for a probe), and the server says what it serves:
// its model list, or a gateway's hello and connect document (the source of truth for a gateway's
// models). Every model the record follows there is marked, then the server, and an unusable main
// model found after the launch is said or forgotten. Returns doctor's results, for the launch's
// warnings.
async function checkServer({ registry, host, record, publish, env, fetcher, signal, probe = false, intervalMs = 2000, limitMs = 900000, retryMs = [2000, 5000] }) {
  const providers = Object.entries(registry.providers).filter(([, provider]) => hostOf(provider.baseURL) === host)
  const loading = providers.find(([, provider]) => provider.contextSource === "llama.cpp")?.[1]
  const since = Date.now()
  while (loading && !signal?.aborted && Date.now() - since < limitMs && await serverLoading(loading, env, fetcher)) {
    if (record.servers[host] && record.servers[host].state !== "loading") { markServer(record, host, "loading", { since }); publish(record) }
    await delay(intervalMs, undefined, { signal }).catch(() => {})
  }
  const ask = () => doctor(registry, probe, env, fetcher, (item) => hostOf(item.provider.baseURL) === host)
  // A network still coming up answers EHOSTUNREACH or ENETUNREACH for a moment (macOS refuses a
  // new process's first LAN connections while it grants local network access): at launch such a
  // server is asked twice more before it counts as unreachable.
  const transient = (results) => results.length > 0 && results.every((item) => !item.ok && /EHOSTUNREACH|ENETUNREACH/.test(item.error ?? ""))
  const results = await retryMs.reduce(async (previous, wait) => {
    const done = await previous
    if (signal?.aborted || !transient(done)) return done
    await delay(wait, undefined, { signal }).catch(() => {})
    return ask()
  }, ask())
  if (!record.servers[host] || signal?.aborted) return results
  const reads = new Map(await Promise.all(providers.filter(([, provider]) => LISTED.includes(provider.kind) || accounted(provider, env)).map(async ([providerID, provider]) => [providerID,
    await (provider.kind === "nurel" ? checkGateway(provider, env, fetcher).then((doc) => ({ doc }))
      : provider.kind === "openrouter" ? readAccount(provider, env, fetcher).then((account) => ({ account }))
        : discover(provider, env, fetcher).then((models) => ({ ids: models.map((model) => model.id) })))
      .catch((error) => ({ error: error.message }))])))
  if (!record.servers[host] || signal?.aborted) return results
  for (const reference of Object.keys(record.models).filter((reference) => record.models[reference].server === host)) {
    const outcome = modelState(registry, reference, results, reads)
    markModel(record, reference, outcome.state, outcome)
  }
  // The server answered when it listed its models (or a gateway its document), or a check of a
  // model there passed; nothing asked of it leaves it unchecked.
  const answers = [...reads.values()]
  const down = answers.length ? answers.every((read) => read.error) : results.length > 0 && results.every((item) => !item.ok)
  const counted = answers.filter((read) => read.doc).flatMap((read) => Object.entries(gatewayCounts(read.doc)))
  const counts = counted.length ? counted.reduce((total, [state, count]) => ({ ...total, [state]: (total[state] ?? 0) + count }), {}) : undefined
  // What OpenRouter's account has left, for the providers view and the launch's notes.
  const account = answers.find((read) => read.account)?.account
  markServer(record, host, !answers.length && !results.length ? "unchecked" : down ? "unreachable" : "ready",
    down ? { reason: answers.find((read) => read.error)?.error ?? results[0].error } : { ...counts ? { counts } : {}, ...account ? { account } : {} })
  const main = record.models[registry.main]
  if (record.done && main?.server === host) {
    if (["unreachable", "unavailable"].includes(main.state)) record.main = { model: registry.main, reason: main.reason, choices: record.main?.model === registry.main ? record.main.choices : [] }
    else delete record.main
  }
  publish(record)
  return results
}

// What a check says of one followed model: { state, reason, name, and a gateway's gateway, serves }.
// A model whose server did not answer is unreachable; one its server answered for but cannot serve
// (not listed, or doctor's check failed) is unavailable; a gateway's has the state its connect
// document gives it; a cloud model doctor did not check is unchecked.
function modelState(registry, reference, results, reads) {
  const selected = selection(registry, reference)
  if (!selected) return { state: "unavailable", reason: `${reference} is no longer configured` }
  const name = selected.model.name ?? selected.model.id
  const read = reads.get(selected.providerID)
  if (selected.provider.kind === "nurel")
    return read.error ? { state: "unreachable", name, gateway: true, reason: read.error } : { name, ...gatewayConnection(read.doc, selected.provider.models, selected.model) }
  const result = results.find((item) => item.model === reference)
  if (read?.error) return { state: "unreachable", name, reason: result?.ok === false ? result.error : read.error }
  if (result) return result.ok ? { state: "ready", name } : { state: read ? "unavailable" : "unreachable", name, reason: result.error }
  if (!read) return { state: "unchecked", name }
  if (read.account) return { state: "ready", name }
  return read.ids.includes(selected.model.id) ? { state: "ready", name }
    : { state: "unavailable", name, reason: `Model ID ${selected.model.id} not advertised. Available: ${read.ids.join(", ") || "none"}` }
}

/**
 * Keeps the record current after the launch's checks, until signal ends the session (the TUI
 * closed): the registry is followed (watchMs, a stat poll), so a model changed from the agent
 * manager, the CLI, model sync or a gateway's event is checked again at once; and each server is
 * asked again in the background, one check at a time (serverRechecks): one that cannot serve, or
 * with a followed model on it that cannot, after firstMs, then twice as long each time up to maxMs
 * (a server coming back shows ready on its own); a ready one every healthyMs, so one that stops
 * answering shows. Metadata only: a recheck never sends a prompt. timers: { set, clear } for the
 * schedule, which a test passes in place of the real ones. A key saved or removed in any process
 * (nurelcode key set, the TUI's set key) changes the key store's version (src/keys.js keysVersion),
 * looked at every watchMs: every server a provider reads a key for is asked again at once then, its
 * checks reading the key saved now (currentKey). env is never given a saved key: what this process
 * starts afterwards inherits it unchanged.
 */
export async function watchConnections({ registry: launched, record, publish, filename, workspace, signal, env = process.env, transport = fetch, watchMs = 1000,
  firstMs = 15000, maxMs = 120000, healthyMs = 120000, intervalMs = 2000, limitMs = 900000, timers }) {
  if (signal.aborted) return
  const fetcher = (url, init = {}) => transport(url, { ...init, signal: AbortSignal.any([init.signal, signal].filter(Boolean)) })
  const state = { registry: launched, identities: new Map([...followedModels(launched)].map(([reference, item]) => [reference, item.identity])) }
  const rechecks = serverRechecks({ firstMs, maxMs, healthyMs, timers, check: async (host) => {
    await checkServer({ registry: state.registry, host, record, publish, env, fetcher, signal, intervalMs, limitMs, retryMs: [] })
    return serverOutcome(record, host)
  } })
  for (const host of Object.keys(record.servers)) rechecks.settle(host, serverOutcome(record, host))
  // This project's view: what its own choices put the agents on.
  const stop = watchRegistry(filename, workspace, (registry) => {
    if (signal.aborted) return
    const followed = followRegistry(record, registry, state.identities)
    Object.assign(state, { registry, identities: followed.identities })
    if (followed.changed) publish(record)
    for (const host of followed.hosts) void rechecks.now(host, true)
  }, { interval: watchMs })
  // A stat each time.
  const keys = { version: keysVersion(env) }
  const keyed = setInterval(() => {
    const version = keysVersion(env)
    if (signal.aborted || version === keys.version) return
    keys.version = version
    for (const host of new Set(Object.values(state.registry.providers).filter((provider) => provider.apiKeyEnv).map((provider) => hostOf(provider.baseURL))))
      void rechecks.now(host, true)
  }, watchMs)
  keyed.unref?.()
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  stop()
  clearInterval(keyed)
  rechecks.stop()
}

// ready: the server and every followed model on it can serve; waiting: something there cannot
// yet; unchecked: nothing there is asked.
function serverOutcome(record, host) {
  const server = record.servers[host]
  if (!server || server.state === "unchecked") return "unchecked"
  const models = Object.values(record.models).filter((model) => model.server === host)
  return server.state === "ready" && models.every((model) => ["ready", "changed", "unchecked"].includes(model.state)) ? "ready" : "waiting"
}

/**
 * The background schedule of server checks: check(host) resolves to its outcome (ready, waiting
 * or unchecked). Each server has at most one check in flight; now(host) asks at once (after the
 * one in flight, if any), and reset starts its wait over, as a change of what runs there does.
 * settle(host, outcome) schedules the next check: a waiting server after firstMs, doubling each
 * time up to maxMs; a ready one after healthyMs; an unchecked one never. stop() ends it.
 */
export function serverRechecks({ check, firstMs = 15000, maxMs = 120000, healthyMs = 120000, timers = { set: setTimeout, clear: clearTimeout } }) {
  const servers = new Map()
  const lifetime = { stopped: false }
  const entry = (host) => servers.get(host) ?? servers.set(host, { wait: 0, running: false, again: false, timer: undefined }).get(host)
  const settle = (host, outcome) => {
    const server = entry(host)
    timers.clear(server.timer)
    server.timer = undefined
    if (lifetime.stopped || outcome === "unchecked") return
    server.wait = outcome === "ready" ? 0 : Math.min(maxMs, server.wait ? server.wait * 2 : firstMs)
    server.timer = timers.set(() => { void now(host) }, outcome === "ready" ? healthyMs : server.wait)
    server.timer?.unref?.()
  }
  const now = async (host, reset = false) => {
    const server = entry(host)
    if (lifetime.stopped) return
    if (reset) server.wait = 0
    if (server.running) {
      server.again = true
      return
    }
    timers.clear(server.timer)
    server.running = true
    const outcome = await check(host).catch(() => "waiting")
    server.running = false
    if (server.again && !lifetime.stopped) {
      server.again = false
      return now(host)
    }
    settle(host, outcome)
  }
  return {
    now, settle,
    stop: () => {
      lifetime.stopped = true
      for (const server of servers.values()) timers.clear(server.timer)
    },
  }
}

// The registry's model a reference names, or undefined when it names none (removed meanwhile).
function selection(registry, reference) {
  const split = reference.indexOf("/")
  return split > 0 && Object.hasOwn(registry.providers[reference.slice(0, split)]?.models ?? {}, reference.slice(split + 1)) ? resolveModel(registry, reference, false) : undefined
}

function hostOf(baseURL) {
  return new URL(baseURL).host
}
