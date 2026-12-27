import { realpath } from "node:fs/promises"
import { deleteSession, hooks, servedDatabase, showNotice } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// Each launch tidies what its sessions leave behind (src/sessions.js tidySessions) once the UI is up,
// in the background, through this runtime's own session deletion: sidecar files of sessions the
// database no longer has, the project's ended tasks' agent sessions after team.sessionDays (none when
// it is off), and sessions of temporary folders that are gone. Once per server process, from the
// project's own Instance (its agents' worktree Instances load this too), and never in the way of a
// turn. It reads the database with the node:sqlite of the runtime's own Bun (1.19.4's Bun 1.4.4 has
// it). The first time there is any to delete it deletes none and says so; a tidy that fails is
// recorded beside the database, where nurelcode doctor and nurelcode sessions log show it.
export default startupTimed("session-hygiene-plugin", sessionHygienePlugin)

// Long enough after the start that the UI and the first turn have what they need first.
const DELAY_MS = 45000
const tidied = new Set()

async function sessionHygienePlugin(input, options) {
  const directory = await realpath(input.directory).catch(() => input.directory)
  if (directory === options.workspace && !tidied.has(directory)) {
    tidied.add(directory)
    setTimeout(() => void import("./sessions.js").then((module) => module.tidySessions({ workspace: options.workspace, days: options.sessionDays,
      remove: (id) => deleteSession(input.client, id) }).then((result) => {
      if (result.notice) showNotice(result.notice, input.client, "warning")
    }, (error) => module.recordDeletions(servedDatabase(process.env), { by: "tidy", workspace: options.workspace, error: error.message }))).catch(() => {}), options.delayMs ?? DELAY_MS).unref()
  }
  return hooks({ directory: input.directory })
}
