import { resolveModel, updateRegistry, validateRegistry } from "./registry.js"
import { effortProfile, effortOptions, effortLabel, ollamaEffort } from "./effort-policy.js"

// session is the model a running session switched the coordinator to with /models; its
// levels are the ones that apply, so main is described with it when the registry knows it.
export function effortReport(registry, target, session) {
  const targets = target ? [target === "main" ? "nurel" : target] : ["nurel", ...Object.keys(registry.specialists)]
  const [providerID, ...alias] = session?.split("/") ?? []
  const main = session && Object.hasOwn(registry.providers[providerID]?.models ?? {}, alias.join("/")) ? session : registry.main
  return targets.map((id) => {
    const item = id === "nurel" || !Object.hasOwn(registry.specialists, id) ? undefined : registry.specialists[id]
    if (id !== "nurel" && !item) throw new Error(`Unknown effort target: ${id}`)
    const reference = id === "nurel" ? main : item.model
    const selected = reference ? resolveModel(registry, reference, false) : undefined
    // Default keeps a reasoning_effort the model body sets, so that is the level Default means.
    const advertised = selected && effortProfile(selected.provider, selected.model)
    const body = selected?.model.body?.reasoning_effort
    const profile = advertised && advertised.levels.includes(body) ? { ...advertised, default: body } : advertised
    const template = selected?.model.body?.chat_template_kwargs ?? {}
    const overridden = profile && ["thinking", "enable_thinking", "reasoning_effort", ...Object.values(profile.kwargs ?? {}).flatMap(Object.keys)]
      .some((key) => Object.hasOwn(template, key))
    // Template overrides can take precedence over both the advertised default and the
    // top-level effort. Keep the declared default for verification; do not guess a level.
    const defaultLabel = overridden ? "default (model configuration)" : effortLabel(profile)
    const setting = registry.effort?.[id] ?? "default"
    return {
      target: id, model: reference, enabled: id === "nurel" || item.enabled,
      setting, effective: setting === "default" ? defaultLabel : effortLabel(profile, setting), defaultLabel,
      // A level chosen that this model does not take is not sent: its own default applies.
      applied: setting === "default" || Boolean(profile?.levels.includes(setting)),
      supported: Boolean(profile), ...(profile ?? {}),
    }
  })
}

export function setEffort(registry, target, level, session) {
  if (typeof level !== "string" || !level.trim()) throw new Error("An effort level or default is required")
  const row = effortReport(registry, target, session)[0]
  if (level !== "default") effortOptions(row.supported ? row : undefined, level)
  const candidate = structuredClone(registry)
  candidate.effort ??= {}
  if (level === "default") delete candidate.effort[row.target]
  else candidate.effort[row.target] = level
  if (!Object.keys(candidate.effort).length) delete candidate.effort
  return candidate
}

// The terminal UI, the CLI and other harness processes can change effort at the same time. scope:
// whose level it is (updateRegistry), usually a project's.
export async function updateEffort(filename, scope, target, level, session) {
  return effortReport(await updateRegistry(filename, (current) => setEffort(current, target, level, session), scope), target, session)[0]
}

// Thinking levels a server advertised, recorded so /effort offers them. A hand-written profile
// is never replaced, and nothing is recorded for an alias that was removed or now names another
// server or model than the one asked.
export function recordEffort(registry, discovered) {
  const candidate = structuredClone(registry)
  for (const item of discovered) {
    const { observed, remove, ...effort } = item.effort
    const provider = candidate.providers[item.model.slice(0, item.model.indexOf("/"))]
    const model = provider?.models[item.model.slice(item.model.indexOf("/") + 1)]
    if (!model || provider.kind !== observed.kind || provider.baseURL !== observed.baseURL || model.id !== observed.id) continue
    if (remove && model.effort?.source === "ollama") delete model.effort
    if (!remove && (model.effort === undefined || model.effort.source === "ollama")) model.effort = effort
  }
  return validateRegistry(candidate)
}

export async function verifyEffort(registry, target = "main", env = process.env, transport = fetch) {
  const row = effortReport(registry, target)[0]
  if (!row.supported) throw new Error(`${row.target} has no effort levels configured. Add model.effort with the levels its chat template reads; see nurelcode effort -h.`)
  const selected = resolveModel(registry, row.model)
  if (selected.provider.kind === "ollama") {
    // Ollama names the levels a model accepts; checking them needs no generation.
    const { inspectOllama } = await import("./endpoints.js")
    const advertised = ollamaEffort((await inspectOllama(selected.provider, selected.model.id, env, transport)).thinking)
    const missing = row.levels.filter((level) => !advertised?.levels.includes(level))
    if (missing.length) throw new Error(`Ollama does not list ${missing.join(", ")} for ${selected.model.id}${advertised ? `; it accepts ${advertised.levels.join(", ")}` : "; it advertises no thinking levels"}`)
    return { target: row.target, model: row.model, verified: true, levels: row.levels, method: "Ollama /api/show thinking levels; no inference" }
  }
  if (row.transport !== "llama.cpp") throw new Error("Template verification needs a llama.cpp server or Ollama; verify other backends with their own tools")
  const glm = /glm[-_. ]?5[.-]3\b/i.test(selected.model.id)
  // These probes omit the model body, so use the template's declared default,
  // rather than the body-adjusted default reported for ordinary model requests.
  const profile = effortProfile(selected.provider, selected.model)
  const { request, json } = await import("./endpoints.js")
  const provider = { ...selected.provider, baseURL: selected.provider.baseURL.replace(/\/v1\/?$/, "") }
  const render = async (level) => {
    const body = effortOptions(profile, level, { model: selected.model.id, messages: [{ role: "user", content: "Effort capability check." }] })
    const rendered = await json(await request(provider, "apply-template", body, env, 8000, transport))
    if (typeof rendered.prompt !== "string") throw new Error("The server did not return a rendered prompt from /apply-template")
    return rendered.prompt
  }
  // A level the template reads changes the rendered prompt; the declared default may render
  // like sending nothing. GLM-5.3 names each level in its prompt, so check that text exactly.
  const baseline = glm ? undefined : await render("default")
  for (const level of row.levels) {
    const prompt = await render(level)
    if (glm && !prompt.includes(`Reasoning Effort: ${level[0].toUpperCase()}${level.slice(1)}`))
      throw new Error(`The server chat template did not apply reasoning_effort=${level}. Check the GLM-5.3 GGUF chat template and llama.cpp build.`)
    if (!glm && level !== profile.default && prompt === baseline)
      throw new Error(`The server chat template ignored effort ${level}: the rendered prompt is unchanged. Remove that level, or map it to the variables the template reads with effort.kwargs.`)
  }
  return { target: row.target, model: row.model, verified: true, levels: row.levels, method: "llama.cpp /apply-template; no inference or KV slot use" }
}
