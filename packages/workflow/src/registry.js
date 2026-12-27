import { chmod, copyFile, readFile, readdir, writeFile, mkdir, realpath, rename, rm, stat } from "node:fs/promises"
import { unwatchFile, watchFile } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { homedir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { validateEffortSettings, validateEffortProfile, effortProfile } from "./effort-policy.js"
import { ROLE_LOOKS } from "./appearance.js"
import { currentPack } from "./ui/avatars.js"
import { validateGeneration } from "./generation.js"
import { validateDialect, validateThinking } from "./output-budget.js"
import { withLock } from "./lock.js"
import { compactionInput, validateCompaction } from "./compaction.js"
import { validateTeam } from "./team-config.js"
import { validateCouncil } from "./council-config.js"
import { validateMachine } from "./machine-config.js"
import { validateImageSettings } from "./image-library.js"
import { validateLessonLimits } from "./lessons.js"

export const DEFAULT_AGENT_STEPS = 32
export const MAX_TIMEOUT_MS = 2147483647
// A registry whose main is null has no model server yet: a new setup the user has not named one
// for. It loads and saves, and a launch in a terminal opens the UI to add one.
export const NO_MAIN = "No model server is set up yet. Add the one for the main model with nurelcode endpoint add URL --main (for example http://HOST:PORT/v1 for llama.cpp, SGLang or vLLM, or http://127.0.0.1:11434/v1 for Ollama), or start nurelcode in a terminal and add it there."
// Set in a session that started on a backup of its registry, because the registry could not be used
// (src/cli.js): the registry's path and the backup's, a line each. Every process of that session reads
// the backup while the registry still cannot be used (loadRegistry); nothing writes it (updateRegistry).
export const REGISTRY_BACKUP_VARIABLE = "NUREL_REGISTRY_BACKUP"

/**
 * The registry as the project at workspace sees it: the shared defaults with that project's own choices
 * (projects, applyChoices) laid over them, and no other project's. Without workspace, the shared registry
 * as saved, every project's choices in its projects: all a reader of providers and models needs.
 */
export async function loadRegistry(filename, workspace) {
  if (workspace !== undefined) return (await readProject(filename, workspace, sessionBackup(filename))).registry
  return readShared(filename, sessionBackup(filename))
}

// The shared registry in filename; while it cannot be used, the backup a session runs on (backup),
// else an error (code EREGISTRY) naming the file, what is wrong and what repairs it (registryError).
async function readShared(filename, backup) {
  const text = await readFile(filename, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error
    // Callers that start a registry check the code; a person reading the message learns how.
    throw Object.assign(new Error(`No NurelCode settings at ${filename} yet: add a model server with nurelcode endpoint add URL --main, or a nurel gateway with nurelcode connect URL, or start nurelcode in a terminal and set one up there`), { code: "ENOENT" })
  })
  const registry = await usable(text).catch(async (problem) => {
    const unusable = await registryError(filename, problem)
    if (!backup) throw unusable
    return readFile(backup, "utf8").then(usable).catch(() => { throw unusable })
  })
  // Legacy installs copied all four examples before setup. Retire only the original
  // bundle beside a configured gateway, preserving edits and every project's choices.
  const providers = registry.providers
  if (providers.lan?.models.glm?.id === null && providers.ollama && providers["image-local"] && providers.openrouter
    && Object.values(providers).some((provider) => provider.kind === "nurel")) {
    const examples = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8").catch(() => "{}")).providers ?? {}
    const uses = choiceUsers(registry)
    const { keyReady } = await import("./keys.js")
    for (const [id, example] of Object.entries(examples)) {
      const provider = providers[id]
      if (!isDeepStrictEqual(provider, example) || uses.some((use) => use.reference.startsWith(id + "/"))
        || provider.apiKeyEnv && keyReady(provider) || Object.values(registry.team ?? {}).some((map) => map && Object.hasOwn(map, serverKey(provider.baseURL)))) continue
      registry.disabledProviders ??= {}
      registry.disabledProviders[id] = provider
      delete providers[id]
    }
  }
  // Only appearance settings name packs; an opaque model request body may also have an avatar field.
  Object.values(registry.appearance ?? {}).concat(Object.values(registry.council?.members ?? {})).forEach((look) => {
    if (look.avatar !== undefined) look.avatar = currentPack(look.avatar)
  })
  return registry
}

const usable = async (text) => validateRegistry(JSON.parse(text))

// The backup this process's session runs on while filename cannot be used (REGISTRY_BACKUP_VARIABLE).
function sessionBackup(filename) {
  const named = (process.env[REGISTRY_BACKUP_VARIABLE] ?? "").split("\n")
  return named[0] === path.resolve(filename) ? named[1] : undefined
}

// Why filename cannot be used (problem: the parse's or the rule's error), and what repairs it: its
// newest backup that can be used, which nurelcode registry restore puts back (backup: that file), else
// an edit. A launch starts on that backup (src/cli.js).
async function registryError(filename, problem) {
  const what = problem instanceof SyntaxError ? `it is not valid JSON (${problem.message})` : problem.message.replace(/\.$/, "")
  const backup = await newestBackup(filename)
  const at = backup && new Date(backup.at)
  const pad = (value) => String(value).padStart(2, "0")
  const repair = backup ? `nurelcode registry restore puts back its newest backup that works, ${path.basename(backup.file)} from ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}, keeping this file beside it; or fix it in an editor.`
    : "No backup of it works: fix it in an editor, or move it away and start nurelcode to set it up anew."
  return Object.assign(new Error(`NurelCode's settings in ${filename} cannot be used: ${what}. ${repair}`), { code: "EREGISTRY", problem: what, backup: backup?.file })
}

// The newest backup of filename (backupRegistry) that can be used: { file, at }, or undefined.
async function newestBackup(filename) {
  const directory = path.join(path.dirname(filename), "backups")
  const names = (await readdir(directory).catch(() => [])).filter((name) => name.startsWith(`${path.basename(filename, ".json")}-`) && name.endsWith(".json"))
  const found = (await Promise.all(names.map((name) => stat(path.join(directory, name)).then((info) => ({ file: path.join(directory, name), at: info.mtimeMs }), () => undefined)))).filter(Boolean)
  // Newest first, each read only until one can be used.
  return found.toSorted((a, b) => b.at - a.at).reduce((chosen, backup) => chosen.then((done) => done ?? readFile(backup.file, "utf8").then(usable).then(() => backup, () => undefined)), Promise.resolve(undefined))
}

/**
 * Puts a backup of filename back in its place (nurelcode registry restore): from, else its newest
 * backup that can be used, keeping the file it replaces beside them (backupRegistry). It never reads
 * that file, so it repairs one that cannot be used. Resolves { from, kept }.
 */
export async function restoreRegistry(filename, from) {
  return withLock(`${filename}.lock`, async () => {
    const chosen = from ? path.resolve(from) : (await newestBackup(filename))?.file
    if (!chosen) throw await readShared(filename).then(() => new Error(`No backup of ${filename} can be used: ${path.join(path.dirname(filename), "backups")} holds none`), (error) => error)
    await readFile(chosen, "utf8").then(usable).catch((error) => { throw new Error(`${chosen} cannot be used either: ${error instanceof SyntaxError ? `it is not valid JSON (${error.message})` : error.message}`) })
    const kept = await backupRegistry(filename, "restore").catch((error) => { if (error.code !== "ENOENT") throw error })
    const temporary = `${filename}.${randomUUID()}.tmp`
    await copyFile(chosen, temporary)
    await chmod(temporary, 0o600)
    await rename(temporary, filename).catch(async (error) => { await rm(temporary, { force: true }); throw error })
    return { from: chosen, kept }
  }, { timeoutMs: 15000 })
}

/**
 * The project's view (loadRegistry(filename, workspace)) with where each choice in it comes from: own
 * lists the paths (CHOICES) the project chose itself, every other choice is the default; problems says
 * which saved choice could not apply, each a sentence naming the default used instead.
 */
