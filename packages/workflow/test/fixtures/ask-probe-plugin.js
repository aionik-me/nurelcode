import { pluginTool } from "../../src/plugin-api.js"

// A tool that raises the permission ask it is given, as NurelCode's plugins raise theirs
// (testing_commands, git_init, browser_install, external_directory): context.ask with that
// permission and one pattern, never remembered ("always" adds nothing).
export default async function askProbePlugin(input) {
  const tool = await pluginTool(input)
  return {
    tool: {
      workflow_ask_probe: tool({ description: "Raise a permission ask.", args: { permission: tool.schema.string() },
        async execute(args, context) {
          await context.ask({ permission: args.permission, patterns: [`probe ${args.permission}`], always: [], metadata: {} })
          return `allowed ${args.permission}`
        } }),
    },
  }
}
