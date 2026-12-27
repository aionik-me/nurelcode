import path from "node:path"
import { callerSeesImages } from "./app-shot.js"
import { GODOT_MANUAL, godotArgsRefusal, godotTool, runGodot } from "./plugins/godot/run.js"
import { machinePool } from "./machine-pool.js"
import { pluginTool } from "./plugin-api.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// Main's (and chat agents') workflow_godot (src/plugins/godot/run.js): Godot 4 run headless on a
// project in the workspace, its web build's shots recorded for the task it names. Coders have their
// own in their task Instances (src/team-tool-hooks.js), so this one is only in main's own Instance. A
// configuration has this module only while the Godot plugin is ready and the project shows Godot work
// (src/plugins/catalog.js). With coders (options.builds false) main hands Godot work to them: its tool
// holds the call contract, and each session's first run brings the manual with its result.
export default startupTimed("godot-plugin", godotPlugin)

async function godotPlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  if (path.resolve(input.directory ?? workspace) !== workspace) return {}
  const tool = await pluginTool(input)
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const machine = machinePool({ registry: options.registry })
  const taught = new Set()
  return hooks({
    tools: {
      workflow_godot: tool({
        ...godotTool(tool.schema, { taskID: options.builds !== true, manual: options.builds !== false }),
        async execute(args, context) {
          if (!leads.includes(context.agent)) throw new Error("Only the coordinator or a chat agent runs Godot here")
          // A caller whose own model sees images looks at the web build's shots itself.
          const native = args.action === "export" && await callerSeesImages(input, context, options.visionModels ?? [])
          // A long script output stays whole in .nurel/godot/logs, which main can read; the result keeps its end.
          const result = await runGodot({ workspace, directory: workspace, args, context, registry: options.registry, machine, requester: "main", native, logs: path.join(workspace, ".nurel", "godot", "logs") })
          const first = options.builds === false && !taught.has(context.sessionID)
          taught.add(context.sessionID)
          return JSON.stringify(first ? { ...result, manual: GODOT_MANUAL } : result)
        },
      }),
    },
    // The runtime drops arguments a tool does not take before it runs; these are refused by name instead.
    beforeTool: async (call, output) => {
      const refusal = call.tool === "workflow_godot" ? godotArgsRefusal(output.args, { taskID: options.builds !== true }) : undefined
      if (refusal) throw new Error(refusal)
    },
  })
}
