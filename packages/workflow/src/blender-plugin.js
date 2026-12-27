import path from "node:path"
import { callerSeesImages } from "./app-shot.js"
import { BLENDER_MANUAL, blenderArgsRefusal, blenderResponse, blenderTool, runBlender } from "./plugins/blender/run.js"
import { machinePool } from "./machine-pool.js"
import { pluginTool } from "./plugin-api.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// Main's (and chat agents') workflow_blender (src/plugins/blender/run.js): a Blender Python script run
// headless in the project, its models' stats and renders, the renders recorded for the task it
// names. Coders have their own in their task Instances (src/team-tool-hooks.js), so this one is
// only in main's own Instance. A configuration has this module only while the Blender plugin is
// ready and the project shows 3D work (src/plugins/catalog.js). With coders (options.builds false)
// main hands 3D work to them: its tool holds the call contract, and each session's first run brings
// the manual with its result.
export default startupTimed("blender-plugin", blenderPlugin)

async function blenderPlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  if (path.resolve(input.directory ?? workspace) !== workspace) return {}
  const tool = await pluginTool(input)
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const machine = machinePool({ registry: options.registry })
  const taught = new Set()
  return hooks({
    tools: {
      workflow_blender: tool({
        ...blenderTool(tool.schema, { taskID: options.builds !== true, manual: options.builds !== false }),
        async execute(args, context) {
          if (!leads.includes(context.agent)) throw new Error("Only the coordinator or a chat agent runs Blender here")
          // A caller whose own model sees images looks at the renders itself.
          const native = await callerSeesImages(input, context, options.visionModels ?? [])
          // A long output stays whole in .nurel/blender, which main can read; the result keeps its ends.
          const result = await runBlender({ workspace, directory: workspace, args, context, registry: options.registry, machine, requester: "main", native, findGate: options.builds === false, logs: path.join(workspace, ".nurel", "blender") })
          const first = options.builds === false && !taught.has(context.sessionID)
          taught.add(context.sessionID)
          return blenderResponse(first ? { ...result, manual: BLENDER_MANUAL } : result)
        },
      }),
    },
    // The runtime drops arguments a tool does not take before it runs; these are refused by name instead.
    beforeTool: async (call, output) => {
      const refusal = call.tool === "workflow_blender" ? blenderArgsRefusal(output.args, { taskID: options.builds !== true }) : undefined
      if (refusal) throw new Error(refusal)
    },
  })
}
