import { ENDED, IN_REVIEW } from "../task-states.js"
import { capacityLabel, taskStateLabel } from "../team-view.js"

// Only project a coordinator's own task rows. Never forward the raw team
// snapshot, which also carries machine addresses, private mail and test logs.
export function missionTask(task, activeTool) {
  const review = IN_REVIEW.includes(task.state) ? task.review : undefined
  const queue = review?.queue ?? task.queue
  const state = taskStateLabel(task)
  const wait = ENDED.has(task.state) ? undefined
    : task.checkpointStop ? "Checkpoint stopped"
    : task.pause && !["reviewing", "wrapping-up"].includes(task.pause.status) ? "Paused"
    : task.production ? "Needs approval"
    : task.reviewFailure || task.reviewRefund ? "Needs fresh review"
    : state === "blocked" ? "Blocked"
    : task.coordination?.pending ? "Waiting for Main"
    : task.outage ? "Model unavailable"
    : review?.stall ? "Review stalled"
    : queue?.quarantined ? "Checking prior request"
    : queue?.capacity ? capacityLabel(queue)
    : queue?.position ? "Queue position " + queue.position
    : task.state === "waiting-review" ? "Waiting for review"
    : task.state === "ready" ? "Waiting to merge" : undefined
  const active = !wait && ["running", "fixing", "reviewing", "testing", "integrating"].includes(task.state)
  const verdict = task.review?.verdict
  return {
    title: task.title, agent: task.agent, state, phase: task.phase, approval: Boolean(task.production),
    error: task.error ? "See the terminal for error details" : undefined,
    active, wait, tool: active && ["running", "fixing", "reviewing"].includes(task.state) ? activeTool(task.state === "reviewing" ? review?.sessionID : task.sessionID) : undefined,
    reviewer: task.review?.agent, round: task.review?.round ?? undefined, tests: task.review?.test?.status,
    review: task.review?.direct ? "Direct"
      : verdict ? verdict.approved ? "Approved" : "Changes requested"
      : task.state === "reviewing" ? "In review" : undefined,
    calls: task.counters?.toolCalls, maxCalls: task.bounds?.toolCalls, requests: task.counters?.modelRequests,
    maxRequests: task.bounds?.modelRequests, contextLimit: (review ?? task).context ?? undefined,
  }
}
