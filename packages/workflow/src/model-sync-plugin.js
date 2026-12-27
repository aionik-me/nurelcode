import { spawn } from "node:child_process"
import { readFile, realpath } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { modelFetch, gatewayFetch, gatewayEvent, recheckModels, watchModelChanges, describeModelChange, describeAmbiguous, resumedModel, describeResumedModel } from "./model-sync.js"
import { projectReader, registryModels } from "./registry.js"
import { describeIdentity, modelIdentity } from "./model-identity.js"
import { thinks } from "./output-budget.js"
import { effortProfile } from "./effort-policy.js"
import { connectRefreshDelay, roleImagesText, roleSwitchNote } from "./nurel-connect.js"
import { connectFetch, onConnectChanged, onRoleChanged } from "./nurel-leases.js"
import { waitForModel } from "./model-outage.js"
import { withLock } from "./lock.js"
import { adoptionNotices, checkConnectTriggers, idleTuneDue, markSuggestions, readTuneSettings, roleModels, runningTune, suggestionNote, suggestionNotice } from "./tune-triggers.js"
import { instanceWorking } from "./live-config.js"
import { hooks, showNotice, takeRequestTimeout, transcript } from "./engine/index.js"
import { startupTimed } from "./startup.js"
import { creditFetch } from "./openrouter.js"

// Keeps a running session on the models its servers serve. Listed before the team plugin, so
// its fetch is the innermost: the team scheduler still checks the id the session was started
// with, and only the request that leaves for the server names the current one. Beneath it, a
// nurel gateway's requests name their agent and use its lease (src/nurel-leases.js); the root
// Instance gives its leases back when it is disposed. In the root Instance it also rechecks every
// few minutes (one process per registry) and shows each applied change as a toast. A nurel
// gateway's providers (options.gateways) also get gatewayFetch, beneath the agent's headers, and
// their connect documents are read again every refresh period. A session resumed in the root
// Instance whose last turn ran on a model the registry no longer has says so in one line on its
// first turn, which runs on its agent's model now (the configuration offers the registry's alone).
// Sessions this runtime ran before are its own: a model switched in one is no resumed session's.
// When another model serves a gateway role the team uses, main and its chat agents are told once,
// in a note on their next message. So are tuning suggestions (src/tune-triggers.js), which the user
// sees as a notice; with the idle policy run, the root tunes a suggested model while nothing runs.
export default startupTimed("model-sync-plugin", modelSyncPlugin)

