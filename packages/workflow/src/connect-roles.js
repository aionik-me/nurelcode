import { choiceUsers, loadRegistry } from "./registry.js"
import { loadKeys } from "./keys.js"
import { GATEWAY_ROLES, connectModels, gatewayRoot, gatewayState, readConnect, readRoles, refreshMedia, setRoleChoice } from "./nurel-connect.js"
import { syncModels } from "./model-sync.js"

// Nurel Connect role choices, as the app's Connect roles dialog (src/tui.jsx) and nurelcode connect
// roles (src/connect-command.js) show and change them. A role (@main, @coder, @reviewer, or another
// the gateway offers, @video's being its video engines) is an ordered chain of the gateway's aliases: the gateway answers with the
// first one that can serve. A choice belongs to the key, not to the machine; going back to the
// gateway's choice drops it. A library, not a plugin.

/**
 * The roles of the gateway set up here (the one named, the main model's of the project at workspace,
 * or the only one), for this key: { providerID, name, user, doc, roles } with roles as roleRows lists
 * them. Reads the gateway's roles and its connect document; errors are the gateway's, in
 * gatewayMessage's words.
 */
export async function loadConnectRoles(filename, { provider: name, workspace, env = process.env, transport = fetch } = {}) {
  const [providerID, provider] = gatewayFor(await loadRegistry(filename, workspace), name)
  await loadKeys([provider.apiKeyEnv], env)
  const [roles, read] = await Promise.all([readRoles(provider, env, transport), readConnect(provider, env, transport)])
  return { providerID, name: read.doc.gateway?.name ?? provider.gateway?.name ?? gatewayRoot(provider.baseURL), user: roles.user ?? read.doc.user?.name, doc: read.doc,
    roles: roleRows(roles, read.doc, agentRoles(await loadRegistry(filename), providerID)) }
}

/**
 * Each role in NurelCode's order (main, coder, reviewer, then the others by name), from the
 * gateway's roles answer and its connect document: { role, chain, source (user, operator or
 * default), active (the alias answering now), model (the model behind it, when it names another),
 * context (its window), about, tools (agents use it, so every model in its chain needs tool calls),
 * and for @video kind "video" and available (the engines its chain may name: { alias, state? }) }.
 * agents: the roles NurelCode's agents ask for. Pure.
 */
export function roleRows(roles, doc, agents = new Set(GATEWAY_ROLES)) {
  const listed = { ...Object.fromEntries(Object.keys(doc.roles).map((role) => [role, {}])), ...roles.roles }
  const names = [...GATEWAY_ROLES.filter((role) => Object.hasOwn(listed, role)), ...Object.keys(listed).filter((role) => !GATEWAY_ROLES.includes(role)).sort()]
  return names.map((role) => ({ role, chain: Array.isArray(listed[role].chain) ? listed[role].chain : Array.isArray(doc.roles[role]) ? doc.roles[role] : [],
    source: listed[role].source ?? "default", active: listed[role].active, model: listed[role].model !== listed[role].active ? listed[role].model : undefined,
    context: Number.isSafeInteger(listed[role].context?.window) ? listed[role].context.window : undefined, about: listed[role].about ?? roles.profiles?.[role],
    // @video's chain holds video engines, not chat models: no agent calls tools on it, and the names it
    // takes are the engines the gateway lists under it (available), not its models.
    tools: listed[role].kind !== "video" && agents.has(role), ...(listed[role].kind === "video" ? { kind: "video", available: engineNames(listed[role].available) } : {}) }))
}

// The engines a video role may name, as the roles answer lists them: names, or { model | id, state }.
function engineNames(available) {
  return (Array.isArray(available) ? available : []).map((item) => typeof item === "string" ? { alias: item } : { alias: item?.model ?? item?.id ?? item?.alias, ...(typeof item?.state === "string" ? { state: item.state } : {}) })
    .filter((item) => typeof item.alias === "string" && item.alias)
}

/**
 * The gateway's models a role's chain can take next, those already in it left out: { alias, state,
 * running, tools, vision, context, reason (why it cannot serve now), refused (why it cannot be in
 * this role's chain: an agents' role needs tool calls) }. Those that can serve now first, then the
 * rest, then the refused. Pure.
 */
export function chainChoices(doc, row, chain = []) {
  // A video engine's state is the gateway's word for it, when it gives one; a name alone says nothing.
  if (row.kind === "video") return row.available.filter((item) => !chain.includes(item.alias))
    .map((item) => ({ alias: item.alias, ...(item.state ? { state: item.state, running: !/down|disabled|offline|unavailable|error/i.test(item.state) } : {}), video: true }))
  const rank = (choice) => choice.refused ? 2 : choice.running ? 0 : 1
  return connectModels(doc).filter((entry) => !entry.model.gateway.role && !chain.includes(entry.model.id)).map((entry) => {
    const reason = gatewayState(entry.model)
    return { alias: entry.model.id, state: entry.model.gateway.state, running: !reason, tools: entry.model.tools, vision: entry.model.vision, context: entry.model.context,
      ...(reason ? { reason } : {}), ...(row.role === "vision" && !entry.model.vision ? { refused: `${entry.model.id} cannot read images for @vision` } : row.tools && !entry.model.tools ? { refused: `${entry.model.id} takes no tool calls, which the agents on @${row.role} need` } : {}) }
  }).toSorted((a, b) => rank(a) - rank(b))
}

