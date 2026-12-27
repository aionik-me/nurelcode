import path from "node:path"
import { assessGoal, completionHold, criterionPriority, goalMet, goalMovedAt, loadGoal, recheckWords } from "./goal.js"
import { FINISH, finishNote, finishOf } from "./finish.js"
import { withLock } from "./lock.js"
import { followUpHold, openFollowUps } from "./team-submission.js"
import { cancelKind } from "./cancel-record.js"
import { keeperView } from "./goal-keeper-state.js"
import { reviewedRejection } from "./team-request-cap.js"
import { swarmScope } from "./team-swarm.js"
import { MAX_RETRIES } from "./relentless-limits.js"

// What keeps main on its goal whatever the model: while a goal is active, every task names the
// acceptance criterion it serves (serves: C1), or "side" with a reason for work outside the goal.
// Only open criteria take new tasks: a met one is closed, since its evidence passes, until a failing
// result reopens it (assessGoal). A stale one (its passing evidence's files changed since) is closed
// too: it needs re-checking, not new changes, and every merged task would make more criteria stale,
// which once admitted more tasks without end. NurelCode re-runs its recorded checks itself
// (src/goal-recheck.js): a pass makes it met, a failure failing, which takes tasks again; a review
// or manual check main repeats once, and a re-run that could not conclude is reported to main and the
// user, and main records a result with workflow_goal_record. Once every main criterion is met,
// no task starts, side work included, until the goal reopens or gains a criterion (goalMet). While a
// main criterion is unmet, at most one secondary or side task runs, and while every main criterion is
// met or stale none does: whether the goal is met waits for the re-checks. Running tasks are never stopped
// by it. Each wake and start tells main which criteria are open, with their work, which are closed,
// and the open main ones nothing serves. A task's link is frozen into its snapshot when it starts, so
// it is published with the task in one atomic admission, before its coder launches; tasks started
// before that keep theirs in goal-links records.
// The finish level (src/finish.js) is finite and per criterion (its own, else the goal's): it never keeps
// a met criterion open, so admission follows criterion state alone at every level. A task's link freezes
// its criterion's level when admitted; the level of a merged task's criterion decides whether its gaps
// follow up (followUpRefusal), and main's line names a level that is not the default.
// The progress breaker catches a goal that stops converging, whatever the cause: when the goal's last
// tasks to end moved no criterion (none reached a state it had never reached, under any of its wordings,
// src/goal.js reach), no new task starts, follow-ups included, and main reports to the user what was done,
// each criterion's state and the question it needs answered. Every end counts (rejected, failed, timed
// out, or cancelled by main), a merged one a third (MERGED_WEIGHT: its gate passed and it delivered work
// toward a criterion that may take many merges), but the user's own cancel, which is their direction, and
// an end that hands the work on to a task that counts in its place (attempted). How many is the
// finish level's (FINISH pauseAfter: ship 2, solid 3, polish 4), the most generous of the criteria still
// unmet. It counts only tasks admitted since the goal last moved (goalMovedAt): a criterion moving, the
// user changing the goal, or the user's own reply while the breaker holds (src/goal-keeper.js user) starts
// the count again, and tasks already running then never count against the new direction. Re-checks are
// no tasks, and settling a stale pass reaches nothing new, so neither counts either way. Nothing is
// stopped: running tasks finish as usual, and the user's reply, or a result that moves a criterion,
// resumes admission at once.

const TERMINAL = new Set(["merged", "cancelled", "timed-out", "rejected", "failed"])

