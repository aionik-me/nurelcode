import path from "node:path"
import { hooks, transcript } from "./engine/index.js"
import { keepFile } from "./spill.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// A command's output, a file read, matches or a listing longer than about 12.5k tokens keeps its first
// and last KEEP characters; the whole result goes to .nurel/spill/<call>.txt and one line names it.
// The after-hook's output is what the model receives and what the session stores, so the history
// holds only the kept ends from the start and nothing is rewritten later. A result the runtime already
// cut to its own limit, or bounded itself, is left as it is, and so is every workflow_* tool, whose
// results are structured. Main's own Instance only: its sessions (main, chat agents, council members,
// side questions, background agents) read the project's files, the spill folder too; a coder's or
// reviewer's folder keeps no NurelCode state.
export default startupTimed("spill-plugin", spillPlugin)

// 12.5k tokens at NurelCode's estimate of 3 characters a token, or the runtime's own cap if smaller.
const LIMIT = Math.min(12500 * 3, transcript.resultCap.bytes)
const KEEP = 6000

async function spillPlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  if (path.resolve(input.directory ?? workspace) !== workspace) return {}
  return hooks({
    afterTool: async (call, output) => {
      if (!transcript.longResults(call.tool) || transcript.resultCut(output) || typeof output.output !== "string" || output.output.length <= LIMIT) return
      const whole = output.output
      const file = await keepFile(path.join(workspace, ".nurel", "spill"), `${String(call.callID).replace(/[^\w-]/g, "_")}.txt`, whole)
      output.output = `${whole.slice(0, KEEP)}\n\n[… ${whole.length - 2 * KEEP} characters left out here …]\n\n${whole.slice(-KEEP)}\n\n`
        + `[NurelCode kept the first and last ${KEEP} of this result's ${whole.length} characters; the whole result is in ${path.relative(workspace, file)}: read it with offset and limit, or grep it.]`
    },
  })
}