async function modelSyncPlugin(input, options) {
  const gateways = new Set(options.gateways ?? [])
  const notice = (message) => Promise.resolve().then(() => input.client.tui.showToast({ body: { title: "NurelCode", message, variant: "warning", duration: 15000 } })).catch(() => {})
  const connections = new Set()
  const configure = async (config) => {
    for (const [id, provider] of Object.entries(config.provider ?? {})) {
      provider.options ??= {}
      // An OpenRouter request refused for want of credit (402) says what to do (src/openrouter.js).
      const transport = provider.npm === "@openrouter/ai-sdk-provider" ? creditFetch(provider.options.fetch ?? fetch, id) : provider.options.fetch ?? fetch
      // A gateway's whole-request bound runs in connectFetch rather than the runtime, so a reply the
      // gateway runs in extend gets the wall clock its own contract grants (src/reply-lifetime.js).
      const whole = gateways.has(id) ? takeRequestTimeout(provider.options) : undefined
      // A turn a model outage ended waits for the model before its continue goes (src/model-outage.js),
      // here where no team transport in front held it already.
      const connection = connectFetch(gateways.has(id) ? gatewayFetch(transport, { registry: options.registry, provider: id }) : transport,
        { registry: options.registry, provider: id, notice, hold: (session, signal) => waitForModel(session, { signal }), ...whole ? { whole } : {} })
      connections.add(connection)
      provider.options.fetch = modelFetch(connection, { registry: options.registry, provider: id, models: provider.models })
    }
  }
  const directory = await realpath(input.directory).catch(() => input.directory)
  if (directory !== await realpath(options.workspace).catch(() => options.workspace)) return hooks({
    configure, directory,
    onDispose: () => Promise.all([...connections].map((connection) => connection.release())),
  })
  const toast = (message, variant) => Promise.resolve().then(() => input.client.tui.showToast({ body: { title: "Models", message, variant, duration: 12000 } })).catch(() => {})
  // An unresolved choice is shown once per process, not on every check.
  const shown = new Set()
  const unwatch = watchModelChanges(options.registry, (result) => {
    for (const update of result.updates) toast(describeModelChange(update), "info")
    for (const item of result.ambiguous.filter((item) => !shown.has(`${item.provider}/${item.alias}/${item.from}`))) {
      shown.add(`${item.provider}/${item.alias}/${item.from}`)
      toast(describeAmbiguous(item), "warning")
    }
    void schedule()
  })
  // The owner holds this lock for as long as its Instance lives; when its process exits, the
  // next process to try takes over.
  const lifetime = new AbortController()
  const owner = { held: false, claim: undefined, timer: undefined, generation: 0 }
  // One timer follows the earliest document deadline, including a 304 or a changed max_age_s.
  // A waiting root retries ownership promptly; it does not poll metadata while another owns it.
  const schedule = async () => {
    const generation = ++owner.generation
    clearTimeout(owner.timer)
    if (lifetime.signal.aborted || !gateways.size) return
    const registered = owner.held ? await readFile(options.registry, "utf8").then(JSON.parse).catch(() => undefined) : undefined
    if (lifetime.signal.aborted || generation !== owner.generation) return
    const providers = Object.values(registered?.providers ?? {}).filter((provider) => provider.kind === "nurel")
    const wait = !owner.held || !registered ? 1000 : options.gatewayIntervalMs ?? Math.min(...providers.map((provider) => connectRefreshDelay(provider)))
    if (!Number.isFinite(wait)) return
    owner.timer = setTimeout(async () => {
      if (lifetime.signal.aborted) return
      if (!owner.held) claim()
      if (owner.held) await recheckModels(options.registry, { gatewaysOnly: true, refresh: true,
        dueOnly: options.gatewayIntervalMs === undefined, signal: lifetime.signal })
      await schedule()
    }, Math.max(1, wait))
    owner.timer.unref?.()
  }
  const claim = () => {
    if (owner.claim || lifetime.signal.aborted) return
    owner.claim = withLock(`${options.registry}.models.lock`, () => {
      if (lifetime.signal.aborted) return
      owner.held = true
      void schedule()
      return new Promise((resolve) => lifetime.signal.addEventListener("abort", resolve, { once: true }))
    }, { timeoutMs: 0 }).catch(() => {}).finally(() => {
      owner.held = false
      owner.claim = undefined
      void schedule()
    })
  }
  const timer = setInterval(() => {
    if (owner.held) void tuneWhenIdle(input, options).catch(() => {})
    return owner.held ? recheckModels(options.registry, { signal: lifetime.signal }) : claim()
  }, options.intervalMs ?? 300000)
  timer.unref?.()
  // And at once on the gateway's connect.changed and role.changed events, from the event stream
  // this process keeps for its agents' leases (src/nurel-leases.js).
  const registered = gateways.size ? await readFile(options.registry, "utf8").then(JSON.parse).catch(() => undefined) : undefined
  const follow = (event) => owner.held ? gatewayEvent(options.registry, event, { signal: lifetime.signal }) : undefined
  const unsubscribe = [...gateways].map((id) => registered?.providers?.[id]).filter((provider) => provider?.kind === "nurel")
    .flatMap((provider) => [onConnectChanged(provider, follow), onRoleChanged(provider, follow)])
  claim()
  // Each turn's requests send the same history; its note is shown once. Without a readable registry
  // nothing is said.
  const noted = new Set()
  const startedAt = performance.timeOrigin
  // This project's view: the models its main, agents and council members are on.
  const registry = projectReader(options.registry, options.workspace)
  const rewriteHistory = async (_input, output) => {
    const known = await registry().then((current) => current && registryModels(current), () => undefined)
    const change = known && resumedModel(output.messages ?? [], known, startedAt)
    if (!change || noted.has(change.messageID)) return
    noted.add(change.messageID)
    showNotice(describeResumedModel(change), input.client)
  }
  // Main and its chat agents hear once, with their next message, that another model serves a role the
  // team uses, with its context and effort levels, and that a model main, an agent or a council member
  // is on now runs another model under its name, was renamed, or changed its type. Their prompt stays
  // as it was and its cached prefix holds; the next reload or session takes the rest up. A session is
  // told against what it was told last in this process, from its first message on.
  const leads = [options.coordinator ?? "nurel", ...options.chatAgents ?? []]
  const userMessage = async (hook, output) => {
    if (output.message?.role !== "user" || !leads.includes(output.message.agent ?? hook.agent)) return
    if (transcript.isCompactionUser({ info: output.message, parts: output.parts })) return
    const current = await registry().catch(() => undefined)
    if (!current) return
    const models = usedModels(current)
    const before = told.get(hook.sessionID)
    told.delete(hook.sessionID)
    told.set(hook.sessionID, new Map([...models].map(([reference, item]) => [reference, modelFacts(item)])))
    if (told.size > 256) told.delete(told.keys().next().value)
    const notes = before ? [...models].flatMap(([reference, item]) => {
      // A gateway alias renamed since keeps its old name among the names it had.
      const formerly = before.has(reference) ? undefined : item.model.formerly?.map((name) => `${reference.slice(0, reference.indexOf("/"))}/${name}`).findLast((name) => before.has(name))
      const was = before.get(reference) ?? before.get(formerly)
      return was ? [modelNote(reference, item, was, formerly)].filter(Boolean) : []
    }) : []
    // A model a role started to use since is checked against the registry as it is now; each
    // suggestion main was not told of goes in this note once, and the user sees it as a notice.
    const untold = (await checkConnectTriggers(options.registry, current).catch(() => [])).filter((item) => !item.told)
    if (untold.length) await markSuggestions(options.registry, untold.map((item) => item.model), "told").catch(() => {})
    for (const item of untold.filter((suggestion) => !suggestion.notified)) toast(suggestionNotice(item, current), "info")
    if (untold.some((item) => !item.notified)) await markSuggestions(options.registry, untold.map((item) => item.model), "notified").catch(() => {})
    // An overlay a background tune adopted meanwhile is the user's to hear of, with its undo; main's
    // prompt takes it up only from its next session.
    for (const notice of await adoptionNotices(options.registry).catch(() => [])) toast(notice, "info")
    const tuning = suggestionNote(untold).replace(/^\[NurelCode\] /, "")
    if (notes.length || tuning) transcript.addNote(hook, output, `[NurelCode] ${[...notes, tuning].filter(Boolean).join(" ")}`)
  }
  return hooks({
    configure,
    rewriteHistory,
    userMessage,
    directory,
    onDispose: async () => {
      clearInterval(timer)
      clearTimeout(owner.timer)
      for (const end of unsubscribe) end()
      unwatch()
      lifetime.abort()
      await Promise.all([owner.claim, ...[...connections].map((connection) => connection.release())])
    },
  })
}