// The active goal's criteria with their live state, the links and the tasks; undefined without a
// goal that has criteria. Display tolerates missing data. Callers passing a decision snapshot need a valid assessment.
export async function goalFocus(store, snapshot, knownTasks, plan) {
  const ledger = snapshot ?? await loadGoal(store.workspace).catch(() => undefined)
  if (!ledger?.goal) return undefined
  const assessed = await assessGoal(store.workspace, ledger, { store, tasks: knownTasks, plan }).catch((error) => {
    if (snapshot) throw error
    return { ...ledger, criteria: ledger.criteria.map((item) => ({ ...item, state: item.dropped ? "dropped" : "open" })) }
  })
  const swarm = swarmScope(ledger.goal)
  const criteria = assessed.criteria.filter((item) => item.state !== "dropped").map((item) => ({ id: item.id, ...swarm ? {
    rev: item.rev, ...swarm.research && item.plan && { plan: true, revisions: item.revisions?.slice(0, 1) },
    ...swarm.research && assessed.verificationPending && { audit: researchAudit(item.sources) },
    failures: (item.sources ?? []).filter((evidence) => evidence.state === "failing").slice(0, 3)
      .map((evidence) => `${evidence.id} (${evidence.source} ${evidence.kind}) ${evidence.summary.slice(0, 350)}`),
  } : {}, text: item.text, priority: criterionPriority(item), state: item.state, finish: finishOf(ledger.goal, item),
    ...item.state === "stale" && item.recheck ? { recheck: item.recheck } : {} }))
  if (!criteria.length) return undefined
  const tasks = knownTasks ?? await store.tasks()
  const folder = store.records("goal-links")
  const stored = await Promise.all((await folder.list().catch(() => [])).map((name) => folder.read(name).catch(() => undefined)))
  // A frozen link comes last, so it is the one a task counts with.
  const links = [...stored, ...tasks.map((task) => task.snapshot.goal && { ...task.snapshot.goal, taskID: task.id })]
    .filter((link) => link?.version === 1 && link.goal === ledger.goal.id && typeof link.taskID === "string" && typeof link.serves === "string")
  // Gaps a merged or stopped task left open (src/team-submission.js) stay its criterion's obligations.
  const open = await openFollowUps(store).catch(() => [])
  const linked = new Map(links.map((link) => [link.taskID, link]))
  // The progress breaker: the goal's tasks admitted since it last moved that ended, oldest first.
  const moved = goalMovedAt(ledger)
  // Parallel first rejections on different criteria are handoffs, not a
  // sequence of failed repairs. Count repeat attempts and the repair itself.
  const handoffs = new Set()
  const idle = tasks.filter((task) => attempted(task) && linked.has(task.id) && task.createdAt > moved)
    .toSorted((a, b) => a.createdAt - b.createdAt).filter((task) => {
      const link = task.snapshot.goal
      const batch = task.snapshot.request
      if (!ledger.goal.provisional || !batch?.adaptive || task.requestRepair || link?.priority !== "main"
        || !reviewedRejection(task) || handoffs.has(link.serves) || handoffs.size >= batch.limit) return true
      handoffs.add(link.serves)
      return false
    })
  const unmet = criteria.filter((item) => item.state !== "met")
  const retries = ledger.goal.relentless?.retries
  const limit = Math.max(Number.isSafeInteger(retries) && retries <= MAX_RETRIES ? retries : 0, ...(unmet.length ? unmet : [{ finish: finishOf(ledger.goal) }]).map((item) => FINISH[item.finish].pauseAfter))
  return { goal: ledger.goal.id, ...assessed.verificationPending ? { verificationPending: true } : {}, ...swarm && { swarm }, ...assessed.completionHold ? { completionHold: assessed.completionHold } : {}, finish: finishOf(ledger.goal), criteria, links: linked, tasks, open,
    keeper: await keeperView(store, assessed, tasks).catch(() => ({ paused: true, attention: true, note: "Paused: goal keeper state is unreadable. Restore its record before continuing." })),
    progress: { idle: idle.map((task) => ({ id: task.id, title: task.title, state: task.state === "cancelled" && cancelKind(task.lastError) === "restarted" ? "restarted" : task.state })), limit } }
}

// An ended task the breaker counts: any end of its own (src/cancel-record.js cancelKind). A cancel at the
// user's ask is their direction, and a release to a later main session, a delivered plan or work going on
// in a fresh session hands the work on to tasks that count when they end.
const attempted = (task) => TERMINAL.has(task.state) && (task.state !== "cancelled" || ["main", "superseded", "restarted"].includes(cancelKind(task.lastError)))

// Why a task may not start as asked, or undefined. Each refusal names what main can do instead.
export function taskGoalRefusal(focus, ask) {
  return goalRefusal(focus, ask)?.text
}

