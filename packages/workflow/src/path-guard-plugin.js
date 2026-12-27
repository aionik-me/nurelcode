import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { checkShellLaunch } from "./shell-workdir.js"
import { hooks, transcript } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// The file tools' paths as the runtime's permission check misses them, in main's Instance (coders'
// and reviewers' are checked by the team's own hooks). The runtime decides whether a path is outside
// the project from its name alone, so a link inside the project that leads elsewhere (one a cloned
// repository holds, or one an agent made) reads and writes outside it without the prompt: such a call
// is refused, naming the real path, which asks as any path outside does. And an "always" answer allows
// its folder for every agent of the Instance, over their own denies: a read-only agent's reads stay
// in the project and the temporary folders whatever was answered. options.readOnly: the read-only
// agents' names; options.allowed: folders outside the project every agent reads (the runtime's saved
// tool output). A plugin module exports only its plugin.
export default startupTimed("path-guard-plugin", pathGuardPlugin)

// The tools whose own arguments name the files and folders they read.
const READS = { read: "filePath", glob: "path", grep: "path", list: "path" }

async function pathGuardPlugin(input, options) {
  const workspace = await realpath(options.workspace)
  if (await realpath(input.directory).catch(() => input.directory) !== workspace) return {}
  const readOnly = new Set(options.readOnly ?? [])
  // The agent each session runs, from its messages: a read-only agent's sessions are the task tool's children.
  const agents = new Map()
  const roots = [workspace, ...new Set(await Promise.all(["/tmp", "/private/tmp", tmpdir(), ...options.allowed ?? []].map((folder) => realpath(folder).catch(() => folder))))]
  return hooks({
    directory: input.directory,
    userMessage: async (hook) => { if (hook.agent) agents.set(hook.sessionID, hook.agent) },
    beforeTool: async (call, output) => {
      const shell = transcript.shellCommand(call.tool, output.args)
      if (shell) {
        if (options.plugins?.length && /\b(?:ls|find|which|command)\b/.test(shell.command)) {
          const { managedToolSearch } = await import("./team-tools.js")
          const managed = managedToolSearch(shell.command, options.plugins)
          if (managed) {
            const { pluginDefinition } = await import("./plugins/catalog.js")
            const plugin = pluginDefinition(managed)
            throw new Error(`Skipped install discovery. ${plugin.title} is available through ${plugin.tools.main.join(", ")}. Use the tool directly even if PATH has no executable. If it fails, report the tool error. Run unrelated commands separately.`)
          }
        }
        if (shell.workdir) await checkScratchRoot(path.resolve(workspace, shell.workdir))
        return checkShellLaunch(workspace, shell)
      }
      const named = [...transcript.writtenFiles(call.tool, output.args), ...Object.hasOwn(READS, call.tool) && typeof output.args?.[READS[call.tool]] === "string" ? [output.args[READS[call.tool]]] : []]
      for (const given of named) {
        const lexical = path.resolve(workspace, given)
        await checkScratchRoot(lexical)
        const real = await located(lexical)
        if (roots.some((root) => inside(real, root))) continue
        if (readOnly.has(agents.get(call.sessionID))) throw new Error(`Not read: ${given} is outside the project (${real}); a read-only agent reads inside the project and the temporary folders only`)
        if (inside(lexical, workspace)) throw new Error(`Not run: ${given} leads outside the project through a link, to ${real}. Use that path instead: a path outside the project asks the user first.`)
      }
    },
  })
}

// The real path of a file or, for one that does not exist, of its nearest existing folder.
async function located(target) {
  const real = await realpath(target).catch(() => null)
  if (real) return real
  const parent = path.dirname(target)
  return parent === target ? target : path.join(await located(parent), path.basename(target))
}

function inside(target, root) {
  const relative = path.relative(root, target)
  return relative === "" || !relative.startsWith("..") && !path.isAbsolute(relative)
}

// A copied macOS temp path with one wrong character becomes a different
// permission scope. Reject a missing temp root, never retarget a write.
async function checkScratchRoot(target) {
  const root = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?=\/nurelcode(?:\/|$))/.exec(target)?.[0]
  if (!root || root === tmpdir()) return
  const missing = await realpath(root).then(() => false, (error) => error.code === "ENOENT" || error.code === "ENOTDIR")
  if (missing) throw new Error("Nothing ran. The macOS temporary directory does not exist. Run git worktree list --porcelain from the project and use the exact registered path. Do not guess the directory or request broader permissions.")
}
