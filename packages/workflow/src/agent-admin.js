import { loadRegistry, projectChoices, updateRegistry, resolveModel, physicalKey, validateRegistry } from "./registry.js"
import { keyReady } from "./keys.js"
import { addAgent, updateAgent, removeAgent, selectModel, unusedName } from "./agents.js"
import { agentRole } from "./team-config.js"
import { placeAgent, slotHolders } from "./slots.js"
import { councilMembers, councilNameProblem, councilSettings } from "./council-config.js"
import { discover, inspectOllama, inspectVision } from "./endpoints.js"
import { addEndpoint } from "./endpoint-setup.js"
import { recordVision, setVision } from "./vision.js"
import { gatewayConnection, readConnect } from "./nurel-connect.js"
import { ROLE_LOOKS } from "./appearance.js"

// What the terminal UI shows for main and each configured specialist, and which models it can move
// one to. Reads the registry as the project at workspace sees it each time, so another process's
// change is visible; own lists the choices that project made itself (CHOICES paths), every other
// one is the default.
export async function agentAdmin(filename, workspace) {
  const choices = await projectChoices(filename, workspace)
  const registry = choices.registry
  const models = selectableModels(registry)
  const routes = models.flatMap(({ reference }) => {
    const { model } = resolveModel(registry, reference, false)
    return ["creative", "coder"].includes(model.gateway?.role) ? [{ reference, role: model.gateway.role, state: model.gateway.state, name: model.name }] : []
  })
  return { routes, own: choices.own, main: mainRow(registry), agents: agentRows(registry), models, appearance: registry.appearance ?? {},
    modelsByKind: Object.fromEntries(["agent", "text", "vision", "image"].map((kind) => [kind, kind === "agent" ? models : selectableModels(registry, kind)])),
    council: councilRows(registry), councilSettings: councilSettings(registry), councilSettingsRevision: JSON.stringify(registry.council?.settings ?? {}) }
}

export function agentRows(registry) {
  return Object.entries(registry.specialists).map(([name, item]) => {
    const selected = item.model ? resolveModel(registry, item.model, false) : undefined
    return {
      name, enabled: item.enabled, kind: item.kind, role: agentRole(item) ?? item.kind,
      model: item.model, modelName: selected ? selected.model.name ?? selected.model.id ?? item.model : "No model selected",
      destination: selected ? new URL(selected.provider.baseURL).host : null, slot: selected?.model.slot, choice: listedModel(registry, item.model, item.kind)?.reference,
      ...(item.role === "coder" ? { specialties: item.specialties, assignment: item.assignment, learning: item.learning } : {}),
      description: item.description ?? "", steps: item.steps, revision: JSON.stringify(item),
    }
  })
}

// Main, the coordinator, as an agent row: its model (registry.main) is what a change from the
// manager compares, so one saved elsewhere meanwhile is refused instead of overwritten.
function mainRow(registry) {
  const selected = registry.main ? resolveModel(registry, registry.main, false) : undefined
  return { name: "nurel", model: registry.main, modelName: selected ? selected.model.name ?? selected.model.id ?? registry.main : "No model selected",
    slot: selected?.model.slot, choice: listedModel(registry, registry.main)?.reference }
}

// The council screen's rows: each member with where its model runs and the exact definition
// it showed, so an edit made elsewhere in the meantime is refused instead of overwritten.
export function councilRows(registry) {
  return councilMembers(registry).map((member) => {
    const selected = resolveModel(registry, member.model, false)
    return { ...member, modelName: selected.model.name ?? selected.model.id ?? member.model,
      destination: new URL(selected.provider.baseURL).host, revision: JSON.stringify(registry.council.members[member.name]) }
  })
}

// Every configured chat model, so an agent can move to one already described in the
// registry. Models carry their own context, slot and generation policy. The slot aliases of
// one llama.cpp model are a single choice: moving an agent there hands it a free slot.
export function selectableModels(registry, kind = "agent") {
  const seen = new Set()
  return Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models)
    .filter(([, model]) => model.id && (kind === "image" ? model.image && ["openai-images", "openrouter"].includes(provider.kind)
      : provider.kind !== "openai-images" && (kind === "agent" ? model.tools : kind === "vision" ? model.vision : true)))
    .filter(([, model]) => !provider.parallelSlots || (!seen.has(`${providerID}\u0000${model.id}`) && seen.add(`${providerID}\u0000${model.id}`)))
    .map(([alias, model]) => ({
      reference: `${providerID}/${alias}`, name: model.name ?? model.id,
      destination: new URL(provider.baseURL).host, slot: provider.parallelSlots ? undefined : model.slot, offered: model.offered === true,
      slots: provider.parallelSlots ? slotSummary(registry, provider) : undefined,
      context: model.context, vision: model.vision === true,
    })))
}

