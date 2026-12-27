import { readFile } from "node:fs/promises"
import path from "node:path"
import { choiceUsers, resolveModel, resolveSpecialist, validateRegistry, modelFamily, DEFAULT_AGENT_STEPS } from "./registry.js"
import { placeAgent } from "./slots.js"

// Team fields from CLI options or an agent definition file; "all" removes a limit.
export function agentTeamFields(options, definition = {}) {
  const fields = {}
  for (const [option, key] of [["role", "role"], ["profile", "profile"]])
    if ((options[option] ?? definition[key]) !== undefined) fields[key] = options[option] ?? definition[key]
  const tags = options.specialties ?? definition.specialties
  if (tags !== undefined) fields.specialties = typeof tags !== "string" ? tags : tags.trim() === "none" ? undefined
    : [...new Set(tags.toLowerCase().trim().split(/[,\s]+/))]
  if ((options.assignment ?? definition.assignment) !== undefined) fields.assignment = options.assignment ?? definition.assignment
  if (options.learning !== undefined && !["on", "off"].includes(options.learning)) throw new Error("Use --learning on or off")
  if (options.learning !== undefined || definition.learning !== undefined)
    fields.learning = options.learning !== undefined ? options.learning === "on" : definition.learning
  for (const key of ["paths", "bash"]) {
    const list = options[key] ?? definition[key]
    if (list !== undefined) fields[key] = list.length === 1 && list[0] === "all" ? undefined : list
  }
  for (const [option, key] of [["timeout-ms", "timeoutMs"], ["model-requests", "modelRequests"], ["tool-calls", "toolCalls"]])
    if ((options[option] ?? definition[key]) !== undefined) fields[key] = Number(options[option] ?? definition[key])
  return fields
}

function applyTeamFields(specialist, fields) {
  if (fields.role && fields.role !== "coder")
    for (const key of ["specialties", "assignment", "learning"]) delete specialist[key]
  if (Object.hasOwn(fields, "specialties") && !fields.specialties && !fields.assignment) delete specialist.assignment
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete specialist[key]
    else specialist[key] = value
  }
}

// transport: how an OpenRouter model's catalogue entry is read (src/catalog.js catalogModelFields).
export async function addAgent(registry, name, options, transport = fetch) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name ?? "") || ["nurel", "council", "build", "plan", "general", "explore", "compaction", "title", "summary"].includes(name))
    throw new Error("Choose a new specialist name; built-in agent names are reserved")
  if (Object.hasOwn(registry.specialists, name)) throw new Error(`Agent ${name} already exists; use agent update to change its model`)
  const filename = options.path && path.resolve(options.path)
  const definition = filename ? JSON.parse(await readFile(filename, "utf8")) : {}
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) throw new Error("Agent definition must be a JSON object")
  const candidate = structuredClone(registry)
  const providerID = options.provider ?? definition.provider?.id ?? name
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(providerID)) throw new Error("Invalid provider name")
  // An OpenRouter model takes its limits from the catalogue, as catalog import saves them; the plain
  // defaults only when the catalogue cannot be read or does not list it.
  const catalogued = options.url && options.model && options["provider-kind"] === "openrouter"
    ? await import("./catalog.js").then((catalog) => catalog.catalogModelFields({ kind: "openrouter", baseURL: endpointURL(options.url, "openrouter") }, options.model, transport)) : undefined
  const provider = options.url ? {
    kind: options["provider-kind"] ?? "openai-compatible",
    baseURL: endpointURL(options.url, options["provider-kind"] ?? "openai-compatible"),
    ...(options["api-key-env"] ? { apiKeyEnv: options["api-key-env"] } : {}),
    ...(options["provider-kind"] === "openrouter" && !options["api-key-env"] ? { apiKeyEnv: "OPENROUTER_API_KEY" } : {}),
    ...(options["context-source"] ? { contextSource: options["context-source"] } : {}),
    models: { model: {
      id: options.model ?? null,
      tools: (options.kind ?? definition.kind ?? "agent") === "agent",
      vision: (options.kind ?? definition.kind) === "vision",
      image: (options.kind ?? definition.kind) === "image",
      context: Number(options.context ?? catalogued?.context ?? 32768),
      ...(options.reasoning ? { reasoning: true, interleaved: { field: "reasoning_content" } } : {}),
      ...(["openai-images", "openrouter"].includes(options["provider-kind"]) ? { output: catalogued?.output ?? 8192 } : { outputMode: "server" }),
      ...(catalogued ? { contextMode: "manual", outputMode: "manual", ...catalogued.effort ? { effort: catalogued.effort } : {}, catalog: catalogued.catalog } : {}),
    } },
  } : definition.provider
  if (provider) {
    if (Object.hasOwn(candidate.providers, providerID)) throw new Error(`Provider ${providerID} already exists; use a different --provider name`)
    const { id, ...settings } = provider
    candidate.providers[providerID] = settings
  }
  if (options.url && !options.model) throw new Error("--url requires --model with the server's advertised model ID")
  const model = options.url ? `${providerID}/model` : options.model ?? definition.model
  const promptFile = options["prompt-file"] ?? definition.promptFile
  const prompt = promptFile
    ? await readFile(path.resolve(options["prompt-file"] ? process.cwd() : path.dirname(filename), promptFile), "utf8")
    : definition.prompt
  candidate.specialists[name] = {
    kind: options.kind ?? definition.kind ?? "agent",
    model: model ?? null,
    enabled: !options.disabled,
    description: options.description ?? definition.description ?? name,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(options.steps !== undefined || definition.steps !== undefined || (options.kind ?? definition.kind ?? "agent") === "agent"
      ? { steps: options.steps !== undefined ? Number(options.steps) : definition.steps ?? DEFAULT_AGENT_STEPS } : {}),
    ...(definition.background !== undefined ? { background: definition.background } : {}),
  }
  applyTeamFields(candidate.specialists[name], agentTeamFields(options, definition))
  validateRegistry(candidate)
  return candidate
}