export async function projectChoices(filename, workspace) {
  if (workspace === undefined) return { registry: await loadRegistry(filename), own: [], problems: [] }
  const view = await readProject(filename, workspace, sessionBackup(filename))
  return { registry: view.registry, own: view.applied.map((entry) => entry.key), problems: view.problems }
}

// A project folder as NurelCode names it to the user: under the home folder, from ~.
export function folderName(workspace) {
  return workspace === homedir() || workspace.startsWith(`${homedir()}${path.sep}`) ? `~${workspace.slice(homedir().length)}` : workspace
}

/**
 * What a choice just made in the project at workspace now is, as a sentence: "Main for ~/foo is now X;
 * other projects keep theirs." for the project's own, else the default every project without a choice of
 * its own uses. key is its path (CHOICES); subject names it ("Main", "coder-a's model").
 */
export async function choiceWording(filename, workspace, key, subject, value) {
  return (await projectChoices(filename, workspace)).own.includes(key) ? `${subject} for ${folderName(workspace)} is now ${value}; other projects keep theirs.`
    : `${subject} is now ${value} by default: for ${folderName(workspace)} and every project without a choice of its own.`
}

// The same, as words that follow a sentence about the change: "in this project only; other projects keep theirs".
export async function chosenFor(filename, workspace, key) {
  return (await projectChoices(filename, workspace).catch(() => ({ own: [key] }))).own.includes(key) ? "in this project only; other projects keep theirs"
    : "as the default for every project without a choice of its own"
}

/**
 * After a machine-wide change of the defaults (before to after, both as saved with their projects), the
 * line naming the projects that keep a choice of their own where a default changed, or undefined.
 */
export function keptChoices(before, after) {
  const changed = choicePaths(after).filter((choice) => chosen(before, choice) !== chosen(after, choice))
  const kept = Object.values(after.projects ?? {}).map((entry) => [entry.workspace, changed.filter((choice) => field(entry, choice.at) !== undefined)]).filter(([, choices]) => choices.length)
  return kept.length ? `${kept.map(([workspace, choices]) => `${folderName(workspace)} keeps its own ${choices.map(choiceName).join(" and ")}`).join("; ")}: the new default is for every other project.` : undefined
}

/**
 * A reader of loadRegistry(filename, workspace) for code that asks often (each turn, each request):
 * it reads again only once the file changed, and keeps the last registry it read while it cannot be read.
 */
export function projectReader(filename, workspace) {
  const cache = { key: undefined, registry: undefined }
  return async () => {
    // A file renamed over this one (its inode) or changed in place (its ctime) reads again, even at
    // the same mtime and size. A read that fails keeps the last good registry and is tried again.
    const key = await stat(filename).then((info) => `${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}`, () => "")
    if (key === cache.key) return cache.registry
    const loaded = await loadRegistry(filename, workspace).then((registry) => ({ registry }), () => undefined)
    if (loaded) Object.assign(cache, { key, registry: loaded.registry })
    return cache.registry
  }
}

/**
 * Calls onChange with the project's registry (loadRegistry(filename, workspace)) as it is now and each
 * time it changes: another project's choices never call it. Returns the function that stops watching.
 */
export function watchRegistry(filename, workspace, onChange, { interval = 500 } = {}) {
  const read = projectReader(filename, workspace)
  const state = { shown: undefined, stopped: false }
  const changed = () => void read().then((registry) => {
    const text = JSON.stringify(registry)
    if (state.stopped || registry === undefined || text === state.shown) return
    state.shown = text
    onChange(registry)
  }).catch(() => {})
  watchFile(filename, { persistent: false, interval }, changed)
  changed()
  return () => {
    state.stopped = true
    unwatchFile(filename, changed)
  }
}

// The shared registry (readShared, on backup while it cannot be used), the project's key and saved
// choices in it, and the registry they make together.
async function readProject(filename, given, backup) {
  const shared = await readShared(filename, backup)
  const workspace = await realpath(given).catch(() => given)
  const key = projectKey(workspace)
  const entry = shared.projects?.[key] ?? {}
  return { workspace, key, shared, entry, ...applyChoices(shared, entry) }
}

