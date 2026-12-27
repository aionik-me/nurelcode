// Only settled attempts. Unknown ownership, live Git and a previous candidate
// are never evidence that the coordinator can take the next step.
const failures = new Set(["dirty", "blocked", "moved", "wrong-branch", "not-fast-forward", "unsafe", "aborted", "refused", "failed"])

export function integrationHold(task, request) {
  if (task.state !== "ready" || task.phase !== "ready" || !task.candidate || !failures.has(request?.status)
    || request.version !== 1 || request.taskID !== task.id || request.coordinator !== task.coordinator.sessionID
    || request.owner !== null || !Number.isSafeInteger(request.requestedAt) || !request.target
    || request.status === "moved" && (request.outcome !== "moved" || request.reason)
    || !["commit", "tree", "ref", "writerCommit"].every((key) => task.candidate[key] && request.candidate?.[key] === task.candidate[key])) return
  if (request.status === "dirty" && request.outcome !== "dirty"
    || request.status === "blocked" && (request.reason !== "review-rounds-exhausted" || request.outcome !== "moved")) return
  if (request.status === "dirty" && request.checkout?.kind === "operation")
    return `Merge waiting for ${task.id}. The user has a Git operation in progress. Leave it untouched. The queue retries after it ends.`
  if (request.status === "dirty") return `Merge stopped for ${task.id} on local changes. Check workflow_task_status. Preserve user edits and ask before changing them. The queue checks again when the obstruction clears.`
  if (request.status === "blocked") return `Merge stopped for ${task.id} after the review allowance ran out. Check workflow_task_status and use workflow_task_start with continue_from for required work. Keep the committed work.`
  return `Merge stopped (${request.status}) for ${task.id}. No coder is working on this candidate. Check workflow_task_status and preserve the approved work. Resolve the cause before retrying workflow_task_integrate. Never force a merge or discard user changes.`
}

export const REPAIR_GUIDE = "If the cause is unclear, use workflow_task_start with kind plan for one read-only investigation if capacity allows. Give an available teammate the evidence and ask for competing explanations, a check that distinguishes them and the smallest repair. Test the repair against the original goal. Do not duplicate the implementation."