// The admission decision: undefined, or the refusal's text with, for the refusals that only wait for
// the goal to change, held, the short reason the team panel shows a waiting follow-up with.
function goalRefusal(focus, { serves, sideReason }) {
  if (!focus) return undefined
  const list = (priority) => focus.criteria.filter((item) => item.priority === priority && workable(item)).map((item) => `${item.id} "${item.text.slice(0, 80)}"`).join(", ")
  const met = focus.criteria.filter((item) => item.state === "met").map((item) => item.id)
  const stale = focus.criteria.filter((item) => item.state === "stale").map((item) => item.id)
  const choices = `main: ${list("main") || "none open"}${list("secondary") ? `; secondary: ${list("secondary")}` : ""}${met.length ? `; met, closed: ${met.join(", ")}` : ""}${stale.length ? `; re-checking, closed: ${stale.join(", ")}` : ""}`
  const named = typeof serves === "string" ? serves.trim() : ""
  if (!named) return { text: `Name the acceptance criterion this task serves in serves (${choices}). For work outside the goal pass serves "side" with side_reason, or add a criterion with workflow_goal_plan.` }
  const criterion = focus.criteria.find((item) => item.id.toLowerCase() === named.toLowerCase())
  if (!criterion && named !== "side") return { text: `${named} is not a criterion of the active goal (${choices}); use one of them, or "side" with side_reason.` }
  if (named === "side" && (typeof sideReason !== "string" || sideReason.trim().length < 15)) return { text: `Side work needs side_reason: why it is needed now, outside the goal's criteria (at least 15 characters).` }
  if (goalMet(focus.criteria)) return { held: focus.completionHold ? "verification pending" : "goal met", text: doneRefusal(focus) }
  if (criterion?.state === "stale") return { held: `${criterion.id} is re-checking`, text: staleRefusal(focus, criterion) }
  if (settling(focus.criteria)) return { held: "re-checks settle", text: settlingRefusal(focus) }
  if (stalled(focus)) return { held: directionLabel(focus).toLowerCase(), text: pausedRefusal(focus) }
  if (criterion?.state === "met") return { held: `${criterion.id} is met`, text: closedRefusal(focus, criterion) }
  if (criterion?.priority === "main") return undefined
  const unmet = focus.criteria.filter((item) => item.priority === "main" && item.state !== "met")
  const others = active(focus).filter((task) => focus.links.has(task.id) && kindOf(focus, focus.links.get(task.id)) !== "main")
  if (!unmet.length || !others.length) return undefined
  return { held: `one secondary or side task at a time, ${others[0].id} runs`,
    text: `Not started: main criteria ${unmet.map((item) => item.id).join(", ")} are not met, and while they are open the team runs one secondary or side task at a time; ${others[0].id} (${focus.links.get(others[0].id).serves}) is active. ${unmet.some(workable) ? "Start work for a main criterion, or wait" : "Wait"} for it to finish.` }
}

// Bound summaries as in an ordinary audit, but keep every distinct current
// source path. A fifth piece of evidence cannot retire an earlier source.
function researchAudit(sources) {
  const active = sources.filter((source) => source.state === "met")
  const files = new Map(active.flatMap((source) => source.files.map((file) => [file.path, { path: file.path, ...(file.absent && { absent: true }) }])))
  return { files: [...files.values()], evidence: active.slice(-4).map((entry) => ({
    // Commands already have a 500-character ledger limit. Keep the final
    // assertion and the observed exit together so the auditor can check both.
    id: entry.id, kind: entry.kind, source: entry.source, summary: entry.summary, command: entry.command, exit: entry.exit,
  })) }
}

// The goal's last tasks to end moved no criterion: another would likely do the same, so none starts
// until the user gives direction or a criterion moves. Main reports what was done, where each criterion
// stands and what it needs to know; their reply resumes the team (src/goal-keeper.js user).
function pausedRefusal(focus) {
  if (focus.keeper?.paused) return `Not started: ${focus.keeper.note} workflow_goal_status shows the criteria and evidence. Genuine recorded progress or a new user message resumes the keeper.`
  return `Not started: ${idleWords(focus)}, so new tasks are paused for the user's direction. Report to the user now: what those tasks did, each criterion's state (${focus.criteria.map((item) => `${item.priority === "secondary" ? "secondary " : ""}${item.id} ${item.state}`).join(", ")}; workflow_goal_status has the evidence), and the specific question or decision you need from them. Their reply resumes the team. A result that moves a criterion resumes it too: if one of these tasks met a criterion or passed its check for the first time, record that with workflow_goal_record. Running tasks finish as usual.`
}