export function validateRegistry(registry) {
  if (registry?.version !== 1) throw new Error("Registry version must be 1")
  if (!registry.providers || !registry.specialists) throw new Error("Registry needs providers and specialists")
  if (registry.disabledProviders !== undefined) {
    if (!registry.disabledProviders || typeof registry.disabledProviders !== "object" || Array.isArray(registry.disabledProviders))
      throw new Error("Disabled providers must be a map")
    const conflict = Object.keys(registry.disabledProviders).find((id) => Object.hasOwn(registry.providers, id))
    if (conflict) throw new Error(`${conflict} is disabled. Enable or remove it in /providers first.`)
    validateRegistry({ version: 1, main: null, providers: registry.disabledProviders, specialists: {} })
  }
  validateEffortSettings(registry.effort)
  validateCompaction(registry.compaction)
  validateImageSettings(registry.images)
  validateLessonLimits(registry.lessons)
  validateAppearance(registry)
  for (const [id, provider] of Object.entries(registry.providers)) {
    requireName(id)
    if (provider.contextSource !== undefined && provider.contextSource !== "llama.cpp")
      throw new Error(`Unknown contextSource for ${id}`)
    if (!["openai-compatible", "ollama", "openrouter", "openai-images", "nurel"].includes(provider.kind))
      throw new Error(`Unknown provider kind: ${provider.kind}`)
    const url = new URL(provider.baseURL)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error(`Invalid baseURL for ${id}; use HTTP(S) without credentials, query, or fragment`)
    if (!provider.models || typeof provider.models !== "object" || Array.isArray(provider.models))
      throw new Error(`Provider ${id} needs a models map`)
    if (provider.kind === "nurel") validateGateway(id, provider)
    else if (provider.gateway !== undefined || Object.values(provider.models).some((model) => model.gateway !== undefined))
      throw new Error(`Provider ${id} is not a nurel gateway; only a nurel provider and its models take gateway settings`)
    if (provider.apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv))
      throw new Error(`Invalid apiKeyEnv for ${id}`)
    // Node timers silently clamp larger values to 1 ms, aborting every request.
    if (provider.timeoutMs !== undefined && (!Number.isSafeInteger(provider.timeoutMs) || provider.timeoutMs <= 0 || provider.timeoutMs > MAX_TIMEOUT_MS))
      throw new Error(`Invalid timeoutMs for ${id}; use 1-${MAX_TIMEOUT_MS} milliseconds`)
    if (provider.parallelSlots !== undefined && (!Number.isSafeInteger(provider.parallelSlots) || provider.parallelSlots < 2 || provider.contextSource !== "llama.cpp"))
      throw new Error(`Invalid parallelSlots for ${id}; requires llama.cpp and at least 2 slots`)
    // The user's statement that this provider is self-hosted and costs nothing per request.
    if (provider.unmetered !== undefined && typeof provider.unmetered !== "boolean")
      throw new Error(`Invalid unmetered flag for ${id}; use true or false`)
    validateRouting(id, provider.routing, provider.kind)
    for (const [alias, model] of Object.entries(provider.models)) {
      requireName(alias)
      validateRouting(`${id}/${alias}`, model.routing, provider.kind)
      if (model.fallbacks !== undefined && (provider.kind !== "openrouter" || !Array.isArray(model.fallbacks) || !model.fallbacks.length || model.fallbacks.length > 8
        || new Set(model.fallbacks).size !== model.fallbacks.length || model.fallbacks.some((item) => typeof item !== "string" || !/^[^\s,]{1,200}$/.test(item) || item === model.id)))
        throw new Error(`Invalid fallbacks for ${id}/${alias}; an OpenRouter model takes 1-8 distinct other model IDs to try when it fails`)
      validateEffortProfile(model.effort)
      if (model.effort?.kwargs && effortProfile(provider, model)?.transport !== "llama.cpp")
        throw new Error(`Model ${id}/${alias} effort.kwargs needs the llama.cpp effort transport`)
      validateGeneration(model.generation, model)
      validateThinking(model.thinking)
      validateDialect(model.thinkingDialect)
      if (model.offered !== undefined && typeof model.offered !== "boolean")
        throw new Error(`Invalid offered flag for ${id}/${alias}; use true or false`)
      if (model.vision !== undefined && typeof model.vision !== "boolean")
        throw new Error(`Invalid vision flag for ${id}/${alias}; use true or false`)
      if ([model.strengths, model.gateway?.strengths].some((tags) => tags !== undefined && (!Array.isArray(tags) || tags.length > 8 || new Set(tags).size !== tags.length
        || !tags.every((tag) => typeof tag === "string" && /^[a-z0-9-]{1,32}$/.test(tag)))))
        throw new Error(`Invalid strengths for ${id}/${alias}; use at most 8 distinct tags of 1-32 lowercase letters, digits and hyphens`)
      if (model.visionDetected !== undefined && (!model.visionDetected || typeof model.visionDetected !== "object" || Array.isArray(model.visionDetected)
        || ![true, false, null].includes(model.visionDetected.available)
        || !["llama.cpp /props", "Ollama /api/show"].includes(model.visionDetected.source)
        || typeof model.visionDetected.identity !== "string" || !model.visionDetected.identity))
        throw new Error(`Invalid visionDetected metadata for ${id}/${alias}`)
      if (model.reasoningDetected !== undefined && (!model.reasoningDetected || typeof model.reasoningDetected !== "object" || Array.isArray(model.reasoningDetected)
        || Object.keys(model.reasoningDetected).some((key) => key !== "source") || typeof model.reasoningDetected.source !== "string" || !/^[\w .:/()-]{1,80}$/.test(model.reasoningDetected.source)))
        throw new Error(`Invalid reasoningDetected metadata for ${id}/${alias}; NurelCode records what showed the model thinks`)
      if (model.contextFrom !== undefined && (typeof model.contextFrom !== "string" || !/^[\w .:/(),-]{1,80}$/.test(model.contextFrom)))
        throw new Error(`Invalid contextFrom for ${id}/${alias}; NurelCode records where the context was read`)
      // What the server runs under this name (src/model-identity.js), and the names a gateway model had before a rename.
      const served = model.served
      if (served !== undefined && (!served || typeof served !== "object" || Array.isArray(served) || Object.keys(served).some((key) => !["identity", "family", "thinks", "vision", "replaced"].includes(key))
        || served.identity !== undefined && (typeof served.identity !== "string" || !served.identity || served.identity.length > 200 || /\p{C}/u.test(served.identity))
        || served.family !== undefined && (typeof served.family !== "string" || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(served.family))
        || ["thinks", "vision"].some((key) => served[key] !== undefined && typeof served[key] !== "boolean")
        || served.replaced !== undefined && (typeof served.replaced !== "string" || !served.replaced || served.replaced.length > 200 || /\p{C}/u.test(served.replaced))))
        throw new Error(`Invalid served record for ${id}/${alias}; model sync records what the server runs`)
      if (model.formerly !== undefined && (!Array.isArray(model.formerly) || !model.formerly.length || model.formerly.length > 4
        || model.formerly.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(name))))
        throw new Error(`Invalid formerly for ${id}/${alias}; model sync records the names a renamed model had`)
      if (model.body !== undefined && (!model.body || typeof model.body !== "object" || Array.isArray(model.body)))
        throw new Error(`Model ${id}/${alias} body must be an object of request fields`)
      if (model.id !== null && (typeof model.id !== "string" || !model.id.trim()))
        throw new Error(`Model ${id}/${alias} needs an upstream id (or null before discovery)`)
      for (const limit of ["context", "output"])
        if (model[limit] !== undefined && (!Number.isSafeInteger(model[limit]) || model[limit] <= 0))
          throw new Error(`Invalid ${limit} for ${id}/${alias}`)
      if (model.contextMode !== undefined && !["auto", "manual"].includes(model.contextMode))
        throw new Error(`Invalid contextMode for ${id}/${alias}`)
      if (model.outputMode !== undefined && !["manual", "server"].includes(model.outputMode))
        throw new Error(`Invalid outputMode for ${id}/${alias}`)
      if (model.outputMode === "server" && !["openai-compatible", "ollama", "nurel"].includes(provider.kind))
        throw new Error(`Server output mode requires a local-compatible chat provider: ${id}/${alias}`)
      if (model.serverOutput !== undefined && model.serverOutput !== null && (!Number.isSafeInteger(model.serverOutput) || model.serverOutput < -1))
        throw new Error(`Invalid serverOutput for ${id}/${alias}`)
      if (model.slot !== undefined && (provider.kind !== "openai-compatible" || provider.contextSource !== "llama.cpp" || !Number.isSafeInteger(model.slot) || model.slot < 0 || model.slot >= (provider.parallelSlots ?? 0)))
        throw new Error(`Invalid slot for ${id}/${alias}; configure the llama.cpp parallelSlots count`)
    }
  }
  // Main talks and calls tools in every session: a launch cannot build its configuration otherwise.
  const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
  if (main && (main.model.tools !== true || main.provider.kind === "openai-images"))
    throw new Error(`Main's model ${registry.main} must support chat and tool calling (tools: true); choose another with nurelcode model select`)
  for (const role of Object.keys(registry.effort ?? {}))
    if (role !== "nurel" && !Object.hasOwn(registry.specialists, role)) throw new Error(`Unknown effort target: ${role}`)
  for (const [id, specialist] of Object.entries(registry.specialists)) {
    requireName(id)
    if (id === "nurel") throw new Error("nurel is reserved for the coordinator")
    if (id === "council") throw new Error("council is reserved for council members' cold sessions; rename that agent")
    if (!["agent", "text", "vision", "image"].includes(specialist.kind))
      throw new Error(`Unknown specialist kind for ${id}`)
    if (typeof specialist.enabled !== "boolean") throw new Error(`${id} needs a boolean enabled flag`)
    if (specialist.optional !== undefined && typeof specialist.optional !== "boolean")
      throw new Error(`Invalid optional for ${id}; use true or false`)
    if (specialist.background !== undefined && (typeof specialist.background !== "boolean" || specialist.kind !== "agent"))
      throw new Error(`Invalid background for ${id}; only native agents support background tasks`)
    if (specialist.steps !== undefined && (specialist.kind !== "agent" || !Number.isSafeInteger(specialist.steps) || specialist.steps <= 0))
      throw new Error(`Invalid steps for ${id}; use a positive integer for a native agent`)
    for (const key of ["description", "prompt"])
      if (specialist[key] !== undefined && typeof specialist[key] !== "string") throw new Error(`Invalid ${key} for ${id}`)
    if (specialist.model !== null) resolveModel(registry, specialist.model, false)
    if (specialist.enabled) resolveSpecialist(registry, id)
  }
  validateTeam(registry)
  validateCouncil(registry)
  validateMachine(registry.machine)
  validateProjects(registry.projects)
  if (registry.defaultAgent !== undefined && registry.defaultAgent !== "nurel") {
    const item = registry.specialists[registry.defaultAgent]
    if (!item?.enabled || item.kind !== "agent") throw new Error("defaultAgent must be nurel or an enabled native agent; select nurel before disabling the selected agent")
    if (item.role === "coder") throw new Error(`defaultAgent cannot be a coder (${registry.defaultAgent}); coders run as team tasks started by the nurel coordinator`)
  }
  for (const reference of new Set([registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.kind === "agent").map((item) => item.model)].filter((item) => item !== null))) {
    const selected = resolveModel(registry, reference, false)
    compactionInput(registry, selected.model, selected.provider)
  }
  return registry
}

