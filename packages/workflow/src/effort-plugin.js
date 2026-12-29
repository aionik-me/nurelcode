import { effortLevel, effortOptions, effortProfile } from "./effort-policy.js"
import { modelIdentity } from "./model-identity.js"
import { projectReader } from "./registry.js"
import { frozenInstance } from "./team-config.js"
import { hooks, transcript } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("effort-plugin", effortPlugin)

async function effortPlugin(input, options) {
  if (options.team && await frozenInstance(options.workspace, input.directory)) return {}
  // Settings hot-reload on every turn, as this project chose them. A registry being edited, or a level
  // the current model no longer supports, must not fail every model request.
  const read = options.registry ? projectReader(options.registry, options.workspace) : async () => undefined
  const fallbacks = new Map()
  // Hold the initial effort across tools. A failed check after editing can
  // restore the model default once, without oscillating between retries.
  const routine = new Map()
  return hooks({
    ...options.ollamaMain ? { userMessage: async (hook, output) => {
      if (!hook.sessionID || !output.message?.id) return
      const parts = output.parts?.filter(part => !part.synthetic && !part.ignored) ?? []
      // Scripted launches wrap the prompt as a quoted argument.
      const text = parts.length === 1 && parts[0].type === "text" && parts[0].text?.trim().replace(/^"([\s\S]*)"$/, "$1")
      if (text && text.length <= 480 && /^(?:please\s+)?(?:fix|edit|rename|format|run|update|list|read|show|explain|summarize)\b/i.test(text)
          && !/\b(?:security|auth\w*|encrypt\w*|migrat\w*|concurren\w*|race|deadlock|architect\w*|production|deploy\w*|complex|deep\w*|reason\w*|think|payment\w*|critical|research|design|permissions?)\b/i.test(text)) {
        routine.set(hook.sessionID, { id: output.message.id })
        if (routine.size > 64) routine.delete(routine.keys().next().value)
      } else routine.delete(hook.sessionID)
    }, afterTool: async (call, output) => {
      const turn = routine.get(call.sessionID)
      if (!turn) return
      if (transcript.writesFiles(call.tool)) turn.edited = true
      if (turn.edited && output.metadata?.exit > 0 && transcript.shellCommand(call.tool, call.args)) routine.delete(call.sessionID)
    } } : {},
    sampling: async (input, output) => {
      const reference = `${input.model.providerID}/${input.model.id}`
      if (!Object.hasOwn(options.profiles, reference)) return
      const registry = await read()
      const settings = registry?.effort ?? {}
      // A Nurel Connect model's levels are those of the model serving it now, which for a role
      // changes with the gateway (model sync saves it); every other model's stay as configured.
      const provider = registry?.providers?.[input.model.providerID]
      const saved = provider?.kind === "nurel" ? provider.models?.[input.model.id] : undefined
      const profile = saved ? effortProfile(provider, saved) : options.profiles[reference]
      // Main's level: the user's, else the one its model's tuning overlay sets (options.tuned, frozen
      // with the configuration, so it changes between sessions only).
      const setting = settings[input.agent] ?? (input.agent === "nurel" ? options.tuned?.[reference] : undefined)
      const quick = input.agent === "nurel" && options.ollamaMain === reference && input.message?.id
        && routine.get(input.sessionID)?.id === input.message.id && !setting && !profile?.recommended
      const chosen = effortLevel(profile, quick ? profile?.levels.find(level => level === "low")
        ?? profile?.levels.find(level => level === "none") : setting)
      // Connect can briefly widen a role's effort levels while a fallback is
      // offline. Avoid rebuilding Main's cached prompt twice for a transient
      // restoration. A changed setting, route or user turn takes effect now.
      const main = input.agent === "nurel" && input.sessionID && input.message?.id
      const identity = main && saved?.gateway?.role && modelIdentity(provider, saved)
      const key = identity && setting && profile?.recommended && JSON.stringify([input.message.id, reference, provider.baseURL, saved.id, identity, setting, profile.recommended])
      const hold = key && profile.prefixChanges && fallbacks.get(input.sessionID) === key
      const level = hold ? profile.recommended : chosen
      if (main) {
        fallbacks.delete(input.sessionID)
        if (key && level !== setting) fallbacks.set(input.sessionID, key)
        if (fallbacks.size > 64) fallbacks.delete(fallbacks.keys().next().value)
      }
      output.options = effortOptions(profile, level, output.options)
      // The compatible SDK reserves reasoning_effort and serializes its camel
      // case option instead; raw template kwargs still support older servers.
      if (level && level !== "default" && profile.transport !== "openrouter" && !profile.kwargs?.[level]) output.options.reasoningEffort = level
    },
  })
}