// Why a chain cannot be saved for a role, or undefined: it names no model, a model the gateway does
// not offer this key, or one without tool calls for a role agents use.
export function roleChoiceProblem(doc, row, aliases, name = doc.gateway?.name ?? "The gateway") {
  const video = row.kind === "video"
  const offered = video ? row.available.map((item) => item.alias) : doc.models.map((model) => model?.alias).filter((alias) => typeof alias === "string")
  const unknown = aliases.filter((alias) => !offered.includes(alias))
  if (!aliases.length) return `Choose at least one ${video ? "engine" : "model"} for @${row.role}, or go back to the gateway's choice`
  // Without the engines listed, the gateway's own refusal names the valid ones.
  if (video) return unknown.length && offered.length ? `${name} offers your key no video engine named ${unknown.join(", ")}; it offers ${offered.join(", ")}` : undefined
  if (unknown.length) return `${name} offers your key no model named ${unknown.join(", ")}; it offers ${offered.join(", ")}`
  if (row.role === "vision" && aliases.some((alias) => doc.models.find((model) => model.alias === alias)?.caps?.vision !== true))
    return "Choose models that can read images for @vision"
  const toolless = row.tools ? aliases.filter((alias) => doc.models.find((model) => model.alias === alias)?.caps?.tools !== true) : []
  if (toolless.length) return `${toolless.join(", ")} take${toolless.length === 1 ? "s" : ""} no tool calls, which the agents on @${row.role} need; choose models with tool calling`
}

/**
 * Saves the key's own chain for a role (aliases in order), or null to go back to the operator's or
 * the gateway's choice, then follows the gateway's connect document at once, as its role.changed
 * event would have the running app do: { providerID, entry (the role as the gateway answers it now),
 * synced (syncModels' result) }. A chain the gateway cannot take is refused before it is sent: the key's
 * choice is every project's, so a role any project's agents use needs tool calls.
 */
export async function saveRoleChoice(filename, { provider: name, role, aliases, workspace, env = process.env, transport = fetch }) {
  const [providerID, provider] = gatewayFor(await loadRegistry(filename, workspace), name)
  await loadKeys([provider.apiKeyEnv], env)
  const [roles, read] = await Promise.all([readRoles(provider, env, transport), readConnect(provider, env, transport)])
  const agents = agentRoles(await loadRegistry(filename), providerID)
  const row = roleRows(roles, read.doc, agents).find((item) => item.role === role) ?? { role, tools: agents.has(role) }
  if (aliases) {
    const problem = roleChoiceProblem(read.doc, row, aliases, provider.gateway?.name ?? providerID)
    if (problem) throw new Error(problem)
  }
  const answer = await setRoleChoice(provider, role, aliases, env, transport)
  // The video capabilities follow the key's order (their first engine is the one a plain take runs
  // on), so they are read again at once for the video tool, here and through the cache file.
  if (row.kind === "video") await refreshMedia(provider, env, transport, { force: true })
  return { providerID, entry: answer?.roles?.[role], synced: await syncModels({ filename, env, fetch: transport, gatewaysOnly: true }) }
}

// The gateway a role choice is for: the one named, the main model's, or the only one set up.
export function gatewayFor(registry, name) {
  const gateways = Object.entries(registry.providers).filter(([, provider]) => provider.kind === "nurel")
  const main = registry.main?.split("/")[0]
  const chosen = name ? gateways.find(([id]) => id === name) : gateways.find(([id]) => id === main) ?? (gateways.length === 1 ? gateways[0] : undefined)
  if (chosen) return chosen
  throw new Error(name ? `${name} is not a nurel gateway set up here${gateways.length ? `; gateways: ${gateways.map(([id]) => id).join(", ")}` : ""}`
    : gateways.length ? `Several gateways are set up (${gateways.map(([id]) => id).join(", ")}); name one with --provider NAME` : "No nurel gateway is set up; connect one with nurelcode connect URL")
}

// The roles NurelCode's agents ask for on a gateway: main, coder and reviewer, and any other that
// main, an agent or a council member is on, by default or in any project (choiceUsers). Every agent calls tools.
function agentRoles(registry, providerID) {
  const models = registry.providers[providerID].models
  return new Set([...GATEWAY_ROLES, ...choiceUsers(registry).filter((use) => {
    const [scope, name] = use.key.split(".")
    return scope !== "specialists" || registry.specialists[name]?.kind === "agent"
  }).map((use) => use.reference)
    .filter((reference) => reference.startsWith(`${providerID}/`)).map((reference) => models[reference.slice(providerID.length + 1)]?.gateway?.role).filter(Boolean)])
}
