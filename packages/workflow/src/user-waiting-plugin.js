import { turnStarted, userWrote } from "./user-waiting.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// Keeps src/user-waiting.js current for the sessions the user talks in. The runtime runs
// chat.message when it creates a user message, also while the session's turn is running, and
// chat.params before each request of a turn, naming the latest user message the request answers.
export default startupTimed("user-waiting-plugin", userWaitingPlugin)

async function userWaitingPlugin(_input, options) {
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  return hooks({
    userMessage: async (hook, output) => {
      // A message of only synthetic text is NurelCode's own (a team or council wake, a nudge), not the user writing.
      const own = output.parts?.length > 0 && output.parts.every((part) => part.type === "text" && part.synthetic)
      if (output.message?.role === "user" && leads.includes(output.message.agent ?? hook.agent) && !own) userWrote(hook.sessionID, output.message.id)
    },
    sampling: async (hook) => turnStarted(hook.sessionID, hook.message?.id),
  })
}
