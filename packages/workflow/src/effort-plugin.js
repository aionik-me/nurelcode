import { effortLevel, effortOptions, effortProfile } from "./effort-policy.js"
import { modelIdentity } from "./model-identity.js"
import { projectReader } from "./registry.js"
import { frozenInstance } from "./team-config.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("effort-plugin", effortPlugin)

async function effortPlugin(input, options) {
  if (options.team && await frozenInstance(options.workspace, input.directory)) return {}
  // Settings hot-reload on every turn, as this project chose them. A registry being edited, or a level
  // the current model no longer supports, must not fail every model request.
  const read = options.registry ? projectReader(options.registry, options.workspace) : async () => undefined
  const fallbacks = new Map()
  return hooks({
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
      const chosen = effortLevel(profile, setting)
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
