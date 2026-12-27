import { assessGoal, completionHold, criterionPriority, goalMet, loadGoal } from "./goal.js"

export const MILESTONE_STATUSES = Object.freeze(["planned", "active", "done", "dropped"])
export const PLAN_TASK_ID = /^task-[a-f0-9]{32}$/
export const PLAN_TRIGGERS = Object.freeze(["user", "signal", "objection", "council", "investigation", "main"])
const SETTLED = ["done", "dropped"]

// Main's plan for the goal: versioned and append-only. Each version is a whole snapshot
// published once under the store lock, so history is never rewritten and two writers of the
// same version cannot both win. Main signs the plan off and revises it with a reason; the goal
// and its acceptance criteria stay the user's, and a change to them makes the sign-off stale.
// Milestone ids are never reused, so an id in a revision or an objection names one milestone.
export async function readPlan(store, { history = 5 } = {}) {
  const names = await planNames(store)
  if (!names.length) return null
  const versions = await Promise.all(names.slice(-Math.max(1, history)).map((name) =>
    store.records("plan").read(name).catch(() => null).then((record) => planRecord(name, record))))
  return { head: versions.at(-1), history: versions }
}

// Writes a new plan: the first one, over a draft (whose milestones keep their ids), or in place of
// a plan the goal has moved past or that is complete.
export async function setPlan(store, { by, expected, milestones, signOff = false, ledger }) {
  return publishPlan(store, (head, number) => {
    if (expected !== undefined && expected !== (head?.number ?? 0))
      throw new Error(`The plan is now v${head?.number ?? 0}, not v${expected}; read it with workflow_plan_status first`)
    if (head?.signedOff && head.kind !== "complete" && !goalChange(head.signedOff.goal, ledger, head).reasons.length)
      throw new Error(`Plan v${head.number} is signed off; change it with workflow_plan_revise and a reason`)
    // An abbreviated sign-off must bind the exact draft and the goal it was written for.
    if (milestones === undefined) {
      if (!signOff || head?.kind !== "draft" || expected !== head.number)
        throw new Error("Supply milestones, or sign the current draft with sign_off true and its expected_version from workflow_plan_status")
      if (!Object.hasOwn(head, "draftGoal") || goalChange(head.draftGoal, ledger, head).reasons.length)
        throw new Error("Review the current goal and supply the milestones again before signing this draft")
    }
    return { kind: signOff ? "signoff" : "draft", by, ...signOff ? {} : { draftGoal: goalReference(ledger) },
      ...normalizeMilestones(milestones === undefined ? head.milestones : milestones, head?.signedOff ? [] : head?.milestones ?? [], head?.nextMilestone ?? 1, ledger),
      signedOff: signOff ? signature(number, ledger) : null }
  })
}

export async function revisePlan(store, { by, expected, milestones = [], remove = [], reason, trigger = "main", signOff = false, ledger }) {
  requireText(reason, "reason", 10, 1000)
  if (!PLAN_TRIGGERS.includes(trigger)) throw new Error(`Unknown trigger ${trigger}; use ${PLAN_TRIGGERS.join(", ")}`)
  return publishPlan(store, (head, number) => {
    if (!head) throw new Error("There is no plan yet; write one with workflow_plan_set")
    if (expected !== head.number) throw new Error(`The plan is now v${head.number}, not v${expected}; read it with workflow_plan_status and revise that version`)
    const goal = head.signedOff ? goalChange(head.signedOff.goal, ledger, head) : undefined
    if (goal?.otherGoal) throw new Error(`The goal changed since sign-off (${goal.reasons.join("; ")}); ${staleAdvice(goal.otherGoal)}`)
    const next = normalizeMilestones(milestones, head.milestones, head.nextMilestone ?? 1, ledger, { preserveOmitted: true, remove })
    // Revising a completed plan reopens it, which is a change even if no milestone moves.
    const change = [...head.kind === "complete" ? ["reopened after completion"] : [], describePlanChange(head.milestones, next.milestones)].filter(Boolean).join("; ")
    if (!change && !signOff) {
      const sample = head.milestones[0]
      const editExample = sample
        ? JSON.stringify({ expected_version: head.number, reason: "Update milestone progress after review", milestones: [{ id: sample.id, status: sample.status === "done" ? "active" : "done" }] })
        : JSON.stringify({ expected_version: head.number, reason: "Add a milestone to the current plan", milestones: [{ title: "Ship v1" }] })
      const dropHint = head.milestones.length > 1
        ? `, or drop an existing one (for example: ${JSON.stringify({ expected_version: head.number, reason: "Drop milestone no longer needed", remove: [head.milestones.at(-1).id] })})`
        : ""
      throw new Error(`This revision changes nothing; pass a real change in milestones (for example: ${editExample})${dropHint}`)
    }
    return { kind: "revision", by, ...next, change: change || "signed off again", reason: reason.trim(), trigger,
      ...!signOff && !head.signedOff && head.draftGoal ? { draftGoal: head.draftGoal } : {},
      signedOff: signOff ? signature(number, ledger) : head.signedOff }
  })
}

