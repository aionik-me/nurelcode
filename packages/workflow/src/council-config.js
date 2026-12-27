import { AGENT_COLORS, goodFor, physicalKey, resolveModel } from "./registry.js"

export const COUNCIL_EFFORTS = Object.freeze(["default", "low", "medium", "high", "max"])
// sandboxSetup runs the project's checkout setup in each member's sandbox, off unless the user turns
// it on: members read and check, and a coder's setup there (one project's npm --prefix web ci, in
// another) once failed and took every member's commands with it. planReview was designed but never
// built: nothing reads it and no screen offers it; a registry that saved it still loads.
export const COUNCIL_DEFAULTS = Object.freeze({ postsPerMember: 3, stepsPerTurn: 40, completionCheck: true, planReview: false, dailySpendCap: null, sandboxSetup: false })
export const COUNCIL_NAME = /^[a-z][a-z0-9-]{0,31}$/
// A member's description is its persona, written by the user: room for a real one.
export const PERSONA_LIMIT = 4000
// avatarChosen marks an avatar the user chose, which a theme's cast never replaces (src/ui/council-model.js).
const MEMBER_FIELDS = ["enabled", "description", "model", "effort", "avatar", "avatarChosen", "color", "forkContext", "spendCap"]
const RANGES = { postsPerMember: [1, 30], stepsPerTurn: [4, 200] }
const SWITCHES = ["completionCheck", "planReview", "sandboxSetup"]

// The council advises main and checks its work; it never takes tasks. Its members live apart
// from the working team's agents, so a name means one thing everywhere.
export function validateCouncil(registry) {
  const council = registry.council
  if (council === undefined) return
  if (!plain(council) || Object.keys(council).some((key) => !["members", "settings"].includes(key)))
    throw new Error("council must be an object with members and settings")
  if (council.members !== undefined && !plain(council.members)) throw new Error("council.members must map member names to members")
  for (const [name, member] of Object.entries(council.members ?? {})) validateMember(registry, name, member)
  if (council.settings !== undefined) validateSettings(council.settings)
}

export function councilSettings(registry) {
  return { ...COUNCIL_DEFAULTS, ...registry.council?.settings }
}

// Members in the order the user listed them. A fork shares main's cached context only on
// main's own model; any other member starts cold with a brief built from the records.
export function councilMembers(registry) {
  return Object.entries(registry.council?.members ?? {}).map(([name, member]) => ({
    name, enabled: member.enabled, description: member.description, model: member.model, effort: member.effort ?? "default",
    avatar: member.avatar ?? null, avatarChosen: member.avatarChosen === true, color: member.color ?? null, forkContext: member.forkContext === true, spendCap: member.spendCap ?? null,
    start: member.forkContext === true && member.model === registry.main ? "fork" : "cold",
  }))
}

// The enabled members as main reads them, once a member's model says what it is good for: then
// main has a reason to ask only some. Without strengths every member is asked, as before.
export function renderCouncil(registry) {
  const members = councilMembers(registry).filter((member) => member.enabled)
    .map((member) => ({ name: member.name, good: goodFor(resolveModel(registry, member.model, false)) }))
  if (!members.some((member) => member.good)) return []
  return [`Council members: ${members.map((member) => member.good ? `${member.name} (${member.good})` : member.name).join(", ")}; pass members to ask only some of them.`]
}

// Launch never fails over a council member; it says what keeps one from taking part (a missing key:
// src/config.js keyNotes).
export function councilWarnings(registry) {
  return councilMembers(registry).filter((member) => member.enabled).flatMap((member) => {
    const selected = resolveModel(registry, member.model, false)
    return [
      ...member.forkContext && member.start === "cold" ? [`Council member ${member.name} can fork main's context only on ${registry.main}; it starts cold on ${member.model}.`] : [],
      ...!selected.model.id ? [`Council member ${member.name} is unavailable: ${member.model} has no upstream model id yet.`] : [],
    ]
  })
}

export function councilNameProblem(name, registry) {
  if (name === "nurel" || Object.hasOwn(registry.specialists, name) || Object.hasOwn(registry.council?.members ?? {}, name))
    return `${name} already exists; choose another name for the council member`
  if (COUNCIL_NAME.test(name ?? "")) return
  return `"${name ?? ""}" cannot be a council member name: use lowercase letters, digits and hyphens, starting with a letter, up to 32 characters`
}

