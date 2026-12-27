import { realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { teamStore } from "./team-store.js"
import { createTaskRunner } from "./team-runner.js"
import { requireSessionHere } from "./team-relocation.js"
import { commitWork, salvageWork, taskPaths, verifyTaskWorktree, runGit } from "./team-worktree.js"
import { prepareTaskWorktree } from "./team-warm.js"
import { BUDGET_DEFAULTS, budgetCeiling, freezeTask, informationalDeadline, NO_TIME_LIMIT_MS } from "./team-config.js"
import { MISSING_REQUEST_REFUSAL, checkRequestCapacity, hasActiveOwnerGoal, requestChargeID, resolveParentRequest, validFrozenRequest } from "./team-request-cap.js"
import { readStanding, standingBrief } from "./team-standing.js"
import { readBridge } from "./bridge.js"
import { loadRegistry, resolveModel } from "./registry.js"
import { modelRoute } from "./team-placement.js"
import { detectContext } from "./context.js"
import { writerSystem, WRITER } from "./team-writer.js"
import { createTaskWakes } from "./team-wakes.js"
import { coderFinalEvidence } from "./team-coder-lineage.js"
import { reasoningOnlyStop, stalledCutOff } from "./cut-off.js"
import { activeCheckpointStop, checkpointContinuation, checkpointResumeCheck, checkpointResumeText, confirmCeiling, continueAtCheckpoint, deadlineStopText, finalCheckpoint, handoffText, openWindow, readBudget, readTeamCeiling, savedText, settleStop, shiftBaseline, stopRecord, taskLimitText, waitText, windowCheckpoint, worktreeState } from "./team-budget.js"
import { committedScope, heldFromWip, HANDOFFS, partitionFollowUpGaps, proposeHandoff, readFollowUp, submitForCoder, taskItems } from "./team-submission.js"
import { followUpContext, followUpLink } from "./goal-focus.js"
import { admissionHooks, TASK_NOTE_LIMIT } from "./team-admission-hooks.js"
import { loadLessons } from "./lessons.js"
import { createTaskFixes } from "./team-fixes.js"
import { createTaskConflicts } from "./team-conflicts.js"
import { activeConflictInput, readConflictIntent } from "./team-conflict-record.js"
import { verifyConflictGit } from "./team-conflict-git.js"
import { blockedIntegration, openTaskRebase, taskRebaseOperations } from "./team-rebase-record.js"
import { admittedRoot, compactionUser } from "./team-lineage.js"
import { storedTranscript } from "./team-transcript.js"
import { HOST, alive, isBootID, isLocal, machineOf, otherProcess, processMark, thisMachine } from "./lock.js"
import { createReviewExecution } from "./team-review-execution.js"
import { readTaskApproval } from "./team-approval.js"
import { sendMail } from "./team-mail.js"
import { logTeam } from "./team-log.js"
import { escalate, noteActivity, noteLongOutage, noteStall, recordMilestone, turnStall, turnStarted } from "./team-watch.js"
import { OUTAGE, hiddenCalls, noteHiddenCalls, outageCleared, outageFailed, outageModel, outageSince, replyOutage, waitForModel, waitingOn } from "./model-outage.js"
import { waitingText } from "./gateway-outage.js"
import { bootWitness, cleanupTask, runningClaims } from "./team-cleanup.js"
import { exhaustedSubmission, notifyTaskFailure } from "./team-reminders.js"
import { coordinatorQuestionState } from "./team-questions.js"
import { resolveTesting, suggestTier, TIERS } from "./test-tiers.js"
import { angleDomain } from "./review-angles.js"
import { PROFILES, TASK_KINDS, taskWork } from "./task-profiles.js"
import { frozenTuning, readOverlay, tunedDefaults } from "./tuning.js"
import { modelIdentity } from "./model-identity.js"
import { assignTier, readTier } from "./team-test-tiers.js"
import { sessionStates, transcript } from "./engine/index.js"
import { cancelRecord } from "./cancel-record.js"
import { pauseHolds, pausedRefusal, readTeamPause, refuseWhilePaused } from "./team-pause.js"
import { DEPENDENCY_FOLDERS, matchesArtifact } from "./team-artifacts.js"
import { taskManagers } from "./team-attach.js"
export { registerAdmissionHook } from "./team-admission-hooks.js"

const brokers = new Map()
// The stops NurelCode's own limits give, which name the limit and the next step (src/team-budget.js).
const LIMIT_STOP = /^(?:Model-request budget reached|Turn stopped|Task time limit reached|Task deadline reached)[: ]/
// Stalled turns resumed in a row, without progress between them, before the task waits for main.
const STALL_RESUMES = 3
// Stall stops of one turn the runtime may leave unconfirmed before NurelCode lets that turn go.
const STOP_TRIES = 3
// How long an unconfirmed session create of a live process may still be answered by the runtime.
const CREATE_SETTLE_MS = 10 * 60000
// The checkpoint stops at a limit rather than for the coder's lack of progress: NurelCode hands the
// coder's banked work on (handOff) instead of leaving main to cancel and reissue it.
const HANDOFF = ["max-continuations", "cap", "ceiling"]
// Fresh sessions NurelCode starts by itself in a row for the work of a history-blocked coder (recover);
// a task blocked again past them waits for main, which hears once.
export const HISTORY_RECOVERIES = 1
const text = (value) => value.toString("utf8").replace(/\r?\n$/, "")

export async function wake(taskID, input) {
  for (const pending of brokers.values()) {
    const broker = await pending
    const result = await broker.wake(taskID, input)
    if (result.reason !== "unknown task") return result
  }
  return { delivered: false, reason: "No local team broker owns this task; mail remains in its durable inbox" }
}

export async function drainFix(taskID) {
  for (const pending of brokers.values()) {
    const broker = await pending
    if (await broker.store.task(taskID).catch((error) => { if (error.code === "ENOENT") return; throw error }))
      return broker.drainFix(taskID)
  }
  return { started: false, pending: true, reason: "No local broker owns this task; verified fix remains durable" }
}

export async function createTeamBroker(options) {
  for (const key of ["nativeTimeoutMs", "hookTimeoutMs"]) if (options[key] !== undefined && (!Number.isSafeInteger(options[key]) || options[key] < 1 || options[key] > 2147483647))
    throw new Error(`Invalid broker ${key}`)
  const workspace = await realpath(options.workspace)
  if (brokers.has(workspace)) return brokers.get(workspace)
  const pending = openBroker({ ...options, workspace })
  brokers.set(workspace, pending)
  try { return await pending } catch (error) {
    if (brokers.get(workspace) === pending) brokers.delete(workspace)
    throw error
  }
}

async function openBroker(options) {
  const store = await teamStore(options.workspace)
  // The clock every task deadline is judged by (options.now; the system's unless a test gives one).
  const now = options.now ?? (() => Date.now())
  const runner = createTaskRunner(store, { now })
  const fixes = createTaskFixes({ store })
  const conflicts = createTaskConflicts({ store })
  const wakes = createTaskWakes(store)
  const executions = new Map()
  const settlements = new Map()
  const unconfirmedStops = new Set()
  const unreleasedSaves = new Map()
  const saveReleases = new Map()
  const stopProbes = new Map()
  const taskOperations = new Map()
  const cancellations = new Map()
  const recoveries = new Map()
  const failureListeners = new Set()
  const admissionListeners = new Set()
  // Ceiling handoffs in progress in this process, by task (handOff).
  const handoffs = new Map()
  const shutdown = { operation: undefined }
  const registry = options.readRegistry ?? (() => loadRegistry(options.registry, options.workspace))
  // The user's budget ceiling as the team settings read now ({ ceiling }), or why they could not be
  // read ({ unread }): a checkpoint then holds the task to the last ceiling confirmed for it, never
  // to a default that may allow more than the user set (src/team-budget.js).
  const readCeiling = () => readTeamCeiling(registry)
  // A coder's turn runs inside the nurelcode process that claimed it. When that process ends (a
  // restart or crash) the turn dies with it, but the task still reads as running and its runner
  // record as active. Such a task is marked interrupted, so status tells the truth and the
  // failure notice tells its coordinator to resume or cancel it.
  const orphaned = async (task) => {
    if (!["running", "fixing"].includes(task.state) || task.phase === "interrupted" || executions.has(task.id)) return false
    const inspected = await runner.inspect(task.id)
    const observed = inspected.record
    // A stop the dead owner requested but never saw confirmed (a stall's, a window's) died with it:
    // the native loop ran inside that process, so nothing is left to confirm, and only an interrupted
    // mark lets the root resume the task. A cancellation has already ended its task, so never gets here.
    if (observed?.status !== "active" || observed.saveOnly || alive(observed.pid, observed.host, observed)) return false
    // Only unfinished input died with the process. A turn that completed before the crash kept
    // its outcome (and may not be replayed): its admission is completed, or it is the latest
    // completion and nothing was claimed after it.
    if (inspected.admission?.status === "completed") return false
    const latest = inspected.admission ? undefined : await runner.latestCompletion(task.id)
    if (latest && latest.completedAt >= observed.claimedAt) return false
    // Rechecked under the lock against the exact runner record and task revision observed, so a
    // process that resumed the task in between is never marked interrupted by a stale look. This
    // says only that the local coder stopped; lane quarantine still decides the model slot.
    const marked = await store.withStoreLock(async (transaction) => {
      const current = await transaction.task(task.id)
      const record = await store.records("runners").read(`${task.id}.json`)
      if (current.revision !== task.revision || record?.token !== observed.token || record.pid !== observed.pid || record.status !== "active" || alive(record.pid, record.host, record)) return false
      await transaction.transition(task.id, { revision: current.revision, state: current.state, phase: "interrupted",
        lastError: `The nurelcode process running this coder ended (a restart or crash) before its turn finished${record.nativeStop ? `, while stopping it (${record.nativeStop.detail.slice(0, 200)})` : ""}, so the coder is no longer working. Resume it with workflow_task_resume or cancel it.` })
      return true
    })
    if (marked) await failureNotice(task.id)
    return marked
  }
  // deferFailure lets the root keep a failure to itself while it is still retrying the task.
  const failureNotice = async (taskID) => {
    try {
      const task = await store.task(taskID)
      if (!options.deferFailure?.(task)) await notifyTaskFailure(store, task)
    } catch (error) {
      await store.records("failure-notice-errors").write(`${taskID}.json`, { taskID, at: now(), detail: error.message.slice(0, 2000) }).catch(() => {})
    }
    // A hint accelerates the root's durable re-observation; it never dispatches
    // another coder input or changes the task's outcome.
    for (const listener of failureListeners) void Promise.resolve().then(listener).catch(() => {})
  }
  const releaseSaveClaim = async (ticket, failure) => {
    const existing = saveReleases.get(ticket.token)
    const attempt = existing ?? (async () => {
      try {
        await runner.releaseSave(ticket)
        if (unreleasedSaves.get(ticket.taskID)?.token === ticket.token) unreleasedSaves.delete(ticket.taskID)
      } catch (error) {
        unreleasedSaves.set(ticket.taskID, ticket)
        throw error
      } finally {
        if (saveReleases.get(ticket.token) === attempt) saveReleases.delete(ticket.token)
      }
    })()
    if (!existing) saveReleases.set(ticket.token, attempt)
    try {
      await attempt
    } catch (error) {
      if (!failure) throw error
      failure.message += `; save claim release failed: ${error.message}`
    }
  }
  const retrySaveRelease = async (taskID) => {
    const pending = unreleasedSaves.get(taskID)
    if (!pending) return
    await releaseSaveClaim(pending)
  }
  const withSaveClaim = async (ticket, work) => {
    const state = { failure: undefined }
    try {
      return await work()
    } catch (error) {
      state.failure = error
      throw error
    } finally {
      if (ticket) await releaseSaveClaim(ticket, state.failure)
    }
  }
  // Whether the completed input is still the task's latest and the task still waits for a candidate.
  // Each check runs inside the same metadata lock as mail publication planning: no newer input,
  // fix, cancellation or submission may acquire a new notice or continuation.
  const unsubmitted = (taskID, admission) => async () => {
    const current = await store.task(taskID)
    const record = await store.records("runners").read(`${taskID}.json`)
    return ["running", "fixing"].includes(current.state) && !current.candidate
      && current.deadlineAt > now()
      && current.writeEpoch === (admission.payload.writeEpoch ?? 0)
      && record?.nextSequence === admission.payload.sequence + 1
      && [null, admission.id].includes(record.activeAdmissionID)
  }
  const notifyCompletion = async (taskID, completed, { ticket } = {}) => {
    const admission = completed ?? await runner.latestCompletion(taskID)
    if (admission?.completionOutcome !== "unsubmitted") return
    const task = await store.task(taskID)
    // A turn that wrapped up at its budget is continued with a fresh turn, which drainWake starts
    // once this one is released, or main hears why not, its coder's uncommitted work saved first
    // (src/team-budget.js). The turn has ended here: inside its job this runs before the job
    // releases its claim, so no other turn starts while its work is saved; a replay claims a
    // save-only reservation across the checkpoint save and releases it before starting a wake.
    if (admission.checkpoint) {
      if (!ticket) await retrySaveRelease(taskID)
      const owned = unsubmitted(taskID, admission)
      const claimed = ticket ? undefined : await runner.acquireSave(taskID, { beforeAcquire: owned })
      if (!ticket && !claimed.acquired) return { deferred: true, reason: claimed.reason }
      const heldTicket = ticket ?? claimed.ticket
      const decision = await withSaveClaim(claimed?.ticket, async () => {
        const latest = await store.task(taskID)
        // The user's ceiling is read at each checkpoint: one lowered mid-task applies here.
        return continueAtCheckpoint({ store, current: owned, ...await readCeiling(),
          messages: () => transcriptOf(latest), save: (why) => saveWork(latest, why, { ticket: heldTicket }), defer: (notice) => HANDOFF.includes(notice.reason) }, latest, admission)
      })
      if (decision?.action === "continue") await drainWake(taskID)
      // Not awaited: the handoff runs once this turn has released its claim (it waits for the job).
      if (decision?.action === "stop" && HANDOFF.includes(decision.reason) && !decision.messageID) void handOff(task, admission, decision)
      return decision
    }
    // A plan task's final reply is its plan (src/task-profiles.js); one too short to be a plan is
    // reported like any unsubmitted turn.
    const plan = task.snapshot.work?.kind === "plan" && !admission.cutOff ? await deliverPlan(task, admission) : undefined
    if (plan) return plan
    const banked = task.snapshot.work?.kind === "plan" ? undefined : await bank(task, admission, { ticket })
    if (banked?.deferred) return banked
    // A coder that stops as the team's pause told it to is not reported: main would resume it mid-pause.
    const pause = await readTeamPause(store).catch(() => undefined)
    if (pause && pause.state !== "resuming") return
    const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
    return sendMail(store, actor, { to: "coordinator", intent: "finding",
      body: admission.cutOff === "partial"
        ? `${task.agent} ended its turn without submitting a candidate (${taskID}, ${admission.id}): its reply hit the output limit before it finished, so its last step may be incomplete. With auto-merge the team reminds it once to check what it did and go on in smaller steps; otherwise send it that with workflow_message (urgent: true, intent "request").`
        : admission.cutOff
        ? `${task.agent} ended its turn without submitting a candidate (${taskID}, ${admission.id}): ${admission.cutOff === "reasoning" ? "the model stopped after reasoning without an answer or tool call" : "its reply hit the output limit while still thinking and did nothing"}. With auto-merge the team reminds it once to think briefly and write its work in parts; otherwise send it that with workflow_message (urgent: true, intent "request"), with a smaller first step.`
        : `${task.agent} ended its turn without submitting a candidate (${taskID}, ${admission.id}).${banked?.commit ? ` NurelCode banked its uncommitted work as WIP checkpoint ${banked.commit.slice(0, 12)} on its branch.` : ""} Inspect its final response for questions and check the current task status. Resume it with explicit commit/submission instructions; if it has since submitted, start its review. A final response alone does not submit work.` }, {
      deliveryKey: createHash("sha256").update(`coder-unsubmitted:${taskID}:${admission.id}`).digest("hex"),
      beforeSend: unsubmitted(taskID, admission),
    })
  }
  // A turn that ended without a submission banks its coder's uncommitted work on the task branch as
  // a WIP checkpoint: preservation, never a submission, a milestone or progress. It runs once the
  // turn's admission completed and the coder's writing tools drained (saveWork), through saveWork's
  // own commit route and its exclusions (src/team-submission.js heldFromWip), and only while the turn
  // is still the task's latest with nothing frozen: no candidate, no review, check, integration or
  // private rebase. Its intent (banks/<task id>.json, by admission) is written under the store lock
  // after the recheck of admission, digest, write epoch and HEAD; Git runs outside it; its receipt
  // follows, and a commit whose receipt a crash lost is recognised by its message, never made twice.
  const bank = async (task, admission, { ticket } = {}) => {
    const records = store.records("banks")
    const prior = await records.read(`${task.id}.json`).catch(() => undefined)
    if (prior?.admissionID === admission.id && prior.status === "done") {
      await unbank(task, prior)
      return prior.saved
    }
    const owned = async () => {
      const input = await store.records(`admissions/${task.id}`).read(`${admission.id}.json`)
      return await unsubmitted(task.id, admission)() && input?.status === "completed" && input.digest === admission.digest
        && !(await taskRebaseOperations(store, task.id)).some(openTaskRebase)
    }
    if (!ticket) await retrySaveRelease(task.id)
    const claimed = ticket ? undefined : await runner.acquireSave(task.id, { beforeAcquire: owned })
    if (!ticket && !claimed.acquired) return ["busy", "unconfirmed-stop"].includes(claimed.reason) ? { deferred: true, reason: claimed.reason } : undefined
    const heldTicket = ticket ?? claimed.ticket
    return withSaveClaim(claimed?.ticket, async () => {
      const current = await store.task(task.id)
      const latestPrior = await records.read(`${current.id}.json`).catch(() => undefined)
      if (latestPrior?.admissionID === admission.id && latestPrior.status === "done") {
        await unbank(current, latestPrior)
        return latestPrior.saved
      }
      if (latestPrior?.admissionID === admission.id && latestPrior.status === "intent") {
        const recovered = await recoverBank(current, latestPrior)
        if (recovered) return recovered
      }
      const before = await worktreeState(current).catch(() => undefined)
      // A clean worktree has nothing to bank: no intent, no commit.
      if (!before?.changed.length) return
      const message = `WIP checkpoint: ${current.agent}'s uncommitted work at the end of a turn without a submission (task ${current.id}, ${admission.id})`
      const saved = await saveWork(current, undefined, { ticket: heldTicket, writeEpoch: admission.payload.writeEpoch ?? 0, message, milestone: false, ready: async (latest) => {
        if (text(await runGit(latest.worktree, ["rev-parse", "HEAD"])) !== before.head) return false
        return store.withStoreLock(async () => {
          if (!await owned()) return false
          await records.write(`${latest.id}.json`, { version: 1, taskID: latest.id, admissionID: admission.id, digest: admission.digest,
            writeEpoch: admission.payload.writeEpoch ?? 0, head: before.head, files: before.files, message, status: "intent", at: now() })
          return true
        })
      } })
      if (saved.skipped) return
      const kept = keptSave(saved)
      const receipt = { ...await records.read(`${current.id}.json`), status: "done", saved: kept, at: now() }
      await records.write(`${current.id}.json`, receipt)
      await unbank(current, receipt)
      if (saved.error || saved.commit) await logTeam(store.directory, { type: "note", task: current.id, from: "root", detail: saved.commit
        ? `Banked ${current.agent}'s uncommitted work as WIP checkpoint ${saved.commit.slice(0, 12)} (${saved.files.length} files)` : `Could not bank ${current.agent}'s uncommitted work: ${saved.error}` }).catch(() => undefined)
      return kept
    })
  }
  // A bank whose intent has no receipt: its commit is HEAD when HEAD carries its message on the
  // intent's HEAD, and is then recorded without committing again; with HEAD still at the intent's
  // HEAD the commit never happened (undefined: bank again); anything else moved HEAD meanwhile.
  const recoverBank = async (task, intent) => {
    const head = text(await runGit(task.worktree, ["rev-parse", "HEAD"]))
    if (head === intent.head) return
    const body = text(await runGit(task.worktree, ["log", "-1", "--format=%B", head]).catch(() => Buffer.from("")))
    const parent = text(await runGit(task.worktree, ["rev-parse", `${head}^`]).catch(() => Buffer.from("")))
    const files = body.trim() === intent.message && parent === intent.head
      ? text(await runGit(task.worktree, ["diff-tree", "--no-commit-id", "--name-only", "-r", head])).split("\n").filter(Boolean) : undefined
    const kept = files ? { commit: head, files: files.length, error: null, recovered: true } : { commit: null, files: 0, error: "the task's HEAD moved before this bank's receipt was written" }
    const receipt = { ...intent, status: "done", saved: kept, at: now() }
    await store.records("banks").write(`${task.id}.json`, receipt)
    await unbank(task, receipt)
    return kept
  }
  // NurelCode's own commit is not the coder's progress at its next checkpoint (src/team-budget.js): a
  // baseline that stood at the worktree as the bank's intent found it (head and files) moves past the
  // bank. The shift is idempotent, so one a crash cut off after the commit or after its receipt is
  // finished when the bank is replayed; once HEAD moved on from the bank, the coder's own progress
  // stands. An intent written before it kept its files shifts nothing.
  const unbank = async (task, receipt) => {
    if (!receipt.saved?.commit || receipt.files === undefined) return
    const after = await worktreeState(task).catch(() => undefined)
    if (after?.head === receipt.saved.commit) await shiftBaseline(store, task, { head: receipt.head, files: receipt.files }, after).catch(() => undefined)
  }
  const keptSave = (saved) => ({ commit: saved.commit ?? null, files: saved.files?.length ?? 0, ...saved.held?.length ? { held: saved.held } : {},
    ...saved.outside?.length ? { outside: saved.outside } : {}, error: saved.error ?? null })
  // A coder stopped at a limit mid-work (HANDOFF) is handed on rather than left for main to cancel and
  // reissue, once its turn released its claim. When its own commits mapped items ("Items:" lines) on
  // the exact banked checkpoint, NurelCode submits that checkpoint for ordinary review on its behalf,
  // the mapped items shipped and the rest gaps (src/team-submission.js); review and the exact-candidate
  // gate still decide. Otherwise nothing is submitted: never shipped items read from commit subjects
  // or a passing command. The work stays banked and NurelCode proposes a handoff with every item open.
  // Main hears once.
  const handOff = (task, admission, decision) => {
    if (handoffs.has(task.id)) return handoffs.get(task.id)
    const pending = (async () => {
      await executions.get(task.id)?.catch(() => undefined)
      const latest = await store.task(task.id)
      const current = unsubmitted(task.id, admission)
      // Main moved first (it messaged, resumed or cancelled the coder): the stop is its to handle.
      if (!decision.handoff && !await store.withStoreLock(current)) return
      const outcome = decision.handoff ?? await (async () => {
        const scope = await committedScope(latest, text(await runGit(latest.worktree, ["rev-parse", "HEAD"])))
        const submitted = scope ? await submitForCoder(store, latest, current, scope).catch((error) => ({ error: error.message })) : undefined
        if (!submitted?.commit) {
          const final = (await transcriptOf(latest).catch(() => [])).find((message) => message.info?.id === admission.assistantID)
          const report = (final?.parts ?? []).filter((part) => part.type === "text" && !part.synthetic && typeof part.text === "string").map((part) => part.text).join("\n").trim()
          await proposeHandoff(store, latest, report || undefined)
        }
        const why = submitted?.commit ? null : submitted?.error ?? (scope ? "the task moved on before NurelCode could submit it"
          : "no commit of its coder maps items with an \"Items:\" line on the exact banked checkpoint")
        return { commit: submitted?.commit ?? null, shipped: submitted?.commit ? scope.shipped : [], gaps: submitted?.commit ? scope.gaps.length : 0, why }
      })()
      const settled = await settleStop(store, latest, admission, { body: handoffText(latest, admission.checkpoint, decision, outcome), handoff: outcome,
        // A submitted task no longer waits for a candidate; the notice is the handoff's to send.
        beforeSend: async () => outcome.commit ? true : current() })
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: outcome.commit
        ? `${task.agent} reached its limit mid-work; NurelCode submitted its mapped checkpoint ${outcome.commit.slice(0, 12)} for review (shipped ${outcome.shipped.join(", ")}, ${outcome.gaps} gaps)`
        : `${task.agent} reached its limit mid-work; NurelCode submitted nothing (${outcome.why}) and proposed a handoff` }).catch(() => undefined)
      return settled
    })().catch((error) => store.records("completion-notice-errors").write(`${task.id}.json`, { taskID: task.id, at: now(), detail: `Ceiling handoff: ${error.message}`.slice(0, 2000) }).catch(() => {}))
      .finally(() => { if (handoffs.get(task.id) === pending) handoffs.delete(task.id) })
    handoffs.set(task.id, pending)
    return pending
  }
  // Keeps a plan task's plan for the tasks that continue from it, and tells main, which starts them;
  // the task ends once its turn has released (finishPlan). A notice repeated for the same turn (task
  // status asks again) keeps it once. Resolves the plan, or undefined when the reply is no plan.
  const deliverPlan = async (task, admission) => {
    const kept = await store.records("plans").read(`${task.id}.json`).catch(() => undefined)
    const record = kept?.admissionID === admission.id ? kept : await keepPlan(task, admission)
    if (!record) return
    const file = path.join(store.directory, "plans", `${task.id}.md`)
    const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
    // Deliver research together at synthesis time. An urgent wake for each
    // report would spend Main turns while the other investigators still work.
    const research = task.snapshot.goal?.swarm?.question
    await sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: !research,
      body: research
        ? `Research · ${task.snapshot.goal.swarm.strategy} for ${task.snapshot.goal.goal}/${research} r${task.snapshot.goal.swarm.rev} from ${task.agent} (${task.id}). Compare sources before accepting any claim. Report in ${path.relative(store.workspace, file)}. Excerpt: ${record.plan.slice(0, 500).replace(/\s+/g, " ")}`
        : task.snapshot.goal?.swarm
        ? `Swarm · ${task.snapshot.goal.swarm.strategy} for ${task.snapshot.goal.goal}/${task.snapshot.goal.serves} from ${task.agent} (${task.id}). Implementation owner task ${task.snapshot.goal.swarm.owner}. Compare this finding with the current evidence. Send useful guidance to the owner if still active, then verify the result. Avoid duplicate work. Report in ${path.relative(store.workspace, file)}. Excerpt: ${record.plan.slice(0, 500).replace(/\s+/g, " ")}`
        : `Plan delivered: ${task.agent} finished plan task ${task.id} (${task.title.slice(0, 300)}); its plan (${record.plan.split("\n").length} lines) is kept in ${path.relative(store.workspace, file)}. It begins: "${record.plan.slice(0, 400).replace(/\s+/g, " ")}${record.plan.length > 400 ? "…" : ""}". The plan task ends now and ${task.agent} is free. Start the tasks the plan lists with workflow_task_start continue_from: "${task.id}": each receives the whole plan in its assignment and runs focused unless you give another profile.` },
    { deliveryKey: createHash("sha256").update(`plan-delivered:${task.id}:${admission.id}`).digest("hex"), beforeSend: unsubmitted(task.id, admission) })
    return record
  }
  // A plan task's final reply as its plan (plans/<task id>.json, and a readable copy beside it);
  // undefined for a reply too short to be one.
  const keepPlan = async (task, admission) => {
    const final = (await transcriptOf(task)).find((message) => message.info?.id === admission.assistantID)
    const text = (final?.parts ?? []).filter((part) => part.type === "text" && !part.synthetic && typeof part.text === "string").map((part) => part.text).join("\n").trim()
    if (text.length < 40) return
    const record = { version: 1, taskID: task.id, agent: task.agent, title: task.title, plan: text.slice(0, 100000), admissionID: admission.id, at: now() }
    await store.records("plans").write(`${task.id}.json`, record)
    await writeFile(path.join(store.directory, "plans", `${task.id}.md`), `# ${task.title}\n\n${record.plan}\n`).catch(() => undefined)
    return record
  }
  // A plan task whose latest turn delivered its plan ends once that turn released: cancelled with the
  // plan named as why, so its coder is free and continue_from hands the plan on. Its settlement ends
  // it, or, should main start a follow-up first or NurelCode restart in between, that start or a
  // status check. Resolves whether it ended it.
  const finishPlan = async (taskID) => {
    const task = await store.task(taskID)
    if (task.snapshot.work?.kind !== "plan" || !["running", "fixing"].includes(task.state) || executions.has(taskID)) return false
    const [plan, latest] = await Promise.all([store.records("plans").read(`${taskID}.json`).catch(() => undefined), runner.latestCompletion(taskID).catch(() => undefined)])
    if (!plan || plan.admissionID !== latest?.id) return false
    await cancel(task.coordinator, taskID, { plan: true })
    return true
  }
  const completionNotice = async (taskID, completed, { ticket } = {}) => {
    try { return await notifyCompletion(taskID, completed, { ticket }) } catch (error) {
      // Notification failure cannot turn an already-confirmed final response
      // into an interrupted admission. Its durable outcome permits recovery.
      await store.records("completion-notice-errors").write(`${taskID}.json`, { taskID, at: now(), detail: error.message.slice(0, 2000) }).catch(() => {})
    }
  }
  const requireCoordinator = async (identity, taskID) => {
    const actor = await store.actor(identity)
    if (actor.role !== "coordinator") throw new Error("Only a coordinator may manage coding tasks")
    if (taskID && (await store.task(taskID)).coordinator.sessionID !== actor.sessionID) throw new Error("Task belongs to a different coordinator")
    return actor
  }
  // A fresh observation of the original native session, not a durable merge
  // capability. Callers still own exact review/check, cancellation and Git CAS
  // gates, and must revalidate after draining or other intervening work/waits.
  const observeSettled = async (identity, taskID, conflictID, conflictStep, { adoptCompleted = false, authorize } = {}) => {
    await requireCoordinator(identity, taskID)
    const observed = await runner.inspect(taskID)
    const task = observed.task
    const admission = await runner.completedAdmission(taskID, { allowDeadOwner: !conflictID || adoptCompleted })
    const conflict = conflictID && admission ? await activeConflictInput(store, task, admission, { settled: true, step: conflictStep }) : undefined
    if (conflictID && (conflict?.operation.id !== conflictID || conflict.intent.status !== "admitted")) throw new Error("Conflict repair final differs from its immutable admitted input")
    if (!(conflictID ? ["fixing", "integrating"].includes(task.state) : ["ready", "integrating"].includes(task.state)) || !task.sessionID || !admission
      || observed.record?.status !== "idle" || adoptCompleted && observed.record.stopOnly || observed.record.activeAdmissionID !== null
      || !isLocal(observed.record) && (conflictID && !adoptCompleted || alive(observed.record.pid, observed.record.host, observed.record)) || (observed.record.writeEpoch ?? 0) !== task.writeEpoch
      || (admission.payload.writeEpoch ?? 0) !== task.writeEpoch || observed.record.nativeStop && observed.record.nativeStop.status !== "confirmed")
      throw new Error("Task coder has not settled its latest local native admission and released ownership")
    const drained = async () => {
      // Even stale claims require explicit reconciliation; absence of a live
      // owner alone cannot prove a native tool or its subprocess has stopped.
      if ((await store.records(`tool-claims/${task.id}`).list({ namesOnly: true })).length)
        throw new Error("Task coder tools have not drained")
      const gate = await store.records("tool-gates").read(`${task.id}.json`)
      if (gate && (gate.version !== 1 || gate.barrier !== null)) throw new Error("Task coder submission barrier has not drained")
    }
    await store.withStoreLock(drained)
    // Only an observation that the coder's last turn ended: the task's time limit bounds the coder's
    // work, not this, so a ready task settles, and merges, past it (src/team-integration-queue.js).
    const deadline = now() + 2000
    const [status, latest] = await Promise.all([
      nativeCall(task, "status", { query: { directory: task.worktree } }, deadline),
      nativeCall(task, "messages", { path: { id: task.sessionID }, query: { directory: task.worktree, limit: 1 } }, deadline),
    ])
    const final = Array.isArray(latest?.data) && latest.data.length === 1 ? latest.data[0] : undefined
    const info = final?.info
    if (status?.error || !status?.data || typeof status.data !== "object" || Array.isArray(status.data)
      || Object.hasOwn(status.data, task.sessionID) && status.data[task.sessionID]?.type !== "idle"
      || latest?.error || !info || info.id !== admission.assistantID || info.role !== "assistant" || info.agent !== WRITER
      || info.sessionID !== task.sessionID || `${info.providerID}/${info.modelID}` !== task.snapshot.model.reference
      || !transcript.isFinished(info)
      || !Array.isArray(final.parts) || final.parts.some((part) => part.type === "tool" && ["pending", "running"].includes(part.state?.status)))
      throw new Error("Original native coder engine is not idle with its exact completed final")
    if (info.parentID !== admission.messageID) {
      const actor = { sessionID: task.sessionID, directory: task.worktree }
      const roots = new Set([admission.messageID])
      const messages = await storedTranscript({ actor, roots, client: { session: { messages: (args) => nativeCall(task, "messages", args, deadline) } } })
      if (admittedRoot(messages, info.parentID, roots) !== admission.messageID
        || compactionUser(messages.find((message) => message.info.id === info.parentID))
        || !isDeepStrictEqual(messages.at(-1), final))
        throw new Error("Completed native coder final has a foreign or changed admission lineage")
    }
    const evidence = await store.withStoreLock(async () => {
      await authorize?.()
      const current = await store.task(taskID)
      const owner = await store.records("runners").read(`${taskID}.json`)
      const input = await store.records(`admissions/${taskID}`).read(`${admission.id}.json`)
      if (!isDeepStrictEqual(current, task) || !isDeepStrictEqual(owner, observed.record) || !isDeepStrictEqual(input, admission))
        throw new Error("Task coder settlement changed during native verification")
      if (!isLocal(owner) && alive(owner.pid, owner.host, owner)) throw new Error("Original coder owner became live during settlement verification")
      if (conflict && (await activeConflictInput(store, current, input, { settled: true, step: conflictStep })).intent.digest !== conflict.intent.digest)
        throw new Error("Conflict repair authority changed during native verification")
      await drained()
      return { taskID, revision: task.revision, writeEpoch: task.writeEpoch, sessionID: task.sessionID,
        runnerToken: owner.token, admissionID: admission.id, admissionDigest: admission.digest, userID: admission.messageID, assistantID: admission.assistantID, checkedAt: now() }
    })
    if (!adoptCompleted || isLocal(observed.record)) return evidence
    await runner.adoptCompleted(evidence, { authorize })
    // The new driver must observe the exact closed input itself before any
    // conflict intent can use its new local owner token.
    return observeSettled(identity, taskID, conflictID, conflictStep, { authorize })
  }
  const verifySettled = (identity, taskID, settings) => observeSettled(identity, taskID, undefined, undefined, settings)
  const cleanup = async (identity, taskID, settings = {}) => {
    await requireCoordinator(identity, taskID)
    return cleanupTask(store, taskID, { ...settings, settled: async (actor) => {
      // Read-only cleanup observations have a short independent deadline.
      // They do not resume native work or extend any execution allowance.
      const call = async (operation, args) => {
        const controller = new AbortController()
        let timer
        try {
          return await Promise.race([Promise.resolve().then(() => options.client.session[operation]({ ...args, signal: controller.signal })), new Promise((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error("Native cleanup observation timed out")) }, 2000)
          })])
        } finally { clearTimeout(timer) }
      }
      const [status, response] = await Promise.all([
        call("status", { query: { directory: actor.directory } }),
        call("messages", { path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 1 } }),
      ])
      const final = Array.isArray(response?.data) && response.data.length === 1 ? response.data[0] : undefined
      const info = final?.info
      if (!actor.sessionID || status?.error || !status?.data || typeof status.data !== "object" || Array.isArray(status.data)
        || Object.hasOwn(status.data, actor.sessionID) && status.data[actor.sessionID]?.type !== "idle"
        || response?.error || !info || info.id !== actor.input.assistantID || info.role !== "assistant" || info.agent !== actor.agent
        || info.sessionID !== actor.sessionID || `${info.providerID}/${info.modelID}` !== actor.model
        || !transcript.isFinished(info)
        || !Array.isArray(final.parts) || final.parts.some((part) => part.type === "tool" && ["pending", "running"].includes(part.state?.status)))
        throw new Error(`${actor.id}: original native engine is not idle with its exact completed final`)
      const rootID = actor.nativeRootID ?? actor.input.messageID
      if (info.parentID !== rootID) {
        const roots = new Set([rootID])
        const messages = await storedTranscript({ actor, roots, client: { session: { messages: (args) => call("messages", args) } } })
        if (admittedRoot(messages, info.parentID, roots) !== rootID
          || compactionUser(messages.find((message) => message.info.id === info.parentID)) || !isDeepStrictEqual(messages.at(-1), final))
          throw new Error("Cleanup native final has a foreign or changed admission lineage")
      }
    } })
  }
  const verifyConflictSettled = async (identity, operationID, { step, adoptCompleted = false, authorize } = {}) => {
    const source = await readConflictIntent(store, operationID, { settled: true, step })
    return observeSettled(identity, source.task.id, operationID, step, { adoptCompleted, authorize })
  }
  // Historical completion is read-only evidence, never ownership of a native
  // reviewer. A dead process alone cannot prove its engine or tools stopped.
  const verifyReviewSettled = async (identity, taskID) => {
    await requireCoordinator(identity, taskID)
    const task = await store.task(taskID)
    const execution = createReviewExecution(store)
    const sourceReviewID = task.approvalID ? (await readTaskApproval(store, task)).review.id : task.reviewID
    const observed = await execution.inspect(sourceReviewID)
    const { review, record, input } = observed
    if (!["ready", "integrating"].includes(task.state) || record?.status !== "idle" || record.stopOnly
      || !isLocal(record) && alive(record.pid, record.host, record) || record.nativeStop && record.nativeStop.status !== "confirmed"
      || !review.sessionID || input?.status !== "completed" || input.stage !== "frozen" || !input.assistantID)
      throw new Error("Original native reviewer has not settled and released ownership")
    const deadline = Math.min(task.deadlineAt, now() + 2000)
    if (deadline <= now()) throw new Error("Review settlement deadline exceeded")
    const [status, latest] = await Promise.all([
      nativeCall(task, "status", { query: { directory: review.directory } }, deadline),
      nativeCall(task, "messages", { path: { id: review.sessionID }, query: { directory: review.directory, limit: 1 } }, deadline),
    ])
    const final = Array.isArray(latest?.data) && latest.data.length === 1 ? latest.data[0] : undefined
    const info = final?.info
    if (status?.error || !status?.data || typeof status.data !== "object" || Array.isArray(status.data)
      || Object.hasOwn(status.data, review.sessionID) && status.data[review.sessionID]?.type !== "idle"
      || latest?.error || !info || info.id !== input.assistantID || info.role !== "assistant" || info.agent !== review.reviewer.agent
      || info.sessionID !== review.sessionID || `${info.providerID}/${info.modelID}` !== review.reviewer.snapshot.model.reference
      || !transcript.isFinished(info)
      || !Array.isArray(final.parts) || final.parts.some((part) => part.type === "tool" && ["pending", "running"].includes(part.state?.status)))
      throw new Error("Original native reviewer engine is not idle with its exact completed final")
    const rootID = observed.reminder?.status === "bound" ? observed.reminder.messageID : input.messageID
    if (info.parentID !== rootID) {
      const actor = { sessionID: review.sessionID, directory: review.directory }
      const roots = new Set([rootID])
      const messages = await storedTranscript({ actor, roots, client: { session: { messages: (args) => nativeCall(task, "messages", args, deadline) } } })
      if (admittedRoot(messages, info.parentID, roots) !== rootID
        || compactionUser(messages.find((message) => message.info.id === info.parentID)) || !isDeepStrictEqual(messages.at(-1), final))
        throw new Error("Completed native reviewer final has a foreign or changed admission lineage")
    }
    const current = await execution.inspect(review.id)
    return store.withStoreLock(async () => {
      const saved = await store.records("review-inputs").read(`${review.id}.json`)
      const frozen = saved && { ...saved, dispatchedAt: saved.dispatchedAt === undefined ? saved.createdAt : saved.dispatchedAt }
      if (now() >= task.deadlineAt || !isDeepStrictEqual(await store.task(taskID), task) || !isDeepStrictEqual(current, observed)
        || !isDeepStrictEqual(await store.records("review-runners").read(`${review.id}.json`), observed.record)
        || !isDeepStrictEqual(frozen, input)
        || !isLocal(current.record) && alive(current.record.pid, current.record.host, current.record))
        throw new Error("Native reviewer settlement changed during verification")
      return observed
    })
  }
  const state = async (id, change) => store.withStoreLock(async (transaction) => {
    const task = await transaction.task(id)
    if (["merged", "cancelled", "timed-out", "rejected", "failed"].includes(task.state)) return task
    return transaction.transition(id, { revision: task.revision, state: task.state, ...change })
  })
  // A step of a coder's turn, bounded by its own limit and the task's time limit (none before its
  // coder session is bound); its task's stop ends it at once.
  const boundedStep = async (task, label, action, limit = options.hookTimeoutMs ?? 15000) => {
    const controller = new AbortController()
    const operation = taskOperations.get(task.id)
    const signal = operation ? AbortSignal.any([controller.signal, operation.controller.signal]) : controller.signal
    const deadline = task.deadlineAt ?? Infinity
    const expiresAt = Math.min(deadline, now() + limit)
    let timer
    try {
      return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return action(signal) }), ...(operation ? [operation.stopped.promise] : []), new Promise((_, reject) => {
        const expire = () => {
          const at = now()
          const remaining = expiresAt - at
          // A timer may wake before the absolute clock reaches the bound it selected.
          if (remaining > 0) {
            timer = setTimeout(expire, Math.min(2147483647, remaining))
            return
          }
          const frozen = at >= deadline
          const error = new Error(!frozen ? `NurelCode's ${label} step for task ${task.id} took longer than its ${Math.round(limit / 1000)} s bound, its own limit and not a task limit. Next: resume the task with workflow_task_resume; if it stops here again, tell the user.`
            : `${taskLimitText(task)} It stopped in its ${label} step.`)
          error.frozenDeadline = frozen
          controller.abort(error)
          reject(error)
        }
        timer = setTimeout(expire, Math.max(1, Math.min(2147483647, expiresAt - now())))
      })])
    } finally { clearTimeout(timer) }
  }
  // Whether the runtime reports the task's coder session idle, read through the engine facade
  // (src/engine/README.md sessionStates): only its validated status read may establish idle for a
  // session the runtime's list omits; a failed, refused or malformed read confirms nothing.
  const sessionIdle = (task) => sessionStates({ session: { status: (args) => nativeCall(task, "status", args, now() + 2000) } }, [task.sessionID], { directory: task.worktree })
    .then((states) => states[task.sessionID] === "idle", () => false)
  const abortAndConfirm = async (task, ticket, detail = "Task deadline elapsed; aborting the native loop") => {
    unconfirmedStops.add(task.id)
    await runner.markStop(ticket, { status: "requested", detail })
    const aborted = await nativeCall(task, "abort", { path: { id: task.sessionID }, query: { directory: task.worktree } }, now() + 5000)
      .then((response) => response.error ? "Native abort request failed" : null, (error) => error.message)
    const confirmed = await sessionIdle(task)
    await runner.markStop(ticket, { status: confirmed ? "confirmed" : "unconfirmed", detail: confirmed
      ? "Native loop is idle; inference completion remains governed by its generation lease"
      : (aborted ?? "Native loop has not confirmed idle; runner ownership retained").slice(0, 1000) })
    if (confirmed) unconfirmedStops.delete(task.id)
    return confirmed
  }
  const nativeCall = async (task, operation, args, deadline, ticket) => {
    const controller = new AbortController()
    // Abort/status are cleanup operations and must remain callable after the
    // task's ordinary SDK calls have been cancelled.
    const active = ["abort", "status"].includes(operation) ? undefined : taskOperations.get(task.id)
    const signal = AbortSignal.any([controller.signal, active?.controller.signal, args.signal].filter(Boolean))
    const timeout = Promise.withResolvers()
    const waiting = { expired: false, timer: undefined, done: false, looked: false }
    const started = now()
    const timeoutAt = Math.min(deadline, started + (operation === "prompt" ? 2147483647 : options.nativeTimeoutMs ?? 30000))
    // A prompt's bound is its task's deadline, read again when it comes: a pause's credit moves it
    // later (src/team-pause.js), and one that passes while the team pauses waits for the resume,
    // whose credit decides it.
    const lookAgain = async () => {
      const [current, pause] = await Promise.all([store.task(task.id), readTeamPause(store)]).catch(() => [])
      if (waiting.done) return
      const due = pause ? now() + 1000 : current?.deadlineAt
      if (due > now()) {
        waiting.timer = setTimeout(expire, Math.min(2147483647, due - now()))
        return
      }
      waiting.looked = true
      expire()
    }
    const expire = () => {
      // A timer may wake before its absolute bound. Rejecting then would treat a
      // frozen prompt deadline as a retryable interruption and skip its abort.
      const at = now()
      const remaining = timeoutAt - at
      if (remaining > 0) {
        waiting.timer = setTimeout(expire, Math.min(2147483647, remaining))
        return
      }
      if (operation === "prompt" && !waiting.looked) {
        void lookAgain().catch(() => undefined)
        return
      }
      waiting.expired = true
      // An observation/cleanup cap is not the frozen execution deadline. A
      // slow settlement probe must refuse evidence without expiring the task.
      const frozen = at >= (task.deadlineAt ?? Infinity)
      const error = new Error(!frozen ? waitText(operation, timeoutAt - started) : taskLimitText(task))
      error.frozenDeadline = frozen
      controller.abort(error)
      void (async () => {
        // A coder still working at its time limit is stopped first, so its work can be saved.
        if (frozen && operation === "prompt" && ticket && task.sessionID) {
          const saved = await abortAndConfirm(task, ticket) ? await saveWork(task, "time limit", { ticket }) : undefined
          error.message = taskLimitText(task, saved)
          await state(task.id, { state: "timed-out", phase: "ended", lastError: error.message }).catch(() => {})
          return
        }
        if (error.frozenDeadline && operation !== "create")
          await state(task.id, { state: "timed-out", phase: "ended", lastError: error.message }).catch(() => {})
        if (ticket && task.sessionID && error.frozenDeadline && operation !== "abort") await abortAndConfirm(task, ticket)
      })().then(() => timeout.reject(error), (cleanup) => { error.message += ` Stopping its coder failed: ${cleanup.message}`; timeout.reject(error) })
    }
    waiting.timer = setTimeout(expire, Math.max(1, Math.min(2147483647, timeoutAt - now())))
    try {
      const request = Promise.resolve().then(() => { signal.throwIfAborted(); return options.client.session[operation]({ ...args, signal }) })
        .then((result) => waiting.expired ? timeout.promise : result, (error) => { if (waiting.expired) return timeout.promise; throw error })
      return await Promise.race([request, timeout.promise, ...(active ? [active.stopped.promise] : [])])
    } finally {
      waiting.done = true
      clearTimeout(waiting.timer)
    }
  }
  const stored = (task, limit = 1) => nativeCall(task, "messages", { path: { id: task.sessionID }, query: { directory: task.worktree, limit } }, task.deadlineAt ?? now() + 30000).then((response) => {
    if (response.error || !Array.isArray(response.data)) throw new Error("Cannot verify the stored native task transcript")
    return response.data
  })
  // A task's frozen system: its original admission's, which fixes and later turns keep, or before
  // its first admission the one that admission freezes. It is its coder's whole system prompt
  // (writerConfig's prompt): a coder's turns carry no system of their own.
  const system = async (task) => {
    const original = await runner.originalAdmission(task.id)
    if (original) return original.payload.system
    return options.systemFor ? options.systemFor(task) : writerSystem(task)
  }
  const freezeNotes = async (ticket, task, admission) => {
    if (admission.stage === "frozen") return admission
    // A research task has its own read-only prompt. Build, submission,
    // tier and scratch notes would direct it toward unavailable tools.
    if (task.snapshot.goal?.swarm?.question) return runner.freeze(ticket, admission.id, [])
    const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
    const notes = []
    // Hook snapshots are frozen inside the durable payload before native work.
    // A retry reads that payload and never samples newer mailbox contents.
    for (const callback of admissionHooks(store.workspace)) {
      const note = await boundedStep(task, "admission hook", (signal) => callback(actor, { id: admission.id, kind: admission.payload.kind }, { signal }))
      if (note !== undefined && (typeof note !== "string" || note.length > TASK_NOTE_LIMIT))
        throw new Error(`Invalid bounded team admission note (${typeof note === "string" ? `${note.length} characters, over ${TASK_NOTE_LIMIT}` : "not text"})`)
      if (note) notes.push(note)
    }
    return runner.freeze(ticket, admission.id, notes)
  }
  // The coder's stored transcript, for progress evidence at a checkpoint.
  const transcriptOf = async (task) => {
    const response = await nativeCall(task, "messages", { path: { id: task.sessionID }, query: { directory: task.worktree } }, now() + 15000)
    if (response.error || !Array.isArray(response.data)) throw new Error("Cannot read the coder's stored transcript")
    return response.data
  }
  // NurelCode's own commit of a stopped coder's uncommitted work (team-worktree.js commitWork), once
  // the tools that could still write have ended: at its time limit, main's stop, its time window,
  // a budget NurelCode stopped continuing it at, or its cancellation. With nothing to commit it
  // makes no commit. Resolves what commitWork did, or { error }.
  // message replaces the stop's own words; milestone: false keeps a save out of the coder's milestones
  // (a bank is preservation); ready(), after the tools drained and before Git commits, may refuse it.
  const saveWork = async (task, why, { ticket, allowEnded = false, writeEpoch = task.writeEpoch, message: wording, milestone = true, ready } = {}) => {
    if (!ticket) return { skipped: true, error: "automatic worktree save requires writer ownership" }
    const initial = await runner.checkSave(ticket, { allowEnded }).catch((error) => error)
    if (initial instanceof Error) return { skipped: true, error: initial.message }
    const until = now() + 20000
    // A tool call that may still write keeps the save waiting; one from an earlier boot of this machine
    // has ended with all it started (src/team-cleanup.js runningClaims). The wait is for a call whose
    // process still runs: one whose process ended may have left a command running, which nothing but a
    // restart shows ended, so the save says so at once.
    const witness = bootWitness(store)
    for (;;) {
      const running = await runningClaims(store, initial.task, { witness, writes: true }).catch((error) => error)
      if (Array.isArray(running) && !running.length) break
      const waiting = running instanceof Error || running.some((item) => alive(item.claim.pid, item.claim.host, item.claim))
      if (now() >= until || !waiting) return { error: running instanceof Error
        ? `a tool call's claim could not be read (${running.message.slice(0, 200)}), so NurelCode cannot tell that call ended` : claimWait(running) }
      await timers.setTimeout(250)
    }
    const checked = await runner.checkSave(ticket, { allowEnded }).catch((error) => error)
    if (checked instanceof Error) return { skipped: true, error: checked.message }
    const current = checked.task
    if (!allowEnded && ticket.saveOnly && !["running", "fixing"].includes(current.state)) return { skipped: true, error: `task is ${current.state}` }
    if (current.worktree !== task.worktree || current.branch !== task.branch || current.writeEpoch !== writeEpoch
      || await realpath(current.worktree).catch(() => undefined) !== current.worktree)
      return { skipped: true, error: "task worktree identity or write epoch changed before saving" }
    if (ready && !await ready(current)) return { skipped: true }
    const message = wording ?? `WIP: ${current.agent}'s uncommitted work, saved by NurelCode when task ${current.id} stopped at its ${why}`
    // Never a dependency folder or a file that may hold credentials (src/team-submission.js).
    const saved = await commitWork(store.workspace, current, message, { hold: heldFromWip }).catch((error) => ({ error: error.message }))
    if (saved.commit && milestone) await recordMilestone(store, current, { commit: saved.commit, message, files: saved.files, by: "nurelcode" }).catch(() => undefined)
    return saved
  }
  // During a coder's turn, its time window's end is a checkpoint (src/team-budget.js): a coder that
  // made progress gets a fresh window and goes on; one that did not is stopped here, and the job
  // saves its work (stopAtDeadline). Returns what stops watching.
  const watchWindow = (task, ticket, operation) => {
    const watch = { timer: undefined, stopped: false }
    const arm = async () => {
      const window = (await readWindow(task))
      if (watch.stopped || !window) return
      watch.timer = setTimeout(() => void check().catch(() => { if (!watch.stopped) watch.timer = setTimeout(() => void check().catch(() => undefined), 5000) }),
        Math.max(0, Math.min(2147483647, window.endsAt - now())))
    }
    const check = async () => {
      if (watch.stopped) return
      // A pausing or paused team neither extends nor stops a coder: the pause winds it down, and
      // its resume gives the window the paused time back (src/team-pause.js).
      const pause = await readTeamPause(store)
      if (pause && pause.state !== "resuming") {
        watch.timer = setTimeout(() => void check().catch(() => undefined), 5000)
        return
      }
      // The user's continuation ceiling as it reads now, so one lowered mid-task applies at this window's end.
      const decision = await windowCheckpoint({ store, messages: () => transcriptOf(task), ...await readCeiling() }, await store.task(task.id))
      if (watch.stopped) return
      if (decision.action === "extend") return arm()
      operation.stop = { ...decision, kind: "deadline" }
      await abortAndConfirm(task, ticket, `Its time window ended (${decision.reason}); NurelCode stops the coder and saves its work`)
      // The turn's own request may never answer (a hung runtime): it is let go here, as a cancel does.
      const error = new Error(`Its time window ended (${decision.reason})`)
      operation.controller.abort(error)
      operation.stopped.reject(error)
    }
    void arm().catch(() => undefined)
    return () => { watch.stopped = true; clearTimeout(watch.timer) }
  }
  const readWindow = async (task) => (await store.records("budgets").read(`${task.id}.json`).catch(() => undefined))?.window
  // A turn whose open model request is past the bound that request itself is held to, or that between
  // its requests shows neither model output nor tool activity, and waits for no lane, for team
  // stallMinutes, is stalled (src/team-watch.js turnStall): it is stopped here and resumed
  // (resumeStalled), as an interrupted turn is, never ended. A pausing or paused team is never stalled. A look that comes more than a
  // period late comes after this process itself stopped (its thread blocked, or the machine asleep),
  // with whatever the coder's server sent meanwhile still unread: that quiet is the process's, not the
  // coder's, so it counts from that look on (2026-11-04: a ten-minute freeze of the runtime's thread
  // stopped a working coder at the first look after it).
  const watchStall = async (task, ticket, operation) => {
    const minutes = (await registry().catch(() => undefined))?.team?.stallMinutes ?? BUDGET_DEFAULTS.stallMinutes
    const period = Math.max(250, Math.min(30000, Math.floor(minutes * 60000 / 4)))
    const watch = { ended: false, unconfirmed: 0 }
    turnStarted(task.id)
    // The last look, by this process's own clock, as the coder's quiet is measured (src/team-watch.js).
    const looked = { at: performance.now() }
    const letGo = () => {
      clearInterval(timer)
      const error = new Error("Stalled turn")
      operation.controller.abort(error)
      operation.stopped.reject(error)
    }
    const timer = setInterval(() => void (async () => {
      if (operation.stop || operation.stalled) return
      const pause = await readTeamPause(store)
      const late = performance.now() - looked.at > 2 * period
      looked.at = performance.now()
      if (late || pause && pause.state !== "resuming") return turnStarted(task.id)
      const why = turnStall(task.id, task.sessionID, minutes)
      if (!why) return
      // Set before the abort, so a prompt the abort ends reads as this stall's.
      operation.stalled = { minutes, why }
      // The turn is let go only once the runtime confirms its loop idle, given confirmIdle's moment to wind down.
      if (await abortAndConfirm(task, ticket, `Stalled turn: ${why}; NurelCode resumes it`) || await confirmIdle(task.id, ticket)) return letGo()
      // A runtime that confirms none of STOP_TRIES stops of this turn is hung: the turn is let go with
      // its stop kept unconfirmed, so its claim stays and no second prompt joins it. The task reads
      // interrupted, and a resume goes on once the runtime reports the loop idle (execute).
      if (++watch.unconfirmed >= (options.stopTries ?? STOP_TRIES) && !watch.ended && !operation.cancelling) {
        operation.stalled = { minutes, why: `${why}, and the runtime confirmed none of NurelCode's ${watch.unconfirmed} stops of that turn` }
        await logTeam(store.directory, { type: "note", task: task.id, from: "root",
          detail: `${task.agent}'s turn showed ${why} and the runtime confirmed none of ${watch.unconfirmed} stops, so NurelCode let the turn go; it is resumed once the runtime reports it idle` }).catch(() => undefined)
        return letGo()
      }
      // The runtime still runs the turn, so it was not stopped. Unless the turn ended or another stop
      // began meanwhile, it stays this turn's: its stop is withdrawn, its quiet counts afresh, and the
      // stall counts toward main's notice as a resumed one does (resumeStalled).
      if (watch.ended || operation.stop || operation.cancelling) return
      const detail = (await runner.inspect(task.id)).record?.nativeStop?.detail ?? "no stop evidence"
      await runner.withdrawStop(ticket)
      unconfirmedStops.delete(task.id)
      operation.stalled = undefined
      turnStarted(task.id)
      await logTeam(store.directory, { type: "note", task: task.id, from: "root",
        detail: `${task.agent}'s turn showed ${why}, but the runtime did not confirm NurelCode's stop (${detail}), so the turn goes on and NurelCode watches it` }).catch(() => undefined)
      const count = noteStall(task.id)
      if (count >= 2) await escalate(store, task, { kind: "stalled", key: `${task.revision}:${count}`,
        evidence: `${count} stalls in a row showed ${why}; the runtime did not confirm NurelCode's last stop, so that turn goes on, watched` }).catch(() => undefined)
    })().catch(() => undefined), period)
    return () => { watch.ended = true; clearInterval(timer) }
  }
  // A stalled turn is resumed at once, as an interrupted one is; main hears of it only when it
  // stalls again, and after STALL_RESUMES in a row without progress the task waits for main.
  // The root resumes an interrupted task too, and may start the turn first: the task is then that
  // turn's, so what this resume leaves main is recorded only against the task as its stall left it.
  const resumeStalled = async (taskID, stall) => {
    const count = noteStall(taskID)
    const task = await store.task(taskID)
    const leave = async (lastError) => {
      const left = await store.withStoreLock(async (transaction) => {
        const current = await transaction.task(taskID)
        if (current.revision !== task.revision || !["running", "fixing"].includes(current.state)) return false
        await transaction.transition(taskID, { revision: current.revision, state: current.state, phase: "interrupted", lastError })
        return true
      })
      if (left) return failureNotice(taskID)
    }
    if (count >= 2) await escalate(store, task, { kind: "stalled", key: `${task.revision}:${count}`, evidence: `${count} turns in a row showed ${stall.why}; NurelCode resumed each` }).catch(() => undefined)
    if (count > STALL_RESUMES) return leave(`Stalled repeatedly: ${count} turns in a row showed ${stall.why}, so NurelCode stopped resuming it. Next: check its server with workflow_agents_status, then workflow_task_resume; or cancel it with workflow_task_cancel.`)
    await timers.setTimeout(1000)
    const resumed = await execute(taskID, { resumeOnly: true })
    if (resumed?.started !== false || resumed.running) return resumed
    // A turn NurelCode could not resume is main's: it hears why, and how to go on.
    return leave(`Stalled turn not resumed: ${stall.why}, and NurelCode could not resume it (${resumed.reason}). Next: workflow_task_status shows where it stands; resume it with workflow_task_resume, or cancel it with workflow_task_cancel.`)
  }
  // A turn the model behind a nurel gateway failed (src/model-outage.js) is no failure of the coder's:
  // its admitted input is prompted again once the model serves, as a stalled turn is resumed, so the
  // coder goes on from its last step, told which calls of the lost reply ran. Nobody is asked to send
  // anything; main hears only of a long outage (noteLongOutage). While it waits, its card says so, its
  // quiet is no stall, and a stop, a cancel or the user's team pause still ends the wait (a pause leaves
  // the turn interrupted, for the pause's resume to continue); the pause an outage brings on does not.
  // Resolves the first response no outage ended.
  const outlast = async (task, ticket, operation, prompt, messageID) => {
    const signal = operation.controller.signal
    const providers = (await registry().catch(() => undefined))?.providers
    const model = outageModel(task.snapshot.model.reference, providers?.[task.snapshot.model.providerID] ?? task.snapshot.model.provider)
    const records = store.records("outages")
    const env = options.env ?? process.env
    const lost = []
    try {
      for (let response = await prompt(messageID); ; response = await prompt((await runner.check(ticket)).admission?.messageID ?? messageID)) {
        const outage = !response.error && response.data?.info ? replyOutage(response.data.info) : undefined
        if (!outage || signal.aborted) return response
        lost.push(...hiddenCalls([response.data]))
        const wait = outageFailed(task.sessionID, model, outage, { agent: task.agent, taskID: task.id, title: task.title, coordinator: task.coordinator.sessionID }, env)
        const since = outageSince(model.reference) ?? wait.since
        const waiting = Symbol("outage")
        // The watchdog must see the wait before any outage metadata is published, and until its
        // removal finishes. Registry and filesystem IO can outlast an already quiet turn's budget.
        noteActivity(task.id, "waiting", waiting)
        try {
          await records.write(`${task.id}.json`, { version: 1, taskID: task.id, pid: process.pid, host: HOST, model: model.reference, name: model.name, since,
            tries: wait.tries, next: wait.next, kind: outage.kind, code: outage.code ?? null, ...outage.engine ? { engine: outage.engine } : {} })
          if (wait.tries === 1 || wait.repeated) await logTeam(store.directory, { type: "note", task: task.id, from: "root",
            detail: wait.repeated ? `${model.name} stopped sending mid-reply again while ${outage.point ?? "thinking"} in ${task.agent}'s turn; NurelCode stopped it and asks ${task.agent} to do it in smaller parts`
              : outage.kind === "unanswered" ? `No gateway reply for ${task.agent} on ${model.name}. Delivery is unconfirmed.`
              : `${model.name} failed ${task.agent}'s turn (${outage.code ?? outage.kind}); NurelCode continues it once ${model.name} serves again` }).catch(() => undefined)
          await noteLongOutage(store, waitingOn(model.reference), since, { registry: await registry().catch(() => undefined) }).catch(() => undefined)
          // A gateway that cannot be reached holds the next try without failing it, for as long as it
          // stays away: main still hears once of an outage past OUTAGE.noticeMs.
          const notice = { told: false }
          const ended = await waitForModel(task.sessionID, { signal, env, stop: async () => {
            if (!notice.told && now() - since >= OUTAGE.noticeMs) {
              notice.told = true
              await noteLongOutage(store, waitingOn(model.reference), since, { registry: await registry().catch(() => undefined) }).catch(() => undefined)
            }
            // An outage's own pause leaves the wait alone (src/team-pause.js): its next try waits for the
            // resume in the transport. The user's pause stops it.
            const pause = await readTeamPause(store).catch(() => undefined)
            return Boolean(pause && pause.state !== "resuming" && pause.by !== "auto")
          } })
          if (ended === "stopped") throw new Error(`The team paused while ${task.agent} was ${waitingText(model.name, since, outage)}; the team's resume continues its turn.`)
          noteHiddenCalls(task.sessionID, lost)
        } finally {
          await records.remove(`${task.id}.json`).catch(() => undefined)
          noteActivity(task.id, "dropped", waiting)
        }
      }
    } finally {
      outageCleared(task.sessionID)
    }
  }
  // A coder stopped at its time window or by main: once its loop is idle, its uncommitted work is
  // committed, and the task is stopped (resumable), with one notice to main for a window's stop;
  // at its time limit the task ends.
  const stopAtDeadline = async (taskID, ticket, stop) => {
    const idle = await confirmIdle(taskID, ticket)
    const task = await store.task(taskID)
    const saved = idle ? await saveWork(task, stop.kind === "main" ? "main's stop" : "time window", { ticket }) : { error: "its coder had not confirmed it stopped" }
    if (stop.kind === "main") return stopped(task, stop.reason, saved)
    // A window's stop names the ceiling its end held the task to (stop.ceiling).
    const text = deadlineStopText(task, stop, saved, stop.ceiling)
    // At its time limit the task ends, and the failure notice carries this text; otherwise it waits to be resumed.
    const ended = stop.reason === "task-limit"
    await state(taskID, ended ? { state: "timed-out", phase: "ended", lastError: text } : { phase: "stopped", lastError: text })
    if (!ended) await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: `Automatic team notice: ${text}` }, {
      noticeTask: taskID, deliveryKey: createHash("sha256").update(`deadline-stop:${taskID}:${stop.window.start}`).digest("hex"),
      beforeSend: async () => (await store.task(taskID)).phase === "stopped",
    }).catch((error) => store.records("failure-notice-errors").write(`${taskID}.json`, { taskID, at: now(), detail: error.message.slice(0, 2000) }).catch(() => {}))
    return { error: text, stopped: !ended }
  }
  // A loop NurelCode aborted may take a moment to go idle: its stop is confirmed once it does,
  // within 10 s (or `within`). Resolves whether the stop is confirmed.
  const confirmIdle = async (taskID, ticket, within = 10000) => {
    const until = now() + within
    for (;;) {
      const record = (await runner.inspect(taskID)).record
      if (!record?.nativeStop || record.nativeStop.status === "confirmed") break
      if (await sessionIdle(await store.task(taskID))) {
        await runner.markStop(ticket, { status: "confirmed", detail: "Native loop is idle after its stop" })
        unconfirmedStops.delete(taskID)
        break
      }
      if (now() >= until) break
      await timers.setTimeout(500)
    }
    return (await runner.inspect(taskID)).record?.nativeStop?.status === "confirmed"
  }
  // Main's stop: the task waits, resumable, its work saved; the budget record says why.
  const stopped = async (task, reason, saved) => {
    const text = `Stopped by main (${reason}). ${savedText(task, saved)} It is stopped, not ended; its work stays on branch ${task.branch}. Next: workflow_task_resume continues it; workflow_task_cancel ends it.`
    await stopRecord(store, task, { kind: "main", reason, at: now() }).catch(() => undefined)
    await state(task.id, { phase: "stopped", lastError: text })
    return { error: text, stopped: true, saved }
  }
  // A task whose deadline came from the old default, not the user, works on without it.
  const liftDefault = async (task) => informationalDeadline(task.snapshot) && Number.isSafeInteger(task.deadlineAt)
    && task.deadlineAt - (task.startedAt ?? task.createdAt) < NO_TIME_LIMIT_MS ? store.liftDeadline(task.id, { revision: task.revision }).catch(() => task) : task
  const bindNativeSession = async (ticket, task) => {
    if (task.sessionID) return task
    const intent = await runner.sessionIntent(ticket)
    await state(task.id, { phase: "creating-session" })
    // Before its session is bound a task has no time limit: each call has only its own bound.
    const listed = await nativeCall(task, "list", { query: { directory: task.worktree, search: intent.title, limit: 10 } }, Infinity)
    if (listed.error || !Array.isArray(listed.data) || listed.data.length >= 10) throw new Error("Cannot reconcile the task's native session creation intent")
    const matches = listed.data.filter((item) => item.title === intent.title && item.parentID === intent.parentID && item.directory === intent.directory)
    if (matches.length > 1) throw new Error("Ambiguous native task session creation; reconcile before resuming")
    const creations = store.records("native-creation")
    const previous = await creations.read(`${task.id}.json`)
    if (previous && (previous.version !== 1 || previous.taskID !== task.id || JSON.stringify(previous.intent) !== JSON.stringify(intent)
      || !["unconfirmed", "confirmed", "failed"].includes(previous.status) || previous.status === "confirmed" && typeof previous.sessionID !== "string"))
      throw new Error("Damaged native session creation attempt")
    // An unconfirmed create with no matching child is settled, and may be sent again, once nothing can
    // still answer it: the runtime that served it ran inside a process that has since ended, or it is
    // older than CREATE_SETTLE_MS. Until then a late child is adopted, never doubled.
    const settled = previous?.status === "unconfirmed" && (Number.isSafeInteger(previous.pid) && !isLocal(previous) && !alive(previous.pid, previous.host, previous)
      || now() - previous.at >= (options.createSettleMs ?? CREATE_SETTLE_MS))
    if (!matches.length && previous && previous.status !== "failed" && !settled) throw new Error(`Native session creation remains unconfirmed; no matching child exists yet, so another create was not sent. Next: workflow_task_resume adopts the session if the runtime created it after all; otherwise workflow_task_cancel ends this task, and a new one with continue_from: "${task.id}" starts in a fresh session.`)
    if (!matches.length && settled) await logTeam(store.directory, { type: "note", task: task.id, from: "root",
      detail: `${task.agent}'s session create was never confirmed and no such session exists, so NurelCode creates it again` }).catch(() => undefined)
    const permission = !matches.length && options.permissionFor ? await boundedStep(task, "permission planning", () => options.permissionFor(task))
      : [{ permission: "*", pattern: "*", action: "deny" }]
    let selected = matches[0]
    if (!selected) {
      await runner.check(ticket)
      const attempt = { version: 1, taskID: task.id, intent, status: "unconfirmed", at: now(), pid: process.pid, host: HOST, ...processMark() }
      await store.withStoreLock(() => previous ? creations.write(`${task.id}.json`, attempt) : creations.publish(`${task.id}.json`, attempt))
      try {
        const response = await nativeCall(task, "create", { query: { directory: intent.directory }, body: { title: intent.title, parentID: intent.parentID, permission } }, Infinity)
        if (response.error) {
          const error = new Error("Native session creation was refused")
          error.status = response.response?.status ?? response.error.status
          throw error
        }
        selected = response.data
      } catch (error) {
        // A server error can follow persistence. Only known pre-write refusals
        // and pre-connect failures permit another create; timeouts stay unknown.
        const definite = [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(error.status)
          || ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"].includes(error.code ?? error.cause?.code)
        if (definite) await store.withStoreLock(() => creations.write(`${task.id}.json`, { ...attempt, status: "failed", detail: error.message.slice(0, 1000) }))
        throw error
      }
    }
    if (!selected?.id || selected.directory !== intent.directory || selected.parentID !== intent.parentID) throw new Error("Native task session creation did not return the expected identity")
    if (previous?.status === "confirmed" && selected.id !== previous.sessionID) throw new Error("Native creation intent resolved to a different child")
    await store.withStoreLock(() => creations.write(`${task.id}.json`, { version: 1, taskID: task.id, intent, status: "confirmed", sessionID: selected.id, confirmedAt: now() }))
    const latest = await store.task(task.id)
    return store.bindSession(task.id, { revision: latest.revision, sessionID: selected.id })
  }
  const execute = async (taskID, request = {}) => {
    if (shutdown.operation) return { started: false, reason: "NurelCode is stopping; resume this task after restarting" }
    // A paused team starts no coder turn, except the wrap-up of a coder the pause asked to commit.
    const pause = await readTeamPause(store)
    if (pauseHolds(pause, { role: "coder", taskID })) return { started: false, reason: pausedRefusal(pause, "its coder starts no turn") }
    await retrySaveRelease(taskID)
    const held = await runner.acquire(taskID, { authorize: request.authorize, beforeAcquire: request.beforeAcquire })
    // A turn this process runs needs no resume: its own watches supervise it.
    if (!held.acquired && executions.has(taskID)) return { started: false, running: true, reason: "its coder's turn is already running; NurelCode supervises it, so nothing was resumed" }
    // A claim this process kept only for a stop the runtime had not confirmed is given back once the
    // runtime reports the loop idle, as the turn's own end would have, and the resume goes on.
    if (!held.acquired && unconfirmedStops.has(taskID)) {
      const kept = { taskID, token: (await runner.inspect(taskID)).record.token }
      if (!await confirmIdle(taskID, kept, 0))
        return { started: false, reason: "its coder's last stop is not confirmed: the runtime still runs that turn, so no second prompt was sent. Next: resume it once that turn ends, or cancel it with workflow_task_cancel" }
      await runner.release(kept, { interrupted: true })
      return execute(taskID, request)
    }
    if (!held.acquired) return { started: false, reason: held.reason }
    const ticket = held.ticket
    if (shutdown.operation) {
      await runner.release(ticket, { interrupted: true })
      return { started: false, reason: "NurelCode is stopping; resume this task after restarting" }
    }
    try {
      const claimed = await runner.check(ticket)
      if (request.fix) {
        const intent = await fixes.inspect(taskID)
        if (!intent || intent.status !== "prepared" || intent.payload.admissionID !== request.fix || claimed.admission) {
          await runner.release(ticket, { interrupted: !!claimed.admission })
          return { started: false, pending: true, reason: "Fix input changed or an unfinished native input requires explicit resume" }
        }
      }
      if (request.conflict) {
        const source = await conflicts.inspect(taskID)
        if (source?.operation.id !== request.conflict || source.intent.status !== "prepared" || claimed.admission) {
          await runner.release(ticket, { interrupted: !!claimed.admission })
          return { started: false, pending: true, reason: "Conflict input changed or unfinished native work requires explicit resume" }
        }
      }
      if (request.kind === "mail" && !["running", "fixing"].includes(claimed.task.state)) {
        await runner.release(ticket)
        return { started: false, reason: "task is in review or testing; mail remains queued" }
      }
      if (request.wake) {
        if (claimed.admission && claimed.admission.status !== "completed" || claimed.record.nextSequence <= 1) {
          await runner.release(ticket, { interrupted: !!claimed.admission })
          return { started: false, reason: "unfinished input requires explicit resume" }
        }
        const pending = await wakes.pending(taskID)
        if (!pending) { await runner.release(ticket); return { started: false, reason: "mail already admitted or read" } }
        request = { ...request, text: pending.text }
      }
      // A completed input is never replayed; resume tells main the step that does go on (settled).
      if (request.resumeOnly && !claimed.admission && claimed.record.nextSequence > 1) {
        await runner.release(ticket)
        return { started: false, reason: "already settled" }
      }
      if (claimed.task.sessionID) {
        await requireSessionHere(store, claimed.task.sessionID, claimed.task.worktree, { client: options.client, taskID })
        const status = await nativeCall(claimed.task, "status", { query: { directory: claimed.task.worktree } }, claimed.task.deadlineAt ?? now() + 30000, ticket)
        if (status.error || !status.data || typeof status.data !== "object" || Array.isArray(status.data)) throw new Error("Cannot verify the interrupted native session status")
        if (status.data[claimed.task.sessionID] && status.data[claimed.task.sessionID].type !== "idle") {
          await runner.release(ticket, { interrupted: true })
          return { started: false, reason: "native session is still busy; no duplicate prompt was sent" }
        }
      }
    } catch (error) { await runner.release(ticket, { interrupted: true }).catch(() => {}); throw error }
    if (shutdown.operation) {
      await runner.release(ticket, { interrupted: true })
      return { started: false, reason: "NurelCode is stopping; resume this task after restarting" }
    }
    const operation = { controller: new AbortController(), stopped: Promise.withResolvers(), ticket }
    // Cancellation may occur while Git/bootstrap work is between SDK calls.
    // The rejection is consumed here even before a bounded operation races it.
    void operation.stopped.promise.catch(() => {})
    taskOperations.set(taskID, operation)
    const job = (async () => {
      let interrupted = true
      try {
        let task = await store.task(taskID)
        if (!task.sessionID) {
          await state(taskID, { phase: "creating-worktree" })
          await prepareTaskWorktree(store, task)
        }
        if (task.sessionID) {
          const source = await conflicts.inspect(taskID)
          if (source) await verifyConflictGit(store.workspace, task, source.receipt)
          if (!source) await verifyTaskWorktree(store.workspace, task)
        }
        // Bootstrap is recorded before any SDK call initializes the worktree's
        // Instance, including list/create. It never grants actor authority.
        if (options.bootstrap) await boundedStep(task, "bootstrap", (signal) => options.bootstrap(task, { signal }))
        if (!task.sessionID && !task.snapshot.goal?.swarm?.question) {
          if (task.snapshot.team.setup && !options.prepare) throw new Error("A configured worktree setup needs the broker's bounded setup runner")
          // The setup bounds its own command's run (src/team-setup.js); its wait for a machine slot has no bound.
          if (options.prepare) await boundedStep(task, "setup", (signal) => options.prepare(task, { signal }), Infinity)
          await salvage(task)
        }
        task = await bindNativeSession(ticket, await store.task(taskID))
        if (task.state === "queued") task = await state(taskID, { state: "running", phase: "executing" })
        if (["running", "fixing"].includes(task.state) && task.phase !== "executing") task = await state(taskID, { phase: "executing", lastError: null, ...(task.disposition ? { disposition: null } : {}) })
        const claimed = await runner.check(ticket)
        const unfinished = claimed.admission && claimed.admission.status !== "completed"
        const fix = request.fix ? await fixes.inspect(taskID) : undefined
        const conflict = request.conflict ? await conflicts.inspect(taskID) : undefined
        if (request.fix && (!fix || fix.status !== "prepared" || fix.payload.admissionID !== request.fix))
          throw new Error("Durable fix changed before native input admission")
        if (request.conflict && (conflict?.operation.id !== request.conflict || conflict.intent.status !== "prepared"))
          throw new Error("Durable conflict repair changed before native input admission")
        const planned = unfinished ? await runner.admit(ticket, { resume: true })
          : await runner.admit(ticket, { ...(fix ? { id: fix.payload.admissionID } : conflict ? { id: conflict.intent.payload.admissionID } : {}),
            kind: conflict ? "conflict" : fix ? "fix" : request.kind ?? "task", text: conflict?.intent.payload.text ?? fix?.payload.text ?? request.text ?? task.prompt,
            system: await boundedStep(task, "system planning", () => system(task)), planNotes: !conflict }, { authorize: request.authorize })
        if (planned.payload.kind === "conflict") {
          const source = await conflicts.inspect(taskID)
          if (source?.intent.payload.admissionID === planned.id && source.intent.status === "prepared") await conflicts.acknowledge(taskID, planned.id)
        }
        if (planned.payload.kind === "fix") {
          const intent = await fixes.inspect(taskID)
          if (intent?.payload.admissionID === planned.id && intent.status === "prepared") await fixes.acknowledge(taskID, planned.id)
        }
        const admission = await freezeNotes(ticket, task, planned)
        if (admission.payload.kind === "fix") await store.records("fix-errors").write(`${taskID}.json`, { taskID, at: now(), detail: null })
        if (admission.payload.kind === "mail" && admission.payload.parts[0].text.startsWith("[Team mail wake through "))
          await wakes.acknowledge(ticket, admission.id)
        if (admission.messageID) {
          const latest = (await stored(task)).at(-1)
          if (transcript.isFinished(latest?.info) && latest.info.agent === WRITER) {
            if (latest.info.sessionID !== task.sessionID || `${latest.info.providerID}/${latest.info.modelID}` !== task.snapshot.model.reference)
              throw new Error("Recovered coder response has a different session or frozen model")
            const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
            const root = await coderFinalEvidence({ runner, client: options.client }, actor, latest.info)
            if (root.admission.id !== admission.id) throw new Error("Recovered coder response differs from its admitted task input")
            const completed = await runner.complete(ticket, admission.id, { assistantID: latest.info.id, checkpoint: await finalCheckpoint(store, task, admission.id, latest.info.id) })
            interrupted = false
            await completionNotice(taskID, completed, { ticket })
            return { recovered: true, assistantID: latest.info.id }
          }
        }
        if (request.authorize) await store.withStoreLock(request.authorize)
        // The turn runs in the coder's time window, when the user set one: the open one, or a fresh
        // one (src/team-budget.js); a deadline the old default froze no longer applies. A stalled
        // turn is resumed (src/team-watch.js).
        task = await liftDefault(task)
        await openWindow(store, task).catch(() => undefined)
        const unwatchWindow = watchWindow(task, ticket, operation)
        const unwatchStall = await watchStall(task, ticket, operation)
        const unwatch = () => { unwatchWindow(); unwatchStall() }
        // Each prompt is bound by the task's deadline as it is then: a pause's credit moves it later.
        const prompt = async (messageID) => nativeCall(task, "prompt", { path: { id: task.sessionID }, query: { directory: admission.payload.directory }, body: {
          agent: WRITER, model: admission.payload.model, parts: admission.payload.parts, ...(messageID ? { messageID } : {}),
        } }, (await store.task(taskID).catch(() => task)).deadlineAt, ticket)
        const response = await outlast(task, ticket, operation, prompt, admission.messageID).finally(unwatch)
        // A reply cut off at a length limit is the turn's final, as a reviewer's is (team-review-input.js):
        // sent again, the same input returns that same reply. With no candidate it completes unsubmitted,
        // and the team reminds the coder once (team-reminders.js): one cut off while thinking, before it
        // did anything (true), to think briefly and act; one cut off after it wrote or called tools
        // ("partial"), to check what it did and go on in smaller steps.
        const empty = reasoningOnlyStop(response.data)
        const stalled = admission.payload.kind !== "conflict" && (empty || transcript.isCutOff(response.data?.info)) && !(await store.task(taskID)).candidate
          && (empty ? "reasoning" : stalledCutOff(response.data) || "partial")
        if (response.error || response.data?.info?.error || !response.data?.info?.id || !response.data.info.time?.completed || response.data.info.finish !== "stop" && !stalled) {
          // A summary NurelCode refused because an earlier failed one hides the turns before it
          // (src/summary-frames.js) ends this session for good: each resume is refused again before
          // any model sees it. The task is history blocked and goes on in a fresh session (recover).
          if (summaryRefused(response.data?.info) || summaryRefused((await stored(task).catch(() => [])).at(-1)?.info)) {
            const recovery = await store.records("history-recovery").read(`${taskID}.json`).catch(() => undefined)
            const recovered = recovery?.recovered ?? 0
            const error = new Error(blockedText(task, recovered >= HISTORY_RECOVERIES
              ? blockedAgain(recovery.from)
              : task.snapshot.team.merge === "auto" ? "NurelCode continues it in a fresh session by itself, once." : ""))
            error.disposition = { kind: "history-blocked", recovered }
            throw error
          }
          // The runtime's own reason tells the coordinator what stopped it; a limit NurelCode refused
          // a request for already names itself and its next step, in full.
          const reason = String(response.data?.info?.error?.data?.message ?? "")
          throw new Error(LIMIT_STOP.test(reason) ? reason : `Coding task did not reach a confirmed native final response; inspect or resume its stored admission${response.data?.info?.error ? `: ${transcript.errorMessage(response.data.info)}` : ""}`)
        }
        const bound = (await runner.check(ticket)).admission
        if (!bound || response.data.info.sessionID !== task.sessionID || `${response.data.info.providerID}/${response.data.info.modelID}` !== task.snapshot.model.reference)
          throw new Error("Native final response identity differs from the admitted task input")
        const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
        const root = await coderFinalEvidence({ runner, client: options.client }, actor, response.data.info, { cutOff: stalled })
        if (root.admission.id !== admission.id || root.rootID !== bound.messageID) throw new Error("Native final response lineage differs from the admitted task input")
        // A final that answers its turn's wrap-up is a budget checkpoint, which completionNotice continues.
        const completed = await runner.complete(ticket, admission.id, { assistantID: response.data.info.id, cutOff: stalled,
          checkpoint: await finalCheckpoint(store, task, admission.id, response.data.info.id) })
        interrupted = false
        await completionNotice(taskID, completed, { ticket })
        return { assistantID: response.data.info.id }
      } catch (error) {
        // The turn its time window stopped is saved and stopped there, not reported as interrupted.
        if (operation.stop && !error.frozenDeadline && !operation.cancelling) return await stopAtDeadline(taskID, ticket, operation.stop)
        // A stalled turn is NurelCode's to resume, not a failure to report (resumeStalled).
        if (operation.stalled && !error.frozenDeadline && !operation.cancelling) {
          await confirmIdle(taskID, ticket).catch(() => false)
          await state(taskID, { phase: "interrupted", lastError: `Stalled turn: ${operation.stalled.why}; NurelCode resumes it.` }).catch(() => {})
          return { error: "Stalled turn", stalled: operation.stalled }
        }
        await state(taskID, { ...(error.frozenDeadline ? { state: "timed-out", phase: "ended" } : { phase: "interrupted" }), ...(error.disposition ? { disposition: error.disposition } : {}), lastError: error.message }).catch(() => {})
        if (error.disposition) await logTeam(store.directory, { type: "note", task: taskID, from: "root", detail: error.disposition.recovered >= HISTORY_RECOVERIES
          ? "History blocked again: an earlier summary failed in its fresh session too; NurelCode does not resume it and main decides"
          : "History blocked: an earlier summary failed in its session, so it cannot continue there without losing history; it is never resumed there, only in a fresh session" }).catch(() => undefined)
        const failed = await runner.inspect(taskID).catch(() => null)
        const intent = failed?.task.state === "fixing" ? await fixes.inspect(taskID).catch(() => null) : null
        if (intent && (request.fix === intent.payload.admissionID || failed.admission?.id === intent.payload.admissionID)) {
          await fixes.failure(intent, { kind: "coder", ...ticket }, error.message).catch(() => {})
        }
        return { error: error.message }
      } finally {
        const stop = (await runner.inspect(taskID)).record?.nativeStop
        if (!operation.cancelling && !unconfirmedStops.has(taskID) && (!stop || stop.status === "confirmed")) await runner.release(ticket, { interrupted })
      }
    })()
    executions.set(taskID, job)
    const settlement = job.finally(() => {
      if (executions.get(taskID) === job) executions.delete(taskID)
      if (taskOperations.get(taskID) === operation) taskOperations.delete(taskID)
    }).then(async (result) => {
      // An interrupted/unknown native turn is never automatically resumed. New
      // urgent mail drains only after a confirmed final response and release.
      if (result.stalled) return resumeStalled(taskID, result.stalled)
      if (result.error) await failureNotice(taskID)
      if (!result.error && await finishPlan(taskID).catch(() => false)) return
      if (!result.error) await drainWake(taskID)
    }, async (error) => {
      await failureNotice(taskID)
      throw error
    }).catch(async (error) => {
      await store.records("wake-errors").write(`${taskID}.json`, { taskID, at: now(), detail: error.message.slice(0, 2000) }).catch(() => {})
    })
    settlements.set(taskID, settlement)
    void settlement.finally(() => { if (settlements.get(taskID) === settlement) settlements.delete(taskID) }).catch(() => {})
    return { started: true, taskID }
  }
  // The ended task a new task may continue from: its work is committed on its branch, and no other
  // task can still be changing it. An ended task is no session's any more, so a later main session
  // continues one an earlier session left, or one it released or cancelled for that session; work its
  // cancellation could not save is saved first (salvage).
  const continuable = async (coordinator, taskID) => {
    const named = await store.task(taskID).catch(() => { throw new Error(`continue_from names no task ${taskID}`) })
    const from = named.coordinator.sessionID === coordinator.sessionID && await finishPlan(taskID).catch(() => false) ? await store.task(taskID) : named
    if (from.state === "merged") throw new Error(`Task ${taskID} merged; its work is already in the main checkout`)
    if (["cancelled", "timed-out", "rejected", "failed"].includes(from.state)) return from
    // Integration or submission exhausted its bounded recovery. Only main's explicit restart ends
    // it here; cancellation still confirms the stop and saves its work before the new task uses it.
    const blocked = await blockedIntegration(store, from)
    const admission = blocked ? undefined : await runner.latestCompletion(taskID)
    const exhausted = admission && await store.withStoreLock(() => exhaustedSubmission(store, from, admission), { operation: "task.restart-check", taskID, readOnly: true })
    if (blocked || exhausted) {
      await cancel(coordinator, from.id, { restarted: true, onlyIf: exhausted ? (current) => exhaustedSubmission(store, current, admission) : undefined })
      return continuable(coordinator, taskID)
    }
    // Resume only for a turn that was cut off; a task whose last turn ended goes on as its state lets it (nextStep).
    const current = await runner.inspect(taskID)
    const unfinished = current.admission && current.admission.status !== "completed" || !current.record || current.record.nextSequence <= 1
    throw new Error(`Task ${taskID} is still ${from.state}, so no new task continues from it. ${unfinished ? "Its coder's turn did not finish: workflow_task_resume continues it."
      : nextStep(from)} If it should not go on, cancel it with workflow_task_cancel; continue_from then carries its committed work from branch ${from.branch}.`)
  }
  // A new task that continues an ended one gets that task's committed work in its fresh worktree,
  // uncommitted, once, before its coder's first turn; its assignment says what came in. Work its
  // cancellation left uncommitted is committed first, when nothing runs its coder any more. A history
  // recovery's successor names its source in its snapshot, so a crash before its salvage record was
  // published still brings that work in (a plan's continuation gets the plan instead).
  const salvage = async (task) => {
    const records = store.records("salvage")
    const record = await records.read(`${task.id}.json`)
      ?? (task.snapshot.recovery && !task.snapshot.work?.plan ? { version: 1, taskID: task.id, from: task.snapshot.recovery.from, status: "pending" } : undefined)
    if (record?.status !== "pending") return
    const from = await store.task(record.from)
    await saveStranded(from).catch(() => undefined)
    const result = await salvageWork(store.workspace, from, task).catch((error) => ({ files: [], outside: [], rejected: [], error: error.message }))
    // applied: every file of its work came in; partial: some did not apply; failed: none came in.
    const status = !result.error && !result.rejected.length && !result.outside.length ? "applied" : result.files.length ? "partial" : "failed"
    await records.write(`${task.id}.json`, { ...record, status, files: result.files, outside: result.outside, rejected: result.rejected,
      commit: result.commit ?? null, error: result.error ?? null, at: now() })
    const count = (items) => `${items.length} file${items.length === 1 ? "" : "s"}`
    if (result.outside.length) {
      const detail = `Continuation of ${from.id} on ${task.id} brought in ${count(result.files)}. The new paths excluded ${count(result.outside)}. ${result.rejected.length} patches failed. If required files are missing, continue from the original task with all required permitted paths. Keep the original branch for recovery and use normal review before merging.`
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail }).catch(() => undefined)
      return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: `Automatic team notice: ${detail}` }, {
        noticeTask: task.id, deliveryKey: createHash("sha256").update(`partial-continuation:${task.id}`).digest("hex"),
      }).catch(error => store.records("failure-notice-errors").write(`${task.id}.json`, { taskID: task.id, at: now(), detail: error.message.slice(0, 2000) }).catch(() => {}))
    }
    const names = `${result.rejected.slice(0, 5).map((item) => item.file).join(", ")}${result.rejected.length > 5 ? ", …" : ""}`
    const one = result.rejected.length === 1
    const detail = {
      applied: `Brought in the committed work of task ${from.id} (${count(result.files)})`,
      partial: `Brought in part of the committed work of task ${from.id} (${count(result.files)}; ${result.rejected.length} did not apply and ${one ? "is" : "are"} the coder's to redo: ${names})`,
      failed: `Could not bring in the work of task ${from.id}: ${result.error ?? `none of its ${count(result.rejected)} applies here, and ${one ? "it is" : "they are"} the coder's to redo: ${names}`}`,
    }[status]
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail }).catch(() => undefined)
  }
  // The lineage a follow-up starts with, from the follow-up record its parent left
  // (src/team-submission.js), or undefined for any other start. A merged parent is its own path: the
  // child starts from the current main, its items the open gaps, and nothing of the merged patch is
  // replayed (continuable keeps refusing a merged source for that). A parent stopped at its ceiling
  // goes through continuable and its salvage as before, its gaps the child's items. One active child
  // per follow-up: a second start, or a start while one runs, is refused; paths never widen.
  // A history-blocked task whose recovery is unfinished is continued only by that recovery's own start
  // (bound, its token), never by another continue_from, so the recovery has exactly one successor.
  const followUpLineage = async (parentID, input, bound) => {
    const recovery = await store.records("history-recovery").read(`${parentID}.json`).catch(() => undefined)
    const blocked = recovery ? await store.task(parentID).catch(() => undefined) : undefined
    if (blocked && unfinishedRecovery(blocked, recovery) && (!bound || bound.token !== recovery.token))
      throw new Error(`Task ${parentID} was history blocked and continues in a fresh session: NurelCode starts the task that carries its work and items by itself, or workflow_task_resume ${parentID} starts it now; then follow that task with workflow_task_status`)
    if (blocked && unfinishedRecovery(blocked, recovery)) return successorLineage(blocked, input)
    const record = await readFollowUp(store, parentID)
    if (!record) return
    const parent = await store.task(parentID)
    if (record.kind === "merged" && parent.state !== "merged") throw new Error(`Task ${parentID}'s follow-up belongs to its merge, which is not recorded`)
    if (record.status === "closed") throw new Error(`Task ${parentID}'s follow-up is closed: ${record.note ?? "a child shipped its gaps"}`)
    const running = (await store.tasks({ activeOnly: true })).find((task) => task.snapshot.lineage?.key === record.key)
    if (running) throw new Error(`Task ${parentID}'s follow-up already runs as task ${running.id}`)
    // A child its history recovery cancelled goes on as the successor that recovery starts (recover).
    const continuing = record.child ? await store.records("history-recovery").read(`${record.child}.json`).catch(() => undefined) : undefined
    if (["intent", "starting"].includes(continuing?.status))
      throw new Error(`Task ${parentID}'s follow-up continues in a fresh session: its task ${record.child} was history blocked, and NurelCode starts its successor; follow that task with workflow_task_status`)
    const paths = taskPaths(parent)
    if (input.paths !== undefined && paths !== null && !isDeepStrictEqual([...input.paths].sort(), [...paths].sort()))
      throw new Error(`A follow-up keeps its parent's paths (${paths.join(", ")}); start other work as its own task`)
    // Fresh budgets for the child; what the line of tasks before it consumed stays with it, visible.
    return { record, paths: paths ?? input.paths, items: record.gaps.map((gap, index) => ({ id: `I${index + 1}`, text: gap.text, from: gap.id })),
      lineage: { parent: parent.id, root: record.root, depth: record.depth, key: record.key, consumed: lineageConsumed(parent) } }
  }
  // A history-blocked task's successor is that task again in a fresh session, not its follow-up: it
  // keeps the task's frozen items (with the gap each came from) and paths, and its place in a line of
  // follow-ups (same parent, root, depth and key, so the HANDOFFS cap still counts it), with the
  // blocked session's consumption added. startSuccessor puts it in the blocked child's place in its
  // parent's record (linkSuccessor); a handoff proposed for the blocked task is never its own.
  const successorLineage = async (task, input) => {
    const lineage = task.snapshot.lineage
    if (!lineage) return { items: task.snapshot.items, paths: taskPaths(task) ?? input.paths }
    const running = (await store.tasks({ activeOnly: true })).find((item) => item.snapshot.lineage?.key === lineage.key)
    if (running) throw new Error(`Task ${task.id}'s follow-up already runs as task ${running.id}`)
    return { items: task.snapshot.items, paths: taskPaths(task) ?? input.paths, lineage: { ...lineage, consumed: lineageConsumed(task) } }
  }
  // What a line of tasks consumed up to and including task.
  const lineageConsumed = (task) => {
    const before = task.snapshot.lineage?.consumed ?? { modelRequests: 0, toolCalls: 0, reviewRounds: 0 }
    return Object.fromEntries(Object.keys(before).map((key) => [key, before[key] + (task.counters[key] ?? 0)]))
  }
  // A child of a follow-up was created: its record says which, for status and for the sweep.
  const startedFollowUp = (record, child) => store.withStoreLock(async () => {
    const records = store.records("follow-ups")
    const current = await records.read(`${record.parent}.json`)
    if (current?.key !== record.key || current.status === "closed" || current.child !== record.child || current.children.includes(child)) return
    await records.write(`${record.parent}.json`, { ...current, status: "started", child, children: [...current.children, child], note: null, holdReason: null, holdRequestID: null, holdBatchID: null })
  })
  // The sweep's start of a merged parent's pending follow-up (team-plugin.js), idempotent: a child a
  // crash left unrecorded is adopted, never doubled; past HANDOFFS generations, or after a child that
  // ended without merging, it waits for main, its gaps still open. Resolves the child, or undefined.
  // A follow-up held for request-cap releases automatically only when that exact request regains
  // capacity through a merge or a newer batch; a different request never takes ownership of it.
  const materialise = async (parentID, placement) => {
    const stored = await store.records("follow-ups").read(`${parentID}.json`).catch(() => undefined)
    const raw = stored?.version === 2 && stored.parent === parentID && Array.isArray(stored.gaps) ? stored : undefined
    if (raw?.kind !== "merged" || !raw.key || typeof raw.key !== "string" || !Array.isArray(raw.children) || !(raw.status === "pending" || raw.status === "held" && raw.holdReason === "request-cap")) return
    // Always preserve adoption of an already-admitted child whose parent link was interrupted by a
    // crash before applying the reporting split to an unstarted pre-upgrade record.
    // A cancellation in the window between admission and linking must not
    // silently restart the work. Prefer a live successor over its cancelled predecessor.
    const unlinked = (tasks, record) => tasks.filter((task) => task.snapshot.lineage?.key === record.key && (task.state !== "cancelled" || !record.children.includes(task.id)))
      .toSorted((a, b) => Number(a.state === "cancelled") - Number(b.state === "cancelled") || b.createdAt - a.createdAt)[0]
    const adopted = unlinked(await store.tasks(), raw)
    if (adopted) { await startedFollowUp(raw, adopted.id); return adopted }
    const record = await store.withStoreLock(async () => {
      const current = await store.records("follow-ups").read(`${parentID}.json`).catch(() => undefined)
      if (current?.key !== raw.key || current.child || !["pending", "held"].includes(current.status)) return current
      if (unlinked(await store.tasks(), current)) return current
      const split = partitionFollowUpGaps(current)
      if (split !== current) await store.records("follow-ups").write(`${parentID}.json`, split)
      return split
    })
    if (record?.kind !== "merged" || !record.gaps.length || !(record.status === "pending" || record.status === "held" && record.holdReason === "request-cap")) return
    const adoptedAfterLock = unlinked(await store.tasks(), record)
    if (adoptedAfterLock) { await startedFollowUp(record, adoptedAfterLock.id); return adoptedAfterLock }
    const parent = await store.task(parentID)
    // Placement can take long enough for the goal to change. Recheck at
    // materialisation and derive both the link and request exemption from one ledger.
    const context = await followUpContext(store)
    if (context.refusal(parent)) return
    const ownerGoal = context.ownerGoal
    if (!ownerGoal && !parent.snapshot.request) {
      if (record.status === "pending") await settleFollowUp(record, { status: "held", holdReason: "unverified-scope",
        note: `waiting for verified human scope before starting follow-up; send your request or start it with workflow_task_start continue_from: "${parentID}"` })
      return
    }
    const inherited = !ownerGoal && parent.snapshot.request ? await resolveParentRequest(store, parent) : undefined
    if (!ownerGoal && !inherited) {
      if (record.status === "pending") await settleFollowUp(record, { status: "held", holdReason: "unverified-scope",
        note: `waiting for verified human scope before starting follow-up; send your request or start it with workflow_task_start continue_from: "${parentID}"` })
      return
    }
    if (!ownerGoal && record.status === "held") {
      if (inherited.requestID !== record.holdRequestID || !inherited.adaptive && inherited.batchID === record.holdBatchID) return
    }
    const hold = record.depth > HANDOFFS ? `follow-up generation ${record.depth} is past the ${HANDOFFS} NurelCode starts by itself` : undefined
    if (hold) return void await settleFollowUp(record, { status: "held", note: `${hold}; main decides with workflow_task_start continue_from: "${parentID}"` })
    const holdCapped = (error) => settleFollowUp(record, { status: "held", holdReason: "request-cap",
      holdRequestID: inherited.requestID, holdBatchID: inherited.batchID,
      note: inherited.adaptive ? error.message : `${error.message} Under a later request, start it with workflow_task_start continue_from: "${parentID}".` })
    if (inherited) {
      const capped = await checkRequestCapacity(store, inherited).then(() => undefined, (error) => error)
      if (capped?.code === "NUREL_REQUEST_CAP") return void await holdCapped(capped)
      if (capped) throw capped
    }
    return start(parent.coordinator, { agent: placement.agent, routing: placement.routing, ...placement.reference ? { model: placement.reference } : {}, title: `Follow-up: ${parent.title}`.slice(0, 1000),
      prompt: `Build what task ${parentID} (${record.title}) left open:\n${record.gaps.map((gap) => `- ${gap.text} (${gap.kind}: ${gap.reason})`).join("\n")}`,
      // Its parent's criterion at that criterion's finish level now (src/goal-focus.js followUpLink),
      // and its parent's verified request batch when admitted outside an active goal.
      continueFrom: parentID, ...parent.snapshot.goal ? { goal: followUpLink(context.focus, parent) } : {},
      ...inherited ? { request: inherited } : {} })
      .catch(async (error) => {
        if (error.code === "NUREL_REQUEST_CAP" && inherited) return void await holdCapped(error)
        await settleFollowUp(record, { note: `not started yet: ${error.message.slice(0, 300)}` })
        throw error
      })
  }
  // A change to a follow-up as its caller read it: never one whose child changed meanwhile, and never a
  // hold of a started one whose child its history recovery cancelled, whose successor runs, or will
  // once that recovery completes (recover, completeRecoveries), and takes the child's place.
  const settleFollowUp = (record, change) => store.withStoreLock(async () => {
    const records = store.records("follow-ups")
    const current = await records.read(`${record.parent}.json`)
    if (current?.key !== record.key || current.child !== record.child || current.status !== record.status
      || current.status === "closed" || current.holdBatchID !== record.holdBatchID) return
    const recovery = change.status === "held" && current.status === "started" && current.child
      ? await store.records("history-recovery").read(`${current.child}.json`).catch(() => undefined) : undefined
    if (["intent", "starting"].includes(recovery?.status) || recovery?.to) return
    await records.write(`${record.parent}.json`, { ...current, ...change })
  })
  // A history-blocked task's successor takes its place, under one store lock: as the child of the
  // follow-up the task was (its parent's record names the successor), and over the handoff proposed for
  // the task at its ceiling, whose items the successor carries on, so no second task continues it.
  // Idempotent: completeRecoveries links a successor a crash left unlinked.
  const linkSuccessor = (task, successor) => store.withStoreLock(async () => {
    const records = store.records("follow-ups")
    const lineage = task.snapshot.lineage
    const parent = lineage ? await records.read(`${lineage.parent}.json`) : undefined
    if (lineage && parent?.key === lineage.key && parent.status !== "closed" && parent.child === task.id)
      await records.write(`${lineage.parent}.json`, { ...parent, status: "started", child: successor, children: [...parent.children, successor], note: null })
    const own = await readFollowUp(store, task.id)
    if (own?.kind === "stopped" && own.status !== "closed")
      await records.write(`${task.id}.json`, { ...own, status: "closed", child: successor, closedAt: now(),
        note: `task ${task.id} was history blocked and continues in a fresh session as task ${successor}, which carries its items; continue from ${successor} instead` })
  })
  // bound: the history recovery a successor's start serves ({ from, token }, startSuccessor), frozen
  // with the task; never main's input.
  const start = async (identity, input, bound) => {
    const coordinator = await requireCoordinator(identity)
    await refuseWhilePaused(store, "no new task starts")
    if (input.tier !== undefined && !TIERS.includes(input.tier)) throw new Error(`Use a tier of ${TIERS.join(", ")}`)
    if (input.profile !== undefined && !PROFILES.includes(input.profile)) throw new Error(`Use a profile of ${PROFILES.join(", ")}`)
    if (input.kind !== undefined && !TASK_KINDS.includes(input.kind)) throw new Error(`Use a kind of ${TASK_KINDS.join(" or ")}`)
    if (input.effort !== undefined && (typeof input.effort !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(input.effort))) throw new Error("effort must be a named level such as low, high or max, or default")
    const selectedRegistry = structuredClone(await registry())
    // Bridge requests are linked after task admission, so manual mode applies to
    // every new task here. Existing tasks retain their frozen team policy.
    if ((await readBridge(store.workspace))?.merge === "manual")
      selectedRegistry.team = { ...selectedRegistry.team, merge: "manual" }
    // Validate enabled role/model/lane before discovery or any side effects. input.model is the
    // same model on another server, when placement found the coder's own server full.
    const admission = freezeTask(selectedRegistry, input.agent, { paths: input.paths, model: input.model })
    if (input.routing && input.routing.roster !== admission.rosterDigest)
      throw new Error("Coder settings changed during assignment. Retry the task with the current roster.")
    const selected = resolveModel(selectedRegistry, input.model ?? selectedRegistry.specialists[input.agent]?.model)
    const local = selected.provider.kind === "ollama" || selected.provider.contextSource === "llama.cpp"
    const evidence = selected.model.contextMode !== "manual" && local
      ? await detectContext(selected, options.env ?? process.env, options.discoveryFetch ?? fetch, { load: true }) : null
    if (evidence) {
      selected.model.context = evidence.context
      if (selected.model.outputMode === "server") selected.model.serverOutput = evidence.serverOutput ?? null
    }
    // Recheck at admission, including direct starts and fresh-session recovery.
    const route = modelRoute(selectedRegistry, admission.model.reference, options.env ?? process.env)
    if (route.ready === false) throw new Error(`The route for ${input.agent} is no longer serving with tools. Retry when available or choose another coder.`)
    if (input.routing?.needs_vision && (!selected.model.vision || route.vision === false))
      throw new Error(`The route for ${input.agent} does not meet the required vision capability`)
    if (input.routing?.minimum_context && !(Math.min(selected.model.context, route.window ?? Infinity) >= input.routing.minimum_context))
      throw new Error(`The verified window for ${input.agent} is below the required ${input.routing.minimum_context} tokens`)
    // The project's own test settings (.nurel/testing.json, else detected), as the main checkout has
    // them now, and its setup: testing.json's setup replaces team.worktreeSetup in this project.
    const resolved = await resolveTesting(store.workspace, { registryTest: selectedRegistry.team?.test ?? null, registrySetup: selectedRegistry.team?.worktreeSetup ?? null })
    // Its derivation challenge (src/challenge.js), checked before anything starts: main's challenge
    // argument, else the project's default, its anchors quoted from this brief. A history-blocked
    // task's successor carries the challenge its task froze.
    const challenge = bound ? (await store.task(bound.from)).snapshot.team.challenge
      : input.challenge !== undefined || resolved.challenges?.subjects?.length
        ? (await import("./challenge.js")).resolveObligation(input.challenge, resolved.challenges, { brief: `${input.title}\n${input.prompt}` }) : undefined
    // The coder's standing as main's rewards stand now; a damaged ledger only leaves it out.
    const standing = standingBrief(selectedRegistry, await readStanding(store).catch(() => []), input.agent)
    // The project's lessons as they read now; an unreadable file gives this task none.
    const lessons = await loadLessons(store.workspace).catch(() => undefined)
    // The coder model's tuning overlay as adopted now (src/tuning.js); one that cannot be applied gives
    // this task none, as the launch says.
    const overlay = await readOverlay(options.registry, modelIdentity(selected.provider, selected.model)).catch(() => undefined)
    // A task that continues an ended one starts from its committed work, or from the plan of a plan
    // task that delivered one; a plan task that delivered none is continued like any other.
    const follow = input.continueFrom === undefined ? undefined : await followUpLineage(input.continueFrom, input, bound)
    const from = input.continueFrom === undefined || follow?.record?.kind === "merged" ? undefined : await continuable(coordinator, input.continueFrom)
    const plan = from?.snapshot.work?.kind === "plan" && await store.records("plans").read(`${from.id}.json`).catch(() => undefined) ? from.id : undefined
    // How hard its coder thinks and how much room it gets: main's profile and effort, or NurelCode's
    // pick from the tier main gave or the one it would suggest, the domain and the brief.
    const work = taskWork(selectedRegistry, input.agent, selected, { profile: input.profile, effort: input.effort, kind: input.kind, plan, title: input.title, prompt: input.prompt, tuned: tunedDefaults(overlay, "coder"),
      tier: input.tier ?? (resolved.settings ? suggestTier({ paths: input.paths, prompt: input.prompt }, resolved.settings).tier : undefined),
      domain: angleDomain({ paths: input.paths ?? [], text: `${input.title}\n${input.prompt}` }) })
    // Dependency folders the project does not track may fill its checkouts (src/team-artifacts.js): at
    // any depth when no tracked path lies in one that **/NAME would allow (never inside .opencode, say,
    // whose plugin node_modules projects commit), else at the root when none is tracked there. An
    // unreadable listing only keeps them to the root, as before.
    const anywhere = await runGit(store.workspace, ["ls-files", "-z", "--cached", "--", ...DEPENDENCY_FOLDERS.flatMap((folder) => [`:(glob)**/${folder}`, `:(glob)**/${folder}/**`])])
      .then((bytes) => bytes.toString("utf8").split("\0").filter(Boolean), () => undefined)
    const atRoot = (await runGit(store.workspace, ["--literal-pathspecs", "ls-tree", "-z", "--name-only", "HEAD", "--", ...DEPENDENCY_FOLDERS]).catch(() => Buffer.alloc(0))).toString("utf8").split("\0")
    // The brief's items, frozen with task-owned IDs that a partial submission names (src/team-submission.js);
    // a follow-up's items are its parent's open gaps, a history-blocked task's successor's its own.
    const items = follow?.items ?? taskItems(input.prompt)
    const baseCommit = text(await runGit(store.workspace, ["rev-parse", "HEAD"]).catch((error) => {
      // A folder that is not a repository gives a coder no branch or worktree; main offers git init.
      if (/not a git repository/i.test(error.message))
        throw new Error(`${store.workspace} is not a Git repository, so a coder has no private branch or worktree to work in. Call workflow_git_init to make it one (commit: true also commits the current files as the first commit, which a task branches from): it asks the user in a permission prompt, so do not ask for approval in text first, and do not run git init with bash.`)
      // A repository without a commit has nothing for a task branch to start from.
      if (/ambiguous argument 'HEAD'|unknown revision/.test(error.message))
        throw new Error("This repository has no commit yet, so a task has no base to branch from. Commit the starting files first; an empty initial commit is fine: git commit --allow-empty -m \"Initial commit\". workflow_git_init with commit: true commits the current files once the user allows it in its permission prompt.")
      throw error
    }))
    const baseTree = text(await runGit(store.workspace, ["rev-parse", `${baseCommit}^{tree}`]))
    // The asset manifest as the base holds it: its path, which the coder may never change, and the
    // targets of the assets main named, frozen with the task within its finish level's phase (src/assets.js).
    // A continue_from start without an explicit assets list carries the continued task's frozen ids,
    // frozen again from the manifest at this task's base.
    const continued = from ?? (follow?.lineage?.parent ? await store.task(follow.lineage.parent).catch(() => undefined) : undefined)
    const carriedIds = input.assets === undefined && input.kind !== "plan" ? Object.keys(continued?.snapshot?.assets?.targets ?? {}) : []
    const { taskAssets } = await import("./asset-admission.js")
    const frozen = await taskAssets(store.workspace, input.assets !== undefined ? input.assets : carriedIds.length ? carriedIds : undefined, baseCommit, input.goal)
    const assets = carriedIds.length && frozen.assets ? { ...frozen, assets: { ...frozen.assets, carriedFrom: continued.id } } : frozen
    if (assets.assets && input.kind !== "plan") {
      const { checkFrozenAssetScope } = await import("./asset-find-gate.js")
      checkFrozenAssetScope({ paths: follow?.paths ?? input.paths, assets: assets.assets })
    }
    const snapshot = freezeTask(selectedRegistry, input.agent, { items, routing: input.routing, ...follow?.lineage ? { lineage: follow.lineage } : {}, ...bound ? { recovery: bound } : {}, paths: follow?.paths ?? input.paths, testing: resolved.settings, setup: resolved.setup.command, artifacts: resolved.artifacts, model: input.model, standing, lessons, work, goal: input.goal, ...input.request ? { request: input.request } : {}, tuning: frozenTuning(overlay, "coder"),
      task: { title: input.title, prompt: input.prompt, tools: options.plugins ?? [] }, godot: (options.plugins ?? []).includes("godot"), assetPolicy: (options.plugins ?? []).includes("blender"), challenge: challenge?.off ? undefined : challenge, ...assets,
      dependencies: DEPENDENCY_FOLDERS.flatMap((folder) => atRoot.includes(folder) ? []
        : anywhere && !anywhere.some((file) => matchesArtifact(file, [`**/${folder}`])) ? [`**/${folder}`] : [folder]) })
    snapshot.model.contextEvidence = evidence ? { ...evidence, verifiedAt: now() } : null
    const task = await store.createTask({ coordinator, snapshot, continueFrom: from?.id, title: input.title, prompt: input.prompt, baseCommit, baseTree, ...input.requestClaim ? { requestClaim: input.requestClaim } : {} })
    // Notify admission observers immediately after durable publication, before post-admission setup
    // (ceiling confirmation, salvage, tier assignment, execution) that may independently fail.
    for (const listener of admissionListeners) await Promise.resolve(listener(task)).catch(() => undefined)
    // The ceiling this admission read is the task's confirmed ceiling until a checkpoint reads the team settings again.
    await confirmCeiling(store, task, budgetCeiling(selectedRegistry))
    // Its committed work comes in before its first turn (salvage); a plan comes with its assignment.
    if (from && !plan) await store.records("salvage").publish(`${task.id}.json`, { version: 1, taskID: task.id, from: from.id, status: "pending" })
    if (follow?.record) await startedFollowUp(follow.record, task.id)
    if (challenge?.off) await logTeam(store.directory, { type: "note", task: task.id, from: "coordinator", detail: `The project's challenge does not bind this task: ${challenge.off}` }).catch(() => undefined)
    await assignTier(store, task, input.tier)
    await execute(task.id)
    return store.task(task.id)
  }
  // Main stops a coder without ending its task (workflow_task_stop): a turn at work is stopped, its
  // uncommitted work committed, and the task waits, resumable with workflow_task_resume.
  const stop = async (identity, taskID, reason = "no reason given") => {
    await requireCoordinator(identity, taskID)
    const task = await store.task(taskID)
    if (!["running", "fixing"].includes(task.state)) throw new Error(`Task ${taskID} is ${task.state}: only a coder at work can be stopped; workflow_task_cancel ends a task`)
    if (task.phase === "stopped") return { stopped: true, already: true, detail: task.lastError }
    const operation = taskOperations.get(taskID)
    if (operation && task.sessionID) {
      operation.stop = { kind: "main", reason }
      await abortAndConfirm(task, operation.ticket, `Main stopped it: ${reason}`)
      const error = new Error("Main stopped the coder")
      operation.controller.abort(error)
      operation.stopped.reject(error)
      const result = await wait(taskID)
      return { stopped: Boolean(result?.stopped), detail: (await store.task(taskID)).lastError }
    }
    await retrySaveRelease(taskID)
    const claimed = await runner.acquireSave(taskID, {
      beforeAcquire: ({ task: latest }) => ["running", "fixing"].includes(latest.state) && latest.phase !== "stopped",
    })
    if (!claimed.acquired) {
      const latest = await store.task(taskID)
      if (latest.phase === "stopped") return { stopped: true, already: true, detail: latest.lastError }
      const detail = claimed.reason === "unconfirmed-stop"
        ? `Task ${taskID}'s coder has not confirmed an earlier stop (${claimed.record?.nativeStop?.detail ?? "pending"}); nothing was changed. workflow_task_status re-checks it; call workflow_task_stop again once it shows stopped or interrupted.`
        : claimed.reason === "busy" && claimed.record?.saveOnly
          ? `NurelCode is saving task ${taskID}'s work right now; nothing was stopped. Call workflow_task_stop again in a few seconds.`
          : claimed.reason === "busy"
            ? `Task ${taskID}'s coder runs in another NurelCode process; stop it there`
            : `Task ${taskID} is now ${latest.state} (${latest.phase}); nothing was stopped.`
      return { stopped: false, deferred: true, reason: detail }
    }
    return withSaveClaim(claimed.ticket, async () => {
      const latest = await store.task(taskID)
      const saved = latest.sessionID ? await saveWork(latest, "main's stop", { ticket: claimed.ticket }) : undefined
      if (saved?.skipped) {
        const after = await store.task(taskID)
        return { stopped: false, deferred: true, reason: `Task ${taskID} is now ${after.state} (${after.phase}); nothing was stopped.` }
      }
      const result = await stopped(latest, reason, saved)
      return { stopped: true, detail: result.error }
    })
  }
  // automatic: NurelCode resumes it, not main, which bounds a history-blocked task's fresh sessions.
  const resume = async (identity, taskID, { automatic = false, request } = {}) => {
    await requireCoordinator(identity, taskID)
    if ((await store.task(taskID)).disposition?.kind === "history-blocked") return recover(identity, taskID, { automatic, request })
    const current = await runner.inspect(taskID)
    if (!current.admission) {
      const fix = await drainFix(taskID)
      if (fix?.started) return fix
    }
    const result = await execute(taskID, { resumeOnly: true })
    if (!result.started && result.reason === "already settled") {
      const woken = await drainWake(taskID)
      if (woken) return woken
      const currentTask = await store.task(taskID)
      const stop = await activeCheckpointStop(store, currentTask).catch(() => null)
      if (stop) {
        if (automatic) return { started: false, checkpointStop: stop, reason: `Checkpoint stop (${stop.reason}) requires explicit coordinator resume` }
        const { ceiling } = await readCeiling()
        const budget = await readBudget(store, currentTask).catch(() => undefined)
        const check = checkpointResumeCheck(currentTask, budget, ceiling, stop, now())
        if (check.refused) return { started: false, checkpointStop: stop, reason: check.refused }
        const text = checkpointResumeText(currentTask, stop, check.budget)
        try {
          return await execute(taskID, {
            kind: "mail",
            text,
            beforeAcquire: async ({ task: latest, prior }) => {
              const currentStop = await activeCheckpointStop(store, latest, { runner: prior })
              if (!currentStop || currentStop.admissionID !== stop.admissionID || currentStop.writeEpoch !== stop.writeEpoch)
                throw Object.assign(new Error("Checkpoint stop is no longer active"), { code: "NUREL_CHECKPOINT_STALE" })
              const latestBudget = await readBudget(store, latest).catch(() => undefined)
              const recheck = checkpointResumeCheck(latest, latestBudget, ceiling, currentStop, now())
              if (recheck.refused) throw Object.assign(new Error(recheck.refused), { code: "NUREL_CHECKPOINT_REFUSED", checkpointStop: currentStop })
            },
          })
        } catch (error) {
          if (error.code === "NUREL_CHECKPOINT_STALE") return settled(taskID)
          if (error.code === "NUREL_CHECKPOINT_REFUSED") return { started: false, checkpointStop: error.checkpointStop, reason: error.message }
          throw error
        }
      }
      return settled(taskID)
    }
    return result
  }
  // Its coder's last turn ended and nothing waits for it, so there is nothing to resume. An interrupted
  // mark the task still carries is stale, since nothing interrupted is left: it goes, so neither its
  // failure notice nor the root's resumes keep sending main back here. Main hears the step that goes on.
  const settled = async (taskID) => {
    const current = await runner.inspect(taskID)
    const task = current.task
    if (task.phase === "interrupted" && ["running", "fixing"].includes(task.state) && (!current.record?.nativeStop || current.record.nativeStop.status === "confirmed")) {
      await state(taskID, { phase: "executing", lastError: null })
      await logTeam(store.directory, { type: "note", task: taskID, from: "root",
        detail: `${task.agent}'s last turn had ended, so the task is no longer marked interrupted (it read: ${task.lastError?.slice(0, 300) ?? "no error"})` }).catch(() => undefined)
    }
    return { started: false, settled: true, reason: `already settled: ${task.agent}'s last turn ended and nothing waits for it, so there is nothing to resume. ${nextStep(task)}` }
  }
  // A history-blocked coder's work goes on in a fresh session, never in its blocked one: its task ends
  // (cancelled, its uncommitted work committed on its branch) and a new task for the same coder, brief,
  // paths, kind, goal and the profile, effort and tier main gave continues from it as continue_from
  // does, under the team's rules for a new task. NurelCode's own recovery (automatic) starts at most
  // HISTORY_RECOVERIES in a row; main's resume always gets one, and starts that count again. One that
  // cannot start leaves main a note with the way on. Resolves { started, taskID, from } or
  // { started: false, reason }.
  const recover = (identity, taskID, { automatic, request }) => recovering(taskID, async () => {
    await wait(taskID)
    const task = await store.task(taskID)
    const prior = await store.records("history-recovery").read(`${taskID}.json`).catch(() => undefined)
    if (prior?.to) return { started: false, continuedAs: prior.to, reason: `Task ${taskID} already continues in a fresh session as task ${prior.to}; follow that task` }
    // A recovery cut short after its cancellation is completed, never begun again.
    if (unfinishedRecovery(task, prior)) return startSuccessor(identity, task, prior, request)
    if (["cancelled", "timed-out", "rejected", "failed"].includes(task.state))
      return { started: false, reason: `Task ${taskID} has ended (${task.state}${prior?.detail ? `; its fresh session could not start: ${prior.detail}` : ""}); start a new task with workflow_task_start continue_from: "${taskID}", which carries its committed work` }
    if (task.phase !== "interrupted" || !["running", "fixing"].includes(task.state))
      return { started: false, reason: `Task ${taskID} is ${task.state} (${task.phase}), not interrupted; workflow_task_status shows where it stands` }
    if (automatic && task.disposition.recovered >= HISTORY_RECOVERIES) return { started: false, reason: task.lastError }
    const fresh = await continueFresh(identity, task, prior, automatic, request).catch((error) => ({ started: false, reason: error.message }))
    if (fresh.started || !automatic) return fresh
    // NurelCode's own try that left the task as it was is not repeated: main hears why, once.
    const current = await store.task(taskID)
    if (current.disposition?.kind !== "history-blocked" || current.phase !== "interrupted") return fresh
    await state(taskID, { disposition: { kind: "history-blocked", recovered: HISTORY_RECOVERIES }, lastError: blockedText(task, `NurelCode could not continue it in a fresh session: ${fresh.reason}`) })
    await failureNotice(taskID)
    return fresh
  })
  // One recovery of a task at a time in this process; a second asker shares the first's outcome.
  const recovering = async (taskID, action) => {
    if (recoveries.has(taskID)) return recoveries.get(taskID)
    const pending = action()
    recoveries.set(taskID, pending)
    try { return await pending } finally { if (recoveries.get(taskID) === pending) recoveries.delete(taskID) }
  }
  // Resolve the request batch for a history-blocked replacement: active owner goals are exempt;
  // a task with its own frozen request keeps its original batch and charge identity (even if the
  // owner later refilled), so required recovery spends no new slot; a legacy task without one still
  // needs a verified fallback request.
  const recoveryRequest = async (task, fallbackRequest) => {
    if (await hasActiveOwnerGoal(store.workspace)) return { exempt: true, request: undefined, inheritedCharge: false }
    if (validFrozenRequest(task.snapshot?.request))
      return { exempt: false, request: task.snapshot.request, chargeID: requestChargeID(task), inheritedCharge: true }
    const fallback = validFrozenRequest(fallbackRequest) ? fallbackRequest : undefined
    return { exempt: false, request: fallback, inheritedCharge: false }
  }
  // The recovery's intent is recorded before its cancellation, so a crash between the two, or between
  // the cancellation and the successor's start, leaves it for completeRecoveries to finish.
  const continueFresh = async (identity, task, prior, automatic, fallbackRequest) => {
    await refuseWhilePaused(store, "its work does not continue in a fresh session yet")
    // Verify request scope and capacity BEFORE cancelling a legacy task that holds no original slot;
    // a task with a verified frozen request reuses its parent's original batch and charge identity.
    const binding = await recoveryRequest(task, fallbackRequest)
    if (!binding.exempt && !binding.inheritedCharge) {
      if (!binding.request) throw new Error(MISSING_REQUEST_REFUSAL)
      await checkRequestCapacity(store, binding.request)
    }
    const records = store.records("history-recovery")
    const record = { version: 1, taskID: task.id, from: prior?.from ?? null, recovered: task.disposition.recovered, to: null, automatic, token: randomUUID(), status: "intent", at: now(),
      ...(!task.snapshot.request && binding.request ? { request: binding.request } : {}) }
    await records.write(`${task.id}.json`, record)
    const ended = await cancel(identity, task.id, { history: true, onlyIf: (current) => current.disposition?.kind === "history-blocked" && current.phase === "interrupted" })
      .catch(async (error) => {
        await records.write(`${task.id}.json`, { ...record, status: "abandoned", detail: error.message.slice(0, 1000) })
        throw error
      })
    if (ended.cancelled) return startSuccessor(identity, await store.task(task.id), record, fallbackRequest)
    await records.write(`${task.id}.json`, { ...record, status: "abandoned", detail: `the task is ${ended.state}` })
    return { started: false, reason: `Task ${task.id} is ${ended.state}; it was not continued in a fresh session` }
  }
  // The task continuing a history-blocked one that its recovery cancelled: the one bound to the
  // recovery's token, which the store froze into its snapshot as it created it, so one a crash left
  // started but unlinked is found by that identity alone; else a new one, bound to it the same way.
  // Exactly one, whoever finishes it. A task that only looks like it (the same coder and brief,
  // started on its own) is never taken for it: the recovery starts its own, and main hears why one
  // cannot start.
  const startSuccessor = async (identity, task, prior, fallbackRequest) => {
    const records = store.records("history-recovery")
    // An intent recorded before recoveries had a token gets one before anything can carry it.
    const record = { ...prior, token: prior.token ?? randomUUID() }
    const recovered = record.automatic ? record.recovered + 1 : 0
    const successor = async () => (await store.tasks({ readable: true })).find((item) => item.snapshot.recovery?.token === record.token)
    const existing = prior.token ? await successor() : undefined
    const binding = existing ? undefined : await recoveryRequest(task, prior.request ?? fallbackRequest).catch((error) => ({ error }))
    const persisted = !existing && !task.snapshot.request && !prior.request && !binding?.error && binding?.request ? { request: binding.request } : {}
    const saved = { ...record, ...persisted }
    if (!existing) await records.write(`${task.id}.json`, { ...saved, status: "starting" })
    const tier = existing ? undefined : await readTier(store, task)
    const work = task.snapshot.work
    const fresh = existing ? undefined
      : binding.error ? { error: binding.error }
        : !binding.exempt && !binding.request ? { error: new Error(MISSING_REQUEST_REFUSAL) }
          : await start(identity, { agent: task.agent, model: task.snapshot.model.reference, routing: task.snapshot.routing, title: task.title, prompt: task.prompt, continueFrom: task.id,
            ...(taskPaths(task) ? { paths: taskPaths(task) } : {}),
            ...(work ? { kind: work.kind } : {}), ...(work?.by === "main" ? { profile: work.profile } : {}), ...(work?.effort.by === "main" ? { effort: work.effort.asked } : {}),
            ...(tier?.by === "main" ? { tier: tier.tier } : {}), ...(task.snapshot.goal ? { goal: task.snapshot.goal } : {}),
            ...(binding.request ? { request: binding.request } : {}),
            // Its assets, frozen again from the manifest at the successor's base.
            ...(task.snapshot.assets ? { assets: Object.keys(task.snapshot.assets.targets) } : {}) }, { from: task.id, token: record.token, ...(binding.chargeID ? { chargeID: binding.chargeID } : {}) }).catch((error) => ({ error }))
    // A start that lost to another for this recovery (the store admits one per token) takes that one.
    const taken = existing ?? (fresh.error ? await successor() : undefined)
    const started = taken ?? fresh
    const actor = await store.actor(task.coordinator)
    if (started.error) {
      // Its coder may be busy with a task that only looks like the successor: main hears it is not.
      const twin = (await store.tasks({ activeOnly: true })).find((item) => item.agent === task.agent && item.title === task.title && item.prompt === task.prompt)
      const reason = `${started.error.message.slice(0, 1000)}${twin ? `. Task ${twin.id} has the same coder and brief but was started on its own, without this task's work, so NurelCode did not take it for the continuation` : ""}`
      await records.write(`${task.id}.json`, { ...saved, status: "failed", detail: reason })
      await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `History blocked: NurelCode ended the task to continue it in a fresh session, but could not start one: ${reason}` }).catch(() => undefined)
      await sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: true,
        body: `Automatic team notice: ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) was history blocked: an earlier summary failed in its session, so it could not continue there without losing history. NurelCode ended it to continue its work in a fresh session, but could not start that session: ${reason}. Its work is saved on branch ${task.branch}. Next: once the cause is fixed, start it with workflow_task_start continue_from: "${task.id}", which carries that work.` },
      { noticeTask: task.id, deliveryKey: createHash("sha256").update(`history-recovery-failed:${task.id}`).digest("hex") }).catch(() => undefined)
      return { started: false, reason: `Task ${task.id} ended to continue in a fresh session, but that session could not start (${reason}); start it with workflow_task_start continue_from: "${task.id}"` }
    }
    // Linked before the record says started: until then, the record's intent keeps the follow-up from being held.
    await linkSuccessor(task, started.id)
    if (!await records.read(`${started.id}.json`).catch(() => undefined))
      await records.write(`${started.id}.json`, { version: 1, taskID: started.id, from: task.id, recovered, to: null, automatic: record.automatic, at: now() })
    // A successor a crash left unlinked may have been blocked since, counted as a chain's first. Its
    // words change only where its notice still waits on that recovery (auto merge): main never hears twice.
    if (taken?.disposition?.kind === "history-blocked" && taken.disposition.recovered < recovered)
      await state(taken.id, { disposition: { kind: "history-blocked", recovered },
        ...(taken.snapshot.team.merge === "auto" ? { lastError: blockedText(taken, recovered >= HISTORY_RECOVERIES ? blockedAgain(task.id) : "") } : {}) })
    await records.write(`${task.id}.json`, { ...saved, status: "started", to: started.id })
    // One a crash left admitted but never run starts now; its frozen binding brings its work in (salvage).
    if (taken?.state === "queued" && !taken.sessionID) await execute(taken.id).catch(() => undefined)
    const detail = `History blocked → resumed in a fresh session: task ${started.id} continues ${task.id} with ${task.agent}, the same brief and paths, and its committed work`
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail }).catch(() => undefined)
    // The task main follows changed: main hears its new id once.
    if (record.automatic) await sendMail(store, actor, { to: "coordinator", intent: "update", urgent: true,
      body: `Automatic team notice: ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) was history blocked: an earlier summary failed in its session, so it could not continue there without losing history. NurelCode continued it once in a fresh session as task ${started.id}, with the same brief and paths and its committed work; ${task.id} is cancelled. Nothing to do now: follow ${started.id} with workflow_task_status. Should it be history blocked too, NurelCode stops and tells you.` },
    { noticeTask: started.id, deliveryKey: createHash("sha256").update(`history-recovered:${task.id}`).digest("hex") }).catch(() => undefined)
    return { started: true, taskID: started.id, from: task.id, freshSession: true, ...(taken ? { linked: true } : {}), note: `${detail}. ${task.id} is cancelled; follow ${started.id} with workflow_task_status.` }
  }
  // Recoveries a crash or restart cut short after their cancellation (src/team-plugin.js runs this
  // each sweep): each successor starts, or is linked, exactly once. A paused team completes none yet.
  const completeRecoveries = async () => {
    const pause = await readTeamPause(store)
    if (pause && pause.state !== "resuming") return []
    const records = store.records("history-recovery")
    const pending = (await Promise.all((await records.list({ namesOnly: true })).map((name) => records.read(name).catch(() => undefined))))
      .filter((record) => ["intent", "starting"].includes(record?.status) && !record.to)
    const results = []
    for (const record of pending) {
      const task = await store.task(record.taskID).catch(() => undefined)
      if (!task || !unfinishedRecovery(task, record)) continue
      results.push(await recovering(task.id, async () => {
        const current = await records.read(`${task.id}.json`)
        return current?.to ? { started: false, continuedAs: current.to } : startSuccessor({ sessionID: task.coordinator.sessionID, directory: task.coordinator.directory }, task, current)
      }).catch((error) => ({ started: false, reason: error.message })))
    }
    // A recovery recorded as started whose successor a crash left admitted but never run: it starts
    // now, as startSuccessor starts one it adopts, and its frozen binding brings its work in.
    const linked = (await Promise.all((await records.list({ namesOnly: true })).map((name) => records.read(name).catch(() => undefined))))
      .filter((record) => record?.status === "started" && record.to && record.token)
    for (const record of linked) {
      const child = await store.task(record.to).catch(() => undefined)
      if (child?.state !== "queued" || child.sessionID || child.snapshot.recovery?.token !== record.token) continue
      // One that will not start is held by a live process (it runs it); only a start is news.
      const ran = await recovering(record.taskID, () => execute(child.id)).catch(() => undefined)
      if (ran && ran.started !== false) results.push({ started: true, taskID: child.id, from: record.taskID, freshSession: true, linked: true })
    }
    return results
  }
  // Independent stop components: neither failure may suppress the other.
  const cancelCoder = async (task, operation, previous, detail = "Task cancelled by coordinator; private work retained") => {
    const taskID = task.id
    const inspected = await runner.inspect(taskID)
    const creation = !task.sessionID ? await store.records("native-creation").read(`${taskID}.json`) : undefined
    const coderStop = previous?.coderStop ? { ...previous.coderStop } : { status: task.sessionID ? "unconfirmed" : creation?.status === "unconfirmed" ? "unconfirmed" : "not-started",
      detail: task.sessionID ? "No claim on the original native engine; remote completion is unproven" : "No native prompt was admitted; any late session creation must be reconciled" }
    if (isLocal(inspected.record) && inspected.record.status !== "active" && inspected.record.nativeStop?.status === "confirmed")
      Object.assign(coderStop, inspected.record.nativeStop)
    const error = new Error(detail)
    if (coderStop.status !== "confirmed" && operation && inspected.record?.status === "active" && inspected.record.token === operation.ticket.token) {
      if (task.sessionID || creation?.status === "unconfirmed") {
        unconfirmedStops.add(taskID)
        await runner.markStop(operation.ticket, { status: "requested", detail })
      }
      operation.controller.abort(error)
      operation.stopped.reject(error)
      if (task.sessionID) {
        const confirmed = await abortAndConfirm(task, operation.ticket, detail)
        coderStop.status = confirmed ? "confirmed" : "unconfirmed"
        coderStop.detail = confirmed ? "Original native engine reports idle; generation leases retain their independent completion rules" : "Native abort/idle confirmation failed; runner ownership retained"
      } else if (creation?.status === "unconfirmed") {
        coderStop.status = "unconfirmed"
        await runner.markStop(operation.ticket, { status: "unconfirmed", detail: "Native session creation may complete late; reconcile its durable creation intent" })
      }
      const finishing = executions.get(taskID)
      if (finishing) {
        let timer
        await Promise.race([finishing, new Promise((resolve) => { timer = setTimeout(resolve, 5000) })])
          .catch(() => {}).finally(() => clearTimeout(timer))
      }
      if (coderStop.status === "not-started") await runner.markStop(operation.ticket, { status: "confirmed", detail: "No native coder prompt or unconfirmed creation was admitted; this operation blocks future dispatch" })
      if (["confirmed", "not-started"].includes(coderStop.status) && !executions.has(taskID)) await runner.releaseConfirmedStop(operation.ticket)
    } else if (coderStop.status !== "confirmed" && inspected.record?.status !== "active" && task.sessionID) {
      coderStop.detail = "Task ended between inputs; no active local coder claim was aborted"
      const completed = await runner.completedAdmission(taskID).catch(() => undefined)
      if (completed) {
        const [idle, messages] = await Promise.all([
          sessionIdle(task),
          nativeCall(task, "messages", { path: { id: task.sessionID }, query: { directory: task.worktree, limit: 1 } }, now() + 2000).catch(() => null),
        ])
        const final = Array.isArray(messages?.data) && messages.data.length === 1 ? messages.data[0]?.info : undefined
        if (idle && !messages?.error && final?.id === completed.assistantID && final.role === "assistant" && final.agent === WRITER
          && final.sessionID === task.sessionID && `${final.providerID}/${final.modelID}` === task.snapshot.model.reference
          && transcript.isFinished(final)) {
          coderStop.status = "confirmed"
          coderStop.detail = "Original native engine is idle with the exact latest completed coder admission; no abort or replay sent"
        }
      }
    }
    return coderStop
  }
  // Why the coder of an ended task whose stop this process did not confirm may still be writing;
  // undefined once nothing runs it. Its native loop lives in the NurelCode process that claimed it:
  // a process that has ended runs nothing, and this one runs nothing once it released the claim and
  // the coder's session is idle. Another live process may still run it whatever its runner record
  // says, as observeSettled reads it too.
  const stillRunning = async (task) => {
    if (executions.has(task.id) || taskOperations.has(task.id)) return "its coder's turn in this NurelCode process has not stopped"
    const record = (await runner.inspect(task.id)).record
    if (!record || !alive(record.pid, record.host)) return
    const other = otherProcess(record)
    if (other) return `${other}, which ran its coder, is still running`
    if (record.status === "active") return "its coder's stop in this NurelCode process is not confirmed"
    if (!await sessionIdle(task)) return "its coder's session has not confirmed it is idle"
  }
  // A cancelled task's uncommitted work its cancellation did not save (its coder may still have been
  // running then, or an earlier NurelCode left it) is saved once nothing runs its coder, so a task
  // that continues it carries it too; the cancellation record then says what was saved.
  const saveStranded = async (task) => {
    const records = store.records("cancellations")
    const cancellation = await records.read(`${task.id}.json`)
    if (task.state !== "cancelled" || !task.sessionID || !cancellation || cancellation.saved && !cancellation.saved.error || await stillRunning(task)) return
    await retrySaveRelease(task.id)
    const claimed = await runner.acquireSave(task.id, { allowEnded: true })
    if (!claimed.acquired) return
    return withSaveClaim(claimed.ticket, async () => {
      const latest = await records.read(`${task.id}.json`)
      if (!latest || latest.saved && !latest.saved.error) return
      const saved = await saveWork(task, "cancellation", { ticket: claimed.ticket, allowEnded: true })
      if (saved.skipped) return { deferred: true, reason: saved.error ?? "stale" }
      await store.withStoreLock(() => records.write(`${task.id}.json`, { ...latest, saved }))
    })
  }
  const directApprovalID = async (task) => task.approvalID
    && (await store.records("approval-carries").read(`${task.approvalID}.json`).catch(() => undefined))?.kind === "direct" ? task.approvalID : null
  const cancelReview = async (identity, task, reviewTarget) => {
    const id = reviewTarget ?? task.reviewID ?? await directApprovalID(task)
    if (!id) return { status: "not-started" }
    const { getReviewRunner } = await import("./team-review-runner.js")
    const reviewRunner = getReviewRunner(store.workspace)
    if (reviewRunner) return reviewRunner.cancel(identity, id)
    return { status: "unconfirmed", reviewID: id,
      detail: "Detached review cleanup requires its original review driver; terminal task blocks new admissions" }
  }
  // onlyIf is checked inside the cancellation's own store transaction: a release from another
  // session cancels only a task that is still interrupted at that moment. The task records main's
  // reason, or that it was released (cancelRecord), so every view can say who ended it.
  const cancel = async (identity, taskID, { onlyIf, reason, released, plan, history, restarted, asked } = {}) => {
    const coordinator = await requireCoordinator(identity, taskID)
    if (cancellations.has(taskID)) return cancellations.get(taskID)
    const pending = (async () => {
      const owner = { operation: undefined }
      const task = await store.withStoreLock(async (transaction) => {
        const current = await transaction.task(taskID)
        if (["merged", "timed-out", "rejected", "failed"].includes(current.state)) return current
        if (onlyIf && current.state !== "cancelled" && !await onlyIf(current)) throw new Error(`Task ${taskID} changed while it was being released (now ${current.state}, ${current.phase}); it stays with its session`)
        // Transfer local cleanup before terminal publication can make the job
        // unwind and release its ticket. The same operation may leave its map
        // while we await metadata; retain that exact owner rather than a new one.
        owner.operation = taskOperations.get(taskID)
        const wasCancelling = owner.operation?.cancelling
        if (owner.operation) owner.operation.cancelling = true
        if (current.state === "cancelled") return current
        try {
          return await transaction.transition(taskID, { revision: current.revision, state: "cancelled", phase: "ended", lastError: cancelRecord({ reason, released, plan, history, restarted, asked }) })
        } catch (failure) {
          // Restore cleanup ownership before releasing the metadata lock. The
          // native final may already be waiting on that lock. A committed or
          // unreadable cancellation retains its claim for explicit cleanup.
          const retained = await store.task(taskID).catch(() => null)
          if (owner.operation && retained && retained.state !== "cancelled") owner.operation.cancelling = wasCancelling
          throw failure
        }
      })
      const records = store.records("cancellations")
      const previous = await records.read(`${taskID}.json`)
      if (task.state !== "cancelled") return { taskID, state: task.state, cancelled: false }
      if (previous && (previous.version !== 1 || previous.taskID !== taskID || previous.coordinator !== coordinator.sessionID
        || previous.state !== "cancelled" || previous.cancelled !== true || !["confirmed", "unconfirmed", "not-started"].includes(previous.coderStop?.status)))
        throw new Error("Damaged task cancellation evidence")
      // Publish conservative outcomes before either component starts. Coder
      // ownership/transport errors must not leave its independent reviewer live.
      const reviewTarget = task.reviewID ?? await directApprovalID(task)
      const result = { version: 1, taskID, state: "cancelled", cancelled: true, coordinator: coordinator.sessionID, at: previous?.at ?? now(),
        coderStop: previous?.coderStop ? { ...previous.coderStop } : { status: "unconfirmed", detail: "Original coder cleanup has not been confirmed" },
        reviewStop: reviewTarget ? { status: "unconfirmed", reviewID: reviewTarget,
          detail: task.reviewID ? "Original reviewer cleanup has not been confirmed" : "Direct merge-gate cleanup has not been confirmed" } : { status: "not-started" }, ...previous?.saved ? { saved: previous.saved } : {} }
      await store.withStoreLock(() => records.write(`${taskID}.json`, result))
      const [coderStop, reviewStop] = await Promise.all([
        cancelCoder(task, owner.operation ?? taskOperations.get(taskID), previous).catch((failure) => ({
          status: "unconfirmed", detail: String(failure?.message ?? failure).slice(0, 1000),
        })),
        cancelReview(identity, task, reviewTarget).catch((failure) => ({
          status: "unconfirmed", reviewID: reviewTarget, detail: String(failure?.message ?? failure).slice(0, 1000),
        })),
      ])
      Object.assign(result, { coderStop, reviewStop })
      await store.withStoreLock(() => records.write(`${taskID}.json`, result))
      // Its uncommitted work is committed on its branch, so nothing is stranded and continue_from can
      // go on from it: once its coder has stopped, or once nothing runs it any more, as for an
      // interrupted task an ended process left, which a later session releases. The record keeps
      // what was saved, or why it was not.
      if (!task.sessionID || previous) return result
      const running = coderStop.status === "confirmed" ? undefined : await stillRunning(task).catch((error) => error.message)
      if (running) {
        result.saved = { error: running }
        await store.withStoreLock(() => records.write(`${taskID}.json`, result))
        return result
      }
      await retrySaveRelease(task.id)
      const claimed = await runner.acquireSave(task.id, { allowEnded: true })
      if (!claimed.acquired) {
        result.saved = { error: claimed.reason === "unconfirmed-stop" ? "its coder's native stop is not confirmed" : "another writer currently owns its worktree" }
        await store.withStoreLock(() => records.write(`${taskID}.json`, result))
        return result
      }
      return withSaveClaim(claimed.ticket, async () => {
        const saved = await saveWork(task, "cancellation", { ticket: claimed.ticket, allowEnded: true })
        result.saved = saved.skipped ? { error: saved.error ?? "task worktree ownership changed before saving" } : saved
        await store.withStoreLock(() => records.write(`${taskID}.json`, result))
        return result
      })
    })()
    cancellations.set(taskID, pending)
    try { return await pending } finally { if (cancellations.get(taskID) === pending) cancellations.delete(taskID) }
  }
  const status = async (identity, taskID, { signal } = {}) => {
    signal?.throwIfAborted()
    await requireCoordinator(identity, taskID)
    const describe = async (task) => {
      signal?.throwIfAborted()
      let cleanupError = null
      await retrySaveRelease(task.id).catch((error) => { cleanupError = error.message })
      if (!executions.has(task.id)) await completionNotice(task.id)
      if (!cleanupError && unreleasedSaves.has(task.id)) {
        const noticeError = await store.records("completion-notice-errors").read(`${task.id}.json`).catch(() => undefined)
        if (noticeError?.detail) cleanupError = noticeError.detail
      }
      if (await finishPlan(task.id).catch(() => false)) task = await store.task(task.id)
      if (await orphaned(task)) task = await store.task(task.id)
      let inspected = await runner.inspect(task.id)
      const stop = inspected.record?.nativeStop
      if (task.sessionID && stop && inspected.record.status === "active" && !inspected.record.saveOnly && isLocal(inspected.record) && !executions.has(task.id)) {
        let probe = stopProbes.get(task.id)
        if (!probe) {
          probe = (async () => {
            const ticket = { taskID: task.id, token: inspected.record.token }
            if (stop.status !== "confirmed") {
              signal?.throwIfAborted()
              const observed = await nativeCall(task, "status", { query: { directory: task.worktree }, signal }, now() + 2000).catch(() => null)
              signal?.throwIfAborted()
              const idle = observed && !observed.error && observed.data && typeof observed.data === "object" && !Array.isArray(observed.data)
                && (!observed.data[task.sessionID] || observed.data[task.sessionID].type === "idle")
              if (!idle) return
              await runner.markStop(ticket, { status: "confirmed", detail: "Original native engine now reports idle; inference lease still requires its own completion evidence" })
            }
            unconfirmedStops.delete(task.id)
            await runner.releaseConfirmedStop(ticket)
          })()
          stopProbes.set(task.id, probe)
          void probe.finally(() => { if (stopProbes.get(task.id) === probe) stopProbes.delete(task.id) }).catch(() => {})
        }
        await probe.catch((error) => { cleanupError = error.message })
        signal?.throwIfAborted()
        inspected = await runner.inspect(task.id)
      }
      const wakeError = await store.records("wake-errors").read(`${task.id}.json`)
      const fixError = await store.records("fix-errors").read(`${task.id}.json`)
      const fixIntent = fixError?.detail && task.state === "fixing" ? await store.records("fix-intents").read(`${task.id}-${task.writeEpoch}.json`) : undefined
      const cancellation = await store.records("cancellations").read(`${task.id}.json`)
      // Its line of follow-ups (src/team-submission.js): the parent and root it continues, with what
      // they consumed, and the open gaps it left itself.
      const followUp = await readFollowUp(store, task.id)
      const recovery = await store.records("history-recovery").read(`${task.id}.json`).catch(() => undefined)
      const checkpointStop = ["running", "fixing"].includes(task.state) && !task.candidate && inspected.record?.status === "idle"
        ? await activeCheckpointStop(store, task, { runner: inspected.record }).catch(() => null) : null
      return { ...task, ...task.snapshot.lineage ? { lineage: task.snapshot.lineage } : {},
        ...(recovery ? { historyRecovery: { from: recovery.from, to: recovery.to, recovered: recovery.recovered, ...(recovery.detail ? { detail: recovery.detail } : {}) } } : {}),
        ...followUp ? { followUp: { status: followUp.status, gaps: followUp.gaps, ...(followUp.reportObligations?.length ? { reportObligations: followUp.reportObligations } : {}), child: followUp.child, note: followUp.note } } : {}, execution: { runner: inspected.record?.status ?? "not-started", nativeStop: inspected.record?.nativeStop ?? null,
        ...(checkpointStop ? { checkpointStop } : {}),
        ...(["running", "fixing"].includes(task.state) && !task.candidate && task.phase === "executing" && inspected.record?.status === "idle"
          ? { coordination: await coordinatorQuestionState(store, task).catch((error) => ({ error: error.message })) } : {}),
        ...(cancellation ? { cancellation: { ...cancellation, coderStop: inspected.record?.nativeStop ?? cancellation.coderStop } } : {}),
        ...(cleanupError ? { cleanupError } : {}), ...(wakeError?.detail ? { wakeError: wakeError.detail } : {}),
        ...(fixError?.detail && task.state === "fixing" && fixError.taskID === task.id && fixError.writeEpoch === task.writeEpoch
          && fixError.admissionID === fixIntent?.payload.admissionID ? { fixError: fixError.detail } : {}) } }
    }
    if (taskID) return describe(await store.task(taskID))
    // Every active task the coordinator manages: its own and those it took over (src/team-attach.js taskManagers).
    const managerOf = await taskManagers(store)
    return Promise.all((await store.tasks({ activeOnly: true })).filter((task) => managerOf(task) === identity.sessionID).map(describe))
  }
  const drainFix = async (taskID) => {
    const intent = await fixes.inspect(taskID)
    if (!intent) return null
    if (intent.status === "admitted") return { started: false, pending: false, reason: "Fix already admitted; unfinished work requires explicit resume" }
    const current = await runner.inspect(taskID)
    if (executions.has(taskID) || current.record?.status === "active" || !current.record || current.record.nextSequence <= 1
      || current.admission || current.record.nativeStop && current.record.nativeStop.status !== "confirmed")
      return { started: false, pending: true, reason: "Verified fix waits for the prior coder's confirmed final response and release" }
    const result = await execute(taskID, { fix: intent.payload.admissionID })
    return { ...result, pending: true }
  }
  const drainWake = async (taskID) => {
    if ((await taskRebaseOperations(store, taskID)).some(openTaskRebase)) return { started: false, pending: true, reason: "Private Git awaits root reconciliation; mail remains queued" }
    const fix = await drainFix(taskID)
    if (fix?.pending) return fix
    if (executions.has(taskID)) return { started: false, reason: "busy" }
    const current = await runner.inspect(taskID)
    if (!["running", "fixing"].includes(current.task.state) || !current.task.sessionID || !current.record || current.record.nextSequence <= 1
      || current.admission && current.admission.status !== "completed"
      || current.record.nativeStop && current.record.nativeStop.status !== "confirmed") return null
    // A turn that wrapped up at its budget and is continued comes first, with its own text; a
    // pausing or paused team continues no coder (the resume drains it, src/team-pause.js).
    const latest = current.admission ? undefined : await runner.latestCompletion(taskID)
    const pause = latest?.checkpoint ? await readTeamPause(store) : undefined
    const continuation = latest?.checkpoint && !(pause && pause.state !== "resuming") && await unsubmitted(taskID, latest)() ? await checkpointContinuation(store, current.task, latest) : undefined
    if (continuation) return execute(taskID, { kind: "mail", text: continuation })
    const pending = await wakes.pending(taskID)
    if (!pending) return null
    const result = await execute(taskID, { kind: "mail", text: pending.text, wake: true })
    if (result.started) await store.records("wake-errors").write(`${taskID}.json`, { taskID, at: now(), detail: null })
    return result
  }
  const taskWake = async (taskID, input) => {
    const task = await store.task(taskID).catch((error) => { if (error.code === "ENOENT") return; throw error })
    if (!task) return { delivered: false, reason: "unknown task" }
    if (["merged", "cancelled", "timed-out", "rejected", "failed"].includes(task.state)) return { delivered: false, reason: "task has ended" }
    if (input?.source === "mail") {
      if (["ready", "integrating"].includes(task.state))
        return { delivered: false, queued: false, reason: "Mail saved only. The candidate is frozen. No coder turn is scheduled. Check workflow_task_status for the merge outcome." }
      const requested = await wakes.request(taskID)
      if (!requested.queued) return { delivered: false, ...requested }
      const result = await drainWake(taskID)
      if (result?.pending) return { delivered: false, queued: true, reason: "Verified fix takes priority; mail remains queued for the next safe boundary" }
      // A sender learns why no answer comes yet: a coder in review or testing is paused until its next fix.
      return { delivered: result?.started === true, queued: true,
        ...(result?.started ? {} : { reason: result?.reason ?? (["running", "fixing"].includes(task.state) ? "original assignment is not completed; wake remains queued for a safe idle boundary"
          : `${task.agent} is paused while its candidate is reviewed or tested and reads this mail when it next works`) }) }
    }
    if ((await taskRebaseOperations(store, taskID)).some(openTaskRebase)) return { delivered: false, reason: "Private Git owns this task until root reconciliation" }
    if (executions.has(taskID)) return { delivered: false, reason: "busy" }
    if (!["running", "fixing"].includes(task.state)) return { delivered: false, reason: "task is in review or testing; mail remains queued" }
    const current = await runner.inspect(taskID)
    if (!task.sessionID || !current.record || current.record.nextSequence <= 1 || current.admission && current.admission.status !== "completed")
      return { delivered: false, reason: "original assignment is not completed; mail remains in the inbox for explicit resume" }
    if (typeof input?.text !== "string" || !input.text || input.text.length > 16384) throw new Error("Invalid bounded team wake")
    const fix = await drainFix(taskID)
    if (fix?.pending) return { delivered: false, reason: "Verified fix takes priority over a new mail input" }
    // Durable inbox is authoritative. A live remote runner refuses the claim;
    // mail remains pending and appears at its next safe tool/admission boundary.
    const result = await execute(taskID, { kind: "mail", text: input.text })
    return { delivered: result.started, ...(result.reason ? { reason: result.reason } : {}) }
  }
  const wait = async (taskID) => {
    let result
    while (executions.has(taskID) || settlements.has(taskID) || handoffs.has(taskID)) {
      const job = executions.get(taskID)
      const settled = settlements.get(taskID)
      if (job) result = await job
      await settled
      await handoffs.get(taskID)
    }
    return result
  }
  const startConflict = async (identity, operationID, { authorize } = {}) => {
    const source = await readConflictIntent(store, operationID)
    await requireCoordinator(identity, source.task.id)
    if (!source.intent) throw new Error("Conflict repair lacks its prepared immutable input")
    const current = await runner.inspect(source.task.id)
    if (source.intent.status === "admitted" || current.admission)
      return { started: false, pending: !!current.admission, reason: "Conflict repair was already admitted; reconcile or explicitly resume unfinished native work" }
    // Pending: the merge queue starts the repair again once the team resumes.
    const pause = await readTeamPause(store)
    if (pause && pause.state !== "resuming") return { started: false, pending: true, reason: pausedRefusal(pause, "the conflict repair waits") }
    return execute(source.task.id, { conflict: operationID, authorize })
  }
  for (const task of await store.tasks({ activeOnly: true })) await completionNotice(task.id)
  for (const task of await store.tasks({ activeOnly: true })) await orphaned(task).catch(() => {})
  // A terminal task can have been archived before its failure notice was delivered.
  for (const task of await store.tasks()) await failureNotice(task.id)
  const onFailure = (listener) => { failureListeners.add(listener); return () => failureListeners.delete(listener) }
  const onAdmitted = (listener) => { admissionListeners.add(listener); return () => admissionListeners.delete(listener) }
  const interrupt = () => {
    shutdown.operation ??= Promise.allSettled([...taskOperations].map(async ([taskID, operation]) => {
      operation.cancelling = true
      return cancelCoder(await store.task(taskID), operation, undefined, "NurelCode is stopping; task interrupted and private work retained")
    }))
    return shutdown.operation
  }
  const linkRecovery = async (parentID, successorID) => {
    const parent = await store.task(parentID)
    await linkSuccessor(parent, successorID)
    const records = store.records("history-recovery")
    const prior = await records.read(`${parentID}.json`).catch(() => undefined)
    if (!await records.read(`${successorID}.json`).catch(() => undefined))
      await records.write(`${successorID}.json`, { version: 1, taskID: successorID, from: parentID, recovered: 0, to: null, automatic: false, at: now() })
    if (prior) await records.write(`${parentID}.json`, { ...prior, status: "started", to: successorID })
  }
  return { store, runner, system, start, linkRecovery, materialise, settleFollowUp, resume, completeRecoveries, stop, cancel, status, cleanup, wake: taskWake, drainFix, drainWake, execute, wait, interrupt, verifySettled, verifyReviewSettled, verifyConflictSettled, startConflict, registerCoordinator: store.registerCoordinator, onFailure, onAdmitted }
}

