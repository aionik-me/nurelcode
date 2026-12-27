import { realpath } from "node:fs/promises"
import path from "node:path"
import { teamStore } from "./team-store.js"
import { hooks, sessionInfo } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// Registers team reviewers before their first request. chat.message runs before a turn's
// provider request, so every reviewer generation finds its actor and its job: legacy
// reviewers in the root Instance by their launch-roster agent, detached review sessions
// by the review admission published for their worktree. A detached session's one job is
// admitted only when its review's frozen input binds, never here. Automatic compaction
// users never reach this hook; their generations are charged to the job their chain
// started from.
export default startupTimed("team-actors-plugin", teamActorsPlugin)

async function teamActorsPlugin(input, options) {
  const store = await teamStore(options.workspace)
  const directory = await realpath(input.directory)
  const review = path.dirname(directory) === path.join(store.workspace, ".nurel", "reviews")
  if (directory !== store.workspace && !review) return {}
  return hooks({
    userMessage: async (hook, output) => {
      if (output.message?.role !== "user" || (!review && !Object.hasOwn(options.reviewers, hook.agent))) return
      const parentSessionID = review ? null : await sessionInfo(input.client, hook.sessionID, { directory })
        .then((session) => session.parentID ?? null, () => null)
      await store.registerReviewer({ sessionID: hook.sessionID, directory, agent: hook.agent, snapshot: review ? undefined : options.reviewers[hook.agent], parentSessionID })
      if (!review) await store.admitReviewerJob({ sessionID: hook.sessionID, messageID: output.message.id })
    },
  })
}
