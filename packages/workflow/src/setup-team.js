import { resolveModel } from "./registry.js"
import { gatewayConnection } from "./nurel-connect.js"
import { agentRole } from "./team-config.js"
import { withNewAgent, withEnabled, agentNameProblem } from "./agent-admin.js"
import { updateAgent } from "./agents.js"
import { DEFAULT_COUNCIL } from "./council-defaults.js"

// The team step setup and connect share. It sets up two different things and says them apart:
// the working team, coders who write code each in its own git worktree and code reviewers who read
// each coder's change before it merges; and the council, advisors who deliberate on decisions when
// you or main ask with /council and review no code. A count is the total of enabled agents in that
// role, wherever their models run: agents already there count (the example registry's code-review
// among them), a smaller count turns the last ones off (never removes one), and a larger one turns
// idle ones back on before it adds agents on the gateway's role. Nothing here writes the registry.

const TEAM_LIMIT = 16
const ROLES = [
  { key: "coders", role: "coder", plural: "coders", work: "write code, each in its own git worktree", description: "Implements coding tasks on the gateway's @coder role" },
  { key: "reviewers", role: "reviewer", plural: "code reviewers", work: "read each coder's change before it merges", description: "Reviews each coder's change on the gateway's @reviewer role" },
  { key: "creatives", role: "creative", plural: "creative coders", work: "build and visually refine interfaces and animation", description: "Frontend, UI/UX, visual design and animation on @creative" },
]

function teamRole(registry, agent) {
  const role = agentRole(agent)
  return role === "coder" && agent.model && resolveModel(registry, agent.model, false).model.gateway?.role === "creative" ? "creative" : role
}

/**
 * A count typed at a team question: Enter takes the suggestion, "none" is 0, and a number from 0
 * to max that many; with yesNo (code reviewers) y and n mean 1 and 0. Anything else is undefined,
 * so the question is asked again rather than read as no.
 */
export function teamCount(text, { suggested, max = TEAM_LIMIT, yesNo = false }) {
  const typed = String(text ?? "").trim().toLowerCase()
  if (typed === "") return suggested
  if (typed === "none" || yesNo && /^(n|no)$/.test(typed)) return 0
  if (yesNo && /^(y|yes)$/.test(typed)) return 1
  return /^\d+$/.test(typed) && Number(typed) <= max ? Number(typed) : undefined
}

/**
 * How many coders and code reviewers in all: --coders and --reviewers (--reviewer is one), else
 * asked with ask(question) for a role the gateway offers with tool calling (roles: its role models
 * by role), showing the agents already in that role; ask(question, { suggested, max }) also gets
 * the count it suggests and the most it takes. A count neither gives stays undefined: the team as
 * it is. Returns { coders, reviewers }.
 */
export async function chooseTeam({ registry, roles, values = {}, ask, write = (text) => process.stdout.write(text) }) {
  if (ask && !roles.creative?.tools && values.creatives === undefined && (roles.creative || Object.values(registry.providers).some((provider) => provider.kind === "nurel")))
    write(roles.creative ? "Creative unavailable. Every model in @creative must support tools. Check /connect-roles.\n"
      : "Creative unavailable. This gateway did not offer @creative to this key.\n")
  return ROLES.filter((item) => item.role !== "creative" || roles.creative?.tools || values.creatives !== undefined).reduce(async (chosen, item) => ({ ...await chosen, [item.key]: await chooseCount({ registry, roles, values, ask, write, item }) }), Promise.resolve({}))
}

async function chooseCount({ registry, roles, values, ask, write, item }) {
  const flag = item.key === "reviewers" && values.reviewers === undefined && values.reviewer ? "1" : values[item.key]
  if (flag !== undefined) {
    const count = teamCount(flag, { suggested: undefined })
    if (count === undefined) throw new Error(`--${item.key} takes 0 to ${TEAM_LIMIT}; ${flag} is not that`)
    return count
  }
  const target = roles[item.role]
  if (!ask || !target?.tools) return undefined
  const on = enabledIn(registry, item.role)
  const suggested = on.length || (item.role === "coder" ? Math.min(4, target.gateway.streams ?? 1) : 1)
  write(`${capitalized(item.plural)} ${item.work}.${on.length ? ` You have ${on.length}: ${on.join(", ")}.` : ""} New ones go on @${item.role} (${describeRole(target)}).\n`)
  const question = `How many ${item.plural}${on.length ? " in all" : ""}? [${suggested}, 0 for none] `
  const answer = async () => {
    const count = teamCount(await ask(question, { suggested, max: TEAM_LIMIT }), { suggested, yesNo: item.role === "reviewer" })
    if (count !== undefined) return count
    write(`Type a number from 0 to ${TEAM_LIMIT}${item.role === "reviewer" ? ", or y or n" : ""}.\n`)
    return answer()
  }
  return answer()
}