export async function completePlan(store, { by, expected, summary, ledger }) {
  requireText(summary, "summary", 1, 4000)
  return publishPlan(store, async (head) => {
    if (!head?.signedOff) throw new Error("Only a signed-off plan can be completed; sign it off with workflow_plan_set or workflow_plan_revise")
    if (head.kind === "complete") throw new Error(`Plan v${head.number} is already complete`)
    if (expected !== head.number) throw new Error(`The plan is now v${head.number}, not v${expected}; read it with workflow_plan_status first`)
    const goal = goalChange(head.signedOff.goal, ledger, head)
    if (goal.reasons.length) throw new Error(`The goal changed since sign-off (${goal.reasons.join("; ")}); ${staleAdvice(goal.otherGoal)} first`)
    const open = head.milestones.filter((item) => !SETTLED.includes(item.status))
    if (open.length) throw new Error(`Milestones not done: ${open.map((item) => `${item.id} ${item.status}`).join(", ")}; mark each done or dropped first`)
    // Closing the plan is the last write. Check the signed goal and outstanding
    // tasks here, while task admission is serialized with publication.
    if (ledger?.goal?.status === "active") {
      const assessed = await assessGoal(store.workspace, ledger)
      if (!goalMet(assessed.criteria)) {
        const pending = assessed.criteria.filter((item) => criterionPriority(item) === "main" && !["met", "dropped"].includes(item.state))
        throw new Error(`Plan still open. ${pending.length ? `Verify and record evidence for ${pending.map((item) => `${item.id} ${item.state}`).join(", ")} with workflow_goal_record` : "Add a main criterion with workflow_goal_plan and verify it"} first.`)
      }
      const hold = completionHold(await store.tasks({ activeOnly: true }))
      if (hold) throw new Error(`Plan still open. ${hold}`)
      const latest = await loadGoal(store.workspace)
      if (latest.goal?.id !== ledger.goal.id || latest.revision !== ledger.revision) throw new Error("The goal changed during verification. Check workflow_goal_status again.")
    }
    return { kind: "complete", by, milestones: head.milestones, nextMilestone: head.nextMilestone, signedOff: head.signedOff, summary: summary.trim() }
  })
}

// otherGoal: the plan was signed off for a goal that is no longer the current one, so main
// writes a new plan instead of revising this one. current: a signed or completed plan that still
// matches the goal. A completed plan keeps its status (history is never rewritten); its stale
// reasons say whether it still covers the goal.
export function planState(head, ledger) {
  if (!head) return { status: "none", stale: [], otherGoal: false, current: false }
  if (!head.signedOff) return { status: "draft", stale: [], otherGoal: false, current: false }
  const goal = goalChange(head.signedOff.goal, ledger, head)
  const status = head.kind === "complete" ? "complete" : goal.reasons.length ? "stale" : "signed"
  return { status, stale: goal.reasons, otherGoal: goal.otherGoal, current: !goal.reasons.length }
}