// What main does with a task whose coder's last turn ended, the one answer resume and continue_from
// give, so neither sends main to the other: a coder at work takes its next step as mail, which starts
// its next turn in the same session and keeps its branch; the team moves submitted work by itself.
function nextStep(task) {
  if (["running", "fixing"].includes(task.state))
    return `Send ${task.agent} its next step with workflow_message (to: "${task.id}", urgent: true, intent: "request"): that starts its next turn in the same session on branch ${task.branch}, keeping its commits.`
  if (task.state === "tests-failed")
    return `Nothing runs its candidate again (${task.lastError?.slice(0, 1500) ?? "its merge gate failed"}); its commits stay on branch ${task.branch}.`
  return `It is ${task.state}: its work is submitted, and the team reviews, tests and merges it by itself; workflow_task_status shows where it stands.${task.lastError ? ` ${task.lastError.slice(0, 1500)}` : ""}`
}

// Why the tool calls a coder started (src/team-cleanup.js runningClaims) keep its work from being
// saved, and what ends that: the first by its tool, claim and process, and how many more there are.
function claimWait(running) {
  const claim = running[0].claim
  const elsewhere = !thisMachine(claim)
  const call = `its ${claim.tool ?? "unnamed"} call (tool claim ${running[0].name.slice(0, -5)}, NurelCode process ${claim.pid}${elsewhere ? ` on ${machineOf(claim)}` : ""})`
    + (running.length > 1 ? ` and ${running.length - 1} more` : "")
  const yourself = "commit the work yourself once nothing runs in its worktree"
  // What a record whose own mark cannot tell its boot predates, as cleanup says it (src/team-cleanup.js stillRuns).
  const predates = isBootID(claim.boot) ? "machine identity" : "boot identity"
  if (running[0].witnessed?.boot === "this") return `${call} may still be writing: its record predates ${predates}, so only a restart of this machine shows that call ended; ${yourself}`
  if (running[0].witnessed?.boot === "unknown") return `${call} may still be writing: its record predates ${predates}, and NurelCode could not note it (${running[0].witnessed.detail}); ${yourself}`
  if (elsewhere) return `${call} may still be writing on that machine; it stops blocking once that call returns there, or ${yourself}`
  if (alive(claim.pid, claim.host, claim)) return `${call} was still running after 20 s; it stops blocking once that call returns, or ${yourself}`
  return `${call} may still be writing: that process has ended, but a command it started can outlive it, so only a restart of this machine shows it ended; ${yourself}`
}

