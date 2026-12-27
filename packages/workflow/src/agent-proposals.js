import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { isIP } from "node:net"
import { modelStrengths, loadRegistry, updateRegistry, resolveModel, slotConflicts } from "./registry.js"
import { keyReady } from "./keys.js"
import { updateAgent, removeAgent } from "./agents.js"
import { withEnabled, withRole, withNewAgent } from "./agent-admin.js"
import { buildConfig } from "./config.js"
import { isDeepStrictEqual } from "node:util"
import { discover, request, json } from "./endpoints.js"
import { withLock } from "./lock.js"
import { detectContext } from "./context.js"
import { timedFetch } from "./timeout-signal.js"
import { escapeRegExp } from "./escape-regexp.js"

export const PROPOSAL_ACTIONS = ["add", "model", "role", "enable", "disable", "description", "remove"]
const PENDING_LIMIT = 5
// What a proposal may hold, checked alike when it is made and when it is read back: one the store would
// not show could never be decided. A description is the registry's own limit (src/agents.js).
const LIMITS = { reason: 1000, description: 400, model: 200 }
const AGENT_NAME = /^[a-z][a-z0-9-]{0,47}$/
const ROLES = ["primary", "reviewer", "coder"]

// Every agent's health as its server reports it: whether the server answers, lists the
// model, and (Ollama) has it loaded right now. Reads only: no model is loaded and nothing is
// generated, and cloud providers are not contacted.
export async function agentHealth(registry, env = process.env, transport = fetch) {
  const timed = timedFetch(transport, 5000)
  const inventories = new Map()
  const inventory = (providerID, provider) => {
    if (!inventories.has(providerID)) inventories.set(providerID, discover(provider, env, timed)
      .then((models) => ({ ids: models.map((model) => model.id), states: new Map(models.map((model) => [model.id, model.state])) }), (error) => ({ error: error.message })))
    return inventories.get(providerID)
  }
  const resident = new Map()
  const contexts = new Map()
  const context = (reference, selected) => {
    if (!contexts.has(reference)) contexts.set(reference, detectContext(selected, env, timed)
      .then((detected) => ({ tokens: detected.context, source: detected.source }), (error) => ({ error: error.message })))
    return contexts.get(reference)
  }
  const loaded = (providerID, provider) => {
    if (!resident.has(providerID)) resident.set(providerID, request({ ...provider, baseURL: provider.baseURL.replace(/\/v1\/?$/, "") }, "api/ps", undefined, env, 5000, timed)
      .then(json).then((result) => ({ ids: (result.models ?? []).flatMap((item) => [item.name, item.model]) }), (error) => ({ error: error.message })))
    return resident.get(providerID)
  }
  const conflicts = slotConflicts(registry)
  const agents = [["nurel", { kind: "agent", role: "main", enabled: true, model: registry.main }], ...Object.entries(registry.specialists)]
  return Promise.all(agents.map(async ([name, item]) => {
    const role = name === "nurel" ? "main" : item.kind === "agent" ? item.role ?? "reviewer" : item.kind
    if (!item.model) return { name, role, enabled: item.enabled, model: null, health: "no model selected" }
    const selected = resolveModel(registry, item.model, false)
    const strengths = modelStrengths(selected)
    const row = { name, role, enabled: item.enabled, model: item.model, upstream: selected.model.id ?? null,
      server: new URL(selected.provider.baseURL).host, ...(selected.model.slot !== undefined ? { slot: selected.model.slot } : {}),
      ...(strengths.length ? { goodFor: strengths } : {}) }
    const problems = conflicts.filter((text) => new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text))
    // A nurel gateway is the user's own fleet: its connect document says what it offers, and in what state.
    if (selected.provider.kind === "openrouter" || selected.provider.kind !== "nurel" && selected.provider.apiKeyEnv && !privateEndpoint(selected.provider))
      return { ...row, health: `cloud model, not contacted; key ${keyReady(selected.provider, env) ? "set" : "not set"}`, ...(problems.length ? { problems } : {}) }
    const found = await inventory(selected.providerID, selected.provider)
    const state = found.states?.get(selected.model.id)
    const listed = found.error ? `server unreachable: ${found.error}`
      : !found.ids.includes(selected.model.id) ? `model ${selected.model.id} is not listed by ${row.server}`
        : state && !["ready", "busy"].includes(state) ? `${state} on the gateway; its requests wait or fail until it can serve` : "ok"
    // Match admission's runtime context check without loading an Ollama model
    // or asking for inference. Manual contexts have no discovery gate.
    const detected = listed === "ok" && selected.model.contextMode !== "manual" && selected.provider.contextSource === "llama.cpp"
      ? await context(item.model, selected) : undefined
    const health = detected?.error ? `context unavailable: ${detected.error}` : listed
    const resident = health === "ok" && selected.provider.kind === "ollama" ? await loaded(selected.providerID, selected.provider) : undefined
    // A failed /api/ps says nothing about whether the model is loaded.
    const ollama = !resident ? {} : resident.error ? { loaded: `unknown: ${resident.error}` }
      : { loaded: resident.ids.includes(selected.model.id) ? "loaded" : "not loaded; loads when a review or task starts" }
    return { ...row, health, ...ollama, ...(detected && !detected.error ? { context: detected } : {}), ...(problems.length ? { problems } : {}) }
  }))
}

