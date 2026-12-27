import { choiceUsers, needsLane, physicalKey, resolveModel, validateRegistry } from "./registry.js"

// Moving an agent that runs beside the main conversation (see needsLane) onto a llama.cpp
// server takes a slot nobody else holds there, keeping its current one when it can and reusing
// an alias already pinned to that slot, so choosing a model never puts two conversations on
// one cache. A slot another project's choice is on comes after the rest, and an alias another
// choice in force is on (choiceUsers: the defaults or another project's) is never re-pinned.
export function placeAgent(registry, name, reference) {
  const target = resolveModel(registry, reference)
  const specialist = Object.hasOwn(registry.specialists, name ?? "") ? registry.specialists[name] : undefined
  // Before a main model is set up there is no main lane to share or keep free.
  const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
  // A chat agent talks in the main session: on the main model's own server, it uses main's lane.
  if (main && specialist?.role === "primary" && target.model.slot !== undefined && physicalKey(target.provider.baseURL) === physicalKey(main.provider.baseURL)
    && target.model.id === main.model.id) return { registry, reference: registry.main }
  const count = target.provider.parallelSlots
  if (!count || !specialist || !needsLane(registry, specialist)) return { registry, reference }
  const candidate = structuredClone(registry)
  const server = physicalKey(target.provider.baseURL)
  const pinned = main && resolveModel(candidate, candidate.main, false)
  const elsewhere = choiceUsers(registry).filter((use) => use.project !== undefined)
  // An unpinned main model lets the server pick any slot; pin it before handing one out: in place, or
  // on an alias of its own pinned to slot 0 when another choice is on main's.
  const unpinned = pinned && physicalKey(pinned.provider.baseURL) === server && pinned.model.slot === undefined
  const shared = unpinned && elsewhere.some((use) => use.reference === candidate.main)
  if (unpinned && !shared) pinned.model.slot = 0
  if (shared) candidate.main = slotAlias(candidate, pinned, 0)
  const holders = slotHolders(candidate, server, name)
  const current = specialist.model ? resolveModel(registry, specialist.model, false) : undefined
  // Slots an offered model is pinned to come last: a worker there would stop that model
  // from being a coordinator lane the session can switch to.
  const offered = new Set(Object.values(target.provider.models).filter((model) => model.offered).map((model) => model.slot))
  // Slots of this physical server that another project's main, enabled agents and members run on, under
  // any provider naming it: a preference, so they come last and are taken only when nothing else is free.
  const runs = (use) => {
    const [first, name, member] = use.key.split(".")
    return first === "main" || (first === "specialists" ? registry.specialists[name]?.enabled : registry.council?.members?.[member]?.enabled)
  }
  const held = new Set(elsewhere.filter(runs).map((use) => {
    const provider = registry.providers[use.reference.slice(0, use.reference.indexOf("/"))]
    const model = provider?.models[use.reference.slice(use.reference.indexOf("/") + 1)]
    return model?.slot !== undefined && physicalKey(provider.baseURL) === server ? model.slot : undefined
  }).filter((slot) => slot !== undefined))
  const rank = (slot) => Number(offered.has(slot)) * 2 + Number(held.has(slot))
  const ids = Array.from({ length: count }, (_, slot) => slot).sort((a, b) => rank(a) - rank(b))
  const slot = [target.model.offered ? undefined : target.model.slot, current && physicalKey(current.provider.baseURL) === server ? current.model.slot : undefined]
    .filter((slot) => !held.has(slot)).concat(ids)
    .find((slot) => slot !== undefined && slot < count && !holders.has(slot))
    // Coders on one slot take turns through the team scheduler.
    ?? (isCoder(specialist) ? ids.find((slot) => holders.get(slot)?.coder) : undefined)
  if (slot === undefined)
    throw new Error(`All ${count} slots on ${new URL(target.provider.baseURL).host} are taken (${[...holders].sort(([a], [b]) => a - b).map(([slot, holder]) => `slot ${slot}: ${holder.id}`).join(", ")}). `
      + `Move or disable one of them, or record more slots with nurelcode slots configure --slots N if the server runs more.`)
  const placed = slotAlias(candidate, target, slot)
  return { registry: validateRegistry(candidate), reference: placed }
}