// A merged task delivered work its gate passed, toward a criterion that may take many merges: it counts
// a third of an end that delivered nothing (rejected, failed, timed out, cancelled or restarted by main),
// so a build that merges steadily is not paused as a team going in circles is, and still is in the end.
export const MERGED_WEIGHT = 3
const idleScore = (idle = []) => idle.filter((task) => task.state !== "merged").length + Math.floor(idle.filter((task) => task.state === "merged").length / MERGED_WEIGHT)

/** Whether the progress breaker alone holds (not the keeper): the goal's last tasks to end moved nothing, weighed as idleScore. */
export const breakerHolds = (focus) => idleScore(focus?.progress?.idle) >= (focus?.progress?.limit ?? Infinity)

// Whether new tasks wait for the user: the keeper paused, or the progress breaker holds.
const stalled = (focus) => Boolean(focus.keeper?.paused) || breakerHolds(focus)

// "the last 3 tasks moved no criterion ("Title" merged, "Title" rejected, …)": the latest five, by title and end.
const idleWords = (focus) => {
  const idle = focus.progress.idle
  return `the last ${idle.length === 1 ? "" : `${idle.length} `}task${idle.length === 1 ? "" : "s"} moved no criterion (${idle.slice(-5).map((task) => `"${task.title.length > 60 ? `${task.title.slice(0, 59)}…` : task.title}" ${task.state.replace("-", " ")}`).join(", ")}${idle.length > 5 ? ", …" : ""})`
}

// What the user reads in the sidebar and Mission control while the breaker holds, else undefined.
export function directionLabel(focus) {
  // The keeper's own pause (a recorded blocker, idle rounds spent, an unreadable record) comes first,
  // then the breaker's pause for direction, then what the keeper cannot see to act on (src/goal-keeper.js).
  if (focus?.keeper?.paused) return focus.keeper.note
  if (focus && stalled(focus)) return `Paused for direction: no progress in ${focus.progress.idle.length} task${focus.progress.idle.length === 1 ? "" : "s"}`
  if (focus?.keeper?.attention) return focus.keeper.note
}

// Passing checks close admission. Work already in flight or an open plan can still hold completion.
function doneRefusal(focus) {
  const main = focus.criteria.filter((item) => item.priority === "main").map((item) => item.id)
  const hold = focus.completionHold ?? completionHold(focus.tasks)
  if (hold) return `Not started: main ${main.join(", ")} pass, but goal ${focus.goal} is still open. ${hold}`
  // Placeholders, not a plausible request: an example a model can copy as it stands gets copied.
  const planExample = JSON.stringify({ action: "add", text: "<what the user asked for>", reason: "<their request, in their words>" })
  return `Not started: goal ${focus.goal} is met (main ${main.join(", ")} pass), so no new task starts. Check workflow_goal_status against the original request. Verify the integrated result before reporting completion. If a requirement is missing, add it as a main criterion with workflow_goal_plan (for example: ${planExample}): it applies at once and reopens the goal. When a criterion has regressed, record the failing test, check or review with workflow_goal_record: that reopens it.`
}

// A met criterion takes no new task: its evidence passes. Work goes to the open criteria.
function closedRefusal(focus, criterion) {
  const others = openList(focus)
  return `Not started: ${criterion.id} is met (its evidence passes), so it takes no new task. ${others ? `Start work for an open criterion (${others}).` : "No criterion is open."} If ${criterion.id} has regressed, record the failing test, check or review with workflow_goal_record: that reopens it, and this start is then allowed. If it should ask more, revise it or add a criterion with workflow_goal_plan.`
}

