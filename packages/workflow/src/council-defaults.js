import { creativeModel, modelStrengths, loadRegistry, resolveModel, updateRegistry, validateRegistry } from "./registry.js"
import { councilNameProblem } from "./council-config.js"
import { thinks } from "./output-budget.js"
import { agentRole } from "./team-config.js"
import { offeredModels, selectableModels } from "./agent-admin.js"
import { addEndpoint } from "./endpoint-setup.js"

// The council a setup starts with: members who think differently, each on its own model where the
// servers offer that many, at the most effort each model takes ("max" resolves to a model's highest
// level at its turn). They deliberate on decisions when asked with /council; they are not the code
// reviewers, who read each coder's change before it merges. Set up once, by setup's or connect's
// team step or else at the first launch, when the registry has no council at all: a council the
// user emptied stays empty, and the user changes members in /council like any others. Each draws in
// a council pack (src/ui/avatars.js), unlike any role at work and each other; prefers: a strength
// the member takes a model tagged with when there is one.
export const DEFAULT_COUNCIL = [
  { name: "skeptic", avatar: "sage", color: "warning", summary: "Assumes the plan is wrong until evidence says otherwise.",
    description: "The skeptic. Assume the plan or change is wrong until evidence says otherwise: hunt for bugs, unstated assumptions, missing tests, security and data risks, and claims nobody checked. Prefer a command and its output to an opinion, and say plainly what would change your mind." },
  { name: "pragmatist", avatar: "gear", color: "success", summary: "Finds the simplest path that ships and holds up.",
    description: "The pragmatist. Find the simplest path that ships and holds up: what to cut, what to defer, and what it costs to build, run and maintain. Weigh effort against value, name the smallest next step, and push back on complexity the goal does not need." },
  { name: "inventor", avatar: "flask", color: "accent", prefers: "ideation", summary: "Reframes the problem: one bold option and one safe one.",
    description: "The inventor. Think differently from the plan in front of you: propose alternatives, reframe the problem, borrow ideas from other fields, and imagine what users would love. Offer at least one bold option and one safe one, each concrete enough to try." },
]

// Which model each default member takes, from the chat models at hand (set up or on a server):
// { key, id, host, strengths, thinking, parameters, main, team }. The council deliberates apart
// from the working team, so team says how close a model is to it: 2 for a model a coder or code
// reviewer works on and for a gateway's @coder and @reviewer roles, 1 for the same weights under
// another name (such as the alias answering one of those roles), 0 for none. Members take only the
// models furthest from the team, sharing them rather than moving closer: spread over servers first
// so large models do not crowd one machine, then over models. Ranked: tagged good for council or
// ideation; between 7B and 80B parameters (unknown counts as fitting); thinking; main's model last.
// A member that prefers a strength takes the best model tagged with it, which the others leave to
// it while there are models enough. With fewer models than members, members share them, best first.
export function pickCouncilModels(candidates) {
  // The same weights under two names on one server count once; on two servers they are two places to sit.
  const ranked = [...new Map(candidates.filter((item) => item.id).map((item) => [`${item.host}\u0000${item.id}`, item])).values()]
    .toSorted((a, b) => rank(a).reduce((order, value, index) => order || value - rank(b)[index], 0))
  const pool = ranked.filter((item) => (item.team ?? 0) === (ranked[0]?.team ?? 0))
  const preferred = (member) => member.prefers ? ranked.find((item) => item.creative) ?? pool.find((item) => item.strengths?.includes(member.prefers)) : undefined
  const reserved = DEFAULT_COUNCIL.map(preferred).filter(Boolean)
  return pool.length ? DEFAULT_COUNCIL.reduce((picks, member) => {
    const own = preferred(member)
    if (own && !picks.includes(own)) return [...picks, own]
    const unused = pool.filter((item) => !picks.includes(item) && (!reserved.includes(item) || pool.length < DEFAULT_COUNCIL.length))
    const fresh = unused.filter((item) => !picks.some((pick) => pick.host === item.host))
    return [...picks, fresh[0] ?? unused[0] ?? pool[picks.length % pool.length]]
  }, []) : []
}