// The entry of selectableModels(registry, kind) a picker marks as the model reference names, if it
// lists that model: one llama.cpp model's slot aliases are a single entry there.
export function listedModel(registry, reference, kind = "agent") {
  if (!reference) return undefined
  const selected = resolveModel(registry, reference, false)
  return selectableModels(registry, kind).find((model) => {
    if (model.reference === reference) return true
    const listed = resolveModel(registry, model.reference, false)
    return Boolean(model.slots) && listed.providerID === selected.providerID && listed.model.id === selected.model.id
  })
}

// What a model picker offers, asked when it opens: registered, the registry's models for this kind
// (selectableModels), each saying whether it runs now (running: true, false, or undefined when
// nothing asked: a cloud catalog is never downloaded) with a short status, the running ones first;
// and offered, the models the servers serve that the registry does not describe yet (serverModels).
// A server's own model list and a gateway's connect document (the source of truth for a gateway's
// models: loaded, loading, standby or offline) say what runs. Metadata only; nothing is removed from
// the registry. For an agent, toolless lists the chat models it cannot use because their server
// reports no tool calling, so a model is never missing from the list without a reason.
export async function modelChoices(filename, kind = "agent", env = process.env, transport = fetch) {
  const registry = await loadRegistry(filename)
  // An image model is on an images or cloud provider, neither of which lists what it serves; a server
  // whose key this process lacks is not asked, so its models are not checked rather than down.
  const reads = kind === "image" ? new Map() : await serverReads(registry, env, transport)
  const rank = (model) => model.running === true ? (model.role ? 0 : 1) : model.running === undefined ? 2 : 3
  // A stable sort: each group keeps the registry's order.
  const registered = selectableModels(registry, kind).map((model) => ({ ...model, ...modelRunning(registry, model.reference, reads) })).toSorted((a, b) => rank(a) - rank(b))
  const toolless = kind !== "agent" ? [] : Object.entries(registry.providers).filter(([, provider]) => !["openai-images"].includes(provider.kind))
    .flatMap(([providerID, provider]) => Object.entries(provider.models).filter(([, model]) => model.id && !model.tools && !model.image)
      .map(([alias, model]) => ({ reference: `${providerID}/${alias}`, name: model.name ?? model.id, destination: new URL(provider.baseURL).host, gateway: provider.kind === "nurel" })))
  return { registered, toolless, offered: kind === "image" ? [] : await unlisted(registry, kind, reads, env, transport) }
}

// What each server or gateway lists now, by provider: { models }, { doc } or { error }.
async function serverReads(registry, env, transport) {
  return new Map(await Promise.all(Object.entries(registry.providers)
    .filter(([, provider]) => ["ollama", "openai-compatible", "nurel"].includes(provider.kind) && keyReady(provider, env))
    .map(async ([providerID, provider]) => [providerID, await (provider.kind === "nurel" ? readConnect(provider, env, transport).then((read) => ({ doc: read.doc }))
      : discover(provider, env, transport).then((models) => ({ models }))).catch((error) => ({ error: error.message }))])))
}

// Whether one registered model runs now, from what its server or gateway said: { running, status }.
function modelRunning(registry, reference, reads) {
  const selected = resolveModel(registry, reference, false)
  const read = reads.get(selected.providerID)
  if (!read) return { running: undefined, status: "not checked" }
  // Why in a few words: the agent manager's list has one line per model, and Mission control the rest.
  if (read.error) return { running: false, status: selected.provider.kind === "nurel" ? "gateway unreachable" : "server unreachable" }
  if (selected.provider.kind === "nurel") {
    const outcome = gatewayConnection(read.doc, selected.provider.models, selected.model)
    // A role lets Nurel Connect choose the model that answers: listed first among those running.
    if (outcome.state === "ready" && selected.model.gateway?.role) return { running: true, role: true, status: `Nurel Connect picks · ${outcome.serves ?? "ready"} answers now` }
    if (outcome.state === "ready") return { running: true, status: outcome.serves ? `ready · ${outcome.serves} answers` : "ready" }
    if (outcome.state === "fallback") return { running: false, status: "not serving · its agents' role answers" }
    return { running: false, status: outcome.offered === false ? "not offered by the gateway now" : `${outcome.state === "unavailable" ? "offline" : outcome.state} on the gateway` }
  }
  return read.models.some((model) => model.id === selected.model.id) ? { running: true, status: "ready" } : { running: false, status: `not served by ${new URL(selected.provider.baseURL).host} now` }
}

