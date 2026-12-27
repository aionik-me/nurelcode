// The record a task's cancel leaves in its lastError (cancelRecord, src/team-broker.js cancel), and how it
// reads back: what ended the task (cancelKind), and in the few words a team row has room for
// (cancelledBy). A library.

// What a cancelled task's lastError records (cancelRecord): main cancelled it, on its own or at the
// user's ask (explicit request, src/user-turn.js), with the reason it gave
// appended, or a later main session released it from an earlier one.
const CANCELLED = "Cancelled by coordinator; private work retained"
const ASKED = "Cancelled by coordinator at the user's ask; private work retained"
const RELEASED = "Released by a later main session; private work retained"
const REASON = ". Reason: "
// A plan task ends this way once its plan is kept (src/team-broker.js finishPlan).
const PLAN = "Plan delivered; the tasks that continue from it receive it"
// A history-blocked coder ends this way when its work goes on in a fresh session (src/team-broker.js recover).
const HISTORY = "History blocked; its work continues in a fresh session as a new task that carries its committed work"
// A task whose integration or repair was blocked for good ends this way when main restarts it
// (src/team-broker.js continuable).
const RESTARTED = "Restarted by main; its work continues in a new task that carries its committed work"

// Who ended a cancelled task on purpose, in the few words a row has room for, and main's reason when
// it gave one; undefined for any other state or record, whose error views show as they do. task is
// a team view row, whose error is the task's lastError.
export function cancelledBy(task) {
  if (task.state !== "cancelled") return undefined
  const kind = cancelKind(task.error)
  if (!kind) return undefined
  const error = task.error
  const by = { main: CANCELLED, user: ASKED }[kind]
  return { label: CANCEL_LABELS[kind], ...by && error.startsWith(`${by}${REASON}`) ? { reason: error.slice(by.length + REASON.length) } : {} }
}

const CANCEL_LABELS = { main: "cancelled by main", user: "cancelled at the user's ask", released: "released · earlier session", plan: "plan delivered",
  history: "history blocked → fresh session", restarted: "restarted → new task", superseded: "superseded · no changes" }

/**
 * What ended a cancelled task, from the lastError its cancel recorded (cancelRecord): main ("main"), main at
 * the user's ask ("user"), a later main session's release ("released"), its delivered plan ("plan"), its
 * work going on in a fresh session ("history"), main restarting it in a new task ("restarted"), or a rebase whose writer had nothing left beyond its
 * target (src/team-rebase.js, "superseded"); undefined for any other record.
 */
export function cancelKind(lastError) {
  const error = lastError ?? ""
  if (error.startsWith(RELEASED)) return "released"
  if (error.startsWith(PLAN)) return "plan"
  if (error.startsWith(HISTORY)) return "history"
  if (error.startsWith(RESTARTED)) return "restarted"
  if (error.startsWith(ASKED)) return "user"
  if (error.startsWith(CANCELLED)) return "main"
  if (/^Rebase \S+ superseded:/.test(error)) return "superseded"
}

// The lastError a cancel records (src/team-broker.js cancel), which cancelKind reads back. asked: main
// cancelled it at the user's explicit request. restarted: main restarted it in a new task.
export function cancelRecord({ reason, released, plan, history, restarted, asked } = {}) {
  if (released) return RELEASED
  if (plan) return PLAN
  if (history) return HISTORY
  if (restarted) return RESTARTED
  const by = asked ? ASKED : CANCELLED
  return reason ? `${by}${REASON}${reason}` : by
}