export function selectAgent(registry, name) {
  if (name === "nurel") return { ...registry, defaultAgent: name }
  const specialist = Object.hasOwn(registry.specialists, name ?? "") ? registry.specialists[name] : undefined
  if (!specialist || specialist.kind !== "agent") throw new Error(`Select nurel or a native agent; ${name} is not a native agent`)
  if (specialist.role === "coder") throw new Error(`${name} is a coder: coders run as team tasks started by the nurel coordinator, not as the selected agent`)
  return validateRegistry({ ...registry, defaultAgent: name, specialists: { ...registry.specialists, [name]: { ...specialist, enabled: true } } })
}

export function removeAgent(registry, name) {
  existingAgent(registry, name)
  const candidate = structuredClone(registry)
  delete candidate.specialists[name]
  if (candidate.effort) delete candidate.effort[name]
  if (candidate.appearance) delete candidate.appearance[name]
  if (candidate.defaultAgent === name) candidate.defaultAgent = "nurel"
  return validateRegistry(candidate)
}

// transport: as addAgent's, for --url at OpenRouter.
export async function updateAgent(registry, name, options, transport = fetch) {
  // The coordinator has no definition to edit, but it can have a look.
  // Any other update option falls through to the refusal rather than being dropped.
  if (name === "nurel" && Object.keys(options).filter((key) => options[key] !== undefined && !["registry", "workspace"].includes(key)).join() === "avatar")
    return validateRegistry({ ...registry, appearance: { ...registry.appearance, nurel: { ...registry.appearance?.nurel, avatar: options.avatar } } })
  const specialist = existingAgent(registry, name)
  if (options.model && options["model-id"]) throw new Error("Use either --model or --model-id")
  if (options.path) throw new Error("agent update changes settings; --path is for agent add")
  // An option agent update does not apply is refused, never dropped beside the ones it does.
  const ignored = ["kind", "disabled", ...options.url ? [] : ["provider", "provider-kind", "api-key-env", "context-source", "reasoning"], ...options.url || options["model-id"] ? [] : ["context"]]
    .find((key) => options[key] !== undefined)
  if (ignored) throw new Error(`agent update does not apply --${ignored}: ${{ kind: "an agent keeps its kind; agent remove and agent add change it", disabled: "use nurelcode deactivate NAME",
    context: "it applies with --url or --model-id" }[ignored] ?? "it applies with --url"}`)
  const candidate = structuredClone(registry)
  if (options["prompt-file"] !== undefined) {
    const prompt = await readFile(path.resolve(options["prompt-file"]), "utf8")
    if (!prompt.trim()) throw new Error(`The prompt file ${options["prompt-file"]} is empty`)
    candidate.specialists[name].prompt = prompt
  }
  if (options.steps !== undefined) candidate.specialists[name].steps = Number(options.steps)
  if (options.description !== undefined) {
    if (typeof options.description !== "string" || !options.description.trim() || options.description.length > 400)
      throw new Error("A description is 1-400 characters; the coordinator reads it to choose this agent")
    candidate.specialists[name].description = options.description.trim()
  }
  const fields = agentTeamFields(options)
  applyTeamFields(candidate.specialists[name], fields)
  const look = Object.fromEntries(["icon", "color", "avatar"].filter((key) => options[key] !== undefined).map((key) => [key, options[key]]))
  if (Object.keys(look).length) candidate.appearance = { ...candidate.appearance, [name]: { ...candidate.appearance?.[name], ...look } }
  validateRegistry(candidate)
  if (options.url) {
    const current = specialist.model && resolveModel(registry, specialist.model, false)
    const kind = options["provider-kind"] ?? current?.provider.kind ?? "openai-compatible"
    const moved = await addAgent(removeAgent(candidate, name), name, {
      ...options,
      provider: options.provider ?? unusedName(registry.providers, `${name.slice(0, 30)}-endpoint`),
      model: options.model ?? options["model-id"],
      kind: specialist.kind,
      "provider-kind": kind,
      "api-key-env": options["api-key-env"] ?? (kind === current?.provider.kind ? current.provider.apiKeyEnv : undefined),
      reasoning: options.reasoning ?? ((options.model ?? options["model-id"]) === current?.model.id && current?.model.reasoning),
      disabled: !specialist.enabled,
    }, transport)
    moved.specialists[name] = { ...candidate.specialists[name], model: moved.specialists[name].model }
    if (registry.effort?.[name]) moved.effort = { ...moved.effort, [name]: registry.effort[name] }
    // Moving to another server keeps the agent's icon, color and avatar.
    if (candidate.appearance?.[name]) moved.appearance = { ...moved.appearance, [name]: candidate.appearance[name] }
    if (registry.defaultAgent !== undefined) moved.defaultAgent = registry.defaultAgent
    return validateUpdate(moved, name)
  }
  if (!options.model && !options["model-id"] && (options.steps !== undefined || options.description !== undefined || options["prompt-file"] !== undefined || options.icon !== undefined || options.color !== undefined || options.avatar !== undefined || Object.keys(fields).length)) return validateRegistry(candidate)
  if (!options.model && !options["model-id"]) throw new Error("Use agent update NAME with --model PROVIDER/ALIAS, --model-id UPSTREAM_ID, --description TEXT, --prompt-file FILE, --steps TURNS or a team field (--role, --profile, --paths, --bash, --timeout-ms, --model-requests, --tool-calls)")
  if (options.model) {
    const placed = placeAgent(candidate, name, options.model)
    placed.registry.specialists[name].model = placed.reference
    return validateUpdate(placed.registry, name)
  }
  const current = resolveModel(candidate, specialist.model, false)
  // Renamed in place while no other choice in force is on the alias (choiceUsers: main, another agent, a
  // council member or any project's choice); else the agent gets an alias of its own.
  const shared = choiceUsers(candidate).some((use) => use.reference === specialist.model && (use.project !== undefined || use.key !== `specialists.${name}.model`))
  const alias = shared ? unusedName(current.provider.models, `${name.slice(0, 30)}-model`) : current.alias
  const model = { ...current.model, id: options["model-id"] }
  // A copy under a new name was never named otherwise: names it had stay the original's alone.
  if (shared) delete model.formerly
  // Runtime limits belong to the previous model; refresh them on the next launch.
  delete model.serverOutput
  delete model.thinking
  delete model.reasoningDetected
  delete model.thinkingDialect
  // Strengths belong to the model the user judged: only a version of the same family keeps them.
  const family = modelFamily(model.id)
  if (family.length < 3 || family !== modelFamily(current.model.id)) delete model.strengths
  if (model.contextMode !== "manual") {
    model.context = Number(options.context ?? 32768)
    delete model.contextFrom
  }
  current.provider.models[alias] = model
  candidate.specialists[name].model = `${current.providerID}/${alias}`
  return validateUpdate(candidate, name)
}

