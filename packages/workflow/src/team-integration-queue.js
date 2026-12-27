import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import { alive, HOST, processMark } from "./lock.js"
import { logTeam } from "./team-log.js"
import { effectiveTaskBase } from "./team-base.js"
import { readTaskBase } from "./team-base-record.js"
import { readConflictIntent } from "./team-conflict-record.js"
import { createTaskRunner } from "./team-runner.js"
import { checkoutOperation, integrate, localOverlap, openIntegration, recoverIntegration, INTEGRATION_LOCK_MS } from "./team-integrate.js"
import { exhaustedConflict, openTaskRebase, queueResumes, restartAdvice, resumableRebase, taskRebaseOperations } from "./team-rebase-record.js"
import { initializeMergeNotices, notifyTaskMerged } from "./team-reminders.js"
import { closeFollowUp, recordFollowUp } from "./team-submission.js"
import { runGit, verifyPinnedCandidate } from "./team-worktree.js"
import { reviewRoundsUsed } from "./team-review-refunds.js"
import { gateCheckoutSubject } from "./team-gate-environment.js"
import { integrationHold } from "./team-integration-hold.js"
import { readTeamPause } from "./team-pause.js"
import { readTaskApproval } from "./team-approval.js"
import { createTaskFixes } from "./team-fixes.js"
import { blockedBy, checkoutChanges } from "./team-checkout.js"
import { taskLimitText } from "./team-budget.js"
import { productionMergeGate, productionMerged } from "./production-merge.js"
import { stopIntegrationLeftovers } from "./team-services.js"

// Integrate outcomes after which the checkout and target are exactly as before.
const UNCHANGED = new Set(["dirty", "busy", "wrong-branch", "not-fast-forward", "unsafe", "aborted", "refused"])
const ENDED = new Set(["merged", "cancelled", "timed-out", "rejected", "failed"])
// How long a sweep waits for the merge lock to recover a stopped merge: another merge's brief hold
// must not leave it held unknown, and a long one must not stall the sweep.
const RECOVERY_LOCK_MS = 10000
// The longest wait between resumes of a held private rebase that keeps failing; they start 30 s apart.
const RESUME_LIMIT_MS = 15 * 60000

