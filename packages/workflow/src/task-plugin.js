import { hooks, transcript } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// Runtime 1.4.3 can report a failed child session as an empty successful task.
// Surface the recorded failure instead of letting the coordinator retry blindly.
export default startupTimed("task-plugin", taskPlugin)

async function taskPlugin(input) {
  return hooks({
    afterTool: async (call, output) => {
      // The runtime's result wrapper is read in the engine (transcript.taskAnswer), which runtime verify checks.
      if (call.tool !== "task" || output.metadata?.background || transcript.taskAnswer(output.output) !== "") return
      const sessionID = output.metadata?.sessionId ?? output.metadata?.sessionID
      if (!sessionID) throw new Error("Subagent returned no final answer. Do not automatically repeat the task; report the failure.")
      const response = await input.client.session.messages({ path: { id: sessionID }, query: { directory: input.directory, limit: 1 } })
        .catch(() => undefined)
      const last = response?.data?.findLast((message) => message.info.role === "assistant")
      const error = last?.info.error
      const reason = error?.data?.message ?? error?.name ?? "No final answer was produced"
      throw new Error(`Subagent failed (task_id: ${sessionID}): ${reason}. Do not automatically repeat the task; report the failure and inspect the child session.`)
    },
  })
}