// Every main criterion passes or is re-checked: whether the goal is met is decided once the re-checks
// settle, so no task starts meanwhile, side work included. A failing result reopens its criterion.
function settlingRefusal(focus) {
  const stale = focus.criteria.filter((item) => item.priority === "main" && item.state === "stale")
  return `Not started: every main criterion of goal ${focus.goal} passes or is being re-checked, so no new task starts until the re-checks settle: ${stale.map((item) => `${item.id}: ${rechecking(item)}`).join("; ")}. If they pass, the goal is met; a failing result reopens its criterion for work.`
}

// Whether every main criterion is met or stale, one at least stale: the goal waits for its re-checks.
const settling = (criteria) => {
  const main = criteria.filter((item) => item.priority === "main")
  return main.some((item) => item.state === "stale") && main.every((item) => ["met", "stale"].includes(item.state))
}

// A stale criterion takes no new task: its evidence passed, and only its files changed since, so it
// is re-checked (rechecking says how). A failing result reopens it, and this start is then allowed.
function staleRefusal(focus, criterion) {
  const others = openList(focus)
  return `Not started: ${criterion.id}'s evidence is stale (it passed, and its files changed since), so it takes no new task: ${rechecking(criterion)}. A failing result reopens it, and this start is then allowed.${others ? ` Start work for an open criterion (${others}).` : ""}`
}

// How a stale criterion is re-checked: NurelCode re-runs its recorded commands; main repeats a review or
// manual check once itself; a re-run that could not conclude, main runs and records (never a coder task).
function rechecking(criterion) {
  const recheck = criterion.recheck ?? NO_RECHECK
  return [recheck.rerun.length ? `NurelCode is re-running its check${recheck.rerun.length === 1 ? "" : "s"} (${recheck.rerun.join(", ")}) on the current tree and records the result` : "",
    recheck.review.length ? `repeat the review in ${recheck.review.join(", ")} once yourself (read its files or start a background review) and record it with workflow_goal_record naming the same files` : "",
    recheck.blocked.length ? `NurelCode could not re-run ${recheck.blocked.map((item) => `${item.id} (${item.reason})`).join(", ")}: run it yourself with bash and record it with workflow_goal_record` : ""].filter(Boolean).join("; ")
    || "re-run its check with bash and record it with workflow_goal_record"
}

const NO_RECHECK = { rerun: [], review: [], blocked: [] }

// The criteria open for new tasks: failing, unverified or open ones; met and stale ones are closed.
const workable = (item) => !["met", "stale"].includes(item.state)
const openList = (focus) => settling(focus.criteria) ? "" : focus.criteria.filter(workable).map((item) => `${item.priority === "secondary" ? "secondary " : ""}${item.id} ${item.state}`).join(", ")

// The sweep, broker and panel use the same decision, even when a replacement
// goal has no criteria yet and therefore has no goalFocus.
export async function followUpContext(store) {
  const ledger = await loadGoal(store.workspace)
  const focus = await goalFocus(store, ledger)
  return { focus, ownerGoal: ledger.goal?.status === "active" && ledger.goal.provisional !== true,
    refusal: (parent) => followUpRefusal(focus, parent, ledger.goal?.id) }
}

// Why the follow-up of a merged task (src/team-broker.js materialise) may not start now, or undefined:
// it is a new task for its parent's criterion, admitted as main's start is, so one for a met criterion,
// or once the goal is met, stays pending until that reopens. A criterion since dropped counts as side
// work, which ship never follows up (src/team-submission.js followUpHold), by the criterion's level now.
// Returns the refusal's text and held, the short reason the team panel shows (src/team-view.js).
export function followUpRefusal(focus, parent, goalID = focus?.goal) {
  const link = parent.snapshot.goal
  if (link && link.goal !== goalID) return { held: `from previous goal ${link.goal}`,
    text: `Task ${parent.id} belongs to ${link.goal}. Start an explicit continuation if its gaps still apply.` }
  if (!focus) return
  // Tasks started before the goal have no criterion. They still respect global stops.
  if (!link) {
    if (goalMet(focus.criteria) || settling(focus.criteria) || stalled(focus))
      return goalRefusal(focus, { serves: "side", sideReason: `the declared gaps of task ${parent.id}` })
    return
  }
  const criterion = focus.criteria.find((item) => item.id === link.serves)
  const held = followUpHold(criterion?.finish ?? focus.finish, criterion)
  if (held) return { held, text: `Not started: the follow-up of task ${parent.id} waits: ${held}.` }
  return goalRefusal(focus, { serves: criterion ? link.serves : "side", sideReason: link.reason ?? `the declared gaps of task ${parent.id}` })
}

