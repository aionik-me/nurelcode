import { modelStrengths, physicalKey, resolveModel, DEFAULT_AGENT_STEPS } from "./registry.js"
import { agentBounds, agentRole, covers, equivalentModels, laneKey, laneProblem, mainReserve, preferenceOf, teamPolicy } from "./team-config.js"
import { laneOccupancy } from "./team-transport.js"
import { timedFetch } from "./timeout-signal.js"
import { cachedConnect, gatewayRoot, roleServing } from "./nurel-connect.js"
import { answeringModel } from "./nurel-leases.js"
import { currentKey } from "./keys.js"

// Kinds of work a model's strengths (nurelcode model strengths) make it the first choice for
// while its server has room.
const STRENGTHS = { review: ["review"] }
// How long one server's /slots answer is reused, how long a refusal or silence keeps it from
// being asked again (asking every few seconds would only repeat the refusal), and how long an
// answer may take.
const SLOTS_FRESH_MS = 2000
const SLOTS_FAILED_MS = 45000
const SLOTS_TIMEOUT_MS = 1000
const slotReads = new Map()
// Placements made in this process whose work is not in the team records yet (a start under way),
// per workspace and lane, and the last placement each workspace is making. liveLoad counts the
// first; placeInTurn makes placements one at a time per workspace, so starts in one turn see
// each other.
const held = new Map()
const reviewerHolds = new Set()
const turns = new Map()

// A free slot is not evidence that a gateway can serve a role. The current connect
// document wins over the last sync, including when a role has switched engines.
export function modelRoute(registry, reference, env) {
  const selected = resolveModel(registry, reference, false)
  const provider = selected.provider
  if (provider.kind !== "nurel") return {}
  const model = selected.model
  const doc = cachedConnect(provider, env)?.doc
  const role = model.id.startsWith("@")
  const live = doc && (role ? roleServing(doc, model.id.slice(1)) : doc.models.find((item) => item.alias === model.id))
  const state = doc ? live?.state ?? "offline" : model.gateway?.state
  return { gateway: gatewayRoot(provider.baseURL), id: model.id, vision: live?.caps?.vision ?? (role ? model.gateway?.images === "serving" : model.vision), window: live?.context?.window, busy: state === "busy",
    engine: doc ? live?.alias : role ? model.gateway?.serves : model.id,
    ready: state === undefined ? undefined : ["ready", "busy"].includes(state) && model.tools !== false && live?.caps?.tools !== false }
}

function availableNow(route) {
  return route.ready !== false && route.busy !== true
}

// Only an enabled reviewer on a different, serving route can take over. A user
// may have rebound the same agent while the old review kept its frozen model.
export function replacementReviewer(registry, review, { env = process.env, retired = false } = {}) {
  const prior = review.reviewer
  const model = prior.snapshot.model
  const failed = model.provider.models[model.alias]
  const restored = []
  const agents = Object.keys(registry.specialists).filter((id) => {
    const agent = registry.specialists[id]
    if (!agent.enabled || agentRole(agent) !== "reviewer" || !agent.model) return false
    const route = modelRoute(registry, agent.model, env)
    if (!route.ready) return false
    if (route.gateway !== gatewayRoot(model.provider.baseURL) || route.id !== failed.id && route.engine !== (failed.gateway?.serves ?? failed.id)) return true
    if (retired) restored.push(id)
    return false
  })
  return placements(registry, { agents: agents.length ? agents : restored, preferred: prior.agent, kind: "review", env })[0]?.agent
}