// The models the configured servers serve that the registry does not describe yet: setup and
// endpoint add register only the models chosen there, so a server's other models are offered here
// beside the registered ones. Metadata only (model lists, Ollama /api/show, llama.cpp props); a
// server that does not answer offers none. An image-to-text helper is offered only models their
// server reports as taking images; an agent, no Ollama model that reports no tool calling.
export async function serverModels(filename, kind = "agent", env = process.env, transport = fetch) {
  return (await modelChoices(filename, kind, env, transport)).offered
}

// serverModels for a registry not saved yet, as setup holds one before it writes it.
export async function offeredModels(registry, kind = "agent", env = process.env, transport = fetch) {
  if (kind === "image") return []
  return unlisted(registry, kind, await serverReads(registry, env, transport), env, transport)
}

async function unlisted(registry, kind, reads, env, transport) {
  const servers = Object.entries(registry.providers).filter(([, provider]) => ["ollama", "openai-compatible"].includes(provider.kind))
  const found = await Promise.all(servers.map(async ([providerID, provider]) => {
    const known = new Set(Object.values(provider.models).map((model) => model.id))
    const listed = (reads.get(providerID)?.models ?? []).filter((model) => !known.has(model.id))
    return Promise.all(listed.map(async (model) => {
      const info = provider.kind === "ollama" ? await inspectOllama(provider, model.id, env, transport).catch(() => undefined) : undefined
      const capabilities = Array.isArray(info?.capabilities) ? info.capabilities : undefined
      const vision = kind === "vision" ? await inspectVision(provider, model, env, transport, info) : undefined
      if (kind === "vision" && vision?.available !== true) return undefined
      if (kind === "agent" && capabilities && !capabilities.includes("tools")) return undefined
      const parameters = Number.parseFloat(info?.details?.parameter_size) * (/M$/i.test(info?.details?.parameter_size ?? "") ? 0.001 : 1)
      return { provider: providerID, id: model.id, name: model.name ?? model.id, destination: new URL(provider.baseURL).host,
        ...(model.context ? { context: model.context } : {}), ...(Number.isFinite(parameters) ? { parameters } : {}),
        ...(capabilities ? { tools: capabilities.includes("tools"), thinking: capabilities.includes("thinking") } : {}), ...(vision ? { vision } : {}) }
    }))
  }))
  return found.flat().filter(Boolean)
}

// Registers a model serverModels offered under its server's provider and returns its reference;
// an image-to-text choice keeps the server's evidence and has image input turned on. A model set up is
// every project's: it chooses nothing.
export async function adoptServerModel(filename, choice) {
  const updated = await updateRegistry(filename, (current) => {
    const provider = current.providers[choice.provider]
    if (!provider) throw new Error(`${choice.provider} is no longer set up; reopen the agent manager`)
    const added = addEndpoint(current, { provider, models: [{ id: choice.id, name: choice.name, context: choice.context }] })
    const reference = added.models[0]
    const model = resolveModel(added.registry, reference).model
    if (choice.tools === false) delete model.tools
    // A thinking model asked to describe an image can spend its whole budget reasoning (measured
    // with Qwen3.5 on Ollama: about 160 s against 16 s without thinking).
    if (choice.vision?.available && choice.thinking) model.body = { ...model.body, reasoning_effort: "none" }
    return choice.vision?.available ? setVision(recordVision(added.registry, [{ model: reference, vision: choice.vision }]), reference, true) : validateRegistry(added.registry)
  }, { machine: true })
  const models = updated.providers[choice.provider].models
  return `${choice.provider}/${Object.keys(models).find((alias) => models[alias].id === choice.id)}`
}