// The link a merged task's follow-up starts with: its parent's, at its criterion's level now, since a
// level change reaches later admissions and follow-ups (src/finish.js).
export function followUpLink(focus, parent) {
  const link = parent.snapshot.goal
  if (!focus || link?.goal !== focus.goal) return link
  return { ...link, finish: focus.criteria.find((item) => item.id === link.serves)?.finish ?? focus.finish }
}

// Whether a start is capped (secondary or side work while a main criterion is unmet): such starts
// check and start, which publishes the task with its link, under one lock across processes, so two
// at once cannot both pass, and a start that dies holding it has already published its link.
export function capped(focus, serves) {
  if (!focus || typeof serves !== "string") return false
  const criterion = focus.criteria.find((item) => item.id.toLowerCase() === serves.trim().toLowerCase())
  return criterion?.priority !== "main" && focus.criteria.some((item) => item.priority === "main" && item.state !== "met")
}

export const withGoalAdmission = (store, fn) => withLock(path.join(store.directory, "goal-admission.lock"), fn, { timeoutMs: 120000 })

// The goal link a task starts with, frozen into its snapshot (team-broker.js start), with its criterion's
// finish level (the goal's for side work): its review and asset phase keep it whatever changes later.
export function goalLink(focus, { serves, sideReason }) {
  const named = serves.trim()
  const criterion = focus.criteria.find((item) => item.id.toLowerCase() === named.toLowerCase())
  return { version: 1, goal: focus.goal, serves: criterion?.id ?? "side", priority: criterion?.priority ?? "side", finish: criterion?.finish ?? focus.finish,
    ...(criterion ? {} : { reason: sideReason.trim().slice(0, 500) }), at: Date.now() }
}