// An earlier goal's plan is history. A draft explicitly bound to this goal
// and a stale same-goal sign-off still carry work Main needs to reconcile.
export function planCompletionHold(head, ledger) {
  if (!head || head.kind === "complete") return
  const state = planState(head, ledger)
  if (head.signedOff ? state.otherGoal : head.draftGoal?.id !== ledger.goal.id) return
  const open = head.milestones.filter((item) => !SETTLED.includes(item.status))
  const stale = head.signedOff && !state.current
  if (!open.length && !stale && head.signedOff) return
  const next = open.find((item) => item.status === "active") ?? open[0]
  const issue = next ? `${next.id} ${next.status} "${clip(next.title, 100)}"` : stale ? "stale sign-off" : "unsigned draft"
  return `Plan v${head.number} remains open (${issue}). Read workflow_plan_status. ${!head.signedOff ? "Review and sign the draft. " : stale ? "Reconcile the changed criteria and sign again. " : ""}Verify remaining milestones against the original goal. For missing work, add a main criterion with workflow_goal_plan or record a failing check with workflow_goal_record. Continue this goal.`
}

// One frozen line set for main's turn: where the plan stands and why it last changed.
export function planDigest(head, state) {
  if (!head) return ""
  const complete = head.kind === "complete"
  const counts = MILESTONE_STATUSES.map((status) => [status, head.milestones.filter((item) => item.status === status).length])
    .filter(([, count]) => count).map(([status, count]) => `${count} ${status}`).join(", ")
  const next = head.milestones.find((item) => item.status === "active") ?? head.milestones.find((item) => item.status === "planned")
  return [
    `[Plan v${head.number} ${state.status}: ${counts}${next ? `; next ${next.id} "${clip(next.title, 60)}"` : ""} — workflow_plan_status for details]`,
    ...state.stale.length && !complete ? [`The goal changed since sign-off (${clip(state.stale.join("; "), 160)}): ${staleAdvice(state.otherGoal)}.`] : [],
    // A completed plan for another goal is only history; one whose own goal's criteria moved is reopened by revising it.
    ...state.stale.length && complete && !state.otherGoal
      ? [`The goal's criteria changed after completion (${clip(state.stale.join("; "), 160)}): revise the plan to cover them; that reopens it.`] : [],
    ...head.kind === "revision" ? [`Last revision v${head.number} (${head.trigger}): ${clip(head.change, 120)} because ${clip(head.reason, 120)}`] : [],
    ...!complete && !state.otherGoal && head.milestones.every((item) => SETTLED.includes(item.status))
      ? ["Every milestone is settled: verify the work and declare it with workflow_plan_complete."] : [],
  ].join("\n")
}

export function describePlanChange(before, after) {
  const old = new Map(before.map((item) => [item.id, item]))
  const now = new Map(after.map((item) => [item.id, item]))
  const kept = (list, other) => JSON.stringify(list.map((item) => item.id).filter((id) => other.has(id)))
  return [
    ...after.filter((item) => !old.has(item.id)).map((item) => `added ${item.id} "${clip(item.title, 60)}"`),
    ...before.filter((item) => !now.has(item.id)).map((item) => `removed ${item.id}`),
    ...after.filter((item) => old.has(item.id)).flatMap((item) => {
      const prior = old.get(item.id)
      return [
        ...prior.status !== item.status ? [`${item.id} ${item.status}`] : [],
        ...prior.title !== item.title ? [`${item.id} renamed`] : [],
        ...JSON.stringify(prior.criteria) !== JSON.stringify(item.criteria) ? [`${item.id} serves ${item.criteria.join(", ") || "no criteria"}`] : [],
        ...JSON.stringify(prior.tasks) !== JSON.stringify(item.tasks) ? [`${item.id} tasks changed`] : [],
      ]
    }),
    ...kept(before, now) !== kept(after, old) ? ["reordered"] : [],
  ].join("; ")
}