// The refusal of a summary that would drop the turns an earlier failed summary hides: the runtime
// stores it as an API error whose body carries NurelCode's stable type (src/generation-runtime.js).
function summaryRefused(info) {
  if (transcript.failure(info)?.kind !== "api" || typeof info.error.data?.responseBody !== "string") return false
  return (() => { try { return JSON.parse(info.error.data.responseBody) } catch { return undefined } })()?.error?.type === "nurel_summary_input"
}

// A history-blocked task's lastError: what stopped it, then why (what NurelCode does about it), then
// what main can do.
function blockedText(task, why) {
  return `History blocked: an earlier summary in ${task.agent}'s session failed, and NurelCode will not summarize past it, which would drop the turns before it, so this session cannot continue; resuming it is refused again.${why ? ` ${why}` : ""} Next: workflow_task_resume continues the task in a fresh session as a new task that carries its committed work (as continue_from does); or cancel it with workflow_task_cancel and start a new task with workflow_task_start continue_from: "${task.id}".`
}

// Why a task NurelCode already continued in a fresh session is not continued again by itself.
function blockedAgain(from) {
  return `It already continues task ${from} in the fresh session NurelCode started when that one was history blocked, so NurelCode stops here instead of spending resumes.`
}

// A history-blocked task whose recovery cancelled it, while its successor is not linked yet.
function unfinishedRecovery(task, record) {
  return ["intent", "starting"].includes(record?.status) && !record.to && task.state === "cancelled" && task.lastError === cancelRecord({ history: true })
}