function privateEndpoint(provider) {
  const host = new URL(provider.baseURL).hostname.replace(/^\[|\]$/g, "")
  if (isIP(host) === 4) return /^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
  if (isIP(host) === 6) return host === "::1" || /^(?:(?:fc|fd)[\da-f]{2}|fe[89ab][\da-f]):/i.test(host)
  return host === "localhost" || host.endsWith(".localhost")
}

// A change the coordinator asks for, checked now exactly as it would be applied, and kept
// for the user to approve in the agent manager. Cloud models are the user's own choice, so a
// change that would leave the agent on one is refused, whatever the action.
export async function proposeAgentChange(workspace, filename, by, input) {
  const change = proposalChange(input)
  const registry = await loadRegistry(filename, workspace)
  await launchable(localOnly(await applyChange(registry, change), change), filename, workspace)
  const location = await locate(workspace, true)
  // Counting and publishing under one lock keeps the cap; an exclusive create never overwrites.
  return withLock(location.lock, async () => {
    const waiting = (await readAll(location)).filter((item) => ["pending", "applying"].includes(item.status))
    if (waiting.length >= PENDING_LIMIT) throw new Error(`${waiting.length} proposals already await the user; wait for a decision before proposing more`)
    const proposal = { version: 1, id: `prop-${randomUUID().slice(0, 8)}`, at: Date.now(), by, ...change, status: "pending" }
    await store(location, proposal, "wx")
    return proposal
  }, { timeoutMs: 15000 })
}

export async function loadAgentProposals(workspace) {
  const location = await locate(workspace, false)
  return location ? readAll(location) : []
}

// The user's decision, one at a time per workspace. An approval re-checks the change against
// the registry as it is now, under the registry lock, so a proposal made before other edits
// cannot break a launch or reach a cloud model. Before the registry is saved, the record keeps
// the agent's definition before and after the change: if the process stops in between, the
// next decision compares the registry with both and records what actually happened.
export async function decideAgentProposal(workspace, filename, id, accept) {
  const location = await locate(workspace, true)
  return withLock(location.lock, async () => {
    const proposal = (await readAll(location)).find((item) => item.id === id)
    if (!proposal) throw new Error(`Unknown proposal ${id}`)
    if (!["pending", "applying"].includes(proposal.status)) throw new Error(`${id} was already ${proposal.status}`)
    const { effect, ...record } = proposal
    if (proposal.status === "applying" && effect) {
      const current = (await loadRegistry(filename, workspace)).specialists[proposal.agent] ?? null
      if (isDeepStrictEqual(current, effect.after)) {
        await store(location, { ...record, status: "accepted", decidedAt: Date.now(), recovered: true, ...outcome(current) })
        if (!accept) throw new Error(`${id} was already applied before an interruption and is recorded as accepted; change ${proposal.agent} in Manage agents to undo it`)
        return { ...record, status: "accepted" }
      }
      if (accept && !isDeepStrictEqual(current, effect.before))
        throw new Error(`${proposal.agent} changed after this approval was interrupted; check it in Manage agents, then reject this proposal`)
    }
    if (!accept) return store(location, { ...record, status: "rejected", decidedAt: Date.now() })
    const updated = await updateRegistry(filename, async (current) => {
      const next = await launchable(localOnly(await applyChange(current, record), record), filename, workspace)
      await store(location, { ...record, status: "applying", effect: { before: current.specialists[record.agent] ?? null, after: next.specialists[record.agent] ?? null } })
      return next
    }, { workspace }).catch(async (error) => {
      await store(location, { ...record, status: "pending", lastError: error.message.slice(0, 500) })
      throw error
    })
    return store(location, { ...record, status: "accepted", decidedAt: Date.now(), ...outcome(updated.specialists[record.agent]) })
  }, { timeoutMs: 15000 })
}

