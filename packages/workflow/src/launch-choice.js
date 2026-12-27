import { resolveModel, serverKey, slotConflicts } from "./registry.js"
import { selectModel } from "./agents.js"
import { councilMembers } from "./council-config.js"
import { keyReady } from "./keys.js"

// A launch whose model cannot be used should still start: the session can switch models and
// settings from inside. These helpers describe what failed and what can be used instead.
export function unusable(results) {
  return results.filter((item) => !item.ok && !item.optional)
}

// What a launch tells the user, as notes: { group, text, fix?, server?, models?, kind? }. group is
// "models" (models and their servers), "project" or "session"; text says what happened and fix,
// when there is one, what to do. A note with server and models names the models that cannot serve
// on that server (host). kind "context" marks a note that only says how this session runs as the
// user chose it to (allow-all's mode), which asks nothing of them; every other note does. The
// terminal prints each as one line (noteLine); the terminal UI says how many in a toast and the
// sidebar, and lists them all in Launch notes (src/ui/launch-notes-model.js).
export function launchNotes(group, texts, kind) {
  return texts.filter(Boolean).map((text) => ({ group, text, ...(kind ? { kind } : {}) }))
}

export function noteLine(note) {
  return note.fix ? `${note.text} ${note.fix}` : note.text
}

// The models that failed their check, one note for each server and reason (a server that is down
// fails every model on it alike), with who uses each and what to do: main switches with /models
// (and a launch has already moved main to a model that answers), agents and council members move in
// /agents or /council, to a gateway's role when one is set up.
export function launchWarnings(registry, results) {
  const gateway = Object.values(registry.providers).some((provider) => provider.kind === "nurel")
  return byServer(registry, unusable(results), (item) => item.error).map((found) => {
    const users = found.items.map((item) => [...item.model === registry.main ? ["main"] : [],
      ...Object.entries(registry.specialists).filter(([, agent]) => agent.enabled && agent.model === item.model).map(([name]) => name),
      ...councilMembers(registry).filter((member) => member.enabled && member.model === item.model).map((member) => `council ${member.name}`)])
    const named = found.items.map((item, index) => users[index].length
      ? `${item.model} (used by ${users[index].slice(0, 6).join(", ")}${users[index].length > 6 ? ` and ${users[index].length - 6} more` : ""})` : item.model)
    const main = users.flat().includes("main")
    const fix = users.flat().some((name) => name !== "main")
      ? `${main ? "Switch main's model with /models. The other agents" : "Those agents"} wait until it answers again; move them in /agents or /council${gateway ? ", for example to @coder or @reviewer on your gateway" : ""}, or start that server.`
      : "Switch models with /models once the session is open, or start that server."
    return serverNote(found, `${listed(named)} cannot be used: ${found.reason.replace(/\.?$/, ".")}`, fix)
  })
}

// Everything a launch says about its checked models: unusable ones, unavailable optional and offered
// ones, each kind one note for each server and reason, and usable ones with the same note together.
// A model whose key this machine lacks is said once, with all that its key leaves out (src/config.js keyNotes).
export function checkWarnings(registry, checked, env = process.env) {
  const results = checked.filter((item) => keyReady(resolveModel(registry, item.model, false).provider, env))
  const missing = results.filter((item) => !item.ok && item.optional)
  const models = (found) => listed(found.items.map((item) => item.model))
  const one = (found, single, several) => found.items.length === 1 ? single : several
  return [...launchWarnings(registry, results),
    ...byServer(registry, missing.filter((item) => !item.metadataOnly), (item) => item.error).map((found) => serverNote(found,
      `Optional ${models(found)} ${one(found, "is", "are")} unavailable (${found.reason}); ${one(found, "its tool", "their tools")} will report errors until that server is running.`)),
    ...byServer(registry, missing.filter((item) => item.metadataOnly), (item) => item.error).map((found) => serverNote(found,
      `Offered ${models(found)} ${one(found, "is", "are")} unavailable (${found.reason}).`, "Choose another /models entry or start its server.")),
    ...launchNotes("models", byServer(registry, results.filter((item) => item.ok && item.warning), (item) => item.warning).map((found) => `${models(found)}: ${found.reason}`))]
}

// Check results by their server (its host) and reason, in the order each first appears.
function byServer(registry, items, reasonOf) {
  return [...items.reduce((found, item) => {
    const provider = resolveModel(registry, item.model, false).provider
    const key = `${serverKey(provider.baseURL)}\u0000${reasonOf(item)}`
    return found.set(key, { server: new URL(provider.baseURL).host, reason: reasonOf(item), items: [...found.get(key)?.items ?? [], item] })
  }, new Map()).values()]
}

function serverNote(found, text, fix) {
  return { group: "models", server: found.server, models: found.items.map((item) => item.model), text, ...(fix ? { fix } : {}) }
}

// "a", "a and b", "a, b and c".
export function listed(names) {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]
}

// Every configured chat model except the main one and those on a server that just failed.
// A choice must also launch: its key is set, and as main it shares no agent's slot.
// Aliases naming the same upstream model on the same server are one choice, not several.
export function candidates(registry, results, env = process.env) {
  const down = new Set(results.filter((item) => !item.ok)
    .map((item) => serverKey(resolveModel(registry, item.model, false).provider.baseURL)))
  const seen = new Set()
  return Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models)
    .filter(([alias, model]) => model.tools && model.id && provider.kind !== "openai-images"
      && `${providerID}/${alias}` !== registry.main && !down.has(serverKey(provider.baseURL))
      && keyReady(provider, env) && launches(registry, `${providerID}/${alias}`))
    .map(([alias, model]) => ({ reference: `${providerID}/${alias}`, providerID, provider, id: model.id, name: model.name ?? model.id,
      destination: new URL(provider.baseURL).host, checked: results.some((item) => item.ok && item.model === `${providerID}/${alias}`),
      identity: `${serverKey(provider.baseURL)}\u0000${model.id}` })))
    .sort((a, b) => Number(b.checked) - Number(a.checked))
    .filter((option) => !seen.has(option.identity) && seen.add(option.identity))
}

// The same checks selecting it and saving the registry apply, so a choice cannot fail them.
function launches(registry, reference) {
  try {
    return !slotConflicts(selectModel(registry, reference)).length
  } catch {
    return false
  }
}

// Only models their server still lists are offered: a stale endpoint, or an alias for a
// model that was unloaded, would otherwise be presented as a way out. Each unchecked
// server is asked once, briefly; probe resolves to the advertised IDs, or nothing.
export async function reachable(options, probe) {
  const providers = [...new Map(options.filter((option) => !option.checked).map((option) => [option.providerID, option])).values()]
  const advertised = new Map(await Promise.all(providers.map(async (option) => [option.providerID, await probe(option.provider)])))
  return options.filter((option) => option.checked || advertised.get(option.providerID)?.includes(option.id))
}

// The model a launch uses as main when the configured one fails its check: never a question, so a
// headless run or a script never waits. The same model on another server first, then one the checks
// already confirmed, then the largest context. Undefined when no other model answers: the launch
// goes on unchanged and the session can still switch models.
export async function fallbackMain({ registry, results, probe, env = process.env }) {
  const main = resolveModel(registry, registry.main, false).model
  const options = await reachable(candidates(registry, results, env), probe)
  const rank = (option) => [option.id === main.id ? 0 : 1, option.checked ? 0 : 1, -(resolveModel(registry, option.reference, false).model.context ?? 0)]
  return options.toSorted((a, b) => rank(a).reduce((order, value, index) => order || value - rank(b)[index], 0))[0]?.reference
}