// The reference of selected's model pinned to slot in candidate: its own alias when it is pinned
// there, else one already pinned there, else a new one, added to candidate.
function slotAlias(candidate, selected, slot) {
  const provider = candidate.providers[selected.providerID]
  const existing = slot === selected.model.slot ? selected.alias
    : Object.entries(provider.models).find(([, model]) => model.id === selected.model.id && model.slot === slot)?.[0]
  if (existing) return `${selected.providerID}/${existing}`
  // Names are at most 48 characters; leave room for -slot-N and a -K disambiguator.
  const base = selected.alias.replace(/-slot-\d+$/, "").slice(0, 36).replace(/-+$/, "")
  const alias = Array.from({ length: 100 }, (_, index) => `${base}-slot-${slot}${index ? `-${index}` : ""}`).find((alias) => !Object.hasOwn(provider.models, alias))
  const model = structuredClone(selected.model)
  delete model.offered
  // A new alias was never named otherwise: the names the original had stay its own.
  delete model.formerly
  provider.models[alias] = { ...model, name: `${selected.model.name ?? base} · slot ${slot}`, slot }
  return `${selected.providerID}/${alias}`
}

// Who holds each slot on one physical server: the main session (unless leaving it out) and
// the enabled agents that need a lane of their own.
export function slotHolders(registry, server, except, includeMain = true) {
  const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
  const holders = new Map()
  if (includeMain && main && physicalKey(main.provider.baseURL) === server && main.model.slot !== undefined) holders.set(main.model.slot, { id: "main session", coder: false })
  for (const [id, item] of Object.entries(registry.specialists)) {
    if (id === except || !item.enabled || !item.model || !needsLane(registry, item)) continue
    const selected = resolveModel(registry, item.model, false)
    if (physicalKey(selected.provider.baseURL) === server && selected.model.slot !== undefined && !holders.has(selected.model.slot))
      holders.set(selected.model.slot, { id, coder: isCoder(item) })
  }
  return holders
}

function isCoder(item) {
  return item.kind === "agent" && item.role === "coder"
}

// Record how many slots the server actually serves, without assigning anyone to them.
// A server that grew has spare lanes; one that shrank must not keep a pinned id it lost.
export function configureSlotCount(registry, slots) {
  const candidate = structuredClone(registry)
  const main = resolveModel(candidate, candidate.main)
  if (main.provider.kind !== "openai-compatible" || main.provider.contextSource !== "llama.cpp")
    throw new Error("Slot routing requires a llama.cpp main provider with contextSource: llama.cpp")
  const count = Number(slots)
  if (!Number.isSafeInteger(count) || count < 2) throw new Error("--slots must be at least 2")
  const assigned = Object.entries(main.provider.models).filter(([, model]) => model.slot !== undefined && model.slot >= count)
  if (assigned.length) throw new Error(`${assigned.map(([alias, model]) => `${main.providerID}/${alias} uses slot ${model.slot}`).join(", ")}; move it before lowering --slots to ${count}`)
  main.provider.parallelSlots = count
  // A recorded slot count with an unpinned main model would let the server hand main any slot.
  main.model.slot ??= 0
  return validateRegistry(candidate)
}

