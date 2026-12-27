import { frozenInstance } from "./team-config.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// The runtime normally clamps generation to its global OUTPUT_TOKEN_MAX as well
// as model.limit.output. Clear the SDK parameter for explicitly selected local
// server-mode models so that the backend's generation policy is authoritative.
export default startupTimed("output-plugin", outputPlugin)

async function outputPlugin(input, options) {
  if (options?.team && await frozenInstance(options.workspace, input.directory)) return {}
  const models = new Set(options?.models ?? [])
  return hooks({
    sampling: async (input, output) => {
      if (models.has(`${input.model.providerID}/${input.model.id}`)) output.maxOutputTokens = undefined
    },
  })
}