/**
 * The registry with exactly the counts chosen ({ coders, reviewers }; undefined leaves a role as it
 * is), new agents on the gateway providerID's role, each created as the agent manager creates
 * agents. Returns { registry, changed }: by role key, the agents created (added), turned back on
 * (enabled) and turned off (disabled). A count that needs a role the gateway does not offer is
 * refused.
 */
export async function withTeam(registry, providerID, chosen) {
  return ROLES.filter((item) => item.role !== "creative" || chosen.creatives !== undefined).reduce(async (previous, item) => {
    const done = await previous
    const next = await withCount(done.registry, providerID, item, chosen[item.key])
    return { registry: next.registry, changed: { ...done.changed, [item.key]: next.changed } }
  }, Promise.resolve({ registry, changed: {} }))
}

async function withCount(registry, providerID, item, count) {
  const on = enabledIn(registry, item.role)
  if (count === undefined || count === on.length) return { registry, changed: { added: [], enabled: [], disabled: [] } }
  if (count < on.length) {
    const disabled = on.slice(count)
    return { registry: disabled.reduce((current, name) => withEnabled(current, name, false), registry), changed: { added: [], enabled: [], disabled } }
  }
  const model = roleModel(registry, providerID, item)
  // Agents of the role that are off on this role or on no model yet (the example's code-review)
  // come back before new ones are added.
  const enabled = Object.keys(registry.specialists).filter((name) => teamRole(registry, registry.specialists[name]) === item.role && !registry.specialists[name].enabled
    && [null, undefined, model].includes(registry.specialists[name].model)).slice(0, count - on.length)
  const revived = await enabled.reduce(async (current, name) => {
    const next = await current
    return withEnabled(next.specialists[name].model ? next : await updateAgent(next, name, { model }), name, true)
  }, Promise.resolve(registry))
  const added = Array.from({ length: 100 }, (_, index) => item.role === "coder" ? `coder-${index + 1}` : `${item.role}${index ? `-${index}` : ""}`)
    .filter((name) => !agentNameProblem(name, [...Object.keys(revived.specialists), ...Object.keys(revived.council?.members ?? {})])).slice(0, count - on.length - enabled.length)
  return { registry: await added.reduce(async (current, name) => withNewAgent(await current, { name, model, role: item.role === "creative" ? "coder" : item.role, description: item.description }), Promise.resolve(revived)),
    changed: { added, enabled, disabled: [] } }
}

// The gateway's model for a role, as the registry names it.
function roleModel(registry, providerID, item) {
  const models = registry.providers[providerID]?.models ?? {}
  const alias = Object.keys(models).find((name) => models[name].gateway?.role === item.role)
  if (!alias) throw new Error(`${providerID ? `${providerID} offers no @${item.role} role` : "No gateway is set up"} to put new ${item.plural} on; add them in Manage agents (/agents)`)
  if (item.role === "creative" && !models[alias].tools) throw new Error("@creative needs a model with tool calling")
  return `${providerID}/${alias}`
}

/**
 * The council to seat: --council N members of DEFAULT_COUNCIL, else asked with each member and the
 * model picks (proposeCouncil's) gives it shown (ask's second argument has them too, as labels,
 * with the suggested and largest count and skip); without a terminal, all of them. Returns the picks
 * to seat (none for no council), or undefined: the registry has a council already, which /council
 * changes, or the user leaves it to the first launch.
 */
export async function chooseCouncil({ registry, picks, values = {}, ask, write = (text) => process.stdout.write(text) }) {
  if (registry.council !== undefined) {
    if (values.council !== undefined) write("The council is set up already, so --council changed nothing; /council changes its members.\n")
    return undefined
  }
  if (!picks.length) return undefined
  if (values.council !== undefined) {
    const count = teamCount(values.council, { suggested: undefined, max: DEFAULT_COUNCIL.length })
    if (count === undefined) throw new Error(`--council takes 0 to ${DEFAULT_COUNCIL.length} members; ${values.council} is not that`)
    return picks.slice(0, count)
  }
  if (!ask) return picks
  const width = Math.max(...DEFAULT_COUNCIL.map((member) => member.name.length))
  write(`The council deliberates on decisions when you or main ask with /council; it reviews no code. Its members, each at its model's most effort:\n`
    + DEFAULT_COUNCIL.map((member, index) => `  ${member.name.padEnd(width)}  on ${pickLabel(registry, picks[index])}: ${member.summary}`).join("\n") + "\n")
  // The members a count seats, for an ask that shows its choices (the UI's /connect).
  const labels = picks.map((pick, index) => `${DEFAULT_COUNCIL[index].name} on ${pickLabel(registry, pick)}`)
  const question = `How many council members? [${picks.length}, 0 for none; s: the first launch sets them up] `
  const answer = async () => {
    const typed = (await ask(question, { suggested: picks.length, max: picks.length, skip: true, labels })).trim().toLowerCase()
    if (/^(s|skip)$/.test(typed)) return undefined
    const count = teamCount(typed, { suggested: picks.length, max: picks.length })
    if (count !== undefined) return picks.slice(0, count)
    write(`Type a number from 0 to ${picks.length}, or s.\n`)
    return answer()
  }
  return answer()
}