// The choice the agent manager starts on: a registered model, whose server already serves it; for
// image-to-text otherwise the server's quickest general model: at least 7B parameters (smaller ones
// read text but describe little), not thinking, then the fewest parameters.
export function suggestedChoice(kind, registered, offered) {
  if (registered.length || kind !== "vision") return registered[0] ?? offered[0]
  const rank = (model) => [(model.parameters ?? 0) >= 7 ? 0 : 1, model.thinking ? 1 : 0, model.parameters ?? Infinity]
  return offered.toSorted((a, b) => rank(a).reduce((order, value, index) => order || value - rank(b)[index], 0))[0]
}

function slotSummary(registry, provider) {
  const holders = slotHolders(registry, physicalKey(provider.baseURL))
  return Array.from({ length: provider.parallelSlots }, (_, slot) => `${slot} ${holders.get(slot)?.id ?? "free"}`).join(", ")
}

// The agent manager's changes are the project's at workspace: a model it chooses is that project's
// (src/registry.js splitChoices), and what it defines (an agent, its role, look, or whether it is on)
// every project's.

// Main's model, as nurelcode model select chooses it: a chat model with tool calling, refused when
// the registry would not launch (a slot an agent holds). expected is the main model the dialog
// showed. Main's next turn runs on it (src/live-config-plugin.js).
export async function setMainModel(filename, workspace, reference, expected) {
  return updateRegistry(filename, (current) => {
    if (expected !== undefined && current.main !== expected)
      throw new Error("Main's model changed while this dialog was open; reopen the agent manager and retry")
    return selectModel(current, reference)
  }, { workspace })
}

export async function setAgentModel(filename, workspace, name, reference, expected) {
  return changeAgent(filename, workspace, name, expected, (current) => updateAgent(current, name, { model: reference }))
}

export function setCoderRouting(filename, workspace, name, fields, expected) {
  return changeAgent(filename, workspace, name, expected, (current) => updateAgent(current, name, {
    specialties: fields.specialties, assignment: fields.assignment, learning: fields.learning,
  }))
}

export async function setAgentDescription(filename, workspace, name, description, expected) {
  return changeAgent(filename, workspace, name, expected, (current) => updateAgent(current, name, { description }))
}

export async function setAgentEnabled(filename, workspace, name, enabled, expected) {
  return changeAgent(filename, workspace, name, expected, (current) => withEnabled(current, name, enabled))
}

export function withEnabled(current, name, enabled) {
  if (enabled && !current.specialists[name].model) throw new Error(`Choose a model for ${name} before enabling it`)
  const next = { ...current, specialists: { ...current.specialists, [name]: { ...current.specialists[name], enabled } } }
  if (!enabled) return validateRegistry(next)
  // Its slot may have been handed to another agent while it was off.
  const placed = placeAgent(next, name, next.specialists[name].model)
  placed.registry.specialists[name].model = placed.reference
  return placed.registry
}

// A chat agent (primary) talks with the user in the main session; a reviewer is asked by the
// coordinator; a coder writes code in its own worktree. Changing role re-places the agent, so a
// reviewer in a coding team leaves the main lane and a chat agent can return to it.
export async function setAgentRole(filename, workspace, name, role, expected, route) {
  return changeAgent(filename, workspace, name, expected, (current) => withRole(current, name, role, route))
}

export function withRole(current, name, role, route) {
  if (route || role === "creative") {
    requireRoute(current, role, route)
    role = "coder"
  }
  if (!["primary", "reviewer", "coder"].includes(role)) throw new Error(`Unknown role ${role}; use primary, reviewer or coder`)
  const next = structuredClone(current)
  const specialist = next.specialists[name]
  if (specialist.kind !== "agent") throw new Error(`${name} is a ${specialist.kind} helper; only agents have a role`)
  if (role === "reviewer") delete specialist.role
  else specialist.role = role
  if (role === "primary") delete specialist.background
  if (role === "coder") specialist.profile ??= "General implementation and tests"
  else for (const key of ["paths", "bash", "specialties", "assignment", "learning"]) delete specialist[key]
  return route || specialist.model ? updateAgent(next, name, { model: route ?? specialist.model }) : validateRegistry(next)
}

// Icon and color apply at once: the sidebar redraws from the registry, no restart needed. name may
// be a role's entry (ROLE_LOOKS), the avatar its agents wear; a field set to undefined is dropped.
export async function setAgentLook(filename, workspace, name, look) {
  return updateRegistry(filename, (current) => {
    if (name !== "nurel" && !ROLE_LOOKS.includes(name) && !Object.hasOwn(current.specialists, name)) throw new Error(`Unknown agent: ${name}; reopen the agent manager`)
    const merged = Object.fromEntries(Object.entries({ ...current.appearance?.[name], ...look }).filter(([, value]) => value !== undefined))
    return validateRegistry({ ...current, appearance: { ...current.appearance, [name]: merged } })
  }, { workspace })
}