// Where dispatched work goes, best first, one entry per free agent: { agent, reference, note }.
// A named agent keeps the work while its server has room and its review route is ready. Otherwise
// the work goes to the agent with the most free openings: a model tagged for this kind of work
// first, then the named agent, then an agent on its own server before one whose full server
// overflows onto the same model elsewhere (main's own server keeps main's reserve), then the
// higher standing (main's rewards less its concerns, src/team-standing.js; empty when the user
// turned that off), then the most free openings, with the server's preference (team set
// --prefer) only breaking ties. An
// agent with no room anywhere comes last to queue on its own server. A capacity report
// asks for immediate placements only.
// note says, in one line, why the work did not go where it was asked for. An agent that cannot
// run beside the coordinator (laneProblem) is left out.
export function placements(registry, { agents, preferred, immediate = false, busy = new Set(), load = new Map(), reviews = new Map(), kind, authorTask, standing = new Map(), env = process.env }) {
  // Prefer another ready engine among otherwise equally available reviewers.
  // Never bypass a configured role or infer independence from an agent name.
  const coder = kind === "review" && authorTask?.snapshot?.model
  const author = coder?.provider?.kind === "nurel" && coder.provider.models[coder.alias]
  const engine = author && (answeringModel(authorTask.sessionID, coder.provider)?.alias ?? author.gateway?.serves ?? author.id)
  const usable = (id) => !busy.has(id) && registry.specialists[id]?.enabled && registry.specialists[id].model
    && !laneProblem(registry, id, resolveModel(registry, registry.specialists[id].model, false))
  const options = agents.filter(usable).map((agent, order) => {
    const own = registry.specialists[agent].model
    const room = laneRoom(registry, own, load)
    const moved = room > 0 ? undefined : equivalentModels(registry, own).map((reference) => ({ reference, room: laneRoom(registry, reference, load) }))
      .filter((option) => option.room > 0).sort((a, b) => b.room - a.room || serverPreference(registry, b.reference) - serverPreference(registry, a.reference))[0]
    const reference = moved?.reference ?? own
    const tags = modelStrengths(resolveModel(registry, reference, false))
    const route = immediate || kind === "review" ? modelRoute(registry, reference, env) : {}
    const unavailable = immediate ? !availableNow(route) : route.ready === false
    const alternate = engine && !engine.startsWith("@") && route.ready && route.engine && !route.engine.startsWith("@")
      && route.gateway === gatewayRoot(coder.provider.baseURL) && route.engine !== engine
    return { agent, reference, order, alternate: Boolean(alternate), reviews: reviews.get(agent) ?? 0, unavailable, busy: route.busy === true, own: !moved, room: moved?.room ?? room, prefer: serverPreference(registry, reference),
      strong: (STRENGTHS[kind] ?? []).some((tag) => tags.includes(tag)) }
  }).filter((option) => !immediate || option.room > 0 && !option.unavailable)
  const named = options.find((option) => option.agent === preferred)
  const kept = named?.own && named.room > 0 && !named.unavailable && !named.busy && !named.reviews ? named : undefined
  const ranked = options.filter((option) => option !== kept).sort((a, b) => Number(a.unavailable) - Number(b.unavailable) || Number(b.room > 0) - Number(a.room > 0) || Number(a.busy) - Number(b.busy) || a.reviews - b.reviews || Number(b.alternate) - Number(a.alternate) || Number(b.strong) - Number(a.strong)
    || Number(b.agent === preferred) - Number(a.agent === preferred) || Number(b.own) - Number(a.own)
    || (standing.get(b.agent) ?? 0) - (standing.get(a.agent) ?? 0) || b.room - a.room || b.prefer - a.prefer || a.order - b.order)
  return [...kept ? [kept] : [], ...ranked].map((option) => ({ agent: option.agent, reference: option.reference, ...placementNote(registry, option, preferred, busy, named?.unavailable, named?.busy || named?.reviews) }))
}

// Free openings on a model's lane: its capacity, less main's reserve on main's own unpinned
// server, less the work running or waiting there now.
export function laneRoom(registry, reference, load) {
  const selected = resolveModel(registry, reference, false)
  const main = resolveModel(registry, registry.main, false)
  const lane = laneKey(selected.provider, selected.model)
  const capacity = selected.model.slot === undefined ? teamPolicy(registry, selected.provider).concurrency : 1
  const reserve = main.model.slot === undefined && laneKey(main.provider, main.model) === lane ? mainReserve(registry) : 0
  return capacity - reserve - (load.get(lane) ?? 0)
}

// Agents that can take work named for id: enabled agents with its role, prompt, profile,
// permissions, steps, request and time bounds and effort, on a model that can do whatever its
// model can (covers), so a substitute never quietly gets less room, fewer tools or another way
// of working. A name that is not an enabled agent stays alone, so its start says why.
export function equivalentAgents(registry, id) {
  const named = Object.hasOwn(registry.specialists, id) ? registry.specialists[id] : undefined
  if (!named?.enabled || named.kind !== "agent" || !named.model) return [id]
  const traits = (name, item) => JSON.stringify([agentRole(item), item.prompt ?? null, item.paths ?? null, item.bash ?? null, item.profile ?? null,
    item.steps ?? DEFAULT_AGENT_STEPS, agentBounds(item), registry.effort?.[name] ?? null])
  const model = (item) => resolveModel(registry, item.model, false).model
  return Object.entries(registry.specialists).filter(([name, item]) => item.enabled && item.kind === "agent" && item.model
    && traits(name, item) === traits(id, named) && covers(model(named), model(item))).map(([name]) => name)
}