/**
 * Why main, pinned to one model of a nurel gateway, cannot serve now (offline, standby, no longer
 * offered), as the gateway's document doc says; undefined for main on a role or a model that runs.
 * Setup and connect then offer @main, which the gateway answers with whatever runs.
 */
export function pinnedMainProblem(registry, doc) {
  const selected = registry.main ? resolveModel(registry, registry.main, false) : undefined
  if (selected?.provider.kind !== "nurel" || selected.model.gateway?.role || !doc) return undefined
  const outcome = gatewayConnection(doc, selected.provider.models, selected.model)
  return ["ready", "loading"].includes(outcome.state) ? undefined : outcome.reason ?? `${selected.model.id} cannot serve now`
}

/**
 * The team as Mission control shows it, a line each: main, the coders, the code reviewers and the
 * council, each with the model it runs on (a gateway role with the alias answering it).
 */
export function teamSummary(registry) {
  const label = (reference) => modelLabel(registry, reference)
  const members = Object.entries(registry.council?.members ?? {})
  const seated = members.filter(([, member]) => member.enabled)
  const rows = [
    ["Main", registry.main ? label(registry.main) : "none yet"],
    ...ROLES.filter((item) => item.role !== "creative" || Object.values(registry.specialists).some((agent) => teamRole(registry, agent) === item.role)).map((item) => [capitalized(item.plural), agentsLine(registry, item, label)]),
    ["Council", registry.council === undefined ? "the first launch sets it up on the models your servers serve; /council changes it"
      : seated.length ? `${seated.map(([name, member]) => `${name} on ${label(member.model)}`).join(", ")}${members.length > seated.length ? `; off: ${members.filter(([, member]) => !member.enabled).map(([name]) => name).join(", ")}` : ""}`
        : "none; /council adds members"],
    ...seated.length ? [["", "advisors on decisions (/council); they review no code"]] : [],
  ]
  const width = Math.max(...rows.map(([name]) => name.length))
  return `Your team, as Mission control shows it:\n${rows.map(([name, text]) => `  ${name.padEnd(width)}  ${text}`).join("\n")}\n`
}

// What withTeam changed (its changed), a sentence per role, or nothing.
export function teamChanges(changed) {
  return ROLES.filter((item) => changed[item.key]).map((item) => {
    const change = changed[item.key]
    const done = [change.enabled.length ? `turned on ${change.enabled.join(", ")}` : "", change.added.length ? `added ${change.added.join(", ")}` : "",
      change.disabled.length ? `turned off ${change.disabled.join(", ")} (Manage agents turns ${change.disabled.length === 1 ? "it" : "them"} on again)` : ""].filter(Boolean)
    return done.length ? `${capitalized(item.plural)}: ${done.join("; ")}.` : ""
  }).filter(Boolean).join(" ")
}

// The agents of a role and their models: "4 on @coder · qwen36 (coder-1, …)", or each model's agents.
function agentsLine(registry, item, label) {
  const agents = Object.entries(registry.specialists).filter(([, agent]) => teamRole(registry, agent) === item.role)
  const on = agents.filter(([, agent]) => agent.enabled)
  const groups = [...Map.groupBy(on, ([, agent]) => label(agent.model)).entries()].map(([model, list]) => [model, list.map(([name]) => name)])
  const off = agents.filter(([, agent]) => !agent.enabled).map(([name]) => name)
  const shown = !on.length ? "none" : groups.length === 1 ? `${on.length} on ${groups[0][0]} (${groups[0][1].join(", ")})`
    : `${on.length}: ${groups.map(([model, names]) => `${names.join(", ")} on ${model}`).join("; ")}`
  return `${shown}${off.length ? `; off: ${off.join(", ")}` : ""}`
}

function enabledIn(registry, role) {
  return Object.keys(registry.specialists).filter((name) => teamRole(registry, registry.specialists[name]) === role && registry.specialists[name].enabled)
}

// A model as Mission control's cards name it: its display name, else its id.
function modelLabel(registry, reference) {
  const model = resolveModel(registry, reference, false).model
  return model.name ?? model.id ?? reference
}

// A pick of proposeCouncil's: a model set up, or one a server serves that is not set up yet.
function pickLabel(registry, pick) {
  return typeof pick.key === "string" ? modelLabel(registry, pick.key) : `${pick.key.name ?? pick.key.id} (${pick.key.destination})`
}

// A gateway role as connect and setup describe it: what answers it, its context and parallel streams.
export function describeRole(model) {
  return `${model.gateway.serves ?? "nothing ready"}${model.context ? `, ${model.context.toLocaleString("en-US")} tokens` : ""}, ${model.gateway.streams} parallel`
}

function capitalized(text) {
  return `${text[0].toUpperCase()}${text.slice(1)}`
}
