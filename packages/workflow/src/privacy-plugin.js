import { privateFetch } from "./privacy.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("privacy-plugin", privacyPlugin)

async function privacyPlugin() {
  return hooks({ configure: async (config) => {
    // Team configuration replaces provider objects with frozen task/review models.
    // This hook runs afterward and also applies in those separate Instances.
    for (const provider of Object.values(config.provider ?? {})) {
      provider.options ??= {}
      provider.options.fetch = privateFetch(provider.options.fetch ?? fetch)
    }
  } })
}