export function configureSlots(registry, name, options = {}) {
  const candidate = structuredClone(registry)
  const main = resolveModel(candidate, candidate.main)
  const specialist = Object.hasOwn(candidate.specialists, name ?? "") ? candidate.specialists[name] : undefined
  if (!specialist || specialist.kind !== "agent") {
    const agents = Object.entries(registry.specialists).filter(([, item]) => item.kind === "agent").map(([id]) => id).sort()
    throw new Error(name
      ? `--agent must name an existing native agent. Configured: ${agents.join(", ") || "none"}`
      : `Use slots configure --agent NAME to pin an agent, or slots configure --slots N alone to record the server's slot count. Configured agents: ${agents.join(", ") || "none"}`)
  }
  if (main.provider.kind !== "openai-compatible" || main.provider.contextSource !== "llama.cpp")
    throw new Error("Slot routing requires a llama.cpp main provider with contextSource: llama.cpp")
  // Omitted values keep what is recorded, so pinning one agent never shrinks the server or moves main.
  const count = Number(options.slots ?? main.provider.parallelSlots ?? 2)
  const mainSlot = Number(options["main-slot"] ?? main.model.slot ?? 0)
  if (!Number.isSafeInteger(count) || count < 2) throw new Error("--slots must be at least 2")
  // Other agents' slots; main may be moving, so its slot is compared separately.
  const holders = slotHolders(candidate, physicalKey(main.provider.baseURL), name, false)
  const current = specialist.model ? resolveModel(candidate, specialist.model, false) : undefined
  const free = [current?.providerID === main.providerID ? current.model.slot : undefined, ...Array.from({ length: count }, (_, slot) => slot)]
    .find((slot) => slot !== undefined && slot !== mainSlot && slot < count && !holders.has(slot))
  const agentSlot = Number(options["agent-slot"] ?? free ?? 1)
  const host = new URL(main.provider.baseURL).host
  if (![mainSlot, agentSlot].every((slot) => Number.isSafeInteger(slot) && slot >= 0 && slot < count))
    throw new Error(`${host} has slots 0-${count - 1} recorded; --main-slot ${mainSlot} and --agent-slot ${agentSlot} must be in that range. If the server runs more, add --slots N`)
  if (mainSlot === agentSlot) throw new Error(`Slot ${mainSlot} is the main session's; choose a different --agent-slot`)
  const reused = Object.entries(main.provider.models).find(([alias, model]) => alias !== main.alias && model.id === main.model.id && model.slot === agentSlot)?.[0]
  const alias = reused ?? `${name.slice(0, 30)}-slot-${agentSlot}`
  const reference = `${main.providerID}/${alias}`
  if (main.alias === alias) throw new Error("Main alias conflicts with the agent slot alias")
  // Another enabled role's slot would make both conversations evict each other's cache.
  const taken = [agentSlot, mainSlot].find((slot) => holders.has(slot))
  if (taken !== undefined) {
    const open = Array.from({ length: count }, (_, slot) => slot).filter((slot) => slot !== mainSlot && !holders.has(slot))
    throw new Error(`Slot ${taken} is already assigned to ${holders.get(taken).id}; ${open.length ? `free: ${open.join(", ")}` : "no slot is free"}. Choose another --agent-slot or --main-slot`)
  }
  const existing = main.provider.models[alias]
  if (existing && specialist.model !== reference && (existing.slot !== agentSlot || existing.id !== main.model.id))
    throw new Error(`Model alias ${reference} already exists; rename it before configuring this slot`)
  const previous = specialist.model && specialist.model !== reference ? resolveModel(candidate, specialist.model, false) : undefined
  main.provider.parallelSlots = count
  main.model.slot = mainSlot
  candidate.compaction = { ...candidate.compaction, prune: false }
  candidate.defaultAgent = "nurel"
  if (!reused) {
    const model = structuredClone(main.model)
    delete model.offered
    delete model.formerly
    main.provider.models[alias] = { ...model, name: `${main.model.name ?? main.alias} · slot ${agentSlot}`, slot: agentSlot }
  }
  candidate.specialists[name] = { ...specialist, enabled: true, background: true, model: reference }
  // Drop this agent's previous generated slot alias so doctor and config stop using it, unless
  // a choice in force still runs on it (choiceUsers): a council member may hold that slot now the
  // agent is leaving, or another project's choice be on it.
  if (previous && previous.providerID === main.providerID && previous.alias.startsWith(`${name.slice(0, 30)}-slot-`)
    && !choiceUsers(candidate).some((use) => use.reference === specialist.model))
    delete main.provider.models[previous.alias]
  return validateRegistry(candidate)
}