async function publishPlan(store, build) {
  return store.withStoreLock(async (transaction) => {
    const name = (await planNames(store)).at(-1)
    const head = name ? planRecord(name, await transaction.readRecord(`plan/${name}`).catch(() => null)) : null
    const number = Number(name?.slice(1, 7) ?? 0) + 1
    const record = { version: 1, number, at: Date.now(), ...await build(head, number) }
    await transaction.writeRecord(`plan/v${String(number).padStart(6, "0")}.json`, record, { exclusive: true })
    return record
  })
}

async function planNames(store) {
  return (await store.records("plan").list({ namesOnly: true })).filter((name) => /^v\d{6}\.json$/.test(name))
}

// The head decides the next version number, so a damaged one stops every write instead of being built on,
// and a record that does not hold together never shows its bytes as the plan.
function planRecord(name, record) {
  const valid = record?.version === 1 && record.number === Number(name.slice(1, 7)) && Array.isArray(record.milestones)
    && record.milestones.every((item) => typeof item?.id === "string" && typeof item.title === "string" && MILESTONE_STATUSES.includes(item.status))
    && (record.kind !== "revision" || [record.change, record.reason, record.trigger].every((value) => typeof value === "string"))
  if (!valid) throw new Error(`Damaged plan record ${name.slice(0, -5)}`)
  return record
}

function signature(number, ledger) {
  return { at: Date.now(), number, goal: goalReference(ledger) }
}

function goalReference(ledger) {
  return ledger?.goal ? { id: ledger.goal.id, revision: ledger.revision,
    criteria: Object.fromEntries(ledger.criteria.filter((item) => !item.dropped).map((item) => [item.id, item.rev])) } : null
}

// A different goal (or none) makes the plan another goal's; a changed criterion only makes it stale.
// A plan signed while there was no goal is the work the goal came from: revising it binds it to the
// goal, keeping its milestones and their progress, unless it was already complete.
function goalChange(signed, ledger, head) {
  const goal = goalReference(ledger)
  if (!signed && !goal) return { reasons: [], otherGoal: false }
  if (!signed) return { reasons: [`this plan has no goal, but goal ${goal.id} was set since`], otherGoal: head.kind === "complete" }
  if (!goal) return { reasons: [`this plan is for goal ${signed.id}, which was finished or abandoned`], otherGoal: true }
  if (goal.id !== signed.id) return { reasons: [`this plan is for goal ${signed.id}, but the goal is now ${goal.id}`], otherGoal: true }
  return { otherGoal: false, reasons: [
    ...Object.keys(signed.criteria).filter((id) => !Object.hasOwn(goal.criteria, id)).map((id) => `${id} was dropped`),
    ...Object.keys(signed.criteria).filter((id) => Object.hasOwn(goal.criteria, id) && goal.criteria[id] !== signed.criteria[id]).map((id) => `${id} was revised`),
    ...Object.keys(goal.criteria).filter((id) => !Object.hasOwn(signed.criteria, id)).map((id) => `${id} was added`),
  ] }
}

function staleAdvice(otherGoal) {
  return otherGoal ? "write a new plan with workflow_plan_set" : "revise the plan and sign it off again"
}