const rank = (item) => [item.team ?? 0, item.strengths?.some((tag) => ["council", "ideation"].includes(tag)) ? 0 : 1,
  item.parameters === undefined || (item.parameters >= 7 && item.parameters <= 80) ? 0 : 1, item.thinking ? 0 : 1, item.main ? 1 : 0, -(item.parameters ?? 0)]

// The models the default members would take in a registry with a main model, from the chat models
// set up and those its servers serve (metadata reads only), as pickCouncilModels picks them. A
// pick's key is a registry reference, or a server's model that withProposedCouncil registers.
export async function proposeCouncil(registry, env = process.env, transport = fetch) {
  const main = new Set(weights(resolveModel(registry, registry.main, false).model))
  const team = Object.values(registry.specialists).filter((item) => item.enabled && item.model && ["coder", "reviewer"].includes(agentRole(item)))
  const used = new Set(team.map((item) => item.model))
  const busy = new Set(team.flatMap((item) => weights(resolveModel(registry, item.model, false).model)))
  // A gateway model that cannot serve now (standby, offline) would leave a member silent.
  const registered = selectableModels(registry, "agent").filter((item) => !["loading", "standby", "offline"].includes(resolveModel(registry, item.reference, false).model.gateway?.state)).map((item) => {
    const selected = resolveModel(registry, item.reference, false)
    const ids = weights(selected.model)
    return { key: item.reference, id: selected.model.id, host: item.destination, strengths: modelStrengths(selected),
      creative: creativeModel(selected),
      thinking: thinks(selected.model, selected.provider) === true, main: ids.some((id) => main.has(id)),
      team: used.has(item.reference) || ["coder", "reviewer"].includes(selected.model.gateway?.role) ? 2 : ids.some((id) => busy.has(id)) ? 1 : 0 }
  })
  const offered = (await offeredModels(registry, "agent", env, transport)).map((choice) => ({ key: choice, id: choice.id, host: choice.destination,
    strengths: [], thinking: choice.thinking === true, parameters: choice.parameters, main: false, team: 0 }))
  return pickCouncilModels([...registered, ...offered])
}

// A model's weights by id: its own, and for a gateway role the alias answering it now.
const weights = (model) => [model.id, model.gateway?.serves].filter(Boolean)

// The registry with the default members on the given references, one per member in order: fewer
// references seat fewer members, and none leaves the council empty, which it then stays.
export function withDefaultCouncil(registry, references) {
  const members = Object.fromEntries(DEFAULT_COUNCIL.slice(0, references.length).map((member, index) => [
    councilNameProblem(member.name, registry) ? `${member.name}-council` : member.name,
    { enabled: true, description: member.description, model: references[index], effort: "max", color: member.color, forkContext: false },
  ]))
  return validateRegistry({ ...registry, council: { ...registry.council, members } })
}

// withDefaultCouncil on proposeCouncil's picks, registering the servers' models picked first.
export function withProposedCouncil(registry, picks) {
  const adopted = new Map()
  const registered = [...new Set(picks)].filter((pick) => typeof pick.key !== "string").reduce((current, pick) => {
    if (!current.providers[pick.key.provider]) throw new Error(`${pick.key.provider} is no longer set up; the council was not set up on ${pick.key.id}`)
    const added = addEndpoint(current, { provider: current.providers[pick.key.provider], models: [{ id: pick.key.id, name: pick.key.name, context: pick.key.context }] })
    adopted.set(pick, added.models[0])
    return added.registry
  }, registry)
  return withDefaultCouncil(registered, picks.map((pick) => adopted.get(pick) ?? pick.key))
}

// At launch, for a registry with a main model and no council, as a setup that never chose one
// leaves it: the default members on proposeCouncil's picks. Returns the updated registry, or
// undefined when there was nothing to do.
export async function seedDefaultCouncil({ filename, env = process.env, transport = fetch }) {
  const registry = await loadRegistry(filename)
  if (registry.council !== undefined || registry.main === null) return undefined
  const picks = await proposeCouncil(registry, env, transport)
  if (!picks.length) return undefined
  return updateRegistry(filename, (current) => current.council !== undefined ? current : withProposedCouncil(current, picks), { machine: true })
}
