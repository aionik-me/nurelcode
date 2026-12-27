import { recordRoster, rosterAdmission } from "./team-roster.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// Roster notes are best effort: a broken registry or store never blocks a message.
export default startupTimed("roster-plugin", rosterPlugin)

async function rosterPlugin(input, options) {
  void recordRoster(options.workspace, options.launch, { existing: true }).catch(() => {})
  return hooks({ userMessage: async (hook, output) => rosterAdmission(input, options, hook, output).catch(() => {}) })
}