// Makes placements in this workspace one at a time: decide runs after the previous one, so the
// lane it holds (holdLane) is counted by the next.
export function placeInTurn(store, decide) {
  const turn = (turns.get(store.directory) ?? Promise.resolve()).then(decide)
  const settled = turn.catch(() => undefined).finally(() => {
    if (turns.get(store.directory) === settled) turns.delete(store.directory)
  })
  turns.set(store.directory, settled)
  return turn
}

// Counts work about to run on a reference's lane, until the returned function releases it.
export function holdLane(store, registry, reference, reviewer) {
  const selected = resolveModel(registry, reference, false)
  const key = `${store.directory}\0${laneKey(selected.provider, selected.model)}`
  held.set(key, (held.get(key) ?? 0) + 1)
  const pending = reviewer && { directory: store.directory, reviewer }
  if (pending) reviewerHolds.add(pending)
  const state = { held: true }
  return () => {
    if (!state.held) return
    state.held = false
    if (pending) reviewerHolds.delete(pending)
    const left = held.get(key) - 1
    if (left) held.set(key, left)
    else held.delete(key)
  }
}

// What runs on each lane now: every worker session holding or waiting for a generation there,
// every coder whose session keeps its context cached there (from setup until its candidate is
// ready to merge; an interrupted one runs nothing until resumed), every admitted review and every
// start this process is placing there. Given a
// fetch, a llama.cpp server's own count of busy slots, less main's open requests (main has its
// reserve), is used where it is higher: other projects and tools share the server, and their work
// never reaches this workspace's lanes.
export async function liveLoad(store, registry, { fetch: request, env = process.env, reviews } = {}) {
  const references = Object.entries(registry.providers).flatMap(([id, provider]) => provider.kind === "openai-images" ? [] : Object.keys(provider.models).map((alias) => `${id}/${alias}`))
  const lanes = [...new Set(references.map((reference) => {
    const selected = resolveModel(registry, reference, false)
    return laneKey(selected.provider, selected.model)
  }))]
  const [occupancy, tasks, busy] = await Promise.all([laneOccupancy(store, lanes), store.tasks({ activeOnly: true }), slotsBusy(registry, request, env)])
  const sessions = new Map([...occupancy].map(([lane, value]) => [lane, value.sessions]))
  const add = (lane, holder) => sessions.set(lane, (sessions.get(lane) ?? new Set()).add(holder))
  for (const task of tasks.filter((item) => !["interrupted", "stopped"].includes(item.phase) && !["ready", "integrating"].includes(item.state))) {
    // Connect does not pin a slot between turns. Count any real outstanding
    // lease above, but never charge an idle coder alongside its reviewer.
    if (task.snapshot.model.provider?.kind === "nurel" && ["waiting-review", "reviewing", "approved", "testing"].includes(task.state)) continue
    add(task.snapshot.model.lane, task.sessionID ?? task.id)
  }
  const count = (agent) => reviews?.set(agent, (reviews.get(agent) ?? 0) + 1)
  if (reviews) for (const hold of reviewerHolds) if (hold.directory === store.directory) count(hold.reviewer)
  for (const task of tasks.filter((item) => ["waiting-review", "reviewing"].includes(item.state) && item.reviewID)) {
    const review = await store.records("reviews").read(`${task.reviewID}.json`)
    if (review?.reviewer?.agent) count(review.reviewer.agent)
    if (typeof review?.reviewer?.snapshot?.model?.lane === "string") add(review.reviewer.snapshot.model.lane, review.sessionID ?? review.id)
  }
  return new Map([...new Set([...lanes, ...sessions.keys()])].map((lane) => [lane,
    Math.max((sessions.get(lane)?.size ?? 0) + (held.get(`${store.directory}\0${lane}`) ?? 0), (busy.get(lane) ?? 0) - (occupancy.get(lane)?.main ?? 0))]))
}

