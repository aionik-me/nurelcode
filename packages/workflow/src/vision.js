import { resolveModel, serverKey, validateRegistry } from "./registry.js"

// Slots share weights and image capability. Router paths, model ids and credentials
// can name different backends on one host, so none of those boundaries are collapsed.
export function visionIdentity(provider, model) {
  return model.id ? JSON.stringify([provider.kind, serverKey(provider.baseURL), model.id, provider.apiKeyEnv ?? null]) : undefined
}

/**
 * Independent visual checks prefer the user's vision specialist. When main is
 * a gateway role, prefer the same account's dedicated reader. Otherwise use
 * main's vision or an available gateway reader.
 */
export function visionBacking(registry) {
  const specialist = Object.entries(registry.specialists).find(([, item]) => item.enabled && item.kind === "vision")?.[0]
  if (specialist) return { specialist, model: registry.specialists[specialist].model }
  const main = registry.main && resolveModel(registry, registry.main, false).model
  const available = main?.vision === true && main.gateway?.images !== "none" && (!main.gateway?.state || ["ready", "busy"].includes(main.gateway.state))
  // A gateway can route both roles to vision. Use its dedicated reader for
  // independent checks while keeping direct main selections and helpers intact.
  if (main?.gateway?.role === "main") {
    const reader = gatewayRole(registry, "vision", (model) => model.vision && !["none", "other"].includes(model.gateway.images))
    if (reader?.startsWith(registry.main.split("/")[0] + "/")) return { gateway: true, model: reader }
  }
  // A role can advertise vision solely because another model in its chain sees images.
  if (available && main.gateway?.images !== "other") return { main: true, model: registry.main }
  const gateway = gatewayVision(registry)
  if (gateway) return { gateway: true, model: gateway }
  if (available) return { main: true, model: registry.main }
}

// Prefer the main account's role, then other configured gateways. Never send
// images to a text-only route just because it is called @vision.
export function gatewayRole(registry, role, accepts = () => true) {
  const primary = registry.main?.split("/")[0]
  const choices = Object.entries(registry.providers).filter(([, provider]) => provider.kind === "nurel")
    .flatMap(([id, provider]) => Object.entries(provider.models).filter(([, model]) => model.gateway?.role === role
      && ["ready", "busy"].includes(model.gateway?.state) && accepts(model))
      .map(([alias, model]) => ({ reference: `${id}/${alias}`, rank: Number(id !== primary) * 2 + Number(model.gateway.state === "busy") })))
  return choices.sort((a, b) => a.rank - b.rank)[0]?.reference
}

export function gatewayVision(registry) {
  const sees = (model) => model.vision === true && model.gateway?.images !== "none"
  return gatewayRole(registry, "vision", sees) ?? gatewayRole(registry, undefined, sees)
}

export function visionReport(registry, reference) {
  const selected = resolveModel(registry, reference, false)
  const detected = selected.model.visionDetected
  const current = detected && detected.identity === visionIdentity(selected.provider, selected.model)
  return {
    model: reference, enabled: selected.model.vision === true,
    available: current ? detected.available : null,
    ...(current ? { source: detected.source } : {}),
    aliases: selected.model.id ? matchingAliases(registry, reference) : [reference],
  }
}

export function setVision(registry, reference, enabled) {
  if (typeof enabled !== "boolean") throw new Error("Use model vision PROVIDER/ALIAS on|off|show")
  if (resolveModel(registry, reference).provider.kind === "openai-images") throw new Error("Image generators do not accept chat image input")
  const aliases = matchingAliases(registry, reference)
  const dependent = Object.entries(registry.specialists).find(([, agent]) => agent.enabled && agent.kind === "vision" && aliases.includes(agent.model))
  if (!enabled && dependent)
    throw new Error(`${dependent[0]} needs image input on ${dependent[1].model}; run nurelcode deactivate ${dependent[0]} first`)
  const candidate = structuredClone(registry)
  for (const alias of aliases) resolveModel(candidate, alias).model.vision = enabled
  return validateRegistry(candidate)
}

// Apply observations under updateRegistry's lock, after network work. A concurrent
// endpoint/model change must not receive evidence collected for the previous backend.
export function recordVision(registry, discovered) {
  const candidate = structuredClone(registry)
  for (const item of discovered) {
    const split = item.model.indexOf("/")
    const provider = candidate.providers[item.model.slice(0, split)]
    const model = provider?.models[item.model.slice(split + 1)]
    if (!model?.id || !item.vision || visionIdentity(provider, model) !== item.vision.identity) continue
    for (const reference of matchingAliases(candidate, item.model))
      resolveModel(candidate, reference).model.visionDetected = { available: item.vision.available, source: item.vision.source, identity: item.vision.identity }
  }
  return validateRegistry(candidate)
}

function matchingAliases(registry, reference) {
  const selected = resolveModel(registry, reference)
  const identity = visionIdentity(selected.provider, selected.model)
  return Object.entries(registry.providers).flatMap(([id, provider]) => Object.entries(provider.models)
    .filter(([, model]) => visionIdentity(provider, model) === identity).map(([alias]) => `${id}/${alias}`))
}