/**
 * Every model the registry names, as provider/alias.
 * @param {{ providers?: Record<string, { models?: Record<string, unknown> }> } | undefined} registry
 */
export function registryModels(registry) {
  return new Set(Object.entries(registry?.providers ?? {}).flatMap(([id, provider]) => Object.keys(provider.models ?? {}).map((alias) => `${id}/${alias}`)))
}

export function resolveModel(registry, reference, requireID = true) {
  if (typeof reference !== "string") throw new Error("A provider/model alias must be selected")
  const split = reference.indexOf("/")
  const providerID = reference.slice(0, split)
  const alias = reference.slice(split + 1)
  const provider = Object.hasOwn(registry.providers, providerID) ? registry.providers[providerID] : undefined
  const model = provider && Object.hasOwn(provider.models, alias) ? provider.models[alias] : undefined
  if (split < 1 || !model) throw new Error(`Unknown model alias: ${reference}`)
  if (requireID && !model.id)
    throw new Error(`${reference} has no upstream model ID. Discover models or set its id in the registry.`)
  return { providerID, alias, provider, model }
}

export function outputPolicy(model) {
  if (Number.isSafeInteger(model.generation?.maxOutputTokens)) return { output: model.generation.maxOutputTokens, outputSource: "Configured generation cap" }
  if (model.outputMode !== "server") return { output: model.output ?? 8192, outputSource: "Configured client cap" }
  return {
    output: model.serverOutput === -1 ? "unlimited" : model.serverOutput ?? "server-default",
    outputSource: "Server default; no client generation cap",
  }
}

// Local labels override discovery. A role describes work, never permissions or image support.
const CREATIVE = Object.freeze(["creative", "frontend", "ui", "ux", "ui-ux", "visual-design", "animation"])

export function modelStrengths(selected) {
  const model = selected.model
  if (model.strengths) return model.strengths
  const serving = model.gateway?.serves
  const labels = serving && Object.values(selected.provider.models).find((entry) => entry.id === serving)?.strengths
  return labels ?? model.gateway?.strengths ?? (model.gateway?.role === "creative" ? CREATIVE : [])
}

export function creativeModel(selected) {
  return selected.model.gateway?.role === "creative" || modelStrengths(selected).includes("creative")
}

// What the user says a model is good for (nurelcode model strengths), as main reads it beside
// each agent and council member on the model: "good for: council, ideation". Takes a model or
// anything else carrying its strengths, such as a team roster entry.
export function goodFor(model) {
  const tags = model.provider && model.model ? modelStrengths(model) : model.strengths ?? []
  return tags.length ? `good for: ${tags.join(", ")}` : ""
}

export function setMainModelID(registry, id) {
  const main = resolveModel(registry, registry.main, false)
  const previous = main.model.id
  // Slot aliases share one loaded upstream model, but keep independent limits.
  for (const model of Object.values(main.provider.models)) {
    if (model === main.model || (main.model.slot !== undefined && model.slot !== undefined && model.id === previous))
      model.id = id
  }
}

export function modelOptions(model) {
  const sampling = Object.fromEntries(Object.entries({ temperature: "temperature", topP: "top_p", topK: "top_k", minP: "min_p" })
    .filter(([key]) => model.generation?.sampling?.[key] !== undefined).map(([key, field]) => [field, model.generation.sampling[key]]))
  return { ...(model.body ?? {}), ...sampling, ...(model.slot !== undefined ? { id_slot: model.slot, cache_prompt: true } : {}) }
}

/**
 * The OpenRouter request fields a model's requests carry: provider, its provider routing (the
 * provider's routing with the model's own laid over it field by field), and models, the model first
 * and then its fallbacks, which OpenRouter tries in turn when one fails. Nothing for another kind.
 */
export function routingOptions(provider, model) {
  if (provider.kind !== "openrouter") return {}
  const routing = { ...provider.routing, ...model.routing }
  return { ...(Object.keys(routing).length ? { provider: routing } : {}), ...(model.fallbacks ? { models: [model.id, ...model.fallbacks] } : {}) }
}

// OpenRouter's provider routing fields NurelCode sets (https://openrouter.ai/docs/features/provider-routing).
export const ROUTING_FIELDS = ["order", "only", "ignore", "allow_fallbacks", "sort", "data_collection", "zdr", "max_price"]
export const ROUTING_SORTS = ["price", "throughput", "latency"]

// A routing object (routingOptions), on an openrouter provider or one of its models (name).
function validateRouting(name, routing, kind) {
  if (routing === undefined) return
  const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
  if (kind !== "openrouter") throw new Error(`Invalid routing for ${name}; provider routing is OpenRouter's, so only an openrouter provider and its models take it`)
  if (!plain(routing) || !Object.keys(routing).length || Object.keys(routing).some((key) => !ROUTING_FIELDS.includes(key)))
    throw new Error(`Invalid routing for ${name}; it takes ${ROUTING_FIELDS.join(", ")}`)
  for (const key of ["order", "only", "ignore"])
    if (routing[key] !== undefined && (!Array.isArray(routing[key]) || !routing[key].length || routing[key].length > 32 || new Set(routing[key]).size !== routing[key].length
      || routing[key].some((item) => typeof item !== "string" || !/^[a-z0-9][a-z0-9._/-]{0,63}$/i.test(item))))
      throw new Error(`Invalid routing.${key} for ${name}; use 1-32 distinct provider names such as anthropic or deepinfra/turbo`)
  for (const key of ["allow_fallbacks", "zdr"])
    if (routing[key] !== undefined && typeof routing[key] !== "boolean") throw new Error(`Invalid routing.${key} for ${name}; use true or false`)
  if (routing.sort !== undefined && !ROUTING_SORTS.includes(routing.sort)) throw new Error(`Invalid routing.sort for ${name}; use ${ROUTING_SORTS.join(", ")}`)
  if (routing.data_collection !== undefined && !["allow", "deny"].includes(routing.data_collection)) throw new Error(`Invalid routing.data_collection for ${name}; use allow or deny`)
  if (routing.max_price !== undefined && (!plain(routing.max_price) || !Object.keys(routing.max_price).length
    || Object.entries(routing.max_price).some(([key, value]) => !["prompt", "completion", "request", "image"].includes(key) || !Number.isFinite(value) || value < 0)))
    throw new Error(`Invalid routing.max_price for ${name}; use USD prices of 0 or more for prompt, completion, request or image (per million tokens, per request, per image)`)
}

/**
 * What a model costs, as the runtime's config takes it: USD per million tokens of input, output and
 * prompt-cache reads and writes, from the per-token prices catalog import saved (model.catalog.pricing,
 * OpenRouter's strings). Undefined without a usable prompt and completion price, so the runtime's own
 * default (nothing known) stays.
 */
export function modelCost(model) {
  const pricing = model.catalog?.pricing ?? {}
  const perMillion = (value) => {
    const price = tokenPrice(value)
    // toPrecision drops the float noise of 0.000003 * 1e6 (2.9999999999999996).
    return price === null ? undefined : Number((price * 1000000).toPrecision(12))
  }
  const input = perMillion(pricing.prompt)
  const output = perMillion(pricing.completion)
  if (input === undefined || output === undefined) return undefined
  const read = perMillion(pricing.input_cache_read)
  const write = perMillion(pricing.input_cache_write)
  return { input, output, ...(read === undefined ? {} : { cache_read: read }), ...(write === undefined ? {} : { cache_write: write }) }
}

