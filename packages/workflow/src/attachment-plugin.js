import path from "node:path"
import { loadRegistry, resolveModel, resolveSpecialist } from "./registry.js"
import { imageBridge } from "./attachments.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("attachment-plugin", attachmentPlugin)

async function attachmentPlugin(input, options) {
  // The launch already validated this registry; a later unreadable file only disables descriptions.
  const registry = await loadRegistry(options.registry, options.workspace).catch(() => undefined)
  const vision = registry && options.vision ? options.vision.specialist ? resolveSpecialist(registry, options.vision.specialist) : resolveModel(registry, registry.main) : undefined
  // The vision helper's tool is main's and its chat agents', in main's own Instance; a coder's or a
  // reviewer's (a task worktree's Instance) permissions leave it out.
  const own = path.resolve(input.directory ?? options.workspace) === path.resolve(options.workspace)
  const bridge = imageBridge({
    registry, workspace: options.workspace, textOnly: options.textOnly,
    ...(vision ? { vision: options.vision, visionName: vision.model.name ?? vision.model.id } : {}),
    ...(vision && own && options.vision.specialist ? { tool: `workflow_specialist_${options.vision.specialist.replaceAll("-", "_")}` } : {}),
    // Progress only; a missing or failing TUI endpoint never affects the description.
    notify: (message) => Promise.resolve().then(() => input.client.tui.showToast({ body: { title: "NurelCode", message, variant: "info", duration: 12000 } })).catch(() => {}),
  })
  return hooks({
    rewriteHistory: async (_input, output) => {
      // The installed runtime keeps the original array; replace entries, never stored parts.
      output.messages.splice(0, output.messages.length, ...await bridge(output.messages))
    },
  })
}