function outcome(agent) {
  return agent ? { result: { model: agent.model, enabled: agent.enabled } } : {}
}

export function proposalSummary(proposal) {
  return ({
    add: () => `add ${proposal.agent} (${proposal.role ?? "reviewer"}) on ${proposal.model}`,
    model: () => `${proposal.agent} → ${proposal.model}`,
    role: () => `${proposal.agent} becomes a ${proposal.role === "primary" ? "chat agent" : proposal.role}`,
    enable: () => `turn ${proposal.agent} on`,
    disable: () => `turn ${proposal.agent} off`,
    description: () => `${proposal.agent}: new description`,
    remove: () => `remove ${proposal.agent}`,
  }[proposal.action] ?? (() => `${proposal.action} ${proposal.agent}`))()
}

/**
 * Everything approving `proposal` writes, in full, and why main asks: the Approve dialog shows it,
 * so the user never approves text they did not see (main reads a description to route work).
 */
export function proposalDetails(proposal) {
  const role = (name) => name === "primary" ? "chat agent" : name ?? "reviewer"
  const change = ({
    add: () => `Adds ${proposal.agent} as a ${role(proposal.role)} on ${proposal.model}.\nIts description, which main reads to route work: ${proposal.description ?? proposal.reason}`,
    model: () => `${proposal.agent} moves to ${proposal.model}.`,
    role: () => `${proposal.agent} becomes a ${role(proposal.role)}.`,
    enable: () => `Turns ${proposal.agent} on.`,
    disable: () => `Turns ${proposal.agent} off.`,
    description: () => `${proposal.agent}'s description, which main reads to route work, becomes:\n${proposal.description}`,
    remove: () => `Removes ${proposal.agent}.`,
  }[proposal.action] ?? (() => `${proposal.action} ${proposal.agent}`))()
  return `${change}\n\nReason: ${proposal.reason}`
}

function proposalChange(input) {
  if (!PROPOSAL_ACTIONS.includes(input?.action)) throw new Error(`action must be one of ${PROPOSAL_ACTIONS.join(", ")}`)
  if (typeof input.agent !== "string" || !input.agent || input.agent === "nurel") throw new Error("agent must name a specialist (not nurel)")
  if (!AGENT_NAME.test(input.agent)) throw new Error(`${input.agent} cannot be an agent name: lowercase letters, digits and hyphens, starting with a letter, up to 48`)
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > LIMITS.reason) throw new Error(`reason is required (up to ${LIMITS.reason} characters): say what you observed`)
  const needs = { add: ["model"], model: ["model"], role: ["role"], description: ["description"] }[input.action] ?? []
  for (const key of needs) if (typeof input[key] !== "string" || !input[key]) throw new Error(`${input.action} needs ${key}`)
  // An added agent without a description is described by the reason, recorded as its description so
  // the proposal holds exactly what approving it writes.
  const description = input.action === "add" ? input.description ?? input.reason.trim() : input.description
  if (description !== undefined && (typeof description !== "string" || !description.trim() || description.length > LIMITS.description))
    throw new Error(`A description is 1-${LIMITS.description} characters; main reads it to choose this agent${input.action === "add" && input.description === undefined ? " (without one, the reason is the description)" : ""}`)
  if (input.model !== undefined && (typeof input.model !== "string" || input.model.length > LIMITS.model)) throw new Error(`model is at most ${LIMITS.model} characters`)
  if (input.role !== undefined && !ROLES.includes(input.role)) throw new Error(`role is one of ${ROLES.join(", ")}`)
  return Object.fromEntries(Object.entries({ action: input.action, agent: input.agent, model: input.model, role: input.role,
    description: description?.trim(), reason: input.reason.trim() }).filter(([, value]) => value !== undefined))
}

