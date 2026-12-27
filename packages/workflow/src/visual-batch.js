import { transcript } from "./engine/index.js"
import { inspectionCommand } from "./machine-pool.js"

// Visual checks made one fix at a time. Main, a chat agent or a coder that renders, shoots or
// image-checks again after a single change, while a prior check listed several problems, is told
// once, on that check's result, to apply the fixes it already knows together: each check costs a
// render or a vision request, and its measured time says how much. src/repeat-calls-plugin.js reports
// every result and the call's time and adds the note to the result. It never refuses a call.
// A change is a file tool call (edit, write, patch), a media tool's file, a Blender run that writes
// its outputs without rendering them and a Godot scene script; a render whose script is inline Python
// carries its own change. A check after no change at all is another look at the same work (an image
// check of the render just made, a second camera angle): it leaves the fix streak unchanged.
// A batch (more than BATCH.changes changes between checks) starts a new streak, so the note comes
// at most once per streak of single-change checks. This process's, in memory.

export const BATCH = Object.freeze({ findings: 3, changes: 1, captures: 8 })
// Sessions remembered at most, the oldest dropped first.
const SESSIONS = 512
// NurelCode's tools that write a generated file into the project.
const MEDIA = ["workflow_image", "workflow_video", "workflow_video_edit", "workflow_video_compose", "workflow_mesh"]

// Each session's changes since its last check, and the source of its retained findings.
const sessions = new Map()

/**
 * A tool call's result in a session: { tool, args, output (the after hook's), ms (the call's time) }.
 * Main also gets one checkpoint per user turn after many captures without an observed edit.
 * Count calls with artifacts, not frames, camera angles within one render, or image reads.
 */
export async function batchResult(sessionID, call, turn) {
  const seen = await observed(call)
  if (turn && !turn.checkpointed) {
    // A mixed or unknown shell command might rebuild the app.
    const shell = transcript.shellCommand(call.tool, call.args)
    if (seen?.changes || call.tool === "workflow_task_integrate" || shell && !inspectionCommand(shell.command)) turn.captures = 0
    else if (seen?.captured) turn.captures++
  }
  const state = sessions.get(sessionID)
  if (!seen || !seen.check && !state) return
  if (!seen.check) {
    state.changes += seen.changes
    return
  }
  const last = state ?? { changes: 0, findings: 0, ms: 0, check: seen.check, advised: false }
  const changes = last.changes + seen.changes
  const advise = changes === 1 && last.findings >= BATCH.findings && !last.advised
  // An unchanged look can leave earlier findings open. Keep their producing check and time too,
  // so a clean image check is never credited with warnings that only the render reported.
  const evidence = changes || seen.findings >= last.findings ? { check: seen.check, findings: seen.findings, ms: call.ms } : last
  sessions.delete(sessionID)
  sessions.set(sessionID, { ...evidence, changes: 0,
    advised: changes > BATCH.changes ? false : last.advised || advise })
  if (sessions.size > SESSIONS) sessions.delete(sessions.keys().next().value)
  if (turn?.captures === BATCH.captures && !turn.checkpointed) {
    turn.checkpointed = true
    return { outcome: "checkpoint", note: `[NurelCode] ${turn.captures} visual captures without an observed edit. Review the evidence and finish if it covers the requirements. Screenshots alone cannot verify interactions. Exercise each required control and check its effect. For missing evidence, target the control with a click selector or inspect the needed angle.` }
  }
  if (!advise) return
  return { outcome: "advised", note: `[NurelCode] 1 change since the ${last.check} that listed ${last.findings} problems and took about ${Math.max(1, Math.round(last.ms / 1000))} s. `
    + `Apply the independent fixes you already know together (decals, materials, placements) before the next ${seen.check}, and save ${seen.check}s for verifying a batch.` }
}

// What a call was: { changes } for a change, { check, findings, changes } for a visual check (its
// kind, the problems its result lists and the change it carries itself), undefined for neither.
async function observed({ tool, args, output }) {
  if (transcript.writesFiles(tool) || MEDIA.includes(tool)) return { changes: 1 }
  if (tool === "workflow_image_check") return { check: "image check", findings: output?.metadata?.fixes ?? 0, changes: 0 }
  const result = ["workflow_blender", "workflow_godot", "workflow_app_view"].includes(tool) ? parsed(output?.output) : undefined
  if (!result) return
  if (tool === "workflow_app_view") return { check: "screenshot", captured: typeof result.screenshot === "string" && result.screenshot.length > 0 && !result.error,
    findings: [result.consoleErrors, result.pageErrors, result.failedRequests].reduce((sum, list) => sum + (list?.length ?? 0), 0), changes: 0 }
  if (tool === "workflow_godot" && result.action === "export" && result.cite) return { check: "export", findings: result.errors?.length ?? 0, changes: 0 }
  if (tool === "workflow_godot") return result.action === "script" && !result.errors?.length ? { changes: 1 } : undefined
  const outputs = Array.isArray(result.outputs) ? result.outputs : []
  if (!outputs.some((item) => item.renders?.shot))
    return result.exitCode === 0 && outputs.some((item) => !item.missing && !item.stale && !item.refused) ? { changes: 1 } : undefined
  const { inlineScript } = await import("./plugins/blender/run.js")
  return { check: "render", captured: result.exitCode === 0 && outputs.some((item) => item.renders?.shot && !item.missing && !item.stale && !item.refused),
    findings: outputs.reduce((sum, item) => sum + (item.warnings?.length ?? 0), 0), changes: inlineScript(args?.script) ? 1 : 0 }
}

// A JSON tool result, before any note a plugin added after a blank line; undefined for other text.
function parsed(text) {
  if (typeof text !== "string") return
  try { return JSON.parse(text.split("\n\n")[0]) } catch { return undefined }
}