// New milestones take numbers from first on; the result says where the next plan continues.
// When preserveOmitted is true (revisePlan), omitted existing milestones keep their ids, fields and
// relative order unless explicitly listed in remove; listing every surviving milestone reorders them.
function normalizeMilestones(input, previous, first, ledger, { preserveOmitted = false, remove = [] } = {}) {
  if (!Array.isArray(input) || !preserveOmitted && (input.length < 1 || input.length > 30)) throw new Error("A plan needs 1-30 milestones")
  if (remove !== undefined && !Array.isArray(remove)) throw new Error("remove must be a list of milestone ids (for example: remove: [\"M3\"])")
  const known = new Map(previous.map((item) => [item.id, item]))
  const active = new Set((ledger?.goal ? ledger.criteria : []).filter((item) => !item.dropped).map((item) => item.id))
  // An id names a milestone the plan has, also written m2 or M02. A new milestone given an id the
  // plan does not have (M1 in a first plan) is new, as if the id were left out: refusing it cost a
  // whole model request. New milestones are numbered on in their order, so M1, M2 in a first plan stay so.
  const resolve = (id) => typeof id === "string" ? [...known.keys()].find((key) => key.toLowerCase() === id.trim().toLowerCase().replace(/^m0+(?=\d)/, "m")) : undefined
  const removed = new Set()
  for (const raw of remove ?? []) {
    const id = resolve(raw)
    if (!id) throw new Error(previous.length > 1
      ? `Unknown milestone ${raw} in remove; pass an existing milestone id from workflow_plan_status (for example: remove: ["${previous[0].id}"])`
      : `Unknown milestone ${raw} in remove; the plan has only ${previous[0]?.id ?? "no milestones"} (a plan needs at least 1 milestone, so edit it instead, for example: milestones: [${JSON.stringify({ id: previous[0]?.id ?? "M1", status: "dropped" })}])`)
    if (removed.has(id)) throw new Error(`Milestone ${id} is listed twice in remove; list each milestone id once (for example: remove: ["${id}"])`)
    removed.add(id)
  }
  const fresh = input.filter((item) => item?.id === undefined || resolve(item.id) === undefined)
  // An ID in a failed first draft has no saved title to inherit. Report every
  // affected group together so the next attempt can keep the whole plan.
  const unnamed = fresh.flatMap((item, index) => Array.isArray(item?.tasks) && item.tasks.length > 1 &&
    (typeof item.title !== "string" || !item.title.trim() || item.title.length > 200) ? [`M${first + index}`] : [])
  if (unnamed.length) throw new Error(`Add a short milestone title (1-200 characters) beside tasks for ${unnamed.join(", ")}. Each is new and groups multiple tasks. Keep every task title. Omit task IDs until assigned.`)
  const seen = new Set()
  const edited = input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Each milestone must be an object with a title")
    const id = resolve(item.id) ?? `M${first + fresh.indexOf(item)}`
    if (removed.has(id)) throw new Error(`Milestone ${id} is listed in both milestones and remove; either edit it in milestones or drop it in remove (for example: remove: ["${id}"])`)
    if (seen.has(id)) throw new Error(`Milestone ${id} is listed twice`)
    seen.add(id)
    // A revision may name an existing milestone with only the fields it changes.
    const prior = known.get(id)
    const title = item.title ?? prior?.title ?? (Array.isArray(item.tasks) && item.tasks.length === 1 ? item.tasks[0]?.title : undefined)
    requireText(title, `${id} title`, 1, 200)
    if (item.criteria !== undefined && !Array.isArray(item.criteria)) throw new Error(`${id} criteria must be a list of criterion ids such as C1`)
    const criteria = [...new Set(item.criteria ?? prior?.criteria ?? [])]
    const unknown = criteria.filter((criterion) => !active.has(criterion))
    if (unknown.length) throw new Error(`${id} names ${unknown.join(", ")}, which ${ledger?.goal ? "are not active acceptance criteria" : "need a confirmed goal"}; see workflow_goal_status`)
    // Main sometimes uses the runtime todo tool's vocabulary. Normalize
    // open states only. Completion and removal still require explicit status.
    const status = item.status === "pending" ? "planned" : item.status === "in_progress" ? "active" : item.status ?? prior?.status ?? "planned"
    if (!MILESTONE_STATUSES.includes(status)) throw new Error(`Unknown status ${status} for ${id}; use ${MILESTONE_STATUSES.join(", ")}`)
    const tasks = item.tasks ?? prior?.tasks ?? []
    if (!Array.isArray(tasks) || tasks.length > 20) throw new Error(`${id} can list at most 20 tasks`)
    return { id, title: title.trim(), criteria, status, tasks: tasks.map((task, index) => plannedTask(id, task, index + 1)) }
  })
  if (!preserveOmitted) return { milestones: edited, nextMilestone: first + fresh.length }
  const editedById = new Map(edited.map((item) => [item.id, item]))
  const surviving = previous.filter((item) => !removed.has(item.id))
  const hasOmitted = surviving.some((item) => !editedById.has(item.id))
  const assembled = hasOmitted
    ? [...surviving.map((item) => editedById.get(item.id) ?? item), ...edited.filter((item) => !known.has(item.id))]
    : edited
  if (assembled.length < 1) throw new Error("A plan needs 1-30 milestones (this revision would leave 0); keep at least one milestone or add a replacement (for example: milestones: [{\"title\":\"Ship v1\"}])")
  if (assembled.length > 30) {
    const excess = assembled.length - 30
    const removable = surviving.filter((item) => !editedById.has(item.id)).map((item) => item.id)
    const drop = removable.length >= excess ? removable.slice(0, excess) : []
    const extraTitles = fresh.slice(-excess).map((item) => `"${clip(String(item.title ?? "").trim(), 40)}"`)
    const omitExample = extraTitles.length ? ` (for example: omit ${extraTitles.slice(0, 3).join(", ")}${extraTitles.length > 3 ? ` and ${extraTitles.length - 3} more` : ""})` : ""
    const plural = excess === 1 ? "" : "s"
    const correction = drop.length && fresh.length >= excess
      ? `omit ${excess} new milestone${plural} from milestones${omitExample}, or remove ${excess} existing one${plural} (for example: remove: ${JSON.stringify(drop)})`
      : drop.length
        ? `remove ${excess} existing milestone${plural} (for example: remove: ${JSON.stringify(drop)})`
        : `omit at least ${excess} new milestone${plural} from milestones${omitExample} so the total is at most 30`
    throw new Error(`A plan needs 1-30 milestones (this revision would have ${assembled.length}); ${correction}`)
  }
  return { milestones: assembled, nextMilestone: first + fresh.length }
}

