import { agentTitle } from "../appearance.js"

const WORKING = ["thinking", "writing", "reading", "tool", "reviewing"]

// What restarting one agent does (an agent's restart, RESTART in src/ui/mission-model.js): its
// in-flight or stuck turn stops and the agent goes on fresh, touching nothing else. It never
// restarts the app (only /restart does) and never cancels a task.
//
// card: the agent's Mission control card; target: where its work runs (src/ui/watch-model.js
// watchTarget); task: the team task a coder or reviewer works on, as the team view has it; busy:
// whether the target's session runs a turn now; status: its owned state, when available (unknown
// keeps the existing stop confirmation available); owner: whose turn the chat runs; leads:
// main's and the chat agents' ids. Returns { refusal } when there is nothing to restart, else
// { abort, directory } for a turn this UI stops itself or { team } for one the team's root stops
// and starts again (src/team-restart.js), with confirm when that interrupts work in progress and
// done saying what happened.
// Set for a terminal UI attached to a host (src/host.js attachHost): quitting it asks whether the
// session goes on in the background or ends (src/tui-app.jsx).
export const HOSTED_UI = "NURELCODE_HOSTED_UI"
// What such a UI writes to its relaunch file to end its host as it quits, in place of a session to restart on.
export const STOP_HOST = "!stop"

export function restartPlan({ card, target, task, busy = false, status, owner, leads = [], workspace }) {
  const title = card.title
  const unknown = status === "unknown"
  const running = busy || WORKING.includes(card.activity)
  if (["main", "chat"].includes(target.kind)) {
    if (!target.sessionID) return { refusal: `No chat is open, so ${title} has no turn to stop.` }
    if (!busy && !unknown) return { refusal: `${title} has no turn running; it is ready for your next message.` }
    // Main and the chat agents share the chat: its turn is one of theirs, never stopped for another.
    if (leads.includes(owner) && owner !== card.id) return { refusal: `The chat runs ${agentTitle(owner)}'s turn, not ${title}'s: restart ${agentTitle(owner)} to stop it.` }
    return { abort: target.sessionID, confirm: unknown ? `NurelCode cannot tell whether ${title} is still running. Stop its current turn if one is active?` : `Stop ${title}'s running turn? ${title} is then ready for your next message; the other agents and tasks carry on.`,
      done: `Stopped ${title}'s turn; it is ready for your next message.` }
  }
  if (target.kind === "audit") return { refusal: target.refusal }
  if (target.kind === "helper") {
    if (!target.sessionID || !busy && !unknown) return { refusal: `${title} has no turn running.` }
    return { abort: target.sessionID, confirm: unknown ? `NurelCode cannot tell whether ${title} is still running. Stop its current turn if one is active?` : `Stop ${title}'s running turn? Main gets it back as stopped and goes on.`, done: `Stopped ${title}'s turn; main goes on.` }
  }
  if (target.kind === "council") {
    if (!target.sessionID || !running) return { refusal: `${title} has no turn running; the consultation gives it its next turn.` }
    // A seat runs in the project folder, whatever folder this UI shows.
    return { abort: target.sessionID, directory: workspace, confirm: `Stop ${title}'s running turn? The consultation goes on with its next turn.`,
      done: `Stopped ${title}'s turn; the consultation goes on with its next turn.` }
  }
  if (!task) return { refusal: target.kind === "coder" ? `${title} has no task: main gives coders their work.` : `${title} has no review running.` }
  if (task.heldBy) return { refusal: `An earlier main session holds ${title}'s task: switch to it or take the task over (/earlier) first.` }
  // A team turn runs in a session this UI does not stream: the task's phase says one may be running,
  // stuck or not, until the team marks it interrupted.
  if (target.kind === "reviewer") {
    if (task.state !== "reviewing" || !task.review?.id) return { refusal: `${title} has no review running: the task is ${task.state}.` }
    return { team: { kind: "review", taskID: task.id, reviewID: task.review.id },
      confirm: running || task.phase === "reviewing" ? `Stop ${title}'s running turn and start its review again? The candidate and the task stay as they are.` : undefined }
  }
  if (!["running", "fixing"].includes(task.state)) return { refusal: `${title} has no turn to start again: its task is ${task.state}.` }
  return { team: { kind: "coder", taskID: task.id },
    confirm: running || task.phase === "executing" ? `Stop ${title}'s running turn and start it again? Its task, worktree and budgets stay as they are.` : undefined }
}

// The dialog's onConfirm for a restart that asks first. It acts once (a dialog may confirm twice
// for one Enter) and only on the turn it asked about: current() plans the restart again, and a
// turn that ended, changed hands or moved is reported instead of stopped. send gets the fresh plan.
export function confirmOnce({ title, plan, current, send, notify }) {
  const confirmation = { used: false }
  return () => {
    if (confirmation.used) return
    confirmation.used = true
    const now = current()
    if (now.refusal) return notify(`${now.refusal} Nothing was stopped.`)
    if (now.abort !== plan.abort || now.directory !== plan.directory || JSON.stringify(now.team) !== JSON.stringify(plan.team))
      return notify(`${title}'s turn changed while you were asked; nothing was stopped.`)
    return send(now)
  }
}

// What a stop's reply lets this UI say. The runtime acknowledges a stop with data === true; false,
// an error or no acknowledgement leaves the turn possibly running. Even acknowledged, the stop is a
// request until settled (the session seen idle): the runtime's abort is session-wide and does not
// prove the turn ended, so plan.done is said only then.
export function stopNotice({ title, plan, reply, settled }) {
  const error = reply?.error
  if (reply?.data !== true) return { message: `Stop not confirmed for ${title}; it may still be running.${error ? ` ${error.data?.message ?? error.message ?? String(error)}` : ""}`, level: "warning" }
  return settled ? { message: plan.done, level: "success" } : { message: `Stop requested for ${title}.`, level: "info" }
}
