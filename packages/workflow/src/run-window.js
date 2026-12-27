import { lstat } from "node:fs/promises"
import path from "node:path"
import { FILE_EDIT_TOOLS, INSPECTION_TOOLS, PLAN_TOOL, SHELL_TOOL } from "./engine/index.js"

// The launcher's deadline includes startup, outages and continuations. Reserve
// a check and a repair pass, then a final check and report. The fractions cap
// how much of a short run we ask for. Long runs don't need hours of reminders.
export async function verificationWindow(directory, run) {
  const file = await lstat(path.join(directory, "test/journey.json")).catch(() => undefined)
  const journey = file && await import("./play-journey.js").then(async ({ readJourney, journeyTiming }) => {
    const plan = await readJourney(directory)
    return plan && { steps: plan.steps.length, ...journeyTiming(plan.steps) }
  }).catch(() => ({ invalid: true }))
  const duration = run.minutes * 60000
  return { journey, verify: run.until - Math.min(15 * 60000, duration / 3) - 2 * (journey?.reserveMs ?? 0),
    finish: run.until - Math.min(90000, duration / 10) - (journey?.minimumMs ?? 0),
    report: reportAt(run) }
}

export function reportAt(run) {
  return run.until - Math.min(30000, run.minutes * 60000 / 20)
}

// Effort can change mid-run. A user-selected low setting is distinct from
// the route's automatic recommendation, even when the wire values match.
export async function planningWindow(directory, run, registry) {
  if (!run?.explicit || !registry || registry.effort?.nurel !== undefined) return
  const window = await verificationWindow(directory, run)
  return { verify: window.verify, until: run.until }
}

// One notice per threshold, attached to an existing tool result. Refresh after
// integrations, journey edits and long waits. No polling or rewriting history.
export async function runReminder(state, directory, run, call, now = Date.now()) {
  if (state.stage === 3 || now >= run.until) return
  const due = state.window && state.stage !== 2 && now >= (state.stage ? state.window.finish : state.window.verify)
  if (!state.window || due || ["workflow_task_integrate", "workflow_team_wait"].includes(call.tool)
    || /journey\.json/i.test(call.args?.filePath ?? call.args?.patchText ?? call.args?.command ?? ""))
    state.window = await verificationWindow(directory, run)
  const left = run.until - now
  const journey = state.window.journey
  const stage = journey?.minimumMs >= left ? 3 : now >= state.window.finish ? 2 : now >= state.window.verify ? 1 : 0
  if (stage <= (state.stage ?? -1) || !stage && !["workflow_plan_set", PLAN_TOOL].includes(call.tool)) return
  state.stage = stage
  const time = `[NurelCode] ${Math.floor(left / 1000)} s left in this headless run.`
  const route = journey?.invalid ? " Check test/journey.json before relying on it."
    : journey?.reserveMs > journey?.minimumMs ? ` The ${journey.steps}-step journey has ${journey.minimumMs} ms of fixed waits and stable samples. Budget ${journey.reserveMs} ms including conditional timeouts, plus browser overhead.`
    : journey ? ` The ${journey.steps}-step journey needs at least ${journey.minimumMs} ms before browser overhead.` : ""
  if (!stage) return `${time}${route} Validate a first result early. Leave time to address problems and confirm the final result.`
  if (stage === 3) return `${time}${route} A full replay cannot fit. Preserve prior evidence, run only checks that fit and report unverified gaps.`
  if (stage === 2) return `${time}${route} Finish required checks that fit. Summarize verified work, active tasks and remaining gaps. Avoid optional changes.`
  return `${time} Verify integrated work now while there is time for a repair.${route}`
    + (journey ? " For app changes, run nurelcode testing play if still needed. Allow time for launch and capture."
      : " For games and UI, exercise the controls and check their effects before polishing.")
}

// A worker shares the launch deadline even when its own task budget is larger.
// Never interrupt a tool, turn a preview into approval or tell a worker to merge.
export async function handoffReminder(directory, run, role) {
  const window = await verificationWindow(directory, run)
  let last = -1
  return (tool, now = Date.now()) => {
    if (last === 2 || now >= run.until) return
    const reviewing = role === "reviewer"
    // A long first write can consume the entire review window. Give a
    // timed writer the handoff target on its first inspection.
    const first = !reviewing && run.explicit && last < 0 && (tool === SHELL_TOOL || INSPECTION_TOOLS.includes(tool))
    if (reviewing ? !["workflow_review_diff", "workflow_review_view", "workflow_image_check", "workflow_image_view"].includes(tool)
      : !first && !FILE_EDIT_TOOLS.includes(tool) && !["workflow_task_commit", "workflow_task_test"].includes(tool)) return
    const stage = now >= window.finish ? 2 : now >= window.verify ? 1 : 0
    if (stage <= last || !stage && !first && !["workflow_task_commit", "workflow_task_test"].includes(tool)) return
    last = stage
    const time = `[NurelCode] ${Math.ceil((run.until - now) / 1000)} s left for the whole team, including review and integration.`
    if (reviewing) return `${time} Reuse this revision’s evidence. ${stage === 2 ? "Publish workflow_review_verdict now. Return unresolved checks as findings." : "Limit further captures to missing requirements and concrete blockers."} Never approve without the required checks.`
    if (stage === 2) return `${time} Submit verified work now if complete. Otherwise tell Main what remains unverified and what blocks you.`
    if (stage === 1) return `${time} Focus on required fixes and evidence. Submit for review as soon as checks pass. Report blockers to Main now.`
    return `${time} Aim to submit a tested commit for independent review within ${Math.ceil((window.verify - now) / 1000)} s. Check the required behavior first. Tell Main early if a dependency blocks you.`
  }
}
