import { createHash } from "node:crypto"
import { PRODUCTION_FILE, RULES_VERSION } from "./production-risk.js"
import { actionsForKey, bindingOf, coveringGrant, createAction, decideAction, listGrants, lostAttempt, moveAction, readPolicy } from "./production-records.js"
import { noticeProduction } from "./production-guard.js"
import { mergeSection, productionImpact } from "./production-notes.js"

// A candidate that changes files able to take an instance down merges only once its production
// impact is decided, by main or the user, the same in auto and manual merge. The decision is a fact
// of its own, beside the code review's approval and the merge gate's tests, bound to the exact
// candidate (commit and tree), its target, the files found and the production settings' version: a
// rebase, another target or a settings change asks again. The candidate waits outside the integration
// worker and its locks: enqueueIntegration (src/team-integration-queue.js) asks here first and queues
// nothing while it waits, so no merge, lock or drain ever waits on main. Main's approval queues the
// ordinary merge at once; the root's sweep queues one the user approved. A library, not a plugin.

/**
 * What holds a ready task's merge for its production decision: { status: "production-review", review,
 * detail } while it waits, { status: "production-denied", review, detail } once denied, or undefined
 * when nothing does (no such files, or this exact candidate is approved: its approval is used here).
 * ctx: { store, client }; target: the branch it merges into.
 */
export async function productionMergeGate(ctx, task, target) {
  const store = ctx.store
  const found = await productionImpact(store.workspace, task.candidate?.files ?? [])
  if (!found.length) return
  const policy = await readPolicy(store.workspace)
  const binding = bindingOf(["merge", task.id, task.candidate.commit, task.candidate.tree, target, found, policy.version, RULES_VERSION])
  const records = await actionsForKey(store.workspace, mergeKey(task.id))
  const current = records.find((record) => record.binding === binding)
  // A decision on an earlier candidate, or one still waiting, no longer applies.
  for (const stale of records.filter((record) => record.binding !== binding && ["pending", "approved", "started"].includes(record.state))) {
    const cancelled = await moveAction(store.workspace, stale.id, ["pending", "approved", "started"], "cancelled", { note: "The candidate, its target or the production settings changed before it landed" })
    if (cancelled) await noticeProduction(ctx, cancelled, "cancelled")
  }
  if (current?.state === "started" || current?.state === "completed") return
  if (current?.state === "approved") {
    // The approval is used by this merge: the record says it started publishing.
    const started = await moveAction(store.workspace, current.id, ["approved"], "started", { by: "nurelcode", note: `queued to merge into ${target}` })
    if (!started) throw new Error(`Production approval ${current.id} changed while queuing. Check the current candidate before retrying.`)
    await noticeProduction(ctx, started, "approved")
    return
  }
  if (current?.state === "denied") return { status: "production-denied", review: current.id, detail: `${current.decision.by === "user" ? "The user" : "Main"} denied merging this candidate (${current.id}): ${current.decision.reason}` }
  if (current?.state === "pending") return { status: "production-review", review: current.id, detail: waiting(current, policy) }
  const lost = lostAttempt(records)
  const record = await createAction(store.workspace, { kind: "merge", holder: null, prior: lost?.id ?? null,
    requester: { role: "coder", agent: task.agent, taskID: task.id, title: task.title, sessionID: task.sessionID ?? null, callID: null }, coordinator: task.coordinator.sessionID,
    action: { files: found.map((item) => item.file), kinds: found.map((item) => item.kind), candidate: { commit: task.candidate.commit, tree: task.candidate.tree }, target, key: mergeKey(task.id) },
    risk: { level: "production", category: "deploy", reason: `merging ${found.length} file${found.length === 1 ? "" : "s"} that can take an instance down into ${target}`, inference: false },
    binding, policy: policy.version }, (latest) => {
      const prior = latest.find((item) => item.binding === binding)
      return prior?.id === current?.id && prior?.state === current?.state && lostAttempt(latest)?.id === lost?.id
    })
  // Another sweep published this decision first. Only its creator sends mail.
  if (!record) return productionMergeGate(ctx, task, target)
  const grant = coveringGrant(await listGrants(store.workspace), record)
  if (grant) {
    await decideAction(store.workspace, record.id, { by: "grant", approve: true, reason: `Auto-approved by the user's grant ${grant.id}`, grant: grant.id })
    return productionMergeGate(ctx, task, target)
  }
  await noticeProduction(ctx, record, "held")
  const { sendMail } = await import("./team-mail.js")
  await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "update", urgent: true, body: `[Production review ${record.id}] ${mergeSection(found, task)}\n${decideLine(record, task, policy, target)}` },
    { noticeTask: task.id, deliveryKey: createHash("sha256").update(`production-merge:${record.id}`).digest("hex") }).catch(() => undefined)
  return { status: "production-review", review: record.id, detail: waiting(record, policy) }
}

/** A merged task's production decision completes, with where it landed. Best effort and idempotent: it never repeats or holds a merge. */
export async function productionMerged(ctx, request) {
  if (request.status !== "merged" || request.outcome !== "merged") return
  for (const record of (await actionsForKey(ctx.store.workspace, mergeKey(request.taskID))).filter((item) => ["started", "approved"].includes(item.state)
    && item.action.candidate?.commit === request.candidate?.commit && item.action.candidate?.tree === request.candidate?.tree)) {
    const done = await moveAction(ctx.store.workspace, record.id, ["started", "approved"], "completed", { note: `merged into ${request.target}`, patch: { outcome: { exit: 0, failed: false, at: Date.now(), note: `merged into ${request.target}` } } })
    if (done) await noticeProduction(ctx, done, "completed")
  }
}

/** Whether a ready task's current candidate has an approved production decision not yet used: the sweep queues its merge. */
export async function approvedMerge(store, task) {
  if (!task.candidate) return false
  return (await actionsForKey(store.workspace, mergeKey(task.id))).some((record) => record.state === "approved"
    && record.action.candidate?.commit === task.candidate.commit && record.action.candidate?.tree === task.candidate.tree)
}

/** The pending production decision a task's merge waits for, or undefined: what its views show. */
export async function mergeWait(store, taskID) {
  return (await actionsForKey(store.workspace, mergeKey(taskID))).find((record) => record.state === "pending")
}

export function mergeKey(taskID) {
  return `merge-${taskID}`
}

function waiting(record, policy) {
  return `Waiting for ${policy.approval === "user" ? "the user's" : "main's"} production review (${record.id}) before it merges; workflow_production_review decides it${policy.approval === "user" ? " as a recommendation" : ""}, and the user can in /production.`
}

function decideLine(record, task, policy, target) {
  if (policy.approval === "user") return `This project leaves production approval to the user (${PRODUCTION_FILE} approval: user): workflow_production_review (id ${record.id}) records your recommendation, and the user decides in /production.`
  return `Decide with workflow_production_review (id ${record.id}, decision approve or deny, and your reason): approve lets this exact candidate (${task.candidate.commit.slice(0, 12)}) merge into ${target} once; deny keeps it out until a new candidate. The user may decide it in /production too; the first decision counts. It waits outside the merge queue meanwhile.`
}