// A per-token price as OpenRouter writes it (a decimal string), or null when it is missing, invalid,
// negative (a router's "-1" says the price varies) or so small that it read as zero only by underflow.
export function tokenPrice(value) {
  if (typeof value !== "string" || !value.trim() || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null
  const number = Number(value)
  if (number === 0 && /[1-9]/.test(value.split(/[eE]/)[0])) return null
  return Number.isFinite(number) && number >= 0 ? number : null
}

export function resolveSpecialist(registry, id) {
  const specialist = Object.hasOwn(registry.specialists, id ?? "") ? registry.specialists[id] : undefined
  if (!specialist?.enabled) throw new Error(`Specialist ${id} is disabled or unknown`)
  const selected = resolveModel(registry, specialist.model)
  if (specialist.kind === "agent" && selected.model.tools !== true)
    throw new Error(`${id} needs a model with tools: true; use kind: text for a tool-free specialist`)
  if (specialist.kind === "vision" && selected.model.vision !== true)
    throw new Error(`${id} needs a model with vision: true`)
  if (specialist.kind === "image" && !["openai-images", "openrouter"].includes(selected.provider.kind))
    throw new Error(`${id} needs an openai-images or openrouter provider; Ollama chat is not an image generator`)
  if (specialist.kind === "image" && selected.model.image !== true)
    throw new Error(`${id} needs a model with image: true`)
  if (specialist.kind !== "image" && selected.provider.kind === "openai-images")
    throw new Error(`${id} cannot use an image-only provider`)
  return { ...selected, specialist }
}

// The choices each project makes for itself, kept in the registry's projects under the project's key
// (projectKey) and laid over the shared defaults when that project reads it (applyChoices). Paths mirror
// the registry; AGENT, MEMBER and ROLE (nurel or an agent) stand for each name there. absent is what a
// field the registry leaves out means; model marks a provider/alias reference, which follows a rename
// (formerly).
export const CHOICES = [
  { path: "main", model: true },
  { path: "defaultAgent", absent: "nurel" },
  { path: "effort.ROLE", absent: "default" },
  { path: "specialists.AGENT.model", model: true },
  { path: "council.members.MEMBER.model", model: true },
  { path: "council.members.MEMBER.effort", absent: "default" },
]

// The key a project's choices are kept under in projects: its real path, hashed.
export function projectKey(workspace) {
  return createHash("sha256").update(workspace).digest("hex").slice(0, 16)
}

/**
 * The shared defaults (registry without its projects) with one project's choices (entry) laid over
 * them. Each saved choice is taken as saved, else on the alias its model was renamed to, else left out
 * with a notice so the default applies; a combination that does not validate is taken entry by entry,
 * leaving out each that does not fit. applied lists the choices taken, with the value each was taken as.
 */
export function applyChoices(registry, entry) {
  const shared = Object.fromEntries(Object.entries(registry).filter(([key]) => key !== "projects"))
  const problems = []
  const entries = choicePaths(shared).flatMap((choice) => {
    const saved = field(entry, choice.at)
    if (saved === undefined) return []
    const value = choice.model && typeof saved === "string" ? followed(shared, saved) : saved
    const successors = value === undefined ? renamedTo(shared, saved) : []
    if (value === undefined) problems.push(choiceNotice(choice, saved, chosen(shared, choice), successors.length ? `was renamed to more than one model (${successors.join(", ")})` : "is no longer set up"))
    return value === undefined ? [] : [{ ...choice, saved, value }]
  })
  if (!entries.length) return { registry: shared, applied: [], problems }
  const known = slotConflicts(shared)
  const whole = structuredClone(shared)
  for (const item of entries) setChoice(whole, item, item.value)
  if (!unfit(whole, known)) return { registry: whole, applied: entries, problems }
  const kept = entries.reduce((state, item) => {
    const candidate = structuredClone(state.registry)
    setChoice(candidate, item, item.value)
    const problem = unfit(candidate, known)
    if (problem) problems.push(choiceNotice(item, item.saved, chosen(state.registry, item), `cannot be used now (${problem})`))
    return problem ? state : { registry: candidate, applied: [...state.applied, item] }
  }, { registry: structuredClone(shared), applied: [] })
  return { ...kept, problems }
}

/**
 * Splits a change made on a project's view (view: readProject's workspace, key, shared, entry, registry
 * and applied) into the shared registry it saves, with the project's choices (entry) in its projects.
 * Every field but a choice is shared, except projects, which a change never edits. A choice the change
 * left alone keeps the project's entry (on its model's new name). A changed one is the project's, unless
 * scope makes it the default for every project (its path in defaults) or the shared registry has none
 * yet (a new agent or member, no main yet): then it is shared and the project's entry goes. When a
 * definition changed with them leaves the defaults unusable (an agent's new role needing its new slot,
 * the selected agent removed), the choices this change made are the defaults too; the project's earlier
 * choices never are.
 */
export function splitChoices(view, after, scope) {
  const before = new Map(choicePaths(view.registry).map((choice) => [choice.key, chosen(view.registry, choice)]))
  const defaults = new Map(choicePaths(view.shared).map((choice) => [choice.key, chosen(view.shared, choice)]))
  const applied = new Map(view.applied.map((item) => [item.key, item.value]))
  const split = (promote) => {
    const shared = Object.fromEntries(Object.entries(structuredClone(after)).filter(([key]) => key !== "projects"))
    const entry = {}
    for (const choice of choicePaths(after)) {
      const value = chosen(after, choice)
      const changed = before.get(choice.key) !== value || !before.has(choice.key)
      if (scope.defaults?.includes(choice.key) || changed && (promote || !defaults.has(choice.key) || defaults.get(choice.key) === null)) continue
      setChoice(shared, choice, defaults.get(choice.key))
      const saved = field(view.entry, choice.at)
      if (!changed && saved !== undefined) putField(entry, choice.at, applied.has(choice.key) ? value : saved)
      if (changed && value !== defaults.get(choice.key)) putField(entry, choice.at, value)
    }
    const projects = currentProjects({ ...view.shared.projects, [view.key]: { workspace: view.workspace, ...entry } }, shared)
    // A field set back to its default sits where it was, so the file reads as before for every other project.
    return { shared: inOrder(projects ? { ...shared, projects } : shared, view.shared), entry }
  }
  const kept = split(false)
  return unfit(kept.shared, []) ? split(true) : kept
}

// Each project's choices for what registry still has: one for an agent or council member it no longer
// has goes, so one added again later under that name starts on the default; an entry left with no
// choice goes, and projects with its last entry.
function currentProjects(projects, registry) {
  const entries = Object.entries(projects ?? {}).map(([key, entry]) => {
    const kept = { workspace: entry.workspace }
    for (const choice of choicePaths(registry).filter((item) => field(entry, item.at) !== undefined)) putField(kept, choice.at, field(entry, choice.at))
    return [key, kept]
  }).filter(([, entry]) => Object.keys(entry).length > 1)
  return entries.length ? Object.fromEntries(entries) : undefined
}

/**
 * Every model a choice in force is on: registry's own main, agents and council members, and each
 * project's in projects, as { reference, key (its path, CHOICES), project (its projects key, or undefined
 * for registry's own) }. reference is the alias the choice is on now, as a project's view resolves it
 * (a saved name a rename left behind is its successor's). A change on a project's view (updateRegistry)
 * finds the defaults that project's own choices hide under its own key, so every choice in force is
 * listed, and a default the project follows is listed once, as its own.
 */
export function choiceUsers(registry) {
  const names = (source) => choicePaths(source).filter((choice) => choice.model).flatMap((choice) => {
    const reference = field(source, choice.at)
    const current = typeof reference === "string" ? followed(registry, reference) : undefined
    return current ? [{ reference: current, key: choice.key }] : []
  })
  return [...names(registry), ...Object.entries(registry.projects ?? {}).flatMap(([project, entry]) => names(entry).map((use) => ({ ...use, project })))]
}

// Each choice registry has a field for, with the path it is at and that path as one key.
function choicePaths(registry) {
  const agents = Object.keys(registry.specialists ?? {})
  const names = { AGENT: agents, ROLE: ["nurel", ...agents], MEMBER: Object.keys(registry.council?.members ?? {}) }
  return CHOICES.flatMap((choice) => {
    const parts = choice.path.split(".")
    const slot = parts.findIndex((part) => Object.hasOwn(names, part))
    return (slot < 0 ? [parts] : names[parts[slot]].map((name) => parts.with(slot, name))).map((at) => ({ ...choice, at, key: at.join(".") }))
  })
}

function field(object, at) {
  return at.reduce((value, key) => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined, object)
}

function putField(object, at, value) {
  const parent = at.slice(0, -1).reduce((item, key) => item[key] ??= {}, object)
  if (value === undefined) {
    delete parent[at.at(-1)]
    return
  }
  parent[at.at(-1)] = value
}

// What a choice is in registry: a field it leaves out is its absent value.
function chosen(registry, choice) {
  const value = field(registry, choice.at)
  return value === undefined ? choice.absent : value
}

function setChoice(registry, choice, value) {
  putField(registry, choice.at, value === choice.absent ? undefined : value)
  if (registry.effort && !Object.keys(registry.effort).length) delete registry.effort
}

// The defaults (shared) a project's view hides with choices of its own, laid out as a project's entry.
function hiddenDefaults(shared, view) {
  const entry = {}
  for (const choice of choicePaths(shared).filter((item) => chosen(shared, item) !== chosen(view, item))) putField(entry, choice.at, chosen(shared, choice))
  return entry
}

// value with its objects' keys in reference's order, the keys reference lacks after them.
function inOrder(value, reference) {
  const plain = (item) => item !== null && typeof item === "object" && !Array.isArray(item)
  if (!plain(value) || !plain(reference)) return value
  const keys = [...Object.keys(reference).filter((key) => Object.hasOwn(value, key)), ...Object.keys(value).filter((key) => !Object.hasOwn(reference, key))]
  return Object.fromEntries(keys.map((key) => [key, inOrder(value[key], reference[key])]))
}

// reference as it is set up now: itself, or the one alias of its provider that was once named so. None
// when it is gone, or when several claim the name (which one the user meant is theirs to say).
function followed(registry, reference) {
  const split = reference.indexOf("/")
  const provider = split > 0 && Object.hasOwn(registry.providers, reference.slice(0, split)) ? registry.providers[reference.slice(0, split)] : undefined
  if (provider && Object.hasOwn(provider.models, reference.slice(split + 1))) return reference
  const successors = renamedTo(registry, reference)
  return successors.length === 1 ? successors[0] : undefined
}

// The aliases of reference's provider that were once named as reference is.
function renamedTo(registry, reference) {
  const split = reference.indexOf("/")
  const provider = split > 0 && Object.hasOwn(registry.providers, reference.slice(0, split)) ? registry.providers[reference.slice(0, split)] : undefined
  return Object.keys(provider?.models ?? {}).filter((name) => provider.models[name].formerly?.includes(reference.slice(split + 1))).map((name) => `${reference.slice(0, split)}/${name}`)
}

// Why registry could not be saved or launched, beside the slot conflicts its shared registry had already.
function unfit(registry, known) {
  try {
    validateRegistry(registry)
  } catch (error) {
    return error.message
  }
  return slotConflicts(registry).find((conflict) => !known.includes(conflict))
}

function choiceLabel(choice) {
  const [first, name, member] = choice.at
  const owner = first === "main" || name === "nurel" ? "Main's" : first === "council" ? `Council member ${member}'s` : `${name}'s`
  return first === "defaultAgent" ? "The selected agent" : `${owner} ${choice.at.at(-1) === "effort" || first === "effort" ? "effort" : "model"}`
}

// The label as it reads inside a sentence: "main's model", "the selected agent".
function choiceName(choice) {
  return choiceLabel(choice).replace(/^(Main|The|Council)/, (word) => word.toLowerCase())
}

function choiceNotice(choice, saved, fallback, reason) {
  return `${choiceLabel(choice)} for this project, ${saved}, ${reason}; it uses the default, ${fallback ?? "none"}, until you choose again`
}

/**
 * Every registry change re-reads the file under a cross-process lock and applies only its own edit, so
 * a slow command (network discovery, context reads, setup) never overwrites a change another process
 * saved meanwhile. Keep network work outside change; a change that throws leaves the file untouched.
 * scope says whose change it is: { workspace } runs change on that project's view, with every other
 * choice in force in its projects (choiceUsers), and keeps the choices it makes there (splitChoices),
 * with defaults naming choices it makes every project's default instead (the CLI's --default); it is
 * refused when it would leave another project's choice unusable. { machine: true } runs change on the
 * shared registry, as setup, model sync and the facts a launch records do. A change never edits
 * projects. Resolves the registry as change left it.
 */
export async function updateRegistry(filename, change, scope) {
  if (scope?.machine !== true && typeof scope?.workspace !== "string") throw new Error("updateRegistry needs a scope: { workspace } for a project's change, { machine: true } for every project's")
  return withLock(`${filename}.lock`, async () => {
    if (scope.workspace === undefined) {
      // A change reads the registry itself, never a backup a session runs on: one that cannot be used is refused.
      const shared = scope.keepProjects ? await readShared(filename) : await withLiveProjects(await readShared(filename))
      const updated = await change(structuredClone(shared))
      await saveRegistry(filename, Object.fromEntries(Object.entries({ ...updated, projects: currentProjects(shared.projects, updated) }).filter(([, value]) => value !== undefined)))
      return updated
    }
    const read = await readProject(filename, scope.workspace)
    const view = { ...read, shared: await withLiveProjects(read.shared, read.key) }
    const updated = await change({ ...structuredClone(view.registry), projects: { ...structuredClone(view.shared.projects), [view.key]: { workspace: view.workspace, ...hiddenDefaults(view.shared, view.registry) } } })
    // The project's own view must launch as well as the shared registry.
    const problem = unfit(updated, [])
    if (problem) throw new Error(problem)
    const split = splitChoices(view, updated, scope)
    // Defaults that even this change's own choices cannot keep usable (a model the default main is on
    // removed) wait until they are chosen anew.
    const unusable = unfit(split.shared, [])
    if (unusable) throw new Error(`${unusable}, for every project without a choice of its own. Choose their defaults first (nurelcode model select, agent select, agent update --model or effort set, each with --default), then make this change`)
    const broken = otherProjects(view, split.shared)
    if (broken) throw new Error(broken)
    await saveRegistry(filename, split.shared)
    return Object.fromEntries(Object.entries(updated).filter(([key]) => key !== "projects"))
  }, { timeoutMs: 15000 })
}

// registry without the choices of projects whose folder is gone (deleted, or moved away), which no one
// can run or choose for again: they never hold a change up, and the write leaves them out. Only a
// folder that is surely missing (ENOENT) goes; one that cannot be read now keeps its choices. keep: the
// key of the project writing, kept whether its folder exists or not.
async function withLiveProjects(registry, keep) {
  const entries = await Promise.all(Object.entries(registry.projects ?? {}).map(async ([key, entry]) =>
    key === keep || await stat(entry.workspace).then(() => true, (error) => error.code !== "ENOENT") ? [[key, entry]] : []))
  const projects = Object.fromEntries(entries.flat())
  return Object.fromEntries(Object.entries({ ...registry, projects: Object.keys(projects).length ? projects : undefined }).filter(([, value]) => value !== undefined))
}

// Why next would take a choice from another project than view's, or undefined: each choice another project
// made that applied before applies after as it was, on the same alias running the same upstream model,
// unless the change removed what it was for (its agent or member, or its model: that project then uses
// the default, and says so).
function otherProjects(view, next) {
  const targets = new Set(choicePaths(next).map((choice) => choice.key))
  // What a choice runs in registry: its value, and for a model the upstream id its alias names there.
  const runs = (registry, item, value) => item.model && typeof value === "string" ? `${value}\u0000${field(registry.providers, [value.slice(0, value.indexOf("/")), "models", value.slice(value.indexOf("/") + 1), "id"])}` : value
  const broken = Object.entries(view.shared.projects ?? {}).filter(([key]) => key !== view.key).flatMap(([, entry]) => {
    const after = new Map(applyChoices(next, entry).applied.map((item) => [item.key, item.value]))
    return applyChoices(view.shared, entry).applied.filter((item) => targets.has(item.key) && runs(next, item, after.get(item.key)) !== runs(view.shared, item, item.value)
      && !(item.model && followed(next, item.saved) === undefined)).map((item) => ({ item, entry, replaced: after.get(item.key) === item.value }))
  })[0]
  if (!broken) return undefined
  const folder = broken.entry.workspace
  return `${folder} chose ${broken.item.value} as ${choiceName(broken.item)}, which this change would ${broken.replaced ? "put on another upstream model" : "leave unusable"} there; change that choice in ${folder} first (nurelcode --workspace ${folder} list shows its choices)`
}

// A copy of the registry as it is now, under backups/ beside it, named for the change about to
// replace it. Call it inside updateRegistry's change, so the copy is the file that change read.
// Only its newest KEEP_BACKUPS backups are kept (by when they were made): every sync and setup change
// makes one. Files there it did not make are left alone, and one that cannot be pruned stays.
export async function backupRegistry(filename, reason, at = Date.now()) {
  const directory = path.join(path.dirname(filename), "backups")
  const stamp = new Date(at)
  const pad = (value, width = 2) => String(value).padStart(width, "0")
  const prefix = `${path.basename(filename, ".json")}-before-`
  const target = path.join(directory, `${prefix}${reason}-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}-${pad(stamp.getMilliseconds(), 3)}.json`)
  await mkdir(directory, { recursive: true })
  await writeFile(target, await readFile(filename), { mode: 0o600, flag: "wx" })
  const made = await Promise.all((await readdir(directory).catch(() => [])).filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
    .map((name) => stat(path.join(directory, name)).then((info) => ({ file: path.join(directory, name), at: info.mtimeMs }), () => undefined)))
  await Promise.all(made.filter(Boolean).toSorted((a, b) => b.at - a.at).slice(KEEP_BACKUPS).filter((backup) => backup.file !== target)
    .map((backup) => rm(backup.file, { force: true }).catch(() => undefined)))
  return target
}
const KEEP_BACKUPS = 50

export async function saveRegistry(filename, registry) {
  validateRegistry(registry)
  // Refuse to persist a conflicting layout, but keep loading one so CLI commands can repair it.
  const conflict = slotConflicts(registry)[0]
  if (conflict) throw new Error(conflict)
  await mkdir(path.dirname(filename), { recursive: true })
  const temporary = `${filename}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 })
    .then(() => rename(temporary, filename))
    .catch(async (error) => { await rm(temporary, { force: true }); throw error })
}

// Background work must never run on the coordinator's pinned slot, and two
// background roles cannot share one: either case evicts a cached conversation.
// Slots belong to a server, not to a provider name: two provider entries can
// point at the same llama.cpp instance.
export function slotConflicts(registry) {
  // Without a main model there is no main slot to keep free.
  const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
  const assigned = new Map()
  const team = codingTeam(registry)
  return Object.entries(registry.specialists).flatMap(([id, specialist]) => {
    // Coders always run as background tasks, so they follow the same lane rules.
    const coder = specialist.kind === "agent" && specialist.role === "coder"
    if (!specialist.enabled || !needsLane(registry, specialist) || specialist.model === null) return []
    const label = coder ? "Coder" : specialist.background ? "Background agent" : "Reviewer"
    const selected = resolveModel(registry, specialist.model, false)
    const server = physicalKey(selected.provider.baseURL)
    const host = new URL(selected.provider.baseURL).host
    if (main?.model.slot !== undefined && server === physicalKey(main.provider.baseURL) && (selected.model.slot === undefined || selected.model.slot === main.model.slot))
      return [`${label} ${id} would share main slot ${main.model.slot} on ${host}; run nurelcode slots configure --agent ${id}, or select a different destination`]
    // An unpinned main model lets the server pick any slot, including a coder's.
    if (main && (coder || team) && main.model.slot === undefined && selected.model.slot !== undefined && server === physicalKey(main.provider.baseURL))
      return [`Coder ${id} uses slot ${selected.model.slot} on ${host}, but the main model there has no slot; pin the main model first with nurelcode slots configure`]
    if (selected.model.slot === undefined) return []
    // Coders on one slot take turns through the team scheduler; reviewers keep their own slot.
    const other = assigned.get(`${server}#${selected.model.slot}`)
    if (!other) assigned.set(`${server}#${selected.model.slot}`, { id, coder })
    return other && !(other.coder && coder) ? [`Background agents ${other.id} and ${id} both use slot ${selected.model.slot} on ${host}; assign different --agent-slot values`] : []
  })
}