export async function removeAgentNamed(filename, workspace, name, expected) {
  return changeAgent(filename, workspace, name, expected, (current) => removeAgent(current, name))
}

export async function createCouncilMember(filename, workspace, { name, model, description, effort, avatar, color, spendCap, forkContext = false }) {
  return updateRegistry(filename, (current) => {
    const problem = councilNameProblem(name, current)
    if (problem) throw new Error(problem)
    const member = { enabled: true, description, model, effort, avatar, avatarChosen: avatar === undefined ? undefined : true, color, forkContext, spendCap }
    requireForkModel(current, name, member)
    return withCouncilMember(current, name, member)
  }, { workspace })
}

// changes holds only the edited fields; null removes an optional one (effort, avatar, color, spendCap).
// An avatar set is the user's choice and marked so; clearing it removes the mark too.
export async function setCouncilMember(filename, workspace, name, changes, expected) {
  return changeCouncilMember(filename, workspace, name, expected, (current, member) => {
    const next = { ...member, ...changes, ...Object.hasOwn(changes, "avatar") ? { avatarChosen: changes.avatar === null ? null : true } : {} }
    // Main may have moved since the fork was turned on, and the member then starts cold. Only a
    // change that moves the member or turns the fork on is held to main's model.
    if (next.model !== member.model || next.forkContext === true && member.forkContext !== true) requireForkModel(current, name, next)
    return withCouncilMember(current, name, next)
  })
}

export async function removeCouncilMember(filename, workspace, name, expected) {
  return changeCouncilMember(filename, workspace, name, expected, (current) => {
    const members = { ...current.council.members }
    delete members[name]
    return validateRegistry({ ...current, council: { ...current.council, members } })
  })
}

// expected is the councilSettingsRevision the screen showed.
export async function setCouncilSettings(filename, workspace, changes, expected) {
  return updateRegistry(filename, (current) => {
    if (expected !== undefined && JSON.stringify(current.council?.settings ?? {}) !== expected)
      throw new Error("Council settings changed while this screen was open; reopen it and retry")
    return validateRegistry({ ...current,
      council: { ...current.council, members: current.council?.members ?? {}, settings: { ...current.council?.settings, ...changes } } })
  }, { workspace })
}

// Forking shares main's cached context, which exists only on main's own model.
function requireForkModel(current, name, member) {
  if (member.forkContext === true && member.model !== current.main)
    throw new Error(`${name} can fork main's context only on main's model ${current.main}; choose that model or turn the fork switch off`)
}

function withCouncilMember(current, name, member) {
  const kept = Object.fromEntries(Object.entries(member).filter(([, value]) => value !== undefined && value !== null))
  return validateRegistry({ ...current, council: { ...current.council, members: { ...current.council?.members, [name]: kept } } })
}

// Like changeAgent: the council screen can stay open across other edits, so the member it showed
// is compared inside the registry lock.
function changeCouncilMember(filename, workspace, name, expected, change) {
  return updateRegistry(filename, (current) => {
    const members = current.council?.members ?? {}
    if (!Object.hasOwn(members, name)) throw new Error(`Unknown council member: ${name}; reopen the council screen`)
    if (expected !== undefined && JSON.stringify(members[name]) !== expected)
      throw new Error(`${name} changed while this screen was open; reopen it and retry`)
    return change(current, members[name])
  }, { workspace })
}

// Dialogs can stay open across CLI edits. Compare inside the registry lock, then
// apply only the requested field; never overwrite or delete a changed definition.
function changeAgent(filename, workspace, name, expected, change) {
  return updateRegistry(filename, (current) => {
    if (!Object.hasOwn(current.specialists, name)) throw new Error(`Unknown agent: ${name}; reopen the agent manager`)
    if (expected !== undefined && JSON.stringify(current.specialists[name]) !== expected)
      throw new Error(`${name} changed while this dialog was open; reopen the agent manager and retry`)
    return change(current)
  }, { workspace })
}

// The helpers NurelCode's image and vision plugins are backed by (src/plugins/image, src/plugins/vision),
// with the name and description a new one gets.
export const HELPERS = {
  image: { name: "text-to-image", description: "Generate an image from a prompt and save it in the workspace." },
  vision: { name: "image-to-text", description: "Read an image, transcribe visible text, or describe visual details." },
}

