// A team task's states and where each may go next (the store also lets any unfinished task be
// cancelled, time out or fail: STOPS).
export const TASK_TRANSITIONS = Object.freeze({
  queued: ["running"], running: ["waiting-review", "fixing"],
  "waiting-review": ["reviewing", "fixing"], reviewing: ["fixing", "approved", "rejected"],
  fixing: ["running", "waiting-review", "integrating"], approved: ["testing"],
  testing: ["ready", "tests-failed"], "tests-failed": ["fixing", "running", "approved"],
  // An integration attempt that changed nothing (moved, dirty, busy) returns to ready;
  // a private rebase of a moved target returns to review, and a conflict to its repair (fixing).
  ready: ["integrating", "waiting-review"], integrating: ["merged", "ready", "waiting-review", "fixing"],
  // Nothing writes failed now; a team store from before review failures went back to waiting-review
  // may hold it, so it stays an ended state.
  merged: [], cancelled: [], "timed-out": [], rejected: [], failed: [],
})

// The ended states any unfinished task may go to besides its table's (src/team-store.js transitionTask).
export const STOPS = Object.freeze(["cancelled", "timed-out", "failed"])

// The states a task never leaves: merged, cancelled, timed-out, rejected and failed. A failed test
// gate (tests-failed) is not one; the task goes back to its repair. Use this set rather than a copy
// of its names (test/typecheck.js refuses a literal list of them elsewhere).
export const ENDED = new Set(Object.keys(TASK_TRANSITIONS).filter((state) => !TASK_TRANSITIONS[state].length))

export const IN_REVIEW = Object.freeze(["waiting-review", "reviewing"])

// A verdict stays on the task through testing and integration. Only current assignments
// compete for the reviewer's card. Prefer a bound turn, then a starting turn, then the queue.
export function reviewAssignments(tasks, agent) {
  const rank = (task) => task.state === "reviewing" ? task.review.sessionID ? 0 : 1 : 2
  return tasks.filter((task) => !task.heldBy && task.review?.agent === agent && !task.review.approvalID && IN_REVIEW.includes(task.state))
    .sort((a, b) => rank(a) - rank(b))
}
