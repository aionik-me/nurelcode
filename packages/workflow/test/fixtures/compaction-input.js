import { appendFile } from "node:fs/promises"
import { currentAssistant } from "../../src/team-native.js"

// Register last, so this private fixture records the native input after every
// content hook. It observes the selected compaction head without replacing it.
export default async function compactionInput(input, options) {
  const record = (entry) => appendFile(options.trace, `${JSON.stringify({ directory: input.directory, ...entry })}\n`)
  return {
    "experimental.session.compacting": async (input) => record({ hook: "compacting", sessionID: input.sessionID }),
    "experimental.chat.messages.transform": async (_input, output) => record({ hook: "messages", messages: output.messages }),
    "chat.headers": async (hook) => record({ hook: "generation", sessionID: hook.sessionID, agent: hook.agent, messageID: hook.message?.id,
      assistant: (await currentAssistant(input.client, { sessionID: hook.sessionID, directory: input.directory }, AbortSignal.timeout(1000)))?.info,
      model: { id: hook.model.id, providerID: hook.model.providerID, api: hook.model.api, capabilities: hook.model.capabilities } }),
  }
}