function validateMember(registry, name, member) {
  if (!COUNCIL_NAME.test(name)) throw new Error(`Invalid council member name ${name}; use lowercase letters, digits and hyphens, up to 32 characters`)
  if (name === "nurel" || Object.hasOwn(registry.specialists, name)) throw new Error(`Council member ${name} has the same name as an agent; rename one of them`)
  if (!plain(member)) throw new Error(`Council member ${name} must be an object`)
  const unknown = Object.keys(member).find((key) => !MEMBER_FIELDS.includes(key))
  if (unknown) throw new Error(`Unknown field ${unknown} for council member ${name}; use ${MEMBER_FIELDS.join(", ")}`)
  if (typeof member.enabled !== "boolean") throw new Error(`Council member ${name} needs a boolean enabled flag`)
  if (typeof member.description !== "string" || !member.description.trim() || member.description.length > PERSONA_LIMIT)
    throw new Error(`Council member ${name} needs a description (its persona) of 1-${PERSONA_LIMIT} characters`)
  const known = typeof member.model === "string" && Object.entries(registry.providers)
    .some(([id, provider]) => Object.keys(provider.models).some((alias) => `${id}/${alias}` === member.model))
  if (!known) throw new Error(`Council member ${name} uses unknown model ${member.model}; choose a provider/model from the registry`)
  const selected = resolveModel(registry, member.model, false)
  if (!selected.model.tools || selected.provider.kind === "openai-images")
    throw new Error(`Council member ${name} needs a chat model with tool calling; ${member.model} has none`)
  // A disabled member holds no slot, so a worker may come back to it; enabling the member is checked then.
  const worker = member.enabled && slotWorker(registry, selected)
  if (worker) throw new Error(`Council member ${name} uses slot ${selected.model.slot} on ${new URL(selected.provider.baseURL).host}, which ${worker} works in; choose another model for the member`)
  if (member.effort !== undefined && !COUNCIL_EFFORTS.includes(member.effort))
    throw new Error(`Invalid effort for council member ${name}; use ${COUNCIL_EFFORTS.join(", ")}`)
  if (member.avatar !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(member.avatar))
    throw new Error(`Invalid avatar for council member ${name}; use a lowercase avatar name`)
  if (member.avatarChosen !== undefined && (member.avatarChosen !== true || member.avatar === undefined))
    throw new Error(`Invalid avatarChosen for council member ${name}; it is true beside an avatar the user chose, or absent`)
  if (member.color !== undefined && !AGENT_COLORS.includes(member.color) && !/^#[0-9a-f]{6}$/i.test(member.color))
    throw new Error(`Invalid color for council member ${name}; use ${AGENT_COLORS.join(", ")} or #rrggbb`)
  if (member.forkContext !== undefined && typeof member.forkContext !== "boolean")
    throw new Error(`Invalid forkContext for council member ${name}; use true or false`)
  if (member.spendCap !== undefined && !(Number.isFinite(member.spendCap) && member.spendCap > 0 && member.spendCap <= 1000))
    throw new Error(`Invalid spendCap for council member ${name}; use US dollars per consultation, above 0 and at most 1000`)
}

// A coder's or reviewer's llama.cpp slot holds its conversation's cache; a member there would
// evict it on every turn. Main's own slot is shared on purpose by a fork, and a worker placed
// there is already a slot conflict of its own.
function slotWorker(registry, selected) {
  if (selected.model.slot === undefined) return
  const server = physicalKey(selected.provider.baseURL)
  const main = resolveModel(registry, registry.main, false)
  if (physicalKey(main.provider.baseURL) === server && main.model.slot === selected.model.slot) return
  return Object.entries(registry.specialists).find(([, item]) => {
    if (!item.enabled || item.kind !== "agent" || item.role === "primary" || !item.model) return false
    const used = resolveModel(registry, item.model, false)
    return physicalKey(used.provider.baseURL) === server && used.model.slot === selected.model.slot
  })?.[0]
}

function validateSettings(settings) {
  if (!plain(settings)) throw new Error("council.settings must be an object")
  for (const [key, value] of Object.entries(settings)) {
    if (!Object.hasOwn(COUNCIL_DEFAULTS, key)) throw new Error(`Unknown council setting ${key}; use ${Object.keys(COUNCIL_DEFAULTS).join(", ")}`)
    const range = RANGES[key]
    if (range && !(Number.isSafeInteger(value) && value >= range[0] && value <= range[1])) throw new Error(`Invalid council ${key}; use ${range[0]}-${range[1]}`)
    if (SWITCHES.includes(key) && typeof value !== "boolean") throw new Error(`Invalid council ${key}; use true or false`)
    if (key === "dailySpendCap" && value !== null && !(Number.isFinite(value) && value > 0 && value <= 10000))
      throw new Error("Invalid council dailySpendCap; use US dollars per day above 0 and at most 10000, or null for no cap")
  }
}

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