// Free openings per server for coders and reviewers, as main reads them in a team note:
// "coders 192.0.2.26:8082 4/6, 192.0.2.21:8001 2/6 overflow; reviewers …". A server
// a role reaches only by overflow is marked so. Empty when no lane has room.
export function freeLanes(registry, load) {
  const roles = [["coders", "coder"], ["reviewers", "reviewer"]].map(([label, role]) => {
    const own = [...new Set(Object.values(registry.specialists).filter((item) => item.enabled && item.kind === "agent" && item.model && agentRole(item) === role).map((item) => item.model))]
    // A lane the role has its own agents on is listed as theirs, never as overflow.
    const lanes = [...own.map((reference) => [reference, false]), ...own.flatMap((reference) => equivalentModels(registry, reference)).map((reference) => [reference, true])]
      .reduce((found, [reference, overflow]) => {
        if (!availableNow(modelRoute(registry, reference, process.env))) return found
        const selected = resolveModel(registry, reference, false)
        const lane = laneKey(selected.provider, selected.model)
        const capacity = selected.model.slot === undefined ? teamPolicy(registry, selected.provider).concurrency : 1
        return found.has(lane) ? found : found.set(lane, { host: physicalKey(selected.provider.baseURL), room: laneRoom(registry, reference, load), capacity, overflow })
      }, new Map())
    const free = [...lanes.values()].filter((lane) => lane.room > 0).map((lane) => `${lane.host} ${lane.room}/${lane.capacity}${lane.overflow ? " overflow" : ""}`)
    return free.length ? `${label} ${free.join(", ")}` : ""
  })
  return roles.filter(Boolean).join("; ")
}

function serverPreference(registry, reference) {
  return preferenceOf(registry, resolveModel(registry, reference, false).provider)
}

// A substitute names the model it runs, and the named agent's when they differ.
function placementNote(registry, option, preferred, busy, unavailable, routeBusy) {
  const host = (reference) => physicalKey(resolveModel(registry, reference, false).provider.baseURL)
  const model = (reference) => resolveModel(registry, reference, false).model.id
  const own = registry.specialists[option.agent].model
  if (preferred && option.agent !== preferred && Object.hasOwn(registry.specialists, preferred)) {
    const named = registry.specialists[preferred].model
    return { note: `${preferred} ${unavailable ? "is unavailable" : routeBusy || busy.has(preferred) ? "is busy" : `has no free opening on ${host(named)}`}, so ${option.agent} took it on ${host(option.reference)} with ${model(option.reference)}`
      + `${model(option.reference) === model(named) ? "" : ` instead of ${model(named)}`}` }
  }
  if (option.reference !== own) return { note: `${host(own)} is full, so ${option.agent} runs on ${host(option.reference)} with the same model` }
  return {}
}

// Busy slots per slotless llama.cpp server lane, from the server's /slots. Providers on one server
// share it; the first by name that names a key decides the key, and a key that is not set skips
// the server rather than sending a request it would refuse. A server that refuses, stays silent
// or answers without a slot list adds nothing.
async function slotsBusy(registry, request, env) {
  if (!request) return new Map()
  const servers = Object.entries(registry.providers).filter(([, provider]) => provider.contextSource === "llama.cpp" && Object.values(provider.models).some((model) => model.slot === undefined))
    .sort(([a], [b]) => a.localeCompare(b)).reduce((found, [, provider]) => found.set(physicalKey(provider.baseURL), [...found.get(physicalKey(provider.baseURL)) ?? [], provider]), new Map())
  const counts = await Promise.all([...servers].map(async ([lane, providers]) => {
    const provider = providers.find((item) => item.apiKeyEnv) ?? providers[0]
    const key = provider.apiKeyEnv && currentKey(provider.apiKeyEnv, env)
    if (provider.apiKeyEnv && !key) return [lane, 0]
    const root = provider.baseURL.replace(/\/v1\/?$/, "").replace(/\/$/, "")
    const cached = slotReads.get(root)
    if (cached && Date.now() - cached.at < (cached.failed ? SLOTS_FAILED_MS : SLOTS_FRESH_MS)) return [lane, await cached.count]
    const read = { at: Date.now(), failed: false, count: undefined }
    read.count = timedFetch(request, SLOTS_TIMEOUT_MS)(`${root}/slots`, { headers: key ? { Authorization: `Bearer ${key}` } : {} })
      .then(async (response) => {
        if (response.ok) return response.json()
        // The refusal's body is dropped, so its connection is free.
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`HTTP ${response.status}`)
      })
      .then((slots) => {
        if (!Array.isArray(slots)) throw new Error("No slot list")
        return slots.filter((slot) => slot?.is_processing === true).length
      })
      .catch(() => {
        read.failed = true
        return 0
      })
    slotReads.set(root, read)
    return [lane, await read.count]
  }))
  return new Map(counts)
}