async function applyChange(registry, change) {
  if (change.action !== "add" && !Object.hasOwn(registry.specialists, change.agent)) throw new Error(`Unknown agent: ${change.agent}`)
  if (change.action === "add") return withNewAgent(registry, { name: change.agent, model: change.model, description: change.description ?? change.reason, role: change.role })
  if (change.action === "model") return updateAgent(registry, change.agent, { model: change.model })
  if (change.action === "role") return withRole(registry, change.agent, change.role)
  if (change.action === "enable" || change.action === "disable") return withEnabled(registry, change.agent, change.action === "enable")
  if (change.action === "description") return updateAgent(registry, change.agent, { description: change.description })
  return removeAgent(registry, change.agent)
}

// An agent the change leaves enabled on a cloud or keyed provider, or puts on one (enabled or not: it
// could be turned on later), is the user's decision. A disabled agent the user put on one keeps it for
// changes that leave its model alone. A nurel gateway is the user's own fleet, reached with their one
// key: its roles and models are local.
function localOnly(registry, change) {
  const name = change.agent
  const item = registry.specialists[name]
  if (!item?.model || (!item.enabled && change.action !== "model" && change.action !== "add")) return registry
  const target = resolveModel(registry, item.model, false)
  if (target.provider.kind !== "nurel" && (target.provider.apiKeyEnv || target.provider.kind === "openrouter"))
    throw new Error(`${name} would run on ${item.model}, a cloud model; the user chooses cloud models in /agents, so propose a local model instead`)
  return registry
}

// Saved layouts must still launch: no slot conflicts, and a config that builds.
async function launchable(registry, filename, workspace) {
  const conflict = slotConflicts(registry)[0]
  if (conflict) throw new Error(conflict)
  buildConfig(registry, filename, workspace, process.env)
  return registry
}

// Proposals live in the workspace's own .nurel directory. Each component is checked inside the
// canonical workspace before anything is created beneath it, so a link pointing elsewhere is
// refused rather than followed. Reading never creates anything.
async function locate(workspace, create) {
  const root = await realpath(workspace)
  let current = root
  for (const part of [".nurel", "agent-proposals"]) {
    const next = path.join(current, part)
    const real = await realpath(next).catch((error) => error.code === "ENOENT" ? undefined : Promise.reject(error))
    if (!real && !create) return undefined
    if (!real) await mkdir(next).catch((error) => { if (error.code !== "EEXIST") throw error })
    current = await realpath(next)
    const relative = path.relative(root, current)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error(`Agent proposals must stay inside the workspace; ${next} leads outside it`)
  }
  return { directory: current, lock: path.join(path.dirname(current), "agent-proposals.lock") }
}

const STATUSES = ["pending", "applying", "accepted", "rejected"]

// Only well-formed records are shown or decided; anything else is ignored rather than
// allowed to break the manager or sidebar.
async function readAll(location) {
  const names = (await readdir(location.directory)).filter((name) => /^prop-[a-f0-9]{8}\.json$/.test(name))
  const records = await Promise.all(names.map((name) => readFile(path.join(location.directory, name), "utf8")
    .then(JSON.parse).then((item) => wellFormed(item, name) ? item : undefined, () => undefined)))
  return records.filter(Boolean).sort((a, b) => a.at - b.at)
}

function wellFormed(item, name) {
  const text = (value, limit) => value === undefined || (typeof value === "string" && value.length <= limit)
  return item?.version === 1 && `${item.id}.json` === name && Number.isFinite(item.at) && typeof item.by === "string"
    && PROPOSAL_ACTIONS.includes(item.action) && typeof item.agent === "string" && AGENT_NAME.test(item.agent)
    && typeof item.reason === "string" && item.reason.length <= LIMITS.reason && STATUSES.includes(item.status)
    && text(item.model, LIMITS.model) && text(item.description, LIMITS.description) && (item.role === undefined || ROLES.includes(item.role))
    && (item.effect === undefined || item.status === "applying" && typeof item.effect === "object" && item.effect !== null && "before" in item.effect && "after" in item.effect)
}

async function store(location, proposal, flag) {
  const filename = path.join(location.directory, `${proposal.id}.json`)
  const text = `${JSON.stringify(proposal, null, 2)}\n`
  if (flag === "wx") {
    await writeFile(filename, text, { mode: 0o600, flag: "wx" })
    return proposal
  }
  const temporary = `${filename}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
    .then(() => rename(temporary, filename), async (error) => { await rm(temporary, { force: true }); throw error })
  return proposal
}
