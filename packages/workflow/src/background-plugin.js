import { backgroundTools } from "./background.js"
import { pluginTool } from "./plugin-api.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("background-plugin", backgroundPlugin)

async function backgroundPlugin(input, options) {
  const tool = await pluginTool(input)
  const background = backgroundTools(input, options)
  const tools = background.tools
  tools.workflow_agent_start.args = { agent: tool.schema.enum(Object.keys(options.agents)), prompt: tool.schema.string().min(1).max(100000) }
  tools.workflow_agent_result.args = { task_id: tool.schema.string(), wait: tool.schema.boolean().optional() }
  tools.workflow_agent_cancel.args = { task_id: tool.schema.string() }
  return hooks({
    tools: Object.fromEntries(Object.entries(tools).map(([name, definition]) => [name, tool(definition)])),
    admit: async (turn, message) => background.admit(turn, message).catch(() => {}),
    onAdmissionError: () => {},
    beforeTool: async (call, output) => background.before(call, output),
    afterTool: async (call, output) => {
      if (!Object.hasOwn(tools, call.tool)) return
      // The runtime replaces custom-tool progress metadata when the call completes.
      // Restore the child link so the TUI can follow real session activity.
      const id = call.tool === "workflow_agent_start" ? JSON.parse(output.output).task_id : call.args.task_id
      // Result text can be truncated by the runtime; retain links without parsing it.
      const metadata = background.metadata(id, call.sessionID) ?? { sessionId: id, background: true }
      output.metadata = { ...output.metadata, ...metadata }
      output.title = metadata.agent ? `${metadata.agent}: background ${metadata.status}` : "Background agent result"
    },
  })
}