// What each model a session was last told about was then (modelFacts), by session and reference. The
// runtime imports a plugin module once, so this outlives the Instances a reload replaces.
const told = new Map()

// With the idle policy run (nurelcode tune set --idle run), the oldest suggestion not attempted yet is
// tuned in a process of its own once nothing runs in this Instance (src/live-config.js
// instanceWorking) and no other tune runs (src/tune-triggers.js runningTune): nurelcode tune
// --suggested, which uses the model's recorded runs and clears the suggestion. It is marked attempted
// first, so one that cannot run is not started again.
async function tuneWhenIdle(input, options) {
  const settings = await readTuneSettings(options.registry)
  if (settings.idle !== "run") return
  const registry = JSON.parse(await readFile(options.registry, "utf8"))
  const suggestions = await checkConnectTriggers(options.registry, registry)
  const due = idleTuneDue(settings, suggestions, { working: Boolean(await instanceWorking(input, options.workspace)), running: await runningTune(options.registry) })
  const reference = due && [...roleModels(registry).values()].find((item) => item.model === due.model)?.references[0]
  if (!reference) return
  await markSuggestions(options.registry, [due.model], "attemptedAt")
  const child = spawn(options.node ?? process.execPath, [fileURLToPath(new URL("./entry.js", import.meta.url)), "tune", "--suggested", "--model", reference, "--registry", options.registry, "--workspace", options.workspace],
    { cwd: options.workspace, detached: true, stdio: "ignore" })
  // A Node.js that is gone (an nvm version removed while the runtime runs) ends the spawn with "error":
  // unheard, it would end the runtime. The suggestion is already marked attempted, so it is not started again.
  child.once("error", () => {})
  child.unref()
}