function validateUpdate(registry, name) {
  resolveSpecialist({ ...registry, specialists: { ...registry.specialists, [name]: { ...registry.specialists[name], enabled: true } } }, name)
  return validateRegistry(registry)
}

function existingAgent(registry, name) {
  if (name === "nurel") throw new Error("nurel is the built-in coordinator; manage specialists by name")
  if (!Object.hasOwn(registry.specialists, name)) throw new Error(`Unknown agent: ${name}`)
  return registry.specialists[name]
}

export function unusedName(entries, base) {
  const name = Array.from({ length: 1000 }, (_, index) => `${base}${index ? `-${index}` : ""}`).find((name) => !Object.hasOwn(entries, name))
  if (!name) throw new Error(`No unused name available for ${base}`)
  return name
}

// A model the user can switch to from the TUI picker without restarting.
export function offerModel(registry, reference, offered) {
  const selected = resolveModel(registry, reference)
  if (offered && (!selected.model.tools || selected.provider.kind === "openai-images"))
    throw new Error("Only a chat model with tool calling can be offered as a main model")
  const next = structuredClone(registry)
  const model = next.providers[selected.providerID].models[selected.alias]
  if (offered) model.offered = true
  else delete model.offered
  return validateRegistry(next)
}

// What a model is good for, as tags main reads beside the agents and council members on it
// (nurelcode model strengths). No tags clears them. Commas separate tags too.
export function setStrengths(registry, reference, tags) {
  const selected = resolveModel(registry, reference, false)
  const next = structuredClone(registry)
  const model = next.providers[selected.providerID].models[selected.alias]
  const strengths = [...new Set(tags.flatMap((tag) => tag.split(",")).map((tag) => tag.trim().toLowerCase()).filter(Boolean))]
  if (strengths.length) model.strengths = strengths
  else delete model.strengths
  return validateRegistry(next)
}

export function selectModel(registry, reference) {
  const selected = resolveModel(registry, reference)
  if (!selected.model.tools || selected.provider.kind === "openai-images") throw new Error("Main model must support chat and tools")
  return validateRegistry({ ...registry, main: reference })
}

export function endpointURL(input, kind) {
  const url = new URL(input)
  if (url.pathname === "/") url.pathname = kind === "openrouter" ? "/api/v1" : "/v1"
  return url.toString().replace(/\/$/, "")
}
