import { realpath } from "node:fs/promises"
import path from "node:path"
import { transcript } from "./engine/index.js"

export const COUNCIL_TOOLS = new Set(["read", "glob", "grep", "list", "bash", "webfetch", "skill", "workflow_goal_status", "workflow_plan_status",
  "workflow_agents_status", "workflow_app_view", "workflow_council_post", "workflow_council_report", "workflow_lessons"])
const READS = new Set(["read", "glob", "grep", "list"])

// Council members advise and verify; they never change the project or direct the team. A fork
// keeps main's tool list so its cached prefix stays identical, and this policy decides each
// call instead: anything outside the allowlist is refused with a reason, reads stay inside the
// project or the temporary folders, and shell commands run in the member's sandbox under an OS
// write boundary (args is the object the tool will run with). A /btw side fork (side) only reads:
// it believes it is main, so its refusal says what it is and that it should just answer.
export async function restrictCall(call, args, { workspace, temporary, sandbox, wrap, side = false }) {
  // A call the runtime could not parse comes back as its repair tool, which only shows the model
  // the error: refusing it would replace "your call was not valid JSON, send it again" with nonsense.
  if (call.tool === transcript.repairTool) return
  if (side && !READS.has(call.tool)) throw new Error(`You are the /btw side fork, not main, so ${call.tool} is not available here. Do not continue main's work: answer the user's side question from the conversation and the files you can read, then stop.`)
  if (!COUNCIL_TOOLS.has(call.tool)) throw new Error(`Council members cannot use ${call.tool}: read files, run checks in your sandbox and post to the board; main makes every change`)
  if (READS.has(call.tool)) {
    const target = args.filePath ?? args.path
    if (typeof target !== "string") return
    // Relative paths resolve against the project, as the read tools do, and paths compare by their
    // real location, so a link inside the project that points elsewhere does not open it.
    const real = await located(path.resolve(workspace, target))
    const roots = await Promise.all([workspace, ...temporary].map(located))
    if (!roots.some((root) => inside(real, root))) throw new Error(`Council members read inside the project (${workspace}) or the temporary folder only`)
    return
  }
  if (call.tool !== "bash") return
  if (!sandbox?.ready) throw new Error(`Commands are unavailable: ${sandbox?.reason ?? "no command sandbox: read-only council"}. Instead, read the files and the brief; ask main for facts you need (request: { question }); mark command-dependent points unverified`)
  const wrapped = wrap(intoSandbox(String(args.command ?? ""), workspace, sandbox.path))
  if (!wrapped) throw new Error("This command cannot be confined to your sandbox on this system; read files instead")
  args.workdir = sandbox.path
  args.command = wrapped
}

// Main's absolute paths in a command point at the sandbox copy instead. Only whole paths move: a
// sibling sharing the prefix (/work-old) or a longer path ending in it (/backup/work) stays. The
// sandbox lives inside the workspace, so a path already naming it is left alone.
export function intoSandbox(command, workspace, sandbox) {
  const escaped = workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return command.replace(new RegExp(`(?<![^\\s'"\`=:;|&<>()])${escaped}(?![^\\s/'"\`:;|&<>()])(?!/\\.nurel/council/)`, "g"), sandbox)
}

// The real path of a file or, for one that does not exist, of its nearest existing folder.
async function located(target) {
  const real = await realpath(target).catch(() => null)
  if (real) return real
  const parent = path.dirname(target)
  if (parent === target) return target
  return path.join(await located(parent), path.basename(target))
}

function inside(target, root) {
  const relative = path.relative(root, path.resolve(target))
  return relative === "" || !relative.startsWith("..") && !path.isAbsolute(relative)
}