// Each project's own choices (CHOICES), under its key (projectKey) with the folder it is for. Only their
// shape is checked here: a choice naming what is no longer set up stays saved, and the project's view
// says so and uses the default (applyChoices).
function validateProjects(projects) {
  if (projects === undefined) return
  const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
  const words = (value) => plain(value) && Object.entries(value).every(([name, item]) => /^[a-z][a-z0-9-]{0,47}$/.test(name) && typeof item === "string")
  if (!plain(projects)) throw new Error("projects must map each project's key to its choices")
  for (const [key, entry] of Object.entries(projects)) {
    if (!/^[0-9a-f]{16}$/.test(key)) throw new Error(`Invalid project key ${key}; NurelCode keeps each project under its folder's hash`)
    if (!plain(entry) || Object.keys(entry).some((name) => !["workspace", "main", "defaultAgent", "effort", "specialists", "council"].includes(name)))
      throw new Error(`projects.${key} takes only workspace and the project's choices: main, defaultAgent, effort, specialists and council`)
    if (typeof entry.workspace !== "string" || !path.isAbsolute(entry.workspace)) throw new Error(`projects.${key} needs the absolute path of its project folder as workspace`)
    if (entry.main !== undefined && entry.main !== null && typeof entry.main !== "string" || entry.defaultAgent !== undefined && typeof entry.defaultAgent !== "string"
      || entry.effort !== undefined && !words(entry.effort)
      || entry.specialists !== undefined && !(plain(entry.specialists) && Object.values(entry.specialists).every((item) => plain(item) && Object.keys(item).every((name) => name === "model") && (item.model === null || typeof item.model === "string")))
      || entry.council !== undefined && !(plain(entry.council) && Object.keys(entry.council).every((name) => name === "members") && plain(entry.council.members)
        && Object.values(entry.council.members).every((member) => plain(member) && Object.entries(member).every(([name, item]) => ["model", "effort"].includes(name) && typeof item === "string"))))
      throw new Error(`Invalid choices in projects.${key}; each is a provider/alias model, an agent name or an effort level`)
  }
}