function plannedTask(id, task, position) {
  if (typeof task?.title !== "string" || task.title.trim().length < 1 || task.title.length > 200)
    throw new Error(`The ${id} task ${position} title must be 1-200 characters; shorten the title (for example: {"title":"Add login validation"})`)
  if (task.agent !== undefined && !/^[a-z][a-z0-9-]{0,47}$/.test(task.agent))
    throw new Error(`Invalid agent ${task.agent} in ${id} task ${position}; use a lowercase agent name starting with a letter and using 1-48 lowercase letters, digits or hyphens (for example: {"title":"…","agent":"glm-coder"})`)
  if (task.taskID !== undefined && task.task_id !== undefined && task.taskID !== task.task_id)
    throw new Error(`Conflicting taskID and task_id in ${id} task ${position}. Use one ID from workflow_task_status or omit both until assigned.`)
  const taskID = task.taskID !== undefined ? task.taskID : task.task_id
  if (taskID !== undefined && (typeof taskID !== "string" || !PLAN_TASK_ID.test(taskID)))
    throw new Error(`Invalid task id ${taskID} in ${id} task ${position}. Keep all milestone and task titles. Omit task_id and taskID for every unassigned task (for example: {"title":"Build terrain"}). Copy assigned IDs from workflow_task_status.`)
  if (task.paths !== undefined && (!Array.isArray(task.paths) || !task.paths.length || task.paths.length > 100
    || task.paths.some((item) => typeof item !== "string" || !item.trim() || item.length > 500 || /^(?:[a-z]:|[\\/])|[\x00-\x1f]/i.test(item) || item.split(/[\\/]/).includes(".."))))
    throw new Error(`Use 1-100 project-relative edit paths for ${id} task ${position}`)
  if (task.after !== undefined && (!Array.isArray(task.after) || task.after.length > 30
    || task.after.some((item) => typeof item !== "string" || !/^M[1-9]\d*$/.test(item) || item === id)))
    throw new Error(`Use other milestone IDs in after for ${id} task ${position}`)
  return { title: task.title.trim(), ...task.paths && { paths: [...new Set(task.paths)] }, ...task.after && { after: [...new Set(task.after)] }, ...task.agent ? { agent: task.agent } : {}, ...taskID ? { taskID } : {} }
}

function requireText(value, label, min, max) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max) throw new Error(`The ${label} must be ${min}-${max} characters`)
}

function clip(text, length) {
  return text.length <= length ? text : `${text.slice(0, length - 1)}…`
}