/**
 * The image or vision helper on `reference`, turned on: the one function behind nurelcode plugin add
 * image|vision, a plugin's add in /plugins and the agent manager's Add a helper. It moves the helper of
 * that kind the registry has (one already on, else one off, the default name first) to the model and
 * turns it on with the agent manager's own checks (the model's capability, a free slot); without one,
 * it adds a helper under the default name. The registry's specialist is the only copy of its settings.
 * NurelCode's plugins are the user's, not a project's: so is the helper's model.
 */
export async function addHelper(filename, kind, reference) {
  return updateRegistry(filename, (current) => withHelper(current, kind, reference), { machine: true })
}

export async function withHelper(current, kind, reference) {
  if (!Object.hasOwn(HELPERS, kind)) throw new Error(`There is no ${kind} helper; helpers draw images (image) or read them (vision)`)
  const name = helperName(current, kind)
  const known = Object.hasOwn(current.specialists, name) ? current : await addAgent(current, name, { kind, model: reference, description: HELPERS[kind].description, disabled: true })
  return withEnabled(await updateAgent(known, name, { model: reference }), name, true)
}

/** Turns off every image or vision helper that is on: what removing that plugin does. Resolves their names. */
export async function removeHelpers(filename, kind) {
  const names = []
  await updateRegistry(filename, (current) => {
    names.push(...Object.keys(current.specialists).filter((name) => current.specialists[name].enabled && current.specialists[name].kind === kind))
    return names.reduce((registry, name) => withEnabled(registry, name, false), current)
  }, { machine: true })
  return names
}

// The helper of a kind that a model goes to: the one on, else one off (the default name first),
// else the default name, or a free variant of it when another agent has it.
function helperName(registry, kind) {
  const helpers = Object.keys(registry.specialists).filter((name) => registry.specialists[name].kind === kind)
  const on = helpers.find((name) => registry.specialists[name].enabled)
  if (on) return on
  if (helpers.includes(HELPERS[kind].name)) return HELPERS[kind].name
  return helpers[0] ?? unusedName({ ...registry.specialists, ...registry.council?.members }, HELPERS[kind].name)
}

// A new specialist on a model the registry already describes: no endpoint to type, and
// the same validation as agent add, including slot collisions with another background agent.
// role text adds a text helper (kind text): main asks it by prompt and reads its answer, so its
// model needs no tool calling.
export async function createAgent(filename, workspace, { name, model, description, role }) {
  const invalid = agentNameProblem(name)
  if (invalid) throw new Error(invalid)
  return updateRegistry(filename, (current) => withNewAgent(current, { name, model, description, role }), { workspace })
}

function requireRoute(registry, role, reference) {
  if (!reference || !["creative", "coder"].includes(role)) throw new Error("Choose a Nurel Connect coder or creative model")
  const selected = resolveModel(registry, reference, false)
  if (!selected.model.tools || selected.model.gateway?.role !== role)
    throw new Error(`Choose a tool-capable @${role} route in /connect`)
}

export async function withNewAgent(current, { name, model, description, role }) {
  if (role === "creative") {
    requireRoute(current, role, model)
    role = "coder"
  }
  const problem = agentNameProblem(name, [...Object.keys(current.specialists), ...Object.keys(current.council?.members ?? {})])
  if (problem) throw new Error(problem)
  return updateAgent(await addAgent(current, name, { model, description,
    ...(role === "coder" ? { role: "coder", profile: "General implementation and tests" } : role === "primary" ? { role: "primary" } : role === "text" ? { kind: "text" } : {}) }), name, { model })
}

// Checked as soon as a name is typed, so the manager never asks for a model and a description
// first. Says what is wrong and suggests a name that works.
export function agentNameProblem(name, existing = []) {
  if (name === "nurel" || name === "council" || existing.includes(name)) return `${name} already exists; choose another name or edit that agent`
  if (/^[a-z][a-z0-9-]{0,47}$/.test(name ?? "")) return
  const suggestion = suggestAgentName(name)
  return `"${name ?? ""}" cannot be an agent name: use lowercase letters, digits and hyphens, starting with a letter, up to 48 characters${suggestion ? `, for example ${suggestion}` : ""}`
}

export function suggestAgentName(name) {
  return String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 48).replace(/-+$/, "")
}