export const AGENT_COLORS = ["primary", "secondary", "accent", "success", "warning", "error", "info"]

// How the sidebar draws an agent: a short glyph and a theme color (or #rrggbb), for nurel and
// any configured specialist, and the avatar each coder and code reviewer wears by default.
function validateAppearance(registry) {
  if (registry.appearance === undefined) return
  if (!registry.appearance || typeof registry.appearance !== "object" || Array.isArray(registry.appearance)) throw new Error("appearance must map agent names to { icon, color, avatar }")
  for (const [name, look] of Object.entries(registry.appearance)) {
    if (name !== "nurel" && !ROLE_LOOKS.includes(name) && !Object.hasOwn(registry.specialists, name)) throw new Error(`appearance names ${name}, which is not an agent`)
    if (!look || typeof look !== "object" || Array.isArray(look) || Object.keys(look).some((key) => !["icon", "color", "avatar"].includes(key)))
      throw new Error(`appearance.${name} takes only icon, color and avatar`)
    if (ROLE_LOOKS.includes(name) && Object.keys(look).some((key) => key !== "avatar")) throw new Error(`appearance.${name} takes only an avatar`)
    if (look.icon !== undefined && (typeof look.icon !== "string" || !/^[^\p{C}\s]{1,2}$/u.test(look.icon)))
      throw new Error(`appearance.${name}.icon must be one or two visible characters`)
    if (look.avatar !== undefined && (typeof look.avatar !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(look.avatar)))
      throw new Error(`appearance.${name}.avatar must be a pack or avatar file name: lowercase letters, digits and hyphens`)
    if (look.color !== undefined && !AGENT_COLORS.includes(look.color) && !/^#[0-9a-f]{6}$/i.test(look.color))
      throw new Error(`appearance.${name}.color must be one of ${AGENT_COLORS.join(", ")} or #rrggbb`)
  }
}

// Agents that run beside the main conversation need a lane of their own: background agents,
// coders, and in a coding team every reviewer, since the team runs each review as its own
// actor. A chat agent (role primary) talks in the main session, on the main lane.
export function needsLane(registry, specialist) {
  if (specialist.kind !== "agent" || specialist.role === "primary") return false
  return Boolean(specialist.background) || specialist.role === "coder" || codingTeam(registry)
}

function codingTeam(registry) {
  return Object.values(registry.specialists).some((item) => item.enabled && item.kind === "agent" && item.role === "coder")
}

// The physical server: one llama.cpp slot is the same resource under any URL path.
export function physicalKey(baseURL) {
  const url = new URL(baseURL)
  return `${url.hostname.toLowerCase()}:${url.port || (url.protocol === "https:" ? "443" : "80")}`
}

// OpenRouter routes independent requests; its hostname is not a shared model slot.
// Explicit local context/slot configuration keeps the physical reservation rules.
export function isOpenRouterGateway(provider, model) {
  return provider.kind === "openrouter" && provider.contextSource !== "llama.cpp" && model.slot === undefined
}

export function serverKey(baseURL) {
  const url = new URL(baseURL)
  return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`
}

function requireName(name) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name)) throw new Error(`Invalid name: ${name}; use lowercase letters, digits, hyphens`)
}

// A nurel gateway places every request itself (src/nurel-connect.js): its provider names the
// gateway's /v1 and the variable holding the person's key, and nothing pins a slot or reads a
// server's context there. Its models carry what the connect document said about them.
function validateGateway(id, provider) {
  if (new URL(provider.baseURL).pathname.replace(/\/+$/, "") !== "/v1") throw new Error(`Invalid baseURL for ${id}; a nurel gateway is reached at its /v1, such as http://HOST:8088/v1`)
  if (!provider.apiKeyEnv) throw new Error(`${id} is a nurel gateway and needs apiKeyEnv, the variable holding your key; save the key with nurelcode key set NAME`)
  for (const key of ["contextSource", "parallelSlots"])
    if (provider[key] !== undefined) throw new Error(`${id} is a nurel gateway, which places requests itself; remove its ${key}`)
  if (provider.gateway !== undefined && (!provider.gateway || typeof provider.gateway !== "object" || Array.isArray(provider.gateway)
    || Object.keys(provider.gateway).some((key) => !["id", "name"].includes(key)) || !["id", "name"].every((key) => provider.gateway[key] === undefined || typeof provider.gateway[key] === "string")))
    throw new Error(`Invalid gateway for ${id}; it records the gateway's id and name`)
  for (const [alias, model] of Object.entries(provider.models)) {
    if (model.slot !== undefined) throw new Error(`${id}/${alias} is on a nurel gateway, which places requests itself; remove its slot`)
    const gateway = model.gateway
    if (gateway === undefined) continue
    // answered: the rev of the response that named the model serving a role (src/nurel-connect.js roleServing).
    // continuity: the server-side thinking continuity the gateway advertises (src/nurel-connect.js CONTINUITY_CAP).
    // thinking: the offer's thinking policy from the connect thinking view (src/nurel-connect.js THINKING_VIEW).
    // images: whether a role's answering model takes images now (src/nurel-connect.js roleImages).
    if (!gateway || typeof gateway !== "object" || Array.isArray(gateway) || Object.keys(gateway).some((key) => !["role", "serves", "state", "answered", "streams", "reasoning", "continuity", "thinking", "images", "strengths"].includes(key))
      || (gateway.images !== undefined && (gateway.role === undefined || !["serving", "other", "none"].includes(gateway.images)))
      || (gateway.thinking !== undefined && !thinkingPolicy(gateway.thinking))
      || (gateway.reasoning !== undefined && gateway.reasoning !== true)
      || (gateway.continuity !== undefined && (!gateway.continuity || typeof gateway.continuity !== "object" || Array.isArray(gateway.continuity)
        || Object.keys(gateway.continuity).some((key) => !["mode", "version"].includes(key)) || typeof gateway.continuity.mode !== "string" || !Number.isSafeInteger(gateway.continuity.version)))
      || (gateway.answered !== undefined && (!Number.isSafeInteger(gateway.answered) || gateway.answered < 0 || gateway.role === undefined || gateway.serves === undefined))
      || !["ready", "busy", "loading", "standby", "offline"].includes(gateway.state) || !Number.isSafeInteger(gateway.streams) || gateway.streams < 1 || gateway.streams > 16
      || (gateway.role !== undefined && (typeof gateway.role !== "string" || model.id !== `@${gateway.role}`)) || (gateway.serves !== undefined && typeof gateway.serves !== "string"))
      throw new Error(`Invalid gateway settings for ${id}/${alias}; model sync records them from the gateway's connect document`)
  }
}

// A gateway offer's thinking policy as model sync keeps it: the modes and scopes as words, the
// ceilings and defaults as positive token, fold and second counts, and the progress period.
function thinkingPolicy(value) {
  const words = (list) => Array.isArray(list) && list.every((item) => typeof item === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(item))
  const counts = (object, keys, extra = []) => object === undefined || object && typeof object === "object" && !Array.isArray(object) && Object.entries(object)
    .every(([key, item]) => keys.includes(key) ? Number.isSafeInteger(item) && item > 0 : extra.includes(key) && typeof item === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(item))
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => ["version", "modes", "defaultMode", "scopes", "ceilings", "defaults", "progress"].includes(key))
    && words(value.modes) && value.modes.length > 0 && (value.scopes === undefined || words(value.scopes)) && (value.defaultMode === undefined || words([value.defaultMode]))
    && (value.version === undefined || Number.isSafeInteger(value.version) && value.version > 0) && (value.progress === undefined || Number.isFinite(value.progress) && value.progress > 0)
    && counts(value.ceilings, ["budget", "folds", "wall", "answer"]) && counts(value.defaults, ["budget", "folds", "wall"], ["scope", "loop"])
}