// One durable, coalesced integration request per task, written by the coordinator's
// tool and run only by the root worker. The tool never takes the integration lock or
// gate itself, so a request cannot wait on its own tool claim.
// options.client: the runtime client a held candidate's notice is shown through.
export async function enqueueIntegration(store, identity, taskID, options = {}) {
  const actor = await store.actor(identity)
  if (actor.role !== "coordinator") throw new Error("Only a coordinator may integrate coding tasks")
  const task = await store.task(taskID)
  if (task.coordinator.sessionID !== actor.sessionID) throw new Error("Task belongs to a different coordinator")
  if (task.state !== "ready" || !task.candidate) throw new Error(`Task ${task.id} is ${task.state}; only a reviewed and tested ready task can be integrated`)
  // Older hosts used the original artifacts even after a gate refresh. Only
  // retry this failure, once, through the ordinary queue with the same target.
  const retry = options.retry
  if (retry) {
    if (!integrationHold(task, retry) || task.snapshot.team.merge !== "auto" || retry.status !== "moved" || retry.checkedRefresh
      || !task.lastError?.startsWith("Integration moved and rebase failed: Review checkout changed or contains hidden files (untracked ")
      || await readTeamPause(store)) return
    const approved = await readTaskApproval(store, task)
    const checkout = await gateCheckoutSubject(store, task, approved.subject)
    if (!checkout.artifacts?.some((item) => !approved.subject.artifacts?.includes(item))) return
  }
  // A ready task merges past its time limit (createIntegrationWorker's expire).
  if (!retry && task.approvalID) await readTaskApproval(store, task, { deadline: false })
  // The target is fixed when requested, so switching branches later refuses rather
  // than merging somewhere else. --short would name it heads/main beside a tag called main.
  const target = task.snapshot.team.target ?? text(await runGit(store.workspace, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => {
    throw new Error("The workspace is on a detached HEAD; check out the branch to integrate into, or set team.target")
  })).replace(/^refs\/heads\//, "")
  if (retry && retry.target !== target) return
  const queue = store.records("integration-queue")
  // A request still under way for this candidate coalesces. One held unknown by a merge (not by a
  // private rebase) is over once its task is ready again, so a new request replaces it.
  const pending = (record) => record && ["queued", "running", "catching-up", "unknown", "blocked"].includes(record.status)
    && !(record.status === "unknown" && record.outcome !== "moved") && sameCandidate(record.candidate, task.candidate)
  // A candidate that changes production files waits for its production decision here, outside the
  // queue and its locks (src/production-merge.js); a merge already queued or under way goes on.
  const coalescing = pending(await queue.read(`${task.id}.json`))
  if (!coalescing) {
    const held = await productionMergeGate({ store, client: options.client }, task, target)
    if (held) return { version: 1, taskID: task.id, coordinator: actor.sessionID, candidate: task.candidate, target, outcome: null, ...held }
  }
  return store.withStoreLock(async (tx) => {
    const current = await queue.read(`${task.id}.json`)
    const latest = await tx.task(taskID)
    if (retry && (!current || recordDigest(current) !== recordDigest(retry) || latest.revision !== task.revision
      || await readTeamPause(store) || await openIntegration(store) || (await taskRebaseOperations(store, taskID)).some(openTaskRebase))) return
    if (pending(current) && current.coordinator === actor.sessionID && current.taskID === taskID) return current
    // A request observed before the production gate can finish while we wait.
    // Never replace its receipt or publish a candidate whose gate was skipped.
    if (coalescing || latest.revision !== task.revision || latest.state !== "ready" || latest.coordinator.sessionID !== actor.sessionID
      || !sameCandidate(latest.candidate, task.candidate)) throw new Error(`Task ${taskID} changed before integration was queued. Check its status before retrying.`)
    const now = Math.max(Date.now(), (current?.requestedAt ?? 0) + 1)
    const check = task.approvalID ?? task.reviewID
    const tested = check && await store.records(`review-checks/${check}`).read("test.json")
    const notice = tested?.flaky === true && await store.records("flaky-test-notices").read(`${tested.id}.json`)
    const request = { version: 1, taskID: task.id, coordinator: actor.sessionID, candidate: task.candidate, target, status: "queued", outcome: null, detail: null,
      flakyNoticePending: current?.flakyNoticePending === true || tested?.flaky === true && !/^\d{12}$/.test(notice?.messageID ?? ""),
      owner: null, startedAt: null, requestedAt: now, updatedAt: now }
    await queue.write(`${task.id}.json`, request)
    return request
  })
}

// Runs requests one at a time in this process; the integration lock serializes
// processes. Once the merge is past draining, the store refuses to cancel or end the
// task; a cancel during the drain makes the merge withdraw before git changes. A request is
// settled from what its integration intent recorded, never inferred from an exception,
// so a crashed or failed attempt cannot report "unchanged" over a changed checkout.
// The reviewer who approved a task's candidate before its newest completed private
// rebase. A rebased candidate is new work, reviewed and checked again by them.
export async function priorReviewer(store, taskID) {
  const [operation] = (await taskRebaseOperations(store, taskID)).filter((item) => item.phase === "done").sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const prior = operation?.core?.priorReviewID && await store.records("reviews").read(`${operation.core.priorReviewID}.json`)
  return prior?.reviewer.agent
}

export function createIntegrationWorker(store, { settled, rebases, conflicts, review, direct, fix, cleanup, drainMs, lockMs } = {}) {
  if (typeof settled !== "function") throw new Error("Integration requires the original coder settlement check")
  if (lockMs !== undefined && (!Number.isSafeInteger(lockMs) || lockMs < 0 || lockMs > 2147483647))
    throw new Error("Invalid integration lock wait")
  const queue = store.records("integration-queue")
  const runner = createTaskRunner(store)
  const isCarry = async (task) => Boolean(task?.approvalID && (await store.records("approval-carries").read(`${task.approvalID}.json`))?.kind === "carry")
  const token = randomUUID()
  let chain = Promise.resolve()
  const write = (request, change, { authorize } = {}) => store.withStoreLock(async () => {
    await authorize?.()
    const latest = await queue.read(`${request.taskID}.json`)
    if (!sameRequest(latest, request)) return latest
    if (Object.entries(change).every(([key, value]) => latest[key] === value)) return latest
    const updated = { ...latest, ...change, updatedAt: Date.now() }
    await queue.write(`${request.taskID}.json`, updated)
    return updated
  })
  const identity = (request) => ({ sessionID: request.coordinator, directory: store.workspace })
  // Used under the store lock for both action and failure publication: a failed
  // observation has no authority to overwrite a newer hold or resolved outcome.
  const recoveryAuthorization = (request) => async () => {
    const current = await queue.read(`${request.taskID}.json`)
    if (!current || !["unknown", "repairing"].includes(current.status) || current.outcome !== "moved" || current.reason
      || current.taskID !== request.taskID || current.requestedAt !== request.requestedAt
      || current.coordinator !== request.coordinator || current.target !== request.target
      || !["commit", "tree", "ref", "writerCommit"].every((key) => current.candidate?.[key] === request.candidate?.[key])) {
      const error = new Error("Conflict recovery request changed or is held")
      error.code = "CONFLICT_REQUEST_CHANGED"
      throw error
    }
  }
  const blockConflict = (request) => store.withStoreLock(async () => {
    const latest = await queue.read(`${request.taskID}.json`)
    if (!sameRequest(latest, request)) return
    const source = await exhaustedConflict(store, latest)
    if (!source) return
    const detail = `Conflict repair blocked: task ${source.task.id} used all ${source.limit} frozen repairs. Private Git operation ${source.operation.id} remains unknown and is kept, with its worktree, for inspection. No additional repair or budget reset was performed. To continue the work, ${restartAdvice(source.task.id)}.`
    if (latest.reason === "conflict-repairs-exhausted" && latest.rebaseOperationID === source.operation.id && latest.detail === detail) return latest
    const updated = { ...latest, reason: "conflict-repairs-exhausted", rebaseOperationID: source.operation.id, detail, owner: null, updatedAt: Date.now() }
    await queue.write(`${request.taskID}.json`, updated)
    return updated
  })
  // A moved target requires another review. Frozen task limits cannot be renewed
  // implicitly: retain the approved private work and make the integration block
  // explicit. Publish the queue record first so a crash before the task update can
  // be recovered without starting another merge, rebase or review.
  const blockExhausted = (request) => store.withStoreLock(async (tx) => {
    const latest = await queue.read(`${request.taskID}.json`)
    const task = await tx.task(request.taskID)
    if (!sameRequest(latest, request) || !["running", "catching-up", "moved", "blocked"].includes(latest.status)
      || !sameCandidate(latest.candidate, request.candidate) || !sameCandidate(task.candidate, request.candidate)
      || task.coordinator.sessionID !== request.coordinator || !["ready", "integrating"].includes(task.state)
      || !task.reviewID || reviewRoundsUsed(task) < task.snapshot.team.reviewRounds
      || latest.status === "blocked" && latest.reason !== "review-rounds-exhausted"
      || (await openIntegration(store))?.taskID === task.id
      || (await taskRebaseOperations(store, task.id)).some(openTaskRebase)) return null
    const detail = `Integration blocked: ${request.target} moved and task ${task.id} has used all ${task.snapshot.team.reviewRounds} review rounds. A fresh review is required. Private work is retained; to continue the work, ${restartAdvice(task.id)}.`
    const updated = latest.status === "blocked" && latest.detail === detail ? latest : { ...latest, status: "blocked", outcome: "moved", reason: "review-rounds-exhausted", detail, owner: null, updatedAt: Date.now() }
    if (updated !== latest) await queue.write(`${task.id}.json`, updated)
    if (task.state !== "ready" || task.lastError !== updated.detail)
      await tx.transition(task.id, { revision: task.revision, state: "ready", phase: "ready", lastError: updated.detail })
    return updated
  })
  const recoverReviewAllowance = (request) => store.withStoreLock(async (tx) => {
    const latest = await queue.read(`${request.taskID}.json`)
    const task = await tx.task(request.taskID)
    const legacy = latest?.status === "blocked" && latest.reason === "review-rounds-exhausted"
      || latest?.status === "moved" && latest.outcome === "moved" && !latest.reason && /review (?:round|attempt)|room for a fresh review/i.test(latest.detail ?? "")
    if (!legacy || !sameRequest(latest, request)
      || !sameCandidate(task.candidate, request.candidate) || task.coordinator.sessionID !== request.coordinator
      || !["ready", "integrating"].includes(task.state) || reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds
      || (await openIntegration(store))?.taskID === task.id || (await taskRebaseOperations(store, task.id)).some(openTaskRebase)) return null
    await readTaskApproval(store, task)
    if (task.state === "integrating" || task.lastError) await tx.transition(task.id, { revision: task.revision, state: "ready", phase: "ready", lastError: null })
    const updated = { ...latest, status: "queued", reason: null, owner: null, startedAt: null, updatedAt: Date.now(),
      detail: "Recovered an old attempt-budget block: completed content rejections remain within the original task allowance" }
    await queue.write(`${task.id}.json`, updated)
    return updated
  })
  const superseded = async (request) => {
    const task = await store.task(request.taskID)
    if (task.state !== "cancelled" || task.candidate !== null || task.reviewID !== null) return
    const operation = (await taskRebaseOperations(store, task.id)).find(item => item.phase === "abandoned" && item.outcome === "superseded"
      && sameCandidate(item.core.priorCandidate, request.candidate) && task.lastError === item.detail)
    if (operation) return write(request, { status: "superseded", outcome: "superseded", detail: operation.detail, owner: null })
  }
  // The finished intent this attempt published, if any: integrate publishes it before
  // clearing the open one, so it survives a crash of this process.
  const finished = async (request) => {
    const records = store.records("integrations")
    const names = (await records.list({ namesOnly: true })).filter((name) => /^int-[a-f0-9]{32}\.json$/.test(name))
    const intents = (await Promise.all(names.map((name) => records.read(name))))
      .filter((intent) => intent?.taskID === request.taskID && intent.createdAt >= request.startedAt
        && intent.target === request.target && sameCandidate(intent.new, request.candidate))
    return intents.sort((a, b) => b.createdAt - a.createdAt)[0]
  }
  // Settles an attempt that may have changed the checkout. An open intent for this task
  // is recovered by the existing S4 rules first; one that stays open is unknown.
  // stopped: what integrate threw, if it threw before returning an outcome.
  const reconcile = async (request, stopped) => {
    if (request.status === "catching-up" && rebases) return catchUpOne(request)
    const ended = await superseded(request)
    if (ended) return ended
    const carried = await store.task(request.taskID)
    if (await isCarry(carried) && ["approved", "testing", "ready", "tests-failed"].includes(carried.state)) return finishCarried(request, "Resuming carried approval after integration moved")
    // A crash between an empty-result intent and task/journal publication does
    // not reopen the old candidate. Only its publisher may settle that intent.
    if (rebases && !(await openIntegration(store))) {
      const pending = (await taskRebaseOperations(store, request.taskID)).find(operation => operation.phase === "superseding"
        && sameCandidate(operation.core.priorCandidate, request.candidate))
      if (pending) return continued(request, await rebases.run(identity(request), pending.id))
    }
    const open = await recoverIntegration(store, { timeoutMs: RECOVERY_LOCK_MS, drainMs: 0 }).then(() => openIntegration(store), () => openIntegration(store)).catch(() => ({ taskID: request.taskID, phase: "damaged" }))
    if (open?.taskID === request.taskID)
      return write(request, { status: "unknown", outcome: open.phase, detail: `Integration ${open.id ?? ""} needs nurelcode team reconcile before this task can move`, owner: null })
    const intent = await finished(request)
    if (intent) return settle(request, { outcome: intent.outcome, detail: intent.detail, checkout: intent.checkout, intentID: intent.id })
    if (!stopped) return settle(request, { outcome: "aborted", detail: "The attempt stopped before opening an integration; nothing was changed" })
    // A request that cannot change (its target or base) is refused for good; anything else (a damaged
    // tool claim the user removes, records held locked) can pass on the next sweep, so it waits queued.
    const final = /^(?:Invalid integration|Integration base commit and tree do not match)/.test(stopped.message)
    return settle(request, { outcome: final ? "aborted" : "busy",
      detail: `The attempt stopped before opening an integration, so nothing was changed${final ? "" : "; it is retried"}: ${stopped.message}` })
  }
  const settle = async (request, result) => {
    const latest = await queue.read(`${request.taskID}.json`)
    if (!sameRequest(latest, request)) return latest
    const task = await store.task(request.taskID)
    if (task.state === "merged" && result.outcome === "merged" && sameCandidate(task.candidate, request.candidate)) {
      const merged = await write(request, { status: "merged", outcome: "merged", detail: `${request.target} now points at ${request.candidate.commit}`, intentID: result.intentID ?? null, owner: null, catchUpPending: true })
      return retire(merged)
    }
    if (task.state !== "integrating") return write(request, { status: "stale", outcome: result.outcome, detail: `Task is ${task.state}`, owner: null })
    if (result.outcome === "merged") {
      await store.transition(task.id, { revision: task.revision, state: "merged", phase: "ended", lastError: null })
      const merged = await write(request, { status: "merged", outcome: "merged", detail: `${request.target} now points at ${request.candidate.commit}`, intentID: result.intentID ?? null, owner: null, catchUpPending: true })
      return retire(merged)
    }
    const found = result.outcome === "moved" && await landing(request, task).catch(() => undefined)
    if (found) return land(request, found)
    if (result.outcome === "moved" && rebases && Date.now() >= task.deadlineAt)
      return await expire(request, `${request.target} moved since its candidate was approved and tested: catching up needs a rebase with fresh checks, which its time limit no longer allows. `) ?? queue.read(`${request.taskID}.json`)
    if (result.outcome === "moved" && rebases) return rebase(request, task, result)
    if (UNCHANGED.has(result.outcome) || result.outcome === "moved" || result.outcome === "resolved") {
      // What in the main checkout holds this task up decides when its merge runs again.
      const checkout = result.outcome === "dirty" ? result.checkout ?? await blockedBy(store.workspace, request.candidate.commit).catch(() => undefined) : undefined
      await store.transition(task.id, { revision: task.revision, state: "ready", phase: "ready", lastError: `Integration ${result.outcome}: ${result.detail}` })
      return write(request, { status: result.outcome === "busy" ? "queued" : result.outcome, outcome: result.outcome, detail: result.detail, intentID: result.intentID ?? null, owner: null,
        ...(checkout ? { checkout } : {}) })
    }
    return write(request, { status: "unknown", outcome: result.outcome, detail: result.detail, intentID: result.intentID ?? null, owner: null })
  }
  // Where Git shows this request's exact candidate on its target already, whoever put it there: main
  // fast-forwarding to a candidate ref by hand after an integration stopped, say. The candidate is a
  // commit NurelCode made, pinned, with its recorded tree on its recorded parent; the same content
  // committed another way is not it, and its private rebase settles that as superseded.
  const landing = async (request, task) => {
    if (task.state !== "integrating" || !sameCandidate(task.candidate, request.candidate) || task.coordinator.sessionID !== request.coordinator
      || (await openIntegration(store))?.taskID === task.id) return
    // A journal closed as landed keeps its candidate findable after a stop before the task was merged.
    const operations = (await taskRebaseOperations(store, task.id)).filter((operation) => sameCandidate(operation.core.priorCandidate, request.candidate)
      && operation.core.target.branch === request.target && (openTaskRebase(operation) || operation.outcome === "landed"))
    if (operations.some((operation) => openTaskRebase(operation) && (!rebases || !resumableRebase(operation)))) return
    const tip = await runGit(store.workspace, ["rev-parse", "--verify", "--quiet", `refs/heads/${request.target}^{commit}`]).then(text, () => undefined)
    if (!tip) return
    const choices = [{ candidate: request.candidate, parent: operations[0]?.core.fromBase.commit ?? (await readTaskBase(store, task)).commit },
      ...operations.filter((operation) => operation.candidate).map((operation) => ({ candidate: operation.candidate, parent: operation.core.target.commit }))]
    const present = await Promise.all(choices.map(async (choice) => {
      const pinned = await verifyPinnedCandidate(store.workspace, task, choice.candidate).then(() => true, () => false)
      return pinned && text(await runGit(store.workspace, ["rev-list", "--parents", "-n", "1", choice.candidate.commit])) === `${choice.candidate.commit} ${choice.parent}`
        && await runGit(store.workspace, ["merge-base", "--is-ancestor", choice.candidate.commit, tip]).then(() => true, (error) => { if (error.code === 1) return false; throw error })
    }))
    const choice = choices[present.indexOf(true)]
    return choice && { ...choice, tip, operation: operations[0],
      parentTree: text(await runGit(store.workspace, ["rev-parse", `${choice.parent}^{tree}`])) }
  }
  // Records the merge Git proves and never merges again. A stopped private rebase's journal closes
  // first; the merge receipt (which the merge notice, catch-up and cleanup read), the merged task and
  // the queue record follow under one lock, each step found done when a stop repeats it.
  const land = async (request, found) => {
    const detail = `${request.target} already holds candidate ${found.candidate.commit} (${request.target} is at ${found.tip}): it landed outside NurelCode's merge, so it is recorded as merged and not merged again`
    if (found.operation && openTaskRebase(found.operation)) await rebases.land(identity(request), found.operation.id, detail)
    const id = landedIntent(request)
    const merged = await store.withStoreLock(async (tx) => {
      const latest = await queue.read(`${request.taskID}.json`)
      const task = await tx.task(request.taskID)
      if (!sameRequest(latest, request) || latest.status === "merged" || task.state !== "integrating" || !sameCandidate(task.candidate, request.candidate)) return
      const records = store.records("integrations")
      if (!await records.read(`${id}.json`)) await records.publish(`${id}.json`, { version: 1, id, taskID: task.id, target: request.target,
        old: { commit: found.parent, tree: found.parentTree }, new: { commit: found.candidate.commit, tree: found.candidate.tree },
        phase: "done", outcome: "merged", detail, createdAt: Date.now(), finishedAt: Date.now() })
      await tx.transition(task.id, { revision: task.revision, state: "merged", phase: "ended", candidate: found.candidate, lastError: null })
      const updated = { ...latest, status: "merged", outcome: "merged", candidate: found.candidate, detail, intentID: id, owner: null,
        catchUpPending: true, resume: null, updatedAt: Date.now() }
      await queue.write(`${task.id}.json`, updated)
      return updated
    })
    return merged ? retire(merged) : queue.read(`${request.taskID}.json`)
  }
  // A request held unknown. Git decides first: a target holding the exact candidate means the task
  // merged. Otherwise a private rebase whose Git has not started or is verified resumes by the
  // publisher's own rules, spaced out while it keeps failing, and one stopped inside Git goes on only
  // where Git shows it finished (the publisher looks once, and holds it otherwise); an open merge or a
  // conflict repair stays held.
  const recoverHeld = async (prior) => {
    const request = await queue.read(`${prior.taskID}.json`)
    if (request?.status !== "unknown" || request.requestedAt !== prior.requestedAt || request.reason || request.outcome !== "moved") return
    const task = await store.task(request.taskID)
    // A stop between the merged task and its queue record: the receipt this request published says how it ended.
    if (task.state === "merged") {
      const receipt = await store.records("integrations").read(`${landedIntent(request)}.json`)
      if (receipt?.outcome !== "merged" || receipt.new.commit !== task.candidate.commit || receipt.new.tree !== task.candidate.tree) return
      return retire(await write(request, { status: "merged", outcome: "merged", candidate: task.candidate, detail: receipt.detail, intentID: receipt.id,
        owner: null, catchUpPending: true, resume: null }))
    }
    const found = await landing(request, task)
    if (found) return land(request, found)
    if (!rebases || Date.now() < (request.resume?.at ?? 0) || task.state !== "integrating" || !sameCandidate(task.candidate, request.candidate)) return
    const open = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
    if (open.length !== 1 || !queueResumes(open[0]) || !sameCandidate(open[0].core.priorCandidate, request.candidate) || open[0].core.target.branch !== request.target) return
    const result = await rebase(request, task, { outcome: "moved", detail: `Resumed the private rebase stopped at ${open[0].phase}` }, open[0])
    if (result?.status !== "unknown") return result?.resume ? write(result, { resume: null }) : result
    const attempts = (request.resume?.attempts ?? 0) + 1
    return write(result, { resume: { attempts, at: Date.now() + Math.min(RESUME_LIMIT_MS, 30000 * 2 ** (attempts - 1)) } })
  }
  const retire = async (request) => {
    // Gaps its manifest left stay open as one follow-up, kept before anything else, its cleanup
    // included; a merged follow-up closes the one it came from (src/team-submission.js).
    await recordFollowUp(store, request)
    await closeFollowUp(store, request.taskID)
    await notifyTaskMerged(store, request)
    // Its production decision, if it had one, records where it landed; best effort, never a second merge.
    await productionMerged({ store }, request).catch(() => undefined)
    if (!cleanup) return request
    const result = await cleanup(identity(request), request.taskID).then(() => ({ status: "done", detail: null }), (error) => ({ status: "retained", detail: error.message }))
    const attempts = (request.cleanup?.attempts ?? 0) + 1
    return write(request, { cleanup: { ...result, attempts, retryAt: result.status === "retained" && attempts < 3 ? Date.now() + 10000 : null } })
  }
  // The merge receipt owns this sweep across a restart. Private Git publication
  // stays with its per-task journal; the queue records the pre-publication gap.
  const catchUp = async (merged) => {
    if (!rebases || merged.catchUpPending !== true) return []
    const intent = /^int-[a-f0-9]{32}$/.test(merged.intentID ?? "") && await store.records("integrations").read(`${merged.intentID}.json`)
    if (intent?.phase !== "done" || intent.outcome !== "merged" || intent.taskID !== merged.taskID
      || intent.target !== merged.target || intent.new?.commit !== merged.candidate.commit || intent.new?.tree !== merged.candidate.tree)
      throw new Error("Catch-up requires the exact completed merge receipt")
    const requests = await listed()
    const outcomes = []
    for (const request of requests.filter((item) => item.taskID !== merged.taskID && item.target === merged.target
      && ["queued", "catching-up"].includes(item.status)).sort((a, b) => a.requestedAt - b.requestedAt)) {
      const result = await guarded(catchUpOne)(request)
      if (result) outcomes.push(result)
    }
    await write(merged, { catchUpPending: false, catchUpError: null })
    return outcomes
  }
  const catchUpMerged = (merged) => catchUp(merged).catch(async (error) => {
    await write(merged, { catchUpError: error.message })
    return []
  })
  const catchUpOne = async (request) => {
    const task = await store.task(request.taskID)
    if (request.status === "catching-up" && request.owner?.token !== token && alive(request.owner?.pid, request.owner?.host, request.owner)) return null
    if (request.status === "catching-up" && await isCarry(task) && !sameCandidate(task.candidate, request.candidate)
      && ["approved", "testing", "ready", "tests-failed"].includes(task.state))
      return finishCarried(request, "Resumed private catch-up approval publication")
    if (request.status === "catching-up" && task.state === "waiting-review")
      return finishRebase(request, "Resumed private catch-up publication")
    if (!["ready", "integrating"].includes(task.state) || !sameCandidate(task.candidate, request.candidate)) return null
    if (request.status !== "catching-up" && (task.state === "integrating" || Date.now() >= task.deadlineAt)) return null
    const base = await effectiveTaskBase(store.workspace, task)
    if (request.status === "catching-up") {
      const open = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
      if (open.length) {
        const operation = open[0]
        if (open.length !== 1 || task.coordinator.sessionID !== request.coordinator || operation.core.target.branch !== request.target
          || !sameCandidate(operation.core.priorCandidate, request.candidate)) throw new Error("Catch-up publication differs from its queued source")
        if (!["git-verified", "base-published", "candidate-published"].includes(operation.phase))
          return write(request, { status: operation.phase === "conflict" ? "rebase-conflict" : "unknown", owner: null,
            detail: `Private catch-up rebase ${operation.phase} remains held for reconciliation` }, { authorize: async () => {
            const latest = await queue.read(`${task.id}.json`)
            const current = await store.task(task.id)
            const journal = await store.records("rebase-operations").read(`${operation.id}.json`)
            if (latest?.status !== "catching-up" || latest.requestedAt !== request.requestedAt || current.revision !== task.revision
              || journal?.digest !== operation.digest || journal.phase !== operation.phase) throw new Error("Catch-up reservation changed during reconciliation hold")
          } })
        // Verified Git can still have its original base. If the base advanced,
        // its exact receipt must precede the fast path; the publisher finishes it.
        if (operation.phase !== "git-verified" || !["commit", "tree", "receiptID", "sequence"].every((key) => base[key] === operation.core.fromBase[key])) {
          const receipt = base.receiptID && await store.records("rebases").read(`${base.receiptID}.json`)
          if (base.receiptID !== `${task.id}-${operation.core.sequence}` || base.sequence !== operation.core.sequence
            || base.commit !== operation.core.target.commit || base.tree !== operation.core.target.tree || receipt?.operationID !== operation.id
            || receipt.target.branch !== request.target || !sameCandidate(receipt.priorCandidate, request.candidate))
            throw new Error("Catch-up publication has no matching validated completed base receipt")
        }
        return rebase(request, task, { outcome: "moved", detail: "Resuming completed private catch-up publication" }, operation)
      }
    }
    const target = (await runGit(store.workspace, ["rev-parse", "--verify", `refs/heads/${request.target}^{commit}`])).toString().trim()
    // A crash can leave just the reservation, with or without a task claim.
    // Let normal integration prove a landing, merge at base or enforce expiry.
    if (base.commit === target || Date.now() >= task.deadlineAt)
      return request.status === "catching-up" ? releaseReservation(request, task.revision) : null
    const claimed = await store.withStoreLock(async (transaction) => {
      const latest = await queue.read(`${request.taskID}.json`)
      const current = await transaction.task(request.taskID)
      if (!sameRequest(latest, request) || !["queued", "catching-up"].includes(latest.status)
        || !sameCandidate(current.candidate, request.candidate) || current.revision !== task.revision
        || current.coordinator.sessionID !== latest.coordinator || !["ready", "integrating"].includes(current.state)
        || Date.now() >= current.deadlineAt || latest.status === "catching-up" && latest.owner?.token !== token && alive(latest.owner?.pid, latest.owner?.host, latest.owner)) return null
      const reserved = { ...latest, status: "catching-up", outcome: "moved", owner: { pid: process.pid, host: HOST, ...processMark(), token },
        startedAt: latest.status === "catching-up" ? latest.startedAt : Date.now(), updatedAt: Date.now() }
      await queue.write(`${current.id}.json`, reserved)
      const integrating = current.state === "ready"
        ? await transaction.transition(current.id, { revision: current.revision, state: "integrating", phase: "integrating" }) : current
      return { request: reserved, task: integrating }
    })
    if (claimed) await stopIntegrationLeftovers(store, claimed.task)
    return claimed ? rebase(claimed.request, claimed.task, { outcome: "moved", detail: `${request.target} advanced; catching up the waiting candidate` }) : null
  }
  // The target moved: rebase the private candidate onto it. A clean rebase returns the
  // task to a fresh review of the new candidate; nothing reaches the target until then.
  const rebase = async (request, task, result, published) => {
    const outcome = await Promise.resolve().then(async () => {
      const operation = published ?? await rebases.prepare(identity(request), task.id, { target: request.target })
      return rebases.run(identity(request), operation.id)
    }).then((value) => ({ value }), (error) => ({ error }))
    const after = await store.task(task.id)
    const ended = await superseded(request)
    if (ended) return ended
    if (after.state === "waiting-review") return finishRebase(request, `${result.detail}; rebased onto it`)
    if (await isCarry(after) && ["approved", "testing", "ready", "tests-failed"].includes(after.state)) return finishCarried(request, `${result.detail}; clean identical patch approval carried`)
    // A private operation that is still open (prepared, mid-Git, conflicted or unknown)
    // owns the writer branch: the task stays claimed until that operation settles.
    const open = await taskRebaseOperations(store, task.id).then((operations) => operations.filter(openTaskRebase), () => [{ phase: "unreadable" }])
    const found = open.length && await landing(request, after).catch(() => undefined)
    if (found) return land(request, found)
    if (open.length) return write(request, { status: open.some((operation) => operation.phase === "conflict") ? "rebase-conflict" : "unknown", outcome: "moved",
      detail: `${result.detail}; private rebase ${open.map((operation) => operation.phase).join(", ")}${outcome.error ? `: ${outcome.error.message}` : ""}`, owner: null })
    if (outcome.error && after.state === "integrating" && after.revision === task.revision) {
      const blocked = await blockExhausted(request)
      if (blocked) return blocked
      await store.transition(task.id, { revision: after.revision, state: "ready", phase: "ready", lastError: `Integration moved and rebase failed: ${outcome.error.message}` })
      return write(request, { status: request.status === "catching-up" ? "catching-up" : "moved", outcome: "moved", checkedRefresh: true, detail: `${result.detail}; rebase failed: ${outcome.error.message}`, owner: null })
    }
    return write(request, { status: "unknown", outcome: "moved", detail: `${result.detail}; rebase did not settle: ${outcome.error?.message ?? after.state}`, owner: null })
  }
  // The task can already be waiting for review while its journal is still open, when
  // publication stopped after the task moved. The publisher's own resume rules finish
  // it (verification and metadata only) before the fresh review; conflicts and
  // stopped private Git are left to the repair path and to reconciliation.
  const finishRebase = async (request, detail) => {
    const [operation] = (await taskRebaseOperations(store, request.taskID)).filter(openTaskRebase)
    if (!operation) return reviewRebased(request, request.taskID, detail)
    if (operation.phase === "conflict") return write(request, { status: "rebase-conflict", detail: `${detail}; the private rebase conflicts`, owner: null })
    const finished = await rebases.run(identity(request), operation.id)
    if (finished.phase === "done") return reviewRebased(request, request.taskID, detail)
    return write(request, { status: "unknown", outcome: "moved", detail: `${detail}; the private rebase is ${finished.phase}`, owner: null })
  }
  // A rebased request whose publication did not finish is looked at again.
  const revisit = async (request) => {
    const task = await store.task(request.taskID)
    if (task.state === "fixing" && request.approvalID && fix) {
      return resumeCarriedFix(request, task)
    }
    if (await isCarry(task) && ["approved", "testing", "ready", "tests-failed"].includes(task.state)) return finishCarried(request, "Resuming carried approval tests")
    if (task.state !== "waiting-review" || task.reviewID || !(await taskRebaseOperations(store, task.id)).some(openTaskRebase)) return null
    return finishRebase(request, "The rebased candidate's publication was resumed")
  }
  // A rebased candidate is new work: the reviewer that approved the old one reviews it
  // afresh, and the checks run again, before it can merge. With no reviewer enabled, it
  // goes straight to a fresh exact-candidate test gate.
  const reviewRebased = async (request, taskID, detail) => {
    const task = await store.task(taskID)
    if (await isCarry(task)) return finishCarried(request, detail)
    if (task.reviewID) return write(request, { status: "rebased", outcome: "moved", detail: `${detail}; fresh review ${task.reviewID}`, owner: null })
    if (task.approvalID) return write(request, { status: "rebased", outcome: "moved", detail: `${detail}; fresh merge gate ${task.approvalID}`, owner: null })
    if (direct) {
      const skipped = await direct(identity(request), { taskID }).then((value) => ({ value }), (error) => ({ error }))
      if (skipped.error) return write(request, { status: "rebased", outcome: "moved", owner: null, detail: `${detail}; the fresh merge gate could not start: ${skipped.error.message}` })
      if (skipped.value) return write(request, { status: "rebased", outcome: "moved", owner: null, detail: `${detail}; no reviewer is enabled, fresh exact-candidate test gate ${skipped.value.approvalID}` })
    }
    const reviewer = await priorReviewer(store, taskID)
    if (!review || !reviewer) return write(request, { status: "rebased", outcome: "moved", detail: `${detail}; request a fresh review with workflow_task_review`, owner: null })
    const started = await review(identity(request), { taskID, reviewer }).then((value) => ({ value }), (error) => ({ error }))
    return write(request, { status: "rebased", outcome: "moved", owner: null,
      detail: started.error ? `${detail}; the fresh review could not start: ${started.error.message}` : `${detail}; fresh review ${started.value.reviewID} by ${reviewer}` })
  }
  const finishCarried = async (request, detail) => {
    const task = await store.task(request.taskID)
    // A task that ended took its carried approval with it: its checks never finish, so a retry on
    // every sweep would only rewrite the entry.
    if (ENDED.has(task.state))
      return write(request, { status: "stale", detail: `The task is ${task.state}, so its carried approval ended with it and nothing merges`, owner: null })
    if (task.state === "fixing" && request.approvalID) return resumeCarriedFix(request, task)
    const approval = await readTaskApproval(store, task, { tests: false })
    if (!approval.approval || !sameCandidate(request.candidate, approval.approval.oldCandidate) && !sameCandidate(request.candidate, task.candidate))
      throw new Error("Integration request no longer belongs to this carried approval")
    const pending = await write(request, { status: "approval-testing", outcome: "moved", approvalID: task.approvalID,
      detail: `${detail}; fresh exact-candidate checks pending`, owner: null })
    if (pending?.status !== "approval-testing" || pending.approvalID !== task.approvalID) return pending
    const operation = await rebases.inspect(approval.approval.operationID)
    if (openTaskRebase(operation)) await rebases.run(identity(request), operation.id)
    const ready = await rebases.finishApproval(identity(request), task.id)
    if (ready.state !== "ready") {
      const result = ready.state === "fixing" && fix ? await fix(ready.id).then((value) => value?.reason ?? "repair started", (error) => `repair could not start: ${error.message}`) : null
      return write(pending, { status: ready.state === "tests-failed" ? "blocked" : "rebased",
        reason: ready.state === "tests-failed" ? "carried-tests-failed" : null, detail: `${detail}; carried candidate is ${ready.state}${result ? `; ${result}` : ""}` })
    }
    const checked = await readTaskApproval(store, ready)
    const notice = checked.checks.test.flaky === true && await store.records("flaky-test-notices").read(`${checked.checks.test.id}.json`)
    return write(pending, { status: "queued", candidate: ready.candidate, reason: null,
      flakyNoticePending: pending.flakyNoticePending === true || checked.checks.test.flaky === true && !/^\d{12}$/.test(notice?.messageID ?? ""),
      detail: `${detail}; approval retained and fresh checks passed`, startedAt: null, owner: null })
  }
  const resumeCarriedFix = async (request, task) => {
    const intent = await createTaskFixes({ store }).inspect(task.id)
    if (!intent || intent.payload.approvalID !== request.approvalID) throw new Error("Pending carried test repair changed identity")
    const source = await readTaskApproval(store, { ...task, candidate: intent.payload.candidate, reviewID: null, approvalID: request.approvalID },
      { active: false, tests: false })
    if (!sameCandidate(source.approval.oldCandidate, request.candidate)) throw new Error("Pending carried test repair differs from its queued source")
    const started = fix ? await fix(task.id) : null
    return write(request, { status: "rebased", reason: null, owner: null,
      detail: `Carried candidate test repair: ${started?.started ? "started" : started?.reason ?? "prepared; resume the original coder"}` })
  }
  // A conflicted private rebase goes back to the same coder: prepare its repair input,
  // start it, and once the coder's final has settled continue the rebase. Another
  // conflict repeats this under the frozen repair cap; each sweep takes one step.
  const repair = (request, { authorize } = {}) => Promise.resolve().then(async () => {
    await authorize?.()
    const ended = await superseded(request)
    if (ended) return ended
    const task = await store.task(request.taskID)
    const [operation] = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
    if (authorize && operation?.phase !== "conflict") return request
    if (operation?.phase === "superseding") return continued(request, await rebases.run(identity(request), operation.id))
    // The repair finished before this process recorded it.
    if (!operation && task.state === "waiting-review") return reviewRebased(request, task.id, "The coder resolved the rebase conflict")
    if (!operation || !["integrating", "fixing"].includes(task.state))
      return write(request, { status: "stale", detail: `Task is ${task.state} with ${operation ? `a ${operation.phase}` : "no open"} private rebase` }, { authorize })
    // Nothing else expires a repairing task, so its frozen deadline ends the wait here.
    if (Date.now() >= task.deadlineAt)
      return write(request, { status: "unknown", detail: `The task's time limit passed during its conflict repair. ${taskLimitText(task)}` }, { authorize })
    // A continuation this process stopped partway is resumed by the publisher's own rules.
    if (operation.phase !== "conflict") return continued(request, await rebases.finishRepair(identity(request), operation.id))
    if ((await readConflictIntent(store, operation.id)).intent?.status !== "admitted") {
      await rebases.prepareRepair(identity(request), operation.id, { authorize })
      const started = await conflicts.start(identity(request), operation.id, { authorize })
      if (started.started) return write(request, { status: "repairing", detail: "The coder is resolving the rebase conflict" }, { authorize })
      // Another root can observe the durable input before its intent is
      // acknowledged. Pending work must remain monitored, never replayed or
      // abandoned as unknown solely because this root did not start it.
      const change = { status: started.pending ? "repairing" : "rebase-conflict", detail: `The conflict repair did not start: ${started.reason}` }
      return request.status === change.status && request.detail === change.detail ? request : write(request, change, { authorize })
    }
    // Unsettled means the coder is still working, or stopped without a usable final;
    // the task deadline bounds the wait.
    const unsettled = await conflicts.settled(identity(request), operation.id, { authorize }).then(() => null, (error) => error.message)
    const waiting = `Waiting for the coder's conflict repair to settle: ${unsettled}`
    if (unsettled) return request.detail === waiting ? request : write(request, { status: "repairing", detail: waiting }, { authorize })
    return continued(request, await rebases.finishRepair(identity(request), operation.id, { authorize }))
  }).catch((error) => error.code === "CONFLICT_REQUEST_CHANGED" ? queue.read(`${request.taskID}.json`)
    : write(request, { status: "unknown", detail: `Conflict repair stopped: ${error.message}` }, { authorize }))
  const continued = async (request, operation) => {
    const ended = await superseded(request)
    if (ended) return ended
    if (operation.phase === "done") return reviewRebased(request, request.taskID, "The coder resolved the rebase conflict")
    if (operation.phase === "conflict") return write(request, { status: "rebase-conflict", detail: `The continued rebase conflicts again (repair ${operation.conflictStep ?? 1} of ${operation.core.conflictLimit ?? 1})` })
    const unknown = await write(request, { status: "unknown", rebaseOperationID: operation.id, detail: `The continued private rebase is ${operation.phase}` })
    return await blockConflict(unknown) ?? unknown
  }
  // A verified private Git conflict can survive a driver change before its
  // next input is granted, or after that input fully finishes. Neither case
  // authorizes replay of an admitted/unfinished input or uncertain Git.
  const recoverClosedConflict = async (request) => {
    if (!rebases || !conflicts || request.reason || request.outcome !== "moved") return
    const latest = await queue.read(`${request.taskID}.json`)
    if (latest?.status !== "unknown" || latest.outcome !== "moved" || latest.reason || latest.requestedAt !== request.requestedAt
      || latest.coordinator !== request.coordinator || latest.target !== request.target || !sameCandidate(latest.candidate, request.candidate)) return
    const task = await store.task(request.taskID)
    if (!["integrating", "fixing"].includes(task.state) || task.coordinator.sessionID !== request.coordinator) return
    const operations = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
    if (operations.length !== 1 || operations[0].phase !== "conflict"
      || operations[0].core.target.branch !== request.target || !sameCandidate(operations[0].core.priorCandidate, request.candidate)) return
    // Recheck inside the grant/admission locks after native/Git observations.
    // Our own repairing publication is allowed; a hold or replacement is not.
    const authorize = recoveryAuthorization(request)
    const source = await readConflictIntent(store, operations[0].id, { current: false })
    const observed = await runner.inspect(task.id)
    const input = await runner.completedAdmission(task.id, { allowDeadOwner: true })
    if (!input || observed.record?.stopOnly || observed.record?.nativeStop && observed.record.nativeStop.status !== "confirmed") return
    if (source.intent?.status === "admitted") {
      if (task.state !== "fixing" || input.id !== source.intent.payload.admissionID || input.payload.kind !== "conflict"
        || input.payload.writeEpoch !== source.intent.payload.writeEpoch) return
      return continued(request, await rebases.finishRepair(identity(request), source.operation.id, { authorize }))
    }
    const previous = source.step === 1 ? source.operation.core.settlement : source.operation.repair?.settlement
    if (!previous || input.id !== previous.admissionID || input.digest !== previous.admissionDigest
      || input.messageID !== previous.userID || input.assistantID !== previous.assistantID
      || (input.payload.writeEpoch ?? 0) !== source.operation.core.writeEpoch + source.step - 1
      || source.intent && (source.intent.status !== "prepared"
        || await store.records(`admissions/${task.id}`).read(`${source.intent.payload.admissionID}.json`))) return
    if (task.state === "integrating" && (task.writeEpoch !== (input.payload.writeEpoch ?? 0)
      || (source.step === 1 ? !sameCandidate(task.candidate, request.candidate)
        || task.reviewID !== (source.operation.core.priorApprovalID ? null : source.operation.core.priorReviewID)
        || (task.approvalID ?? null) !== (source.operation.core.priorApprovalID ?? null)
        : task.candidate !== null || task.reviewID !== null))) return
    if (task.state === "fixing" && (!source.intent || task.writeEpoch !== source.intent.payload.writeEpoch
      || task.candidate !== null || task.reviewID !== null)) return
    return repair(request, { authorize })
  }
  const attempt = async (request) => {
    const task = await store.task(request.taskID).catch(() => undefined)
    if (task?.state !== "ready" || task.coordinator.sessionID !== request.coordinator || !sameCandidate(task.candidate, request.candidate))
      return write(request, { status: "stale", detail: `Task is ${task?.state ?? "gone"} with ${task?.candidate ? "another" : "no"} candidate; request integration again when it is ready` })
    if (task.approvalID) await readTaskApproval(store, task, { deadline: false })
    // The coder must have finished and released its last turn before main changes.
    const unsettled = await settled(identity(request), task.id).then(() => null, (error) => error.message)
    if (unsettled) return write(request, { status: "queued", detail: `Waiting for the coder to settle: ${unsettled}` })
    const base = await effectiveTaskBase(store.workspace, task).catch((error) => error)
    if (base instanceof Error) return write(request, { status: "failed", detail: `The task base cannot be verified: ${base.message}` })
    // The task's claim and its request's are one transaction: a task left integrating under a request
    // still queued would read stale on the next sweep (requeueStale recovers one left from before).
    const claim = await store.withStoreLock(async (transaction) => {
      const latest = await queue.read(`${request.taskID}.json`)
      if (!sameRequest(latest, request) || latest.status !== "queued") return { latest }
      const claimed = await transaction.transition(task.id, { revision: task.revision, state: "integrating", phase: "integrating" })
      const running = { ...latest, status: "running", owner: { pid: process.pid, ...processMark(), token }, startedAt: Date.now(), updatedAt: Date.now() }
      await queue.write(`${request.taskID}.json`, running)
      return { claimed, running }
    })
    if (!claim.running) return claim.latest
    const claimed = claim.claimed
    const running = claim.running
    // Before the checkout is read: what its coder left running there would go on changing it.
    await stopIntegrationLeftovers(store, claimed)
    // Re-checked after the drain, at the mutation boundary: the coder is still settled,
    // and (under the lock that starts the merge) the claim is still this exact task.
    const verify = () => settled(identity(request), task.id)
    const authorize = async (transaction) => {
      if (!sameRequest(await queue.read(`${task.id}.json`), running)) throw new Error("Integration claim changed while draining")
      const current = await transaction.task(task.id)
      if (current.state !== "integrating" || current.revision !== claimed.revision || !sameCandidate(current.candidate, request.candidate))
        throw new Error(`Task changed to ${current.state} before the merge`)
      if (current.approvalID) await readTaskApproval(store, current, { deadline: false })
    }
    const result = await integrate(store, { taskID: task.id, target: request.target, base: { commit: base.commit, tree: base.tree }, candidate: task.candidate }, {
      drainMs, verify, authorize, lockMs: lockMs ?? INTEGRATION_LOCK_MS,
    }).then((value) => ({ value }), (error) => ({ error }))
    return result.value && !["unknown", "failed"].includes(result.value.outcome) ? settle(running, result.value) : reconcile(running, result.error)
  }
  // A task's time limit (team maxTaskMinutes) bounds its coder's work, its reviews and its gates, and
  // nothing extends it. Work approved and tested before it passed is not the coder's: a ready task
  // merges after it, its coder's settlement and its carried approval read without it. What would need
  // more gate work once it passed ends here, timed out, with why (why, then taskLimitText), which main
  // hears as the task's failure notice (src/team-reminders.js notifyTaskFailure), and its request
  // settles with the same words: a carried approval whose fresh checks are still to run, and a ready
  // task whose target moved, which only a rebase and fresh checks could catch up. Left waiting, each
  // was refused on every sweep while it held its coder.
  const expire = (request, why = "") => store.withStoreLock(async (transaction) => {
    const latest = await queue.read(`${request.taskID}.json`)
    const task = await transaction.task(request.taskID)
    if (!sameRequest(latest, request) || task.coordinator.sessionID !== request.coordinator || ENDED.has(task.state) || Date.now() < task.deadlineAt) return
    const detail = `${why}${taskLimitText(task)}`
    await transaction.transition(task.id, { revision: task.revision, state: "timed-out", phase: "ended", lastError: detail })
    const updated = { ...latest, status: "stale", detail, owner: null, updatedAt: Date.now() }
    await queue.write(`${task.id}.json`, updated)
    return updated
  })
  // One request's failure must not stop the sweep for the others: it keeps its status,
  // records the error and is looked at again on the next sweep.
  const guarded = (step) => (request) => step(request)
    .catch((error) => error.code === "CONFLICT_REQUEST_CHANGED" ? queue.read(`${request.taskID}.json`)
      : write(request, { detail: `Stopped and will retry: ${error.message}` }, {
        authorize: request.status === "unknown" ? recoveryAuthorization(request) : undefined,
      }).catch((failure) => failure.code === "CONFLICT_REQUEST_CHANGED" ? queue.read(`${request.taskID}.json`) : request))
  // A merge the main checkout held up runs again by itself, with no request from main, once
  // nothing there meets the task's paths any more (the change was committed, stashed or reverted;
  // the path it adds is free). Any other refusal (hidden flags, conflicts) waits for the checkout
  // to change, so it is never retried on every sweep.
  const requeueDirty = async (dirty) => {
    if (!dirty.length || await checkoutOperation(store.workspace)) return
    const fingerprint = dirty.some((item) => item.checkout?.kind === "other")
      ? (await checkoutChanges(store.workspace)).fingerprint : undefined
    for (const request of dirty) {
      const local = await localOverlap(store.workspace, request.candidate.commit).catch(() => undefined)
      if (!local || local.overlap.length || local.untracked.length) continue
      if (request.checkout?.kind === "other" && request.checkout.fingerprint === fingerprint) continue
      await write(request, { status: "queued", detail: "Nothing in the main checkout meets this task's paths now; merging", owner: null, startedAt: null })
    }
  }
  // A request left stale over a task still integrating with its candidate (a claim from before the
  // claim was one transaction, a repair that found no open rebase) held that task for good: nothing
  // else reads stale, and enqueue takes only a ready task. With no integration or private rebase open
  // for it, the task goes back to ready and its request is queued again, in one transaction.
  const releaseReservation = (request, revision) => store.withStoreLock(async (transaction) => {
    const latest = await queue.read(`${request.taskID}.json`)
    if (!sameRequest(latest, request)) return
    const task = await transaction.task(request.taskID)
    if (request.status === "stale" ? task.state !== "integrating"
      : request.status !== "catching-up" || revision !== task.revision || !["ready", "integrating"].includes(task.state)) return
    if (task.coordinator.sessionID !== request.coordinator || !sameCandidate(task.candidate, latest.candidate)
      || (await openIntegration(store))?.taskID === task.id || (await taskRebaseOperations(store, task.id)).some(openTaskRebase)) return
    if (task.state === "integrating")
      await transaction.transition(task.id, { revision: task.revision, state: "ready", phase: "ready", lastError: null })
    const queued = { ...latest, status: "queued", outcome: null, owner: null, startedAt: null, updatedAt: Date.now(),
      detail: request.status === "catching-up" ? "Rechecking the target after an interrupted catch-up"
        : `Requeued: the task was left integrating under a stale request (${latest.detail ?? "no detail"})` }
    await queue.write(`${request.taskID}.json`, queued)
    return queued
  })
  // Corrupt JSON or a file belonging to another task never authorizes work.
  // Preserve it for inspection and log once while other requests continue.
  const damaged = new Set()
  const readRequest = async (name) => {
    const item = await queue.read(name).catch((error) => {
      if (!error.message.startsWith("Corrupt JSON team record ")) throw error
      return null
    })
    if (item === undefined || item?.version === 1 && name === `${item.taskID}.json` && /^task-[a-f0-9]{32}$/.test(item.taskID)
      && item.coordinator && item.target && item.candidate?.commit && item.candidate.tree && Number.isSafeInteger(item.requestedAt)) {
      damaged.delete(name)
      return item
    }
    if (damaged.has(name)) return
    damaged.add(name)
    await logTeam(store.directory, { type: "note", from: "root", detail: `Damaged merge request ${name} is held for inspection. Other requests can continue.` })
  }
  const listed = async () => (await Promise.all((await queue.list({ namesOnly: true })).map(readRequest))).filter(Boolean)
  const run = async () => {
    await initializeMergeNotices(store)
    const observed = await listed()
    await requeueDirty(observed.filter((item) => item.status === "dirty")).catch(() => undefined)
    for (const request of observed.filter((item) => item.status === "stale")) await guarded(releaseReservation)(request)
    const results = []
    // Before anything below runs for it, a carried approval whose time limit passed ends (expire).
    for (const request of observed.filter((item) => item.status === "approval-testing")) {
      const ended = await guarded(expire)(request)
      if (ended?.status === "stale") results.push(ended)
    }
    // Only these records could have changed above. Claims still re-read the
    // request under the store lock before acquiring a task.
    const requests = (await Promise.all(observed.map((item) => ["dirty", "stale", "approval-testing"].includes(item.status)
      ? readRequest(`${item.taskID}.json`) : item))).filter(Boolean)
    if (rebases) for (const request of requests.filter((item) => item.status === "approval-testing"))
      results.push(await guarded((request) => finishCarried(request, "Recovered pending carried approval checks"))(request))
    // A crash after queue publication can leave successful mail undelivered even
    // when cleanup already finished. Replay the keyed notice independently.
    for (const request of requests.filter((item) => item.status === "merged"))
      await guarded(async (request) => {
        await recordFollowUp(store, request)
        await closeFollowUp(store, request.taskID)
        return notifyTaskMerged(store, request)
      })(request)
    if (rebases) for (const request of requests.filter((item) => item.status === "merged" && item.catchUpPending === true))
      results.push(...await catchUpMerged(request))
    if (rebases) for (const request of requests.filter((item) => item.status === "catching-up")) {
      const result = await guarded(catchUpOne)(request)
      if (result) results.push(result)
    }
    // Adopt legacy exhausted operations without touching Git, the task epoch or
    // any native admission. UNKNOWN remains quarantined even after escalation.
    if (rebases) for (const request of requests.filter((item) => item.status === "unknown")) {
      const recovered = await guarded(blockConflict)(request)
      if (recovered && recovered.updatedAt !== request.updatedAt) results.push(recovered)
    }
    for (const request of requests.filter((item) => item.status === "unknown")) {
      const recovered = await guarded(recoverClosedConflict)(request)
      if (recovered) results.push(recovered)
    }
    for (const request of requests.filter((item) => item.status === "unknown")) {
      const recovered = await guarded(recoverHeld)(request)
      if (!recovered) continue
      results.push(recovered)
      if (recovered.status === "merged") results.push(...await catchUpMerged(recovered))
    }
    // A merge held unknown, not a private rebase, settles once nothing holds it: the user's reconcile
    // closed its intent (merged, or aborted at the base, so the task can be requested again), or the
    // intent stopped in a phase recovery can finish. One still unknown waits for the user.
    for (const request of requests.filter((item) => item.status === "unknown" && item.outcome !== "moved" && !item.reason)) {
      const open = await openIntegration(store).catch(() => ({ taskID: request.taskID, phase: "unknown" }))
      if (open?.taskID === request.taskID && open.phase === "unknown" || (await taskRebaseOperations(store, request.taskID)).some(openTaskRebase)) continue
      const result = await guarded(reconcile)(request)
      if (!result || result.status === "unknown" && result.updatedAt === request.updatedAt) continue
      results.push(result)
      if (result.status === "merged") results.push(...await catchUpMerged(result))
    }
    // Adopt legacy moved/exhausted requests and finish a blocked publication that
    // stopped before returning its task to ready. Neither path renews a budget.
    if (rebases) for (const request of requests.filter((item) => item.status === "moved" && item.outcome === "moved"
      || item.status === "blocked" && item.reason === "review-rounds-exhausted")) {
      const queued = await guarded(recoverReviewAllowance)(request)
      if (queued) { results.push(queued); continue }
      const recovered = await guarded(blockExhausted)(request)
      if (recovered && (request.status !== "blocked" || recovered.updatedAt !== request.updatedAt)) results.push(recovered)
    }
    // Recover a crash after merge publication or a briefly unreleased native
    // runner. Three spaced observations bound automatic retries; the CLI can
    // retry retained physical preflight failures after their reason is resolved.
    if (cleanup) for (const request of requests.filter((item) => item.status === "merged" && (!item.cleanup
      || item.cleanup.status === "retained" && Number.isSafeInteger(item.cleanup.attempts) && item.cleanup.attempts < 3
      && Number.isSafeInteger(item.cleanup.retryAt) && Date.now() >= item.cleanup.retryAt))) results.push(await guarded(retire)(request))
    // A request whose worker died is settled from its intent before anything new runs.
    for (const request of requests.filter((item) => item.status === "running" && (item.owner?.token === token || !alive(item.owner?.pid, undefined, item.owner)))) {
      const result = await guarded(reconcile)(request)
      results.push(result)
      if (result?.status === "merged") results.push(...await catchUpMerged(result))
    }
    for (const prior of requests.filter((item) => item.status === "queued").sort((a, b) => a.requestedAt - b.requestedAt)) {
      const request = await readRequest(`${prior.taskID}.json`)
      if (request?.status !== "queued" || request.requestedAt !== prior.requestedAt) continue
      const result = await guarded(attempt)(request)
      results.push(result)
      if (result?.status === "merged") results.push(...await catchUpMerged(result))
    }
    for (const request of requests.filter((item) => ["rebase-conflict", "repairing"].includes(item.status)))
      results.push(await guarded(repair)(request))
    if (rebases) for (const request of requests.filter((item) => item.status === "rebased")) {
      const revisited = await guarded(revisit)(request)
      if (revisited) results.push(revisited)
    }
    return results
  }
  return { drain: () => (chain = chain.then(run, run)) }
}

// A worker can wake up after a claim, a retry or a completed merge of the
// same request. The independently delivered flaky-test notice is not a claim.
function sameRequest(current, observed) {
  return current && current.status === observed.status && current.requestedAt === observed.requestedAt
    && recordDigest({ ...current, flakyNoticePending: undefined }) === recordDigest({ ...observed, flakyNoticePending: undefined })
}

function sameCandidate(a, b) {
  return a?.commit === b?.commit && a?.tree === b?.tree
}

// One landing receipt per request, so a repeated landing finds it instead of publishing another.
function landedIntent(request) {
  return `int-${recordDigest(["landed", request.taskID, request.requestedAt]).slice(0, 32)}`
}

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