// One line for main's wakes and starts: each open criterion's state and its tasks, the stale ones
// re-checking and how, the met ones closed to new tasks, side work, and the unmet main criteria nothing
// works on; while every main criterion passes or is re-checked, that nothing starts until the re-checks
// settle, then check remaining commitments before reporting completion. A finish level other than the default is named first.
export function focusLine(focus) {
  if (!focus) return ""
  const running = active(focus).filter((task) => !focus.stopped?.includes(task.id))
  const serving = (id) => running.filter((task) => (focus.swarm?.research || !task.snapshot?.goal?.swarm) && focus.links.get(task.id)?.serves === id).length
  const probes = running.filter((task) => task.snapshot?.goal?.swarm).map((task) =>
    `${task.snapshot.goal.serves} ${task.snapshot.goal.swarm.strategy} by ${task.agent}`)
  const merged = (id) => focus.tasks.filter((task) => task.state === "merged" && focus.links.get(task.id)?.serves === id).length
  const gaps = (id) => (focus.open ?? []).filter((record) => focus.links.get(record.parent)?.serves === id).reduce((sum, record) => sum + record.gaps.length, 0)
  const label = (item) => `${item.priority === "secondary" ? "secondary " : ""}${item.id}`
  const working = focus.criteria.filter(workable).map((item) =>
    `${label(item)} ${item.state}, ${serving(item.id) ? `${serving(item.id)} active` : "no task"}${merged(item.id) ? `, ${merged(item.id)} merged` : ""}${gaps(item.id) ? `, ${gaps(item.id)} open gap${gaps(item.id) === 1 ? "" : "s"}` : ""}`)
  const closed = focus.criteria.filter((item) => item.state === "met").map((item) => `${label(item)}${serving(item.id) ? ` (${serving(item.id)} active)` : ""}`)
  const stale = focus.criteria.filter((item) => item.state === "stale")
  const checks = stale.length ? `re-checking, closed to new tasks: ${stale.map((item) => `${label(item)} (${recheckWords(item.recheck ?? NO_RECHECK)})`).join(", ")}` : ""
  const by = (kind) => stale.some((item) => (item.recheck ?? NO_RECHECK)[kind].length)
  const how = [by("rerun") ? " NurelCode re-runs those checks itself and records each result." : "",
    by("review") ? " Repeat each listed review once yourself (read its files or start a background review) and record it with workflow_goal_record naming the same files." : "",
    by("blocked") ? " Run a blocked re-run yourself with bash and record it with workflow_goal_record." : ""].join("")
  const side = running.filter((task) => focus.links.has(task.id) && kindOf(focus, focus.links.get(task.id)) === "side").length
  const unlinked = running.filter((task) => !focus.links.has(task.id)).length
  const work = `${probes.length ? ` · investigating: ${probes.join(", ")}` : ""}${side ? ` · side work: ${side} active` : ""}${unlinked ? ` · ${unlinked} active task${unlinked === 1 ? "" : "s"} serving no criterion` : ""}`
  const levels = finishNote({ finish: focus.finish }, focus.criteria)
  const head = `${focus.swarm?.research ? "Research · " : focus.swarm ? "Swarm on · " : ""}Goal focus${levels ? ` (${levels})` : ""}:`
  if (goalMet(focus.criteria)) {
    const hold = focus.completionHold ?? completionHold(focus.tasks)
    if (hold) return `${head} goal ${focus.goal} remains open. ${hold}`
    return `${head} goal ${focus.goal} is met, closed to new tasks: ${closed.join(", ")}${[...working, checks].filter(Boolean).map((part) => ` · ${part}`).join("")}${work}. Verify the integrated result against the original goal. Add any missing requirement as a main criterion before reporting completion.`
  }
  const idle = focus.criteria.filter((item) => item.priority === "main" && workable(item) && !serving(item.id))
  if (focus.keeper?.paused) return `${head} ${focus.keeper.note} Criteria: ${focus.criteria.map((item) => `${item.id} ${item.state}`).join(", ")}. Record genuine evidence with workflow_goal_record; new tasks wait for progress or a user reply in main.`
  const waiting = settling(focus.criteria) ? " No new task starts until the re-checks settle: if they pass the goal is met, and a failing result reopens its criterion." : ""
  // The progress breaker, once it holds, decides what main does next; before, main hears how close it is.
  const count = focus.progress?.idle.length ?? 0
  const progress = waiting ? "" : stalled(focus)
    ? ` Paused for direction: ${idleWords(focus)}, so no new task starts. Report to the user what they did, each criterion's state and the question you need answered; their reply resumes the team, and so does a result that moves a criterion.`
    : count ? ` Progress: ${idleWords(focus)}; new tasks pause for the user's direction at ${focus.progress.limit} that end without merging, a merge counting a third.` : ""
  return `${head} ${[...working, checks, closed.length ? `met, closed to new tasks: ${closed.join(", ")}` : ""].filter(Boolean).join(" · ")}${work}.${how}${idle.length && !focus.swarm?.research && !stalled(focus) ? nextWork(idle, merged, gaps) : ""}${waiting}${progress}`
}

// Integration delivers a change, not proof that the user-facing behavior
// works. Give the coordinator a concrete check before it delegates again.
function nextWork(idle, merged, gaps) {
  const failing = idle.find((item) => item.state === "failing")
  if (failing) return ` Reproduce the failure for ${failing.id} first. Inspect its evidence, repair the cause and rerun the same check.`
  const unchecked = idle.find((item) => item.state === "unverified" || merged(item.id))
  if (unchecked) return ` Verify ${unchecked.id} on the current build before assigning more work. Record the result with workflow_goal_record. ${gaps(unchecked.id) ? "Inspect its open gaps and reuse the existing follow-up." : "Delegate only the missing behavior."}`
  return ` No task serves main ${idle.map((item) => item.id).join(", ")}. Prioritize ready work within capacity. Check integration after dependencies merge.`
}

const active = (focus) => focus.tasks.filter((task) => !TERMINAL.has(task.state))

// A linked task's kind now: its criterion's current priority (the user may reprioritize it), or
// side for side work and for a criterion since dropped. The stored priority is history only.
const kindOf = (focus, link) => link.serves === "side" ? "side" : focus.criteria.find((item) => item.id === link.serves)?.priority ?? "side"