/**
 * Moves what uses a model from key `from` to key `to` on one provider (a gateway alias renamed): main,
 * the agents and the council members on it follow. Changes registry in place; give it a copy.
 */
export function moveReferences(registry, providerID, from, to) {
  const follow = (reference) => reference === `${providerID}/${from}` ? `${providerID}/${to}` : reference
  registry.main = follow(registry.main)
  for (const item of Object.values(registry.specialists)) item.model = follow(item.model)
  for (const member of Object.values(registry.council?.members ?? {})) member.model = follow(member.model)
}

// A model's family: its name without path, file suffix, tag or version numbers, so ornith,
// ornith-1.5 and ornith-v2 are one family. Strengths and successor matching follow it.
export function modelFamily(id) {
  return id.split("/").at(-1).replace(/\.gguf$/i, "").replace(/:latest$/, "").toLowerCase()
    .replace(/v?\d+(?:\.\d+)*/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
}

export async function forgetProject(filename, workspace) {
  return withLock(filename + ".lock", async () => {
    const shared = await readShared(filename)
    const key = projectKey(workspace)
    if (shared.projects?.[key]?.workspace !== workspace) return
    delete shared.projects[key]
    if (!Object.keys(shared.projects).length) delete shared.projects
    await saveRegistry(filename, shared)
  })
}