// The models main, an enabled agent or an enabled council member is on, by reference, each with its
// provider and model as the registry has them.
function usedModels(registry) {
  const references = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled).map((item) => item.model),
    ...Object.values(registry.council?.members ?? {}).filter((member) => member.enabled).map((member) => member.model)]
  return new Map(references.filter((reference) => typeof reference === "string").flatMap((reference) => {
    const provider = registry.providers[reference.slice(0, reference.indexOf("/"))]
    const model = provider?.models[reference.slice(reference.indexOf("/") + 1)]
    return model ? [[reference, { provider, model }]] : []
  }))
}

// What main is told about a model: the alias serving a gateway role, what runs behind the name, the
// id its server serves it as, and its type.
function modelFacts(item) {
  const levels = effortProfile(item.provider, item.model)
  return { serves: item.model.gateway?.role ? item.model.gateway.serves : undefined, identity: modelIdentity(item.provider, item.model), reported: Boolean(item.model.served?.identity), id: item.model.id,
    type: { context: item.model.context, thinks: thinks(item.model, item.provider), vision: item.model.gateway?.images ?? item.model.vision === true, effort: levels?.levels.join(", ") } }
}

// The one sentence a changed model gets in main's note, or undefined when nothing it says changed: a
// role served by another alias (roleSwitchNote), another model under the name, a rename, or a change of
// type. formerly: the reference it had before a gateway renamed it.
function modelNote(reference, item, was, formerly) {
  const now = modelFacts(item)
  if (item.model.gateway?.role && was.serves !== now.serves) return roleSwitchNote(item.provider, item.model, was.serves)
  const type = typeText(now.type)
  // A first record of what runs under a name is no change: only one that replaces what main was told is.
  if (was.identity !== now.identity && (was.reported || item.model.served?.replaced === was.identity))
    return `${reference} now runs ${describeIdentity(now.identity, was.identity)} (was ${describeIdentity(was.identity, now.identity)}); ${type}.`
  if (formerly) return `${formerly} is now ${reference}: the gateway renamed it; it is the same model, and what was on it follows.`
  if (was.id !== now.id) return `${reference} is now served as ${now.id} (was ${was.id}); it is the same model.`
  // Only what changed, each with what it was.
  const changed = Object.keys(now.type).filter((key) => JSON.stringify(was.type[key]) !== JSON.stringify(now.type[key]))
  if (changed.length) return `${reference} changed: ${changed.map((key) => `${typeParts(now.type)[key]} (was ${typeParts(was.type)[key]})`).join(", ")}.`
}

function typeText(type) {
  return Object.values(typeParts(type)).join(", ")
}

// A model's type in words, by field. vision: a role's images word (src/nurel-connect.js roleImagesText), else whether it takes images.
function typeParts(type) {
  const tokens = (count) => count >= 1048576 && count % 1048576 === 0 ? `${count / 1048576}M` : `${Math.round(count / 1024)}K`
  return { context: type.context ? `context ${tokens(type.context)}` : "no known context", thinks: type.thinks === true ? "thinks" : type.thinks === false ? "no thinking" : "thinking unknown",
    vision: typeof type.vision === "string" ? roleImagesText(type.vision) : type.vision ? "takes images" : "no image input", effort: type.effort ? `effort levels ${type.effort}` : "no effort levels" }
}
