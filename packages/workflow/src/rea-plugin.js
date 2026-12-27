import { realpath } from "node:fs/promises"
import { pluginTool } from "./plugin-api.js"
import { reaInvestigations } from "./rea-investigations.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("rea-plugin", reaPlugin)

async function reaPlugin(input, options) {
  // Task/formal-review worktrees inherit plugin config but never REA access.
  if (await realpath(input.directory) !== await realpath(options.workspace)) return {}
  const tool = await pluginTool(input)
  const investigations = reaInvestigations(options)
  const admit = async (context) => {
    if (context.agent !== options.settings.agent) throw new Error("REA is available only to this project's selected investigation agent")
    const response = await input.client.session.get({ path: { id: context.sessionID }, query: { directory: input.directory } })
    if (response.error || !response.data?.parentID) throw new Error("Delegate REA analysis from the coordinator to a native child agent first")
    if (context.abort?.aborted) throw new Error("REA tool call cancelled")
  }
  const execute = (operation) => async (args, context) => {
    await admit(context)
    return JSON.stringify(await operation(args, context))
  }
  return hooks({
    directory: input.directory,
    onDispose: () => investigations.dispose(),
    onEvent: async ({ event }) => {
      if (event?.type === "session.idle") await investigations.finish(event.properties?.sessionID).catch(() => {})
    },
    tools: {
      workflow_rea_catalog: tool({ description: "List admitted static REA operations, or fetch one operation's authoritative input schema. Available only inside the selected investigation child; starts its isolated container on first use.",
        args: { operation: tool.schema.string().optional() },
        execute: execute((args, context) => investigations.catalog(context.sessionID, args.operation, context.abort)) }),
      workflow_rea_call: tool({ description: "Call an admitted static REA operation with JSON arguments matching its catalog schema. Canonical evidence is saved privately; large replies return a bounded excerpt and a record for paging. Does not execute the analysis target.",
        args: { operation: tool.schema.string(), arguments: tool.schema.string().max(1000000) },
        execute: execute((args, context) => investigations.call(context.sessionID, args.operation, JSON.parse(args.arguments), context.abort)) }),
      workflow_rea_evidence: tool({ description: "Read the next bounded text page of this child's saved canonical REA response; never starts a container.",
        args: { record: tool.schema.string(), offset: tool.schema.number().int().nonnegative().optional() },
        execute: execute((args, context) => investigations.evidence(context.sessionID, args.record, args.offset)) }),
      workflow_rea_finish: tool({ description: "Export the investigation's canonical evidence bundle and close its owned REA connection/container. Report the returned cleanup and export status in the findings; unknown cleanup is not success.",
        args: {}, execute: execute((args, context) => investigations.finish(context.sessionID)) }),
    },
  })
}
