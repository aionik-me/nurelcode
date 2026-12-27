import { agentTitle } from "../appearance.js"

// What the terminal UI says about earlier main sessions that still hold tasks while a main
// session is on screen: the notice, the dialog's question and the answer to Take them over here.
const plain = (value, limit) => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)

// The held tasks of the team view, by the session holding them. Nothing while the view is still
// another session's, or no main session is on screen.
export function earlierHolders(view, shown) {
  if (!shown || view?.sessionID !== shown) return []
  const groups = (view.held ?? []).filter((task) => task.heldBy && task.heldBy !== shown)
    .reduce((map, task) => map.set(task.heldBy, [...(map.get(task.heldBy) ?? []), task]), new Map())
  return [...groups].map(([sessionID, tasks]) => ({ sessionID, tasks, running: tasks.filter((task) => task.running).length }))
}

// info is the holder session's title and last update, as the runtime keeps them.
export function earlierSummary(holder, info = {}, now = Date.now()) {
  const count = holder.tasks.length
  const updated = new Date(info.updated)
  const time = updated.toTimeString().slice(0, 5)
  const when = !Number.isFinite(updated.getTime()) ? "unknown" : updated.toDateString() === new Date(now).toDateString() ? time : `${updated.toDateString().slice(4)} ${time}`
  return `Your previous main session (${plain(info.title, 60) || holder.sessionID}, last active ${when}) has ${count} task${count === 1 ? "" : "s"} (${holder.running} running, ${count - holder.running} paused).`
}

export function earlierNotice(holder, key) {
  const count = holder.tasks.length
  return `${count} task${count === 1 ? "" : "s"} held by an earlier session · ${key || "/earlier"}`
}

// The root's answer to a takeover request, as a toast: interrupted tasks released (their coders
// free, their uncommitted work saved on their branches unless it could not be: saved.error, its coder
// may still run, say), other tasks main here now manages, and what stays with a session that is still
// active.
export function takeoverToast(answer) {
  if (answer.error) return { title: "Earlier session", message: answer.error, variant: "error" }
  const taken = answer.results.filter((result) => result.taken)
  const managed = answer.results.filter((result) => result.managed)
  const left = answer.results.filter((result) => !result.taken && !result.managed)
  const unsaved = taken.filter((result) => result.saved?.error)
  return { title: "Earlier session", variant: taken.length || managed.length ? "success" : "warning", duration: 15000,
    message: [...taken.length ? [`Took over ${taken.length} task${taken.length === 1 ? "" : "s"}: ${taken.map((result) => `${agentTitle(result.agent)} (${result.branch})`).join(", ")}. Their coders are free; ask main to continue the work on those branches.`] : [],
      ...unsaved.length ? [`The uncommitted work of ${unsaved.map((result) => agentTitle(result.agent)).join(", ")} could not be saved yet (${plain(unsaved[0].saved.error, 160)}); ask main to continue it with continue_from, which saves it once nothing runs that coder.`] : [],
      ...managed.length ? [`Main here now manages ${managed.length} task${managed.length === 1 ? "" : "s"}: ${managed.map((result) => `${agentTitle(result.agent)} (${result.state})`).join(", ")}; ask it to merge, review, resume or cancel them.`] : [],
      ...taken.length || managed.length ? [] : ["No task was taken over."],
      ...left.length ? [`Left with the earlier session: ${left.map((result) => `${agentTitle(result.agent)} (${result.state}${/turn of this task is still running/.test(result.reason ?? "") ? ", turn running" : ""})`).join(", ")}. That session is still active or a turn still runs; switch to it, or take them over once no terminal UI shows it and no other NurelCode process runs its work.`] : []].join(" ") }
}
