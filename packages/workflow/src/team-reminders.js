import { stat } from "node:fs/promises"
import path from "node:path"
import { recordDigest } from "./record-digest.js"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { REPETITION_ERROR } from "./repetition.js"
import { readInbox, sendMail } from "./team-mail.js"
import { exhaustedConflict, openTaskRebase, queueResumes, restartAdvice, taskRebaseOperations } from "./team-rebase-record.js"
import { openIntegration } from "./team-integrate.js"
import { readConflictIntent } from "./team-conflict-record.js"
import { blockedReviewFailure, completedNativeApproval, readReviewStall } from "./team-review-recovery.js"
import { setupFailureText } from "./team-setup.js"
import { agentRole } from "./team-config.js"
import { freeLanes, placements, replacementReviewer } from "./team-placement.js"
import { HOST, alive, machineOf, thisMachine } from "./lock.js"
import { createTaskWakes } from "./team-wakes.js"
import { MODEL } from "./asset-index.js"
import { integrationHold, REPAIR_GUIDE } from "./team-integration-hold.js"
import { taskNoticeBody } from "./team-notice-work.js"
import { waitingForCoordinatorInTransaction } from "./team-questions.js"
import { blockedReviewRefund, reviewRoundsUsed } from "./team-review-refunds.js"
import { readReview } from "./team-review-record.js"
import { reviewCheckIdentity, validateReviewCheck } from "./team-review-checks.js"
import { readGateEnvironment } from "./team-gate-environment.js"
import { readTaskApproval } from "./team-approval.js"
import { logTeam } from "./team-log.js"
import { ACT_ADVICE, CUT_OFF_ADVICE } from "./cut-off.js"
import { withTimeout } from "./timeout-signal.js"
import { assessGoal, loadGoal, staleNote } from "./goal.js"
import { recheckNotice } from "./goal-recheck.js"
import { followUpNote, readFollowUp, recordFollowUp, submitScript } from "./team-submission.js"
import { readTeamPause } from "./team-pause.js"
import { currentKey } from "./keys.js"
import { ENDED } from "./task-states.js"

// Root helpers kept out of team-plugin.js: the runtime calls every function a plugin module
// exports as a plugin, so a plugin module must export nothing but plugins.

// A coder turn that ended without submitting already told the coordinator. Under
// auto-merge an idle coordinator will not answer, so the root asks the coder itself:
// one urgent request per such turn, which wakes the idle coder. The delivery is keyed
// per turn, and the cap of REMINDERS turns per task is kept in the store, so neither a
// retry nor a reloaded root repeats or exceeds it. reminded holds the turns this root
// has delivered; temporary busy or failed attempts stay unsettled and are retried.
// A turn that stopped with reasoning alone or hit its length limit while thinking (admission.cutOff) is
// reminded to think briefly and act, one cut off after it wrote or called tools ("partial") to check
// what it did and go on in smaller steps; one cut off again straight after that reminder is
// reported to the coordinator instead. After a task's second such turn that ended normally (not cut
// off; budget checkpoints, outages, aborts and compactions never complete unsubmitted here), its
// next reminder is the submit script (src/team-submission.js), once, and main is told once.
const REMINDERS = 3
// The finish reasons a provider ends a reply with, as the runtime stores them: a reply that has one
// (and no error) was finished by the server that generated it.
const PROVIDER_FINISHES = new Set(["stop", "length", "tool-calls", "tool_calls", "content-filter"])
const SUBMIT_MODE = 2

// How long a merge notice waits for the goal's assessment before it goes without its goal section.
const GOAL_NOTE_MS = 5000

// Which coders are free when the coordinator is woken, beside what the others work on, and the
// free openings per server, so planned work is started on idle capacity instead of waiting for a
// merge. A coder holding any unfinished task is not free. Nothing is said when every coder is
// busy or their servers have no room. Free coders are listed best first (src/team-placement.js); load is liveLoad's.
export function teamCapacity(registry, tasks, load = new Map(), standing = new Map()) {
  const coders = Object.entries(registry.specialists).filter(([, item]) => item.enabled && item.kind === "agent" && agentRole(item) === "coder").map(([id]) => id)
  const open = tasks.filter((task) => !ENDED.has(task.state))
  // A coder's standing (src/team-standing.js) shows beside its name, so main can weigh it when naming one.
  const free = placements(registry, { agents: coders, immediate: true, busy: new Set(open.map((task) => task.agent)), load, standing })
    .map((option) => standing.get(option.agent) ? `${option.agent} standing ${standing.get(option.agent) > 0 ? "+" : ""}${standing.get(option.agent)}` : option.agent)
  if (!free.length) return ""
  const working = open.filter((task) => coders.includes(task.agent)).map((task) => `${task.agent} ${task.phase === "interrupted" ? "interrupted" : task.phase === "stopped" || task.checkpointStop ? "stopped" : task.state} on "${task.title}"`)
  const lanes = freeLanes(registry, load)
  return `Team now: ${free.length} of ${coders.length} coders free, best first (${free.join(", ")})${working.length ? `; ${working.join("; ")}` : ""}.${lanes ? ` Free lanes: ${lanes}.` : ""}`
}

// A guard stop ends a generation deliberately. Replaying its frozen input
// can repeat the loop before the coder reaches a tool that announces new mail.
export function repetitionStopped(task) {
  return task.phase === "interrupted" && ["running", "fixing"].includes(task.state) && Boolean(task.lastError?.includes(REPETITION_ERROR))
}

async function repetitionRecovery(store, task) {
  const inbox = await readInbox(store, { role: "coder", taskID: task.id }, { limit: 50, consume: false }).catch(() => undefined)
  const steer = inbox?.messages.findLast((message) => message.from.role === "coordinator" && !message.by)
  const pending = steer ? ` Unread coordinator message ${steer.id} (excerpt): ${steer.body.slice(0, 600)}` : ""
  return `Resolve this loop now. Check workflow_task_status and the last completed action. Do not replay the same assignment with workflow_task_resume. Once the stop and saved work are confirmed, use workflow_task_cancel and workflow_task_start continue_from: "${task.id}" with a fresh brief, preferably another free coder. Carry forward any steering explicitly. Give one small executable check as the first step, compare its result with the requirement and report any discrepancy. Verify uncertain side effects before repeating them.${pending}`
}

// A stalled turn is NurelCode's to resume (src/team-broker.js resumeStalled), so main hears of it
// only when it repeats, from its watch (src/team-watch.js).
export function taskFailure(task) {
  return typeof task.lastError === "string" && task.lastError.trim().length > 0
    && (task.phase === "interrupted" && !["merged", "cancelled"].includes(task.state) && !task.lastError.startsWith("Stalled turn:")
      || ["timed-out", "rejected", "failed"].includes(task.state)
      || task.state === "tests-failed")
}

// Freeze the historical set before writing silent receipts. Initialization may
// crash partway through; replay must never add a later merge to that old set.
export async function initializeMergeNotices(store) {
  const records = store.records("merge-notices")
  const saved = await records.read("cutover.json")
  if (saved && requireMergeCutover(saved).status === "complete") return saved
  return store.withStoreLock(async () => {
    const prior = await records.read("cutover.json")
    const cutover = prior ? requireMergeCutover(prior) : { version: 1, at: Date.now(), status: "preparing",
      tasks: (await store.tasks()).filter(task => task.state === "merged").map(task => task.id) }
    if (cutover.status === "complete") return cutover
    if (!prior) await records.write("cutover.json", cutover)
    for (const taskID of cutover.tasks) {
      if ((await store.task(taskID)).state !== "merged") throw new Error("Historical merge cutover task is not merged")
      const notice = await records.read(`${taskID}.json`)
      if (notice?.version === 1 && notice.taskID === taskID && notice.silent === true && notice.cutoverAt === cutover.at) continue
      await records.write(`${taskID}.json`, { version: 1, taskID, silent: true, cutoverAt: cutover.at })
    }
    const complete = { ...cutover, status: "complete" }
    await records.write("cutover.json", complete)
    return complete
  })
}

function requireMergeCutover(record) {
  if (record?.version !== 1 || !Number.isSafeInteger(record.at) || record.at < 0
    || !["preparing", "complete"].includes(record.status) || !Array.isArray(record.tasks)
    || record.tasks.some(id => !/^task-[a-f0-9]{32}$/.test(id)) || new Set(record.tasks).size !== record.tasks.length)
    throw new Error("Damaged merge notice cutover")
  return record
}

async function integratedVisualNote(store, request) {
  const { integratedPlay } = await import("./visual-baseline.js")
  const result = await integratedPlay(store.workspace, { automatic: true, commit: request.candidate.commit,
    idle: async () => !(await store.tasks({ activeOnly: true })).length }).catch((error) => ({ passed: false, summary: error.message }))
  if (!result) return ""
  const id = result.visual?.id ?? result.id
  return ` Integrated visuals${id ? " " + id : ""}: ${result.summary.slice(0, 700)}${result.passed ? "" : " Hold completion. Inspect the affected view and rerun nurelcode testing play after fixing it."}`
}

// Freeze the merge report before keyed mail publication: active work can change
// between a crash and replay, while a delivery receipt requires the same payload.
// Coordinator identity remains usable after terminal worktrees are retired.
export async function notifyTaskMerged(store, request) {
  if (request.status !== "merged" || request.outcome !== "merged") return
  const records = store.records("merge-notices")
  const key = recordDigest(["task-merged", request.taskID, request.coordinator,
    request.target, request.candidate, request.intentID])
  const prior = await records.read(`${request.taskID}.json`)
  if (prior?.silent === true) {
    const cutover = requireMergeCutover(await records.read("cutover.json"))
    if (prior.version !== 1 || prior.taskID !== request.taskID || prior.cutoverAt !== cutover.at
      || cutover.status !== "complete" || !cutover.tasks.includes(request.taskID)) throw new Error("Damaged silent merge notice")
    return
  }
  const current = async () => {
    const latest = await store.records("integration-queue").read(`${request.taskID}.json`)
    const task = await store.task(request.taskID)
    if (latest?.status !== "merged" || latest.outcome !== "merged" || latest.requestedAt !== request.requestedAt
      || latest.coordinator !== request.coordinator || latest.target !== request.target || latest.intentID !== request.intentID
      || latest.candidate?.commit !== request.candidate?.commit || latest.candidate?.tree !== request.candidate?.tree
      || task.state !== "merged" || task.coordinator.sessionID !== request.coordinator
      || task.candidate?.commit !== request.candidate?.commit || task.candidate?.tree !== request.candidate?.tree
      || !/^int-[a-f0-9]{32}$/.test(request.intentID ?? "")) return
    const intent = await store.records("integrations").read(`${request.intentID}.json`)
    return intent?.phase === "done" && intent.outcome === "merged" && intent.taskID === task.id
      && intent.target === request.target && intent.new?.commit === task.candidate.commit && intent.new?.tree === task.candidate.tree ? task : undefined
  }
  // A carried check can become ready and merge in one sweep. Keep its separate
  // flaky notice recoverable after the task leaves the active task list.
  if (request.flakyNoticePending === true) {
    const task = await current()
    if (task) await flushFlakyTests(store, task, request).catch(() => undefined)
  }
  if (prior?.version === 1 && prior.deliveryKey === key && prior.messageID) return
  // The goal as this merge left it, read once the merge is proven and outside every lock (it hashes the
  // criteria's files); a notice already frozen keeps its words. A goal that cannot be read within
  // GOAL_NOTE_MS adds nothing, and never holds back the notice or the cleanup after it.
  const verified = !prior && await current().catch(() => undefined)
  // Capture the combined result only after the last task settles. Never hold
  // the team store lock during a browser launch or undo a published merge.
  const visual = verified ? await integratedVisualNote(store, request) : ""
  // No approved baseline yet: point Main at the existing journey without launching
  // a new project's serve command automatically or trusting a branch preview.
  const journey = verified && !visual && await stat(path.join(store.workspace, "test/journey.json")).then((info) => info.isFile(), () => false)
  const assessed = !verified ? undefined : await Promise.race([
    loadGoal(store.workspace).then((ledger) => ledger.goal ? assessGoal(store.workspace, ledger) : undefined).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, GOAL_NOTE_MS).unref())])
  // The gaps its manifest left are kept as its one follow-up before the notice that names them
  // (src/team-submission.js); the integration queue keeps them first, before its cleanup.
  if (!prior && await current().catch(() => undefined)) await recordFollowUp(store, request)
  const planned = await store.withStoreLock(async () => {
    const task = await current()
    if (!task) return
    const saved = await records.read(`${task.id}.json`)
    if (saved) {
      if (saved.version !== 1 || saved.taskID !== task.id || saved.deliveryKey !== key || typeof saved.body !== "string")
        throw new Error("Damaged merge notice")
      return { task, record: saved }
    }
    const active = (await store.tasks({ activeOnly: true, readable: true })).filter(item => item.coordinator.sessionID === task.coordinator.sessionID).length
    // The criteria this merge left stale, each named once: what main was told is kept, so a later
    // merge names only criteria that went stale since, and none when nothing did.
    const told = store.records("goal-notes")
    const goal = assessed && staleNote(assessed, (await told.read("stale.json"))?.keys ?? [], { commit: task.candidate.commit })
    const followUp = await readFollowUp(store, task.id)
    const followUpText = followUp?.kind === "merged" ? followUpNote(followUp) : ""
    const check = !active && journey ? " Verify the combined build with nurelcode testing play before more polish. Inspect the first failed step and its frame, repair that path and rerun. Branch screenshots cannot prove the integrated journey." : visual
    const assets = task.candidate.files?.filter((file) => MODEL.test(file)).slice(0, 8)
    const models = assets?.length
      ? ` If these models belong in a game, check the running scene for placeholders. In Godot compare audit meshSources and the tracked actor's bounds.models with ${JSON.stringify(assets.map((file) => file.slice(0, 200)))}. Reuse the models and assign only missing integration. Verify scale, collisions and unobstructed gameplay framing. For movers test the actual keys, camera-relative travel and visible front after turns. Align the imported visual to the controller.` : ""
    const declined = await import("./asset-find-gate.js").then(({ declinedAssetsLines }) => declinedAssetsLines(store.workspace, task.snapshot)).catch(() => [])
    // The note names the goal and revision it was assessed at, so a goal changed before delivery shows.
    const record = { version: 1, taskID: task.id, deliveryKey: key, ...goal?.text ? { goal: { id: assessed.goal.id, revision: assessed.revision, commit: task.candidate.commit } } : {},
      body: `Automatic team notice: ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) merged into ${request.target} at ${task.candidate.commit}; ${active} tasks still active for this coordinator at merge notification.${check} Start follow-up work only if this merge unblocks a remaining requirement within the request limit.${models}${followUpText ? ` ${followUpText}` : ""} Read workflow_inbox for other updates.${declined.length ? `\n\n${declined.join("\n")}` : ""}${goal?.text ? `\n\n${goal.text}` : ""}` }
    await records.write(`${task.id}.json`, record)
    // After the notice: a stop between the two names these criteria again with the next merge, never not at all.
    if (goal) await told.write("stale.json", { version: 1, goal: assessed.goal.id, keys: goal.keys })
    return { task, record }
  })
  if (!planned || planned.record.messageID) return
  const actor = await store.actor(planned.task.coordinator)
  const sent = await sendMail(store, actor, { to: "coordinator", intent: "update", urgent: true, body: planned.record.body }, {
    noticeTask: request.taskID, deliveryKey: key, beforeSend: async () => !!await current(),
  })
  if (sent.id) await store.withStoreLock(async () => {
    const saved = await records.read(`${request.taskID}.json`)
    if (saved?.deliveryKey === key) await records.write(`${request.taskID}.json`, { ...saved, messageID: sent.id })
  })
  return sent
}

// What a goal re-check pass settled (src/goal-recheck.js) goes, urgently, to the main session that
// manages the goal's newest task, so an idle one wakes and acts on it: report a met goal, work on a
// failing criterion, repeat a review, or run a blocked check. Keyed by the results, so a retried
// delivery is one message. Nothing for a pass that settled nothing, or a team with no task yet.
export async function notifyRecheck(store, results) {
  const ledger = await loadGoal(store.workspace)
  const assessed = ledger.goal ? await assessGoal(store.workspace, ledger) : undefined
  const body = assessed ? recheckNotice(assessed, results) : ""
  if (!body) return
  const tasks = (await store.tasks({ readable: true })).toSorted((a, b) => b.createdAt - a.createdAt)
  const task = tasks.find((item) => item.snapshot.goal?.goal === assessed.goal.id) ?? tasks[0]
  if (!task) return
  const key = recordDigest(["goal-recheck", assessed.goal.id, results])
  return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "update", urgent: true, body }, { noticeTask: task.id, deliveryKey: key })
}

export async function notifyTaskFailure(store, task) {
  if (!taskFailure(task)) return
  const notices = store.records("failure-notices")
  const failureHash = recordDigest([task.id, task.snapshotDigest, task.revision,
    task.state, task.phase, task.lastError])
  const prior = await notices.read(`${task.id}.json`)
  // The task revision changes on a new attempt. Once this exact failure was
  // delivered, polling need not load its runner, setup, actor or mailbox again.
  if (prior?.version === 1 && prior.taskID === task.id && prior.failureHash === failureHash) return
  const fingerprint = async (current) => {
    if (!taskFailure(current)) return null
    const runner = await store.records("runners").read(`${current.id}.json`)
    const setup = await store.records("setup").read(`${current.id}.json`)
    return recordDigest(["task-failure", current.id, current.snapshotDigest,
      current.state, current.phase, current.lastError, runner?.token ?? null, setup?.id ?? null])
  }
  const key = await fingerprint(task)
  const actor = await store.actor(task.coordinator)
  const setup = !task.sessionID
  const record = setup ? await store.records("setup").read(`${task.id}.json`) : null
  const detail = record?.status === "failed" && record.taskID === task.id && record.snapshotDigest === task.snapshotDigest
    && record.directory === task.worktree ? setupFailureText(record.result) : undefined
  const action = setup
    ? "Inspect the recorded setup output. Use workflow_task_cancel, then workflow_task_start with the same objective and paths to create a replacement using the current setup command. Resuming this task keeps its frozen setup command."
    : ["timed-out", "rejected", "failed"].includes(task.state)
      ? `Resolve it now, without waiting for the user: it has ended, so start a replacement with workflow_task_start continue_from: "${task.id}", which continues from its branch ${task.branch} and its committed work.`
      // Nothing runs a failed candidate again, and its coder has no turn to resume.
      : task.state === "tests-failed"
        ? `Resolve it now, without waiting for the user: nothing runs this candidate again, so cancel it with workflow_task_cancel and start a replacement with workflow_task_start continue_from: "${task.id}", which continues from its branch ${task.branch} and its committed work.`
      // Its session refuses every further turn (src/team-broker.js): resuming continues it in a fresh one.
      : task.disposition?.kind === "history-blocked"
        ? `Resolve it now, without waiting for the user: workflow_task_resume continues it in a fresh session (never the blocked one) as a new task carrying its committed work from branch ${task.branch}; or cancel it with workflow_task_cancel and start a replacement with workflow_task_start continue_from: "${task.id}".`
        : repetitionStopped(task) ? await repetitionRecovery(store, task)
        : `Resolve it now, without waiting for the user: if workflow_task_status shows it interrupted with its stop confirmed, resume it with workflow_task_resume; otherwise cancel it with workflow_task_cancel and start a replacement with workflow_task_start continue_from: "${task.id}", which continues from its branch ${task.branch} and its committed work.`
  // A final rejection, a failed merge gate and a crash are what later tasks learn from.
  const lesson = task.state === "rejected" || task.state === "tests-failed" || task.phase === "interrupted"
    ? " If it shows a better way to work that later tasks should know, add a lesson with workflow_lesson_propose; it applies at once, and the user may undo it in /lessons. If it shows an agent did something it must not be able to do, that is a missing permission, not a lesson: tell the user, so the harness refuses it." : ""
  const sent = await sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: true,
    body: await taskNoticeBody(store, task, key, `Automatic team notice: ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) stopped: ${task.lastError.slice(0, 2000)}.${detail && !task.lastError.includes(detail) ? ` Recorded setup cause: ${detail}.` : ""} ${action} Unconfirmed process or Git ownership must be reconciled before replacement; private work, frozen settings and consumed budgets are retained.${lesson}`) }, {
    noticeTask: task.id, deliveryKey: key,
    beforeSend: async () => await fingerprint(await store.task(task.id)) === key,
  })
  if (sent.id) await notices.write(`${task.id}.json`, { version: 1, taskID: task.id, failureHash, deliveryKey: key, messageID: sent.id })
  return sent
}

// Freeze evidence before publishing ready. A failed metadata write can resume
// the cached passing check; mail delivery may lag behind a later private rebase.
export async function prepareFlakyTestNotice(store, task) {
  if (!task.reviewID && !task.approvalID || !["testing", "ready", "integrating", "merged"].includes(task.state)) return
  const source = () => readFlakyTest(store, task)
  const observed = await source()
  if (!observed) return
  const records = store.records("flaky-test-notices")
  const planned = await store.withStoreLock(async () => {
    const current = await source()
    if (!current || current.check.id !== observed.check.id) return
    const prior = await records.read(`${current.check.id}.json`)
    if (prior) {
      requireFlakyNotice(prior, current)
      return prior
    }
    const record = { version: 1, taskID: task.id, reviewID: current.review?.id ?? null, approvalID: current.task.approvalID ?? null,
      subjectID: current.subject.id, checkID: current.check.id, identityHash: current.check.identityHash,
      deliveryKey: createHash("sha256").update(`flaky-test:${task.id}:${current.subject.id}:${current.check.id}`).digest("hex"),
      body: `Automatic team notice: flaky test gate for ${current.task.agent} task ${task.id} (${current.task.title.slice(0, 500)}). The first broker test failed (exit ${current.check.previousAttempts[0].result.code}); its one retry passed on the same exact candidate ${current.check.candidate.commit}. Both runs are recorded under ${current.task.approvalID ? current.review ? `approval ${current.subject.id} from original review ${current.review.id}` : `direct merge gate ${current.subject.id} (no reviewer enabled)` : `review ${current.review.id}`}. Command: ${current.check.plan?.command ?? current.check.command}. The original task deadline and allowances were retained; investigate the flaky check if it recurs.` }
    await records.publish(`${current.check.id}.json`, record)
    return record
  })
  return planned
}

export async function notifyFlakyTest(store, task) {
  const planned = await prepareFlakyTestNotice(store, task)
  return planned && deliverFlakyTest(store, task, planned)
}

async function deliverFlakyTest(store, task, planned) {
  const source = () => readFlakyTest(store, task, planned)
  const current = await source()
  if (!current) return
  requireFlakyNotice(planned, current)
  if (!planned || planned.messageID) return
  const records = store.records("flaky-test-notices")
  const sent = await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "update", urgent: true, body: planned.body }, {
    noticeTask: task.id, deliveryKey: planned.deliveryKey, beforeSend: async () => (await source())?.check.id === planned.checkID,
  })
  if (sent.id) await store.withStoreLock(async () => {
    const saved = await records.read(`${planned.checkID}.json`)
    if (saved?.deliveryKey === planned.deliveryKey) await records.write(`${planned.checkID}.json`, { ...saved, messageID: sent.id })
  })
  return sent
}

// Only queued work with an outstanding notice scans these receipts. Ordinary
// polling and historical merges without the flag retain their cheap paths.
export async function flushFlakyTests(store, task, request) {
  if (request.flakyNoticePending !== true || request.taskID !== task.id) return
  const records = store.records("flaky-test-notices")
  const pending = async () => (await Promise.all((await records.list()).map((name) => records.read(name))))
    .filter((notice) => notice?.taskID === task.id)
  const notices = await pending()
  if (!notices.length) return
  for (const notice of notices) await deliverFlakyTest(store, task, notice)
  await store.withStoreLock(async () => {
    const latest = await store.records("integration-queue").read(`${task.id}.json`)
    if (latest?.requestedAt !== request.requestedAt || latest.intentID !== request.intentID
      || !(await pending()).every((notice) => /^\d{12}$/.test(notice.messageID ?? ""))) return
    await store.records("integration-queue").write(`${task.id}.json`, { ...latest, flakyNoticePending: false })
  })
}

function requireFlakyNotice(notice, source) {
  if (notice.version !== 1 || notice.taskID !== source.task.id || (notice.reviewID ?? null) !== (source.review?.id ?? null) || notice.checkID !== source.check.id
    || (notice.approvalID ?? null) !== (source.task.approvalID ?? null) || (notice.subjectID ?? notice.reviewID) !== source.subject.id
    || notice.identityHash !== source.check.identityHash || typeof notice.body !== "string" || !notice.body.trim()
    || Buffer.byteLength(notice.body) > 16384
    || notice.deliveryKey !== createHash("sha256").update(`flaky-test:${source.task.id}:${source.subject.id}:${source.check.id}`).digest("hex")
    || notice.messageID !== undefined && !/^\d{12}$/.test(notice.messageID)) throw new Error("Damaged flaky test notice")
}

async function readFlakyTest(store, task, planned) {
  const current = await store.task(task.id)
  if (planned) {
    if (planned.taskID !== current.id) throw new Error("Flaky notice belongs to a different task")
    const carry = planned.approvalID && await store.records("approval-carries").read(`${planned.approvalID}.json`)
    const approved = carry && await readTaskApproval(store, { ...current, candidate: carry.candidate, reviewID: null, approvalID: carry.id },
      { active: false, tests: false, deadline: false })
    const review = approved ? approved.review : (await readReview(store, planned.reviewID, { active: false, deadline: false })).review
    const subject = approved?.subject ?? review
    if (planned.approvalID && !approved || review && review.taskID !== current.id) throw new Error("Flaky notice source changed")
    const historical = { ...current, candidate: subject.candidate, reviewID: approved ? null : review.id, approvalID: approved?.approval.id ?? null }
    const environment = await readGateEnvironment(store, historical, subject)
    const check = validateReviewCheck(await store.records(`review-checks/${subject.id}`).read("test.json"), reviewCheckIdentity(historical, subject, "test", environment))
    if (check?.status !== "passed" || check.flaky !== true || check.previousAttempts?.length !== 1) throw new Error("Flaky notice check changed")
    return { task: historical, review, subject, check }
  }
  if (current.reviewID !== task.reviewID || (current.approvalID ?? null) !== (task.approvalID ?? null)
    || !["testing", "ready", "integrating", "merged"].includes(current.state)) return
  const carried = current.approvalID ? await readTaskApproval(store, current, { tests: false, deadline: false }) : undefined
  const review = carried ? carried.review : (await readReview(store, current.reviewID, { deadline: false })).review
  const subject = carried?.subject ?? review
  const environment = await readGateEnvironment(store, current, subject)
  const check = validateReviewCheck(await store.records(`review-checks/${subject.id}`).read("test.json"), reviewCheckIdentity(current, subject, "test", environment))
  return check?.status === "passed" && check.flaky === true && check.previousAttempts?.length === 1 ? { task: current, review, subject, check } : undefined
}

// Refusal delivery is independent of the root's one-shot resume marker. Freeze
// the reason once, then recover mail without another resume or changed payload.
export async function notifyReviewResumeFailure({ store, execution }, task, failure) {
  const records = store.records(`review-resume-failures/${task.id}`)
  const sourceHash = failure?.source ? recordDigest(failure.source) : undefined
  if (failure?.cause !== undefined) {
    if (failure.source.task.id !== task.id) throw new Error("Review refusal belongs to a different task")
    const record = { version: 1, taskID: task.id, reviewID: failure.source.review.id, sourceHash,
      coordinator: failure.source.task.coordinator,
      deliveryKey: createHash("sha256").update(`root-review-resume-failed:${failure.source.review.id}:${sourceHash}`).digest("hex"),
      body: `Automatic team notice: review ${failure.source.review.id} of ${failure.source.task.agent} task ${task.id} (${failure.source.task.title.slice(0, 500)}) could not be resumed during an automatic continuation attempt: ${String(failure.cause).slice(0, 2000)}. This records that attempt; inspect current workflow_task_status and the stored review failure. If the review is still unrecoverable, workflow_task_cancel retains the private work for inspection; decide how to reuse it before starting a replacement with workflow_task_start. The original review input and allowances were not reset.` }
    record.body = await taskNoticeBody(store, failure.source.task, record.deliveryKey, record.body)
    await store.withStoreLock(async () => {
      if (await records.read(`${sourceHash}.json`)) return
      if (!await currentReviewResumeFailure(execution, record)) return
      await records.write(`${sourceHash}.json`, record)
    })
  }
  const results = []
  // Keep publication and acknowledgment sequential, including failure recovery.
  for (const name of await records.list()) {
    const record = await records.read(name)
    if (record?.version !== 1 || record.taskID !== task.id || !/^review-[a-f0-9]{32}$/.test(record.reviewID ?? "")
      || !/^[a-f0-9]{64}$/.test(record.sourceHash ?? "") || name !== `${record.sourceHash}.json`
      || record.deliveryKey !== createHash("sha256").update(`root-review-resume-failed:${record.reviewID}:${record.sourceHash}`).digest("hex")
      || typeof record.body !== "string" || !record.body.trim() || Buffer.byteLength(record.body) > 16384
      || record.messageID !== undefined && !/^\d{12}$/.test(record.messageID)
      || record.obsolete !== undefined && record.obsolete !== true) throw new Error("Damaged review refusal notice")
    if (record.messageID || record.obsolete) { results.push(record); continue }
    const sent = await sendMail(store, await store.actor(record.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: record.body }, {
      noticeTask: record.taskID, deliveryKey: record.deliveryKey,
      // sendMail recovers an already-committed historical plan before this
      // freshness hook. The frozen body makes that replay truthful and exact.
      beforeSend: async () => await currentReviewResumeFailure(execution, record)
        && (await records.read(name))?.obsolete !== true,
    })
    const saved = await store.withStoreLock(async () => {
      const current = await records.read(name)
      if (current?.sourceHash !== record.sourceHash || current.body !== record.body) throw new Error("Review refusal notice changed during delivery")
      if (current.messageID && sent.id && current.messageID !== sent.id) throw new Error("Review refusal delivery receipt changed")
      const updated = sent.id ? { ...current, messageID: sent.id, obsolete: undefined }
        : current.messageID ? current : { ...current, obsolete: true }
      await records.write(name, updated)
      return updated
    })
    results.push(saved)
  }
  return results.find((record) => record.sourceHash === sourceHash)
}

// The caller holds the metadata lock, while recording the refusal, while sendMail decides whether
// to create its first durable publication plan, or while a cancel asks whether it exempts the task.
async function currentReviewResumeFailure(execution, record) {
  const source = await execution.readState(record.reviewID)
  return source.task.id === record.taskID && (["reviewing", "waiting-review"].includes(source.task.state) || completedNativeApproval(source))
    && !source.task.approvalID && source.task.reviewID === record.reviewID
    && (source.record?.status !== "active" || !alive(source.record.pid, source.record.host, source.record))
    && recordDigest(source) === record.sourceHash
}

// A submitted candidate can remain waiting-review when admission fails before a
// review exists. Keep the cause first, then publish keyed mail; a later sweep can
// finish delivery after a crash without retrying or charging the review itself.
export async function notifyReviewStartFailure(store, task, failure) {
  if (task.state !== "waiting-review" || task.reviewID || !task.candidate) return
  const records = store.records("review-start-failures")
  if (failure) {
    const record = { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest,
      candidate: { commit: task.candidate.commit, tree: task.candidate.tree }, writeEpoch: task.writeEpoch,
      round: task.counters.reviewRounds, reviewer: failure.reviewer ?? null, cause: String(failure.cause).slice(0, 2000) }
    record.deliveryKey = recordDigest(record)
    await store.withStoreLock(async () => {
      if (!reviewStartBlocked(await store.task(task.id), record)) return
      const prior = await records.read(`${task.id}.json`)
      if (prior?.deliveryKey !== record.deliveryKey) await records.write(`${task.id}.json`, record)
    })
  }
  const record = await records.read(`${task.id}.json`)
  if (!reviewStartBlocked(task, record)) return
  if (record.messageID) return record
  const actor = await store.actor(task.coordinator)
  const sent = await sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: true,
    body: await taskNoticeBody(store, task, record.deliveryKey, `Automatic team notice: review of ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) could not start${record.reviewer ? ` with ${record.reviewer}` : ""}: ${record.cause}. The submitted candidate remains frozen and unapproved. Check workflow_agents_status, then retry with workflow_task_review, choose another enabled reviewer, or cancel with workflow_task_cancel. Private work, the deadline and consumed budgets are retained; no review round was reset or automatically retried.`) }, {
    noticeTask: task.id, deliveryKey: record.deliveryKey,
    beforeSend: async () => reviewStartBlocked(await store.task(task.id), record)
      && (await records.read(`${task.id}.json`))?.deliveryKey === record.deliveryKey,
  })
  if (!sent.id) return
  await store.withStoreLock(async () => {
    const current = await records.read(`${task.id}.json`)
    if (current?.deliveryKey === record.deliveryKey) await records.write(`${task.id}.json`, { ...current, messageID: sent.id })
  })
  return record
}

function reviewStartBlocked(task, record) {
  return record?.version === 1 && record.taskID === task.id && record.snapshotDigest === task.snapshotDigest
    && task.state === "waiting-review" && !task.reviewID && task.deadlineAt > Date.now()
    && record.candidate?.commit === task.candidate?.commit && record.candidate?.tree === task.candidate?.tree
    && record.writeEpoch === task.writeEpoch && record.round === task.counters.reviewRounds
}

export async function notifyFailedReview(store, task) {
  const source = await blockedReviewFailure(store, task)
  if (!source) return
  const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
  const key = createHash("sha256").update(`root-review-failed:${task.id}:${source.failure.digest}`).digest("hex")
  return sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: true,
    body: await taskNoticeBody(store, task, key, `Automatic team notice: review ${source.review.id} of task ${task.id} is blocked without a structured verdict (${source.failure.reason}). The exact candidate remains frozen and unapproved. Request a fresh review with workflow_task_review (a review that ends without a verdict uses none of the task's review rounds), or cancel the task. No request or deadline allowance was reset.`) }, {
    deliveryKey: key,
    beforeSend: async () => (await blockedReviewFailure(store, await store.task(task.id)))?.failure.digest === source.failure.digest,
  })
}

export async function notifyRefundedReview(store, task) {
  const refund = await blockedReviewRefund(store, task)
  if (!refund) return
  const key = createHash("sha256").update(`root-review-refunded:${task.id}:${refund.digest}`).digest("hex")
  const voided = await voidedVerdict(store, refund)
  // One the root's watchdog stopped says it stalled, and how long its reviewer was quiet until the stop.
  const stall = await readReviewStall(store, refund.reviewID)
  const ended = voided ? `reached its deadline, and its ${voided.approved ? "approved" : "rejected"} verdict was voided because its native final was not verified before the deadline`
    : stall ? `stalled: its reviewer was quiet for ${Math.max(1, Math.round(((refund.stopAt ?? stall.at) - stall.since) / 60000))} min (${stall.why ?? "no model output or tool activity"}), so NurelCode stopped it`
      : `ended because of infrastructure (${refund.reason}) without a verdict`
  return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true,
    body: await taskNoticeBody(store, task, key, `Automatic team notice: review ${refund.reviewID} of task ${task.id} ${ended}. Its round was refunded after retirement. Request a fresh review with workflow_task_review, choose another enabled reviewer, or cancel the task. The exact candidate stays frozen and unapproved; the original task deadline and other budgets are retained.`) }, {
    noticeTask: task.id,
    deliveryKey: key,
    beforeSend: async () => (await blockedReviewRefund(store, await store.task(task.id)))?.digest === refund.digest,
  })
}

// The queue owns this blocked outcome. Keyed mail survives root reloads and a
// crash between message publication and acknowledgment without repeating it.
export async function notifyBlockedIntegration(store, request) {
  if (request.status === "unknown" && request.reason === "conflict-repairs-exhausted") {
    const source = await exhaustedConflict(store, request)
    if (!source) return
    const task = source.task
    const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
    const key = createHash("sha256").update(`root-conflict-exhausted:${task.id}:${source.operation.id}:${source.operation.digest}`).digest("hex")
    return sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: true,
      body: await taskNoticeBody(store, task, key, `Automatic team notice: conflict repair of task ${task.id} is blocked after all ${source.limit} frozen repairs. Private Git operation ${source.operation.id} remains unknown and is kept, with its worktree, for inspection. No extra repair or budget reset was performed, and nothing will continue on its own. If the work is still needed, ${restartAdvice(task.id)}; describe the conflict to resolve in its prompt.`) }, {
      deliveryKey: key,
      beforeSend: async () => {
        const latest = await store.records("integration-queue").read(`${task.id}.json`)
        if (latest?.requestedAt !== request.requestedAt || latest.reason !== request.reason) return false
        const current = await exhaustedConflict(store, latest)
        return current?.operation.id === source.operation.id && current.operation.digest === source.operation.digest
      },
    })
  }
  if (request.status === "unknown") {
    const task = await store.task(request.taskID)
    const binding = await unknownIntegrationBinding(store, task, request)
    if (!binding) return
    const current = async () => {
      const latest = await store.records("integration-queue").read(`${task.id}.json`)
      const now = await store.task(task.id)
      return latest?.taskID === task.id && latest.status === "unknown" && latest.requestedAt === request.requestedAt
        && latest.coordinator === request.coordinator && latest.coordinator === task.coordinator.sessionID
        && latest.target === request.target && latest.reason === request.reason && latest.outcome === request.outcome
        && latest.rebaseOperationID === request.rebaseOperationID
        && ["ready", "integrating", "fixing"].includes(now.state) && now.snapshotDigest === task.snapshotDigest
        && now.writeEpoch === task.writeEpoch
        && now.coordinator.sessionID === task.coordinator.sessionID
        && ["commit", "tree", "ref", "writerCommit"].every((key) => latest.candidate?.[key] === request.candidate[key])
        && await unknownIntegrationBinding(store, now, latest) === binding
    }
    if (!await current()) return
    const held = await heldIntegrationText(store, task, request, binding)
    if (!held) return
    // This is an observation, not native/Git settlement or permission to retry.
    // Body and key exclude volatile diagnostics and per-sweep timestamps.
    const key = recordDigest(["root-integration-unknown", task.id, task.snapshotDigest, task.writeEpoch,
      request.coordinator, request.target, request.requestedAt, request.candidate.commit, request.candidate.tree,
      request.candidate.ref, request.candidate.writerCommit, request.reason ?? null, request.outcome ?? null, binding])
    return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true,
      body: await taskNoticeBody(store, task, key, held) }, {
      noticeTask: task.id,
      deliveryKey: key,
      beforeSend: current,
    })
  }
  if (request.status !== "blocked") {
    const task = await store.task(request.taskID)
    const hold = integrationHold(task, request)
    if (!hold || task.snapshot.team.merge !== "auto") return
    // Repeating the same failed integration cannot buy another urgent turn.
    const key = recordDigest(["root-integration-stopped", task.id, task.snapshotDigest, task.writeEpoch,
      request.coordinator, request.target, request.status, request.candidate.commit, request.candidate.tree])
    return sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true,
      body: await taskNoticeBody(store, task, key, `Automatic team notice: ${hold} ${REPAIR_GUIDE}`) }, {
      noticeTask: task.id, deliveryKey: key,
      beforeSend: async () => {
        const latest = await store.records("integration-queue").read(`${task.id}.json`)
        const current = await store.task(task.id)
        return latest && recordDigest(latest) === recordDigest(request) && current.revision === task.revision && Boolean(integrationHold(current, latest))
      },
    })
  }
  if (request.reason !== "review-rounds-exhausted") return
  const task = await store.task(request.taskID)
  const actor = await store.actor({ sessionID: task.sessionID, directory: task.worktree })
  const current = async () => {
    const latest = await store.records("integration-queue").read(`${task.id}.json`)
    const now = await store.task(task.id)
    return latest?.requestedAt === request.requestedAt && latest.status === "blocked" && latest.reason === request.reason
      && latest.coordinator === task.coordinator.sessionID && latest.candidate?.commit === request.candidate.commit
      && latest.candidate?.tree === request.candidate.tree && ["ready", "integrating"].includes(now.state)
      && now.candidate?.commit === request.candidate.commit && now.candidate?.tree === request.candidate.tree
      && reviewRoundsUsed(now) >= now.snapshot.team.reviewRounds
  }
  const key = createHash("sha256").update(`root-integration-blocked:${task.id}:${request.requestedAt}:${request.candidate.commit}:${request.candidate.tree}`).digest("hex")
  return sendMail(store, actor, { to: "coordinator", intent: "finding", urgent: true,
    body: await taskNoticeBody(store, task, key, `Automatic team notice: integration of task ${task.id} is blocked. ${request.target} moved, but all ${task.snapshot.team.reviewRounds} frozen review rounds have been used; the rebased candidate would need a fresh review. Private work is retained. If the work is still needed, ${restartAdvice(task.id)}. No extra review or budget reset was performed.`) }, {
    deliveryKey: key,
    beforeSend: current,
  })
}

// What holds an unconfirmed integration, said so main can act on it: the merge into the main
// checkout that stopped part way, a private rebase stopped inside Git that Git did not finish, or one
// NurelCode resumes, or looks at again, by itself (src/team-integration-queue.js), which main hears of
// only once three of those failed. A
// target that already holds the exact candidate never reaches here: the queue records it merged.
async function heldIntegrationText(store, task, request, binding) {
  const intent = await openIntegration(store).catch(() => undefined)
  if (intent?.taskID === task.id) return `Automatic team notice: integration ${intent.id} of task ${task.id} into ${request.target} stopped part way and remains unconfirmed; tools that use the main checkout stay paused until it is settled. Ask the user to check the main checkout (git status, and whether ${request.target} is at the base ${intent.old.commit} or the candidate ${intent.new.commit}), then run nurelcode team reconcile, which finishes the merge when the checkout is cleanly at either; after repairing the checkout by hand, nurelcode team reconcile --resolve ${intent.id} closes it. workflow_task_status ${task.id} shows where it stopped.`
  const operations = binding === "candidate" ? (await taskRebaseOperations(store, task.id)).filter(openTaskRebase) : []
  if (operations.length === 1 && queueResumes(operations[0])) {
    const attempts = request.resume?.attempts ?? 0
    if (attempts < 3) return
    return `Automatic team notice: the private rebase of task ${task.id} onto ${request.target} keeps stopping at its ${operations[0].phase} step. NurelCode resumed it ${attempts} times and keeps resuming it by itself, at most 15 minutes apart; ${request.target} has not changed and the rebased work is kept. workflow_task_status ${task.id} shows the latest error: if it names something on this machine or in the repository (a lock, disk space, permissions), fixing that lets the next resume finish. If the work should not wait, cancel the task with workflow_task_cancel and start a new task for it with workflow_task_start.`
  }
  if (operations.length === 1) return `Automatic team notice: the private rebase of task ${task.id} onto ${request.target} stopped inside Git (${operations[0].phase}), so NurelCode will not replay it, and its integration is held; ${request.target} has not changed. workflow_task_status ${task.id} shows the stop, and git status in its worktree ${task.worktree} shows whether a rebase is still in progress. Keep the private work, reservations and frozen limits. If the work is still needed, cancel this task with workflow_task_cancel and start a new task for it with workflow_task_start; branch ${task.branch} keeps its commits.`
  return `Automatic team notice: integration of task ${task.id} into ${request.target} remains unconfirmed and is held for inspection; NurelCode has not merged it. workflow_task_status ${task.id} shows the step that stopped. Keep the private work, reservations and frozen limits. If the work cannot continue, cancel the task with workflow_task_cancel and start a new task for it with workflow_task_start.`
}

// Granting a conflict repair clears candidate/review while retaining the exact
// original queue candidate in a verified private operation. This metadata binding
// permits only its notice; it does not observe settlement or grant repair rights.
async function unknownIntegrationBinding(store, task, request) {
  const matches = (candidate) => ["commit", "tree", "ref", "writerCommit"].every((key) => candidate?.[key] === request.candidate[key])
  if (task.candidate && matches(task.candidate)) return "candidate"
  if (!["fixing", "integrating"].includes(task.state) || task.candidate !== null || task.reviewID !== null || request.outcome !== "moved") return
  const operations = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
  if (operations.length !== 1 || request.rebaseOperationID && request.rebaseOperationID !== operations[0].id) return
  const source = await readConflictIntent(store, operations[0].id, { current: false }).catch(() => undefined)
  if (!source || source.task.revision !== task.revision || source.task.snapshotDigest !== task.snapshotDigest
    || source.task.writeEpoch !== task.writeEpoch || source.operation.core.target.branch !== request.target
    || !matches(source.operation.core.priorCandidate)) return
  if (source.intent ? source.intent.payload.writeEpoch !== task.writeEpoch
    : source.operation.phase !== "conflict" || source.step < 2 || task.state !== "integrating"
      || source.operation.repair?.writeEpoch !== task.writeEpoch
      || task.writeEpoch !== source.operation.core.writeEpoch + source.step - 1) return
  return JSON.stringify(["conflict", source.operation.id, source.operation.digest, source.operation.phase,
    source.receipt.digest, source.step, source.intent?.digest ?? null, source.intent?.status ?? null,
    source.operation.repair?.digest ?? null])
}

export async function remindUnsubmitted({ store, broker, directory }, task, reviewer, reminded = new Set()) {
  const admission = await broker.runner.latestCompletion(task.id)
  // A turn that wrapped up at its budget is the broker's to continue (src/team-budget.js).
  if (admission?.completionOutcome !== "unsubmitted" || admission.checkpoint || reminded.has(admission.id)) return
  // A team the user pauses starts no coder turn: no reminder is planned while it pauses.
  const pause = await readTeamPause(store).catch(() => undefined)
  if (pause && pause.state !== "resuming") return
  const coordinator = await store.actor({ sessionID: task.coordinator.sessionID, directory })
  const records = store.records("root-reminders")
  const source = { snapshotDigest: task.snapshotDigest, writeEpoch: task.writeEpoch, coordinator: task.coordinator,
    admissionID: admission.id, digest: admission.digest, sequence: admission.payload.sequence }
  // The turn is planned under the store lock before anything is sent: the cap is
  // checked once, and the first body is frozen, so concurrent or reloaded roots (even
  // with other enabled reviewers) send the same keyed message.
  const submit = reviewer ? `workflow_review_request with reviewer "${reviewer}"` : "workflow_task_done"
  const plan = await store.withStoreLock(async () => {
    const turns = (await records.read(`${task.id}.json`))?.turns ?? []
    const planned = turns.find((turn) => turn.admissionID === admission.id)
    if (!await currentUnsubmitted(store, task.id, source)) return {}
    if (planned) return { body: planned.body, script: planned.script === true }
    const exhausted = reminderExhaustion(turns, admission)
    if (exhausted) {
      const notices = store.records(`root-reminder-notices/${task.id}`)
      if (!await notices.read(`${admission.id}.json`)) await notices.write(`${admission.id}.json`, {
        version: 1, taskID: task.id, source,
        // The corrected format has its own key; experimental old receipts remain immutable.
        deliveryKey: createHash("sha256").update(`root-unsubmitted-exhausted-v2:${task.id}:${admission.id}`).digest("hex"),
        body: exhausted === "cut-off"
          ? `Automatic team notice: ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) ${admission.cutOff === "partial" ? "had its reply cut off at the output limit twice in a row" : admission.cutOff === "reasoning" ? "stopped twice without a usable answer or tool call" : "ran out of output twice while thinking and did nothing"}, the second time straight after its reminder. No more automatic coder reminders will be sent for it. Send workflow_message to task "${task.id}" with urgent: true, intent: "request" and a smaller first step, or cancel it with workflow_task_cancel, which retains its private work. For a fresh, smaller task, ${restartAdvice(task.id)}.`
          : `Automatic team notice: ${task.agent} task ${task.id} (${task.title.slice(0, 500)}) ended another turn without submitting after ${REMINDERS} reminders. No more automatic coder reminders will be sent. This records that completed turn; inspect current workflow_task_status and workflow_inbox before acting. If continuation is allowed by the original limits, send workflow_message to task "${task.id}" with urgent: true, intent: "request", and explicit fresh instructions. A completed input cannot be replayed with workflow_task_resume. Otherwise workflow_task_cancel retains the private work for inspection and reuse. For a fresh, smaller task, ${restartAdvice(task.id)}. The original input, deadline and consumed allowances are unchanged.`,
      })
      return { exhausted: true }
    }
    // This turn and the earlier ones that ended normally; the script goes in once.
    const script = !admission.cutOff && turns.filter((turn) => !turn.cutOff).length + 1 === SUBMIT_MODE && !turns.some((turn) => turn.script)
    const text = admission.cutOff === "partial"
      ? `Automatic team reminder: Your last reply hit the output limit before it finished, so its last step may be incomplete. Check the files it changed, then go on from there in smaller steps. ${ACT_ADVICE} When the change is complete, call workflow_task_commit alone in one step, then ${submit} alone in the next step.`
      : admission.cutOff === "reasoning"
      ? `Automatic team reminder: Your last step stopped after reasoning alone. Check your progress and take one concrete next step. ${ACT_ADVICE}`
      : admission.cutOff === true
      ? `Automatic team reminder: ${CUT_OFF_ADVICE} When the change is complete, call workflow_task_commit alone in one step, then ${submit} alone in the next step.`
      : script ? submitScript(submit, task.snapshot.items)
        : `Automatic team reminder: your last turn ended without submitting your work. Submit what works now: commit anything uncommitted with workflow_task_commit alone in one step, then call ${submit} alone in the next step, declaring what is left as gaps. If something blocks you, say what with workflow_message to the coordinator.`
    await records.write(`${task.id}.json`, { version: 1, taskID: task.id, turns: [...turns, { admissionID: admission.id, body: text,
      ...(admission.cutOff ? { cutOff: true, sequence: admission.payload.sequence } : {}), ...script ? { script: true } : {} }] })
    return { body: text, script }
  })
  if (!plan.body && !plan.exhausted) return
  // After the last reminder nothing asks the coder again, and an idle coder on a running
  // task would otherwise wait unseen: the coordinator is told once for that turn.
  const sent = plan.exhausted
    ? await notifyReminderExhausted(store, task, admission.id)
    : await sendMail(store, coordinator, { to: task.id, intent: "request", urgent: true, body: plan.body }, {
      wake: broker.wake,
      deliveryKey: createHash("sha256").update(`root-unsubmitted:${task.id}:${admission.id}`).digest("hex"),
      beforeSend: () => currentUnsubmitted(store, task.id, source),
    })
  if (!sent?.id) return
  reminded.add(admission.id)
  if (plan.script) await notifySubmitMode(store, task).catch(() => undefined)
  return sent
}

// An explicit continue_from can replace this exhausted task, including one main confirmed stopped.
// Bind the notice to its latest completed input and recheck the live runner; a historical notice,
// a claimed next turn or an unanswered stop never authorizes cancelling or replaying work.
export async function exhaustedSubmission(store, task, admission) {
  if (admission?.completionOutcome !== "unsubmitted" || admission.checkpoint) return false
  const turns = (await store.records("root-reminders").read(`${task.id}.json`))?.turns
  if (!Array.isArray(turns) || !reminderExhaustion(turns, admission)) return false
  const notice = await store.records(`root-reminder-notices/${task.id}`).read(`${admission.id}.json`)
  const source = { snapshotDigest: task.snapshotDigest, writeEpoch: task.writeEpoch, coordinator: task.coordinator,
    admissionID: admission.id, digest: admission.digest, sequence: admission.payload.sequence }
  if (notice?.version !== 1 || notice.taskID !== task.id || !isDeepStrictEqual(notice.source, source)
    || notice.deliveryKey !== createHash("sha256").update(`root-unsubmitted-exhausted-v2:${task.id}:${admission.id}`).digest("hex")
    || typeof notice.body !== "string" || !notice.body.trim() || Buffer.byteLength(notice.body) > 16384) return false
  return currentUnsubmitted(store, task.id, source, { allowStopped: true })
}

function reminderExhaustion(turns, admission) {
  if (admission.cutOff && turns.at(-1)?.cutOff === true && turns.at(-1).sequence === admission.payload.sequence - 1) return "cut-off"
  if (turns.length >= REMINDERS) return "reminders"
}

// Main hears once per task that its coder is in submit mode; nothing is asked of it.
async function notifySubmitMode(store, task) {
  // Read again: the caller's copy may predate its coder's session.
  const current = await store.task(task.id)
  const actor = await store.actor({ sessionID: current.sessionID, directory: current.worktree })
  return sendMail(store, actor, { to: "coordinator", intent: "update",
    body: `${task.agent} switched to submit mode after two turns without submitting (task ${task.id}, ${task.title.slice(0, 300)}): NurelCode sent it the submit script once, instead of another reminder (commit, test that commit once, submit what works with the rest as gaps). Nothing to do unless it ends another turn without submitting.` },
  { deliveryKey: createHash("sha256").update(`root-submit-mode:${task.id}`).digest("hex") })
}

// Urgent mail written outside this process (the user, from the terminal UI) can only queue its
// coder's wake in the store. The root hands each queued wake to the broker, which starts the
// wake turn only at the coder's safe idle boundary and at most once per mail watermark; a busy
// or unfinished coder keeps its wake queued for a later pass.
export async function drainQueuedWakes({ store, broker }, tasks) {
  const wakes = createTaskWakes(store)
  const results = []
  for (const task of tasks.filter((item) => ["running", "fixing"].includes(item.state))) {
    if (!await wakes.pending(task.id).catch(() => null)) continue
    results.push({ taskID: task.id, ...await broker.wake(task.id, { source: "mail" }).catch((error) => ({ delivered: false, reason: error.message })) })
  }
  return results
}

// Pending historical delivery must survive a different latest input, an ended
// task, or a reloaded root. Only creation of the first mail plan needs freshness.
export async function notifyReminderExhausted(store, task, admissionID) {
  const records = store.records(`root-reminder-notices/${task.id}`)
  const results = []
  for (const name of await records.list()) {
    const record = await records.read(name)
    if (record?.version !== 1 || record.taskID !== task.id
      || !/^admission-[a-f0-9]{32}$/.test(record.source?.admissionID ?? "") || name !== `${record.source.admissionID}.json`
      || !/^[a-f0-9]{64}$/.test(record.source.digest ?? "") || !/^[a-f0-9]{64}$/.test(record.source.snapshotDigest ?? "")
      || !Number.isSafeInteger(record.source.sequence) || record.source.sequence < 1
      || !Number.isSafeInteger(record.source.writeEpoch) || record.source.writeEpoch < 0
      || typeof record.body !== "string" || !record.body.trim() || Buffer.byteLength(record.body) > 16384
      || record.deliveryKey !== createHash("sha256").update(`root-unsubmitted-exhausted-v2:${task.id}:${record.source.admissionID}`).digest("hex")
      || record.messageID !== undefined && !/^\d{12}$/.test(record.messageID)) throw new Error("Damaged reminder exhaustion notice")
    if (record.messageID) {
      results.push({ admissionID: record.source.admissionID, id: record.messageID, to: `coordinator-${record.source.coordinator.sessionID}`, urgent: true })
      continue
    }
    const sent = await sendMail(store, await store.actor(record.source.coordinator), { to: "coordinator", intent: "finding", urgent: true, body: record.body }, {
      noticeTask: task.id, deliveryKey: record.deliveryKey,
      // sendMail recovers a committed keyed plan before consulting this hook.
      beforeSend: () => currentUnsubmitted(store, task.id, record.source),
    })
    if (!sent.id) continue
    await store.withStoreLock(async () => {
      const current = await records.read(name)
      if (JSON.stringify(current?.source) !== JSON.stringify(record.source) || current.body !== record.body
        || current.deliveryKey !== record.deliveryKey || current.messageID && current.messageID !== sent.id)
        throw new Error("Reminder exhaustion notice changed during delivery")
      await records.write(name, { ...current, messageID: sent.id })
    })
    results.push({ ...sent, admissionID: record.source.admissionID })
  }
  return admissionID ? results.find((record) => record.admissionID === admissionID) : results
}

// Both callers hold the metadata lock. A live owner may have claimed the task
// before admitting its next input; completed-turn bookkeeping from a dead owner
// still permits new mail without replaying the completed input.
async function currentUnsubmitted(store, taskID, source, { allowStopped = false } = {}) {
  const task = await store.task(taskID)
  const runner = await store.records("runners").read(`${taskID}.json`)
  const admission = await store.records(`admissions/${taskID}`).read(`${source.admissionID}.json`)
  // A stop main asked for, or a native stop not yet confirmed, holds every reminder.
  return ["running", "fixing"].includes(task.state) && !task.candidate && (allowStopped || task.phase !== "stopped")
    && (!runner?.nativeStop || runner.nativeStop.status === "confirmed")
    && (task.deadlineAt === null || task.deadlineAt > Date.now())
    && task.snapshotDigest === source.snapshotDigest && task.writeEpoch === source.writeEpoch
    && task.coordinator.sessionID === source.coordinator.sessionID && task.coordinator.directory === source.coordinator.directory
    && runner?.version === 1 && runner.taskID === taskID && runner.snapshotDigest === source.snapshotDigest
    && /^[a-f0-9-]{36}$/.test(runner.token ?? "") && Number.isSafeInteger(runner.pid) && runner.pid > 0
    && (runner.writeEpoch ?? 0) === source.writeEpoch && ["active", "idle", "interrupted"].includes(runner.status)
    && (runner.status !== "active" || !alive(runner.pid, runner.host, runner))
    && runner.nextSequence === source.sequence + 1 && [null, source.admissionID].includes(runner.activeAdmissionID)
    && admission?.version === 1 && admission.id === source.admissionID && admission.status === "completed" && admission.stage === "frozen"
    && admission.completionOutcome === "unsubmitted" && admission.digest === source.digest
    && recordDigest(admission.payload) === source.digest
    && admission.payload.taskID === taskID && admission.payload.snapshotDigest === source.snapshotDigest
    && (admission.payload.writeEpoch ?? 0) === source.writeEpoch && admission.payload.sequence === source.sequence
    && !await waitingForCoordinatorInTransaction(store, task)
}

// A lane with an unknown generation reopens only on independent proof that it ended: the exact
// reply its request asked for, finished by its provider (finished), or, on a slot lane, the native
// assistant settled and the llama.cpp slot reports idle. Native idle alone never proves the server
// stopped, nor does an owner's death; short of proof a lane without slots waits for the user.
// Each lookup is short and abandoned with the queue, so a hung server or SDK call never
// holds scheduling, and a malformed answer proves nothing. Short of proof, reason says
// what is missing, which the waiting lane shows; ownerExited marks a settlement that took
// a dead owner in place of a finished reply (the scheduler notes it).
// keys maps a keyed server's root URL to the variable holding its key (launch option slotKeys).
export function laneSettled(client, { timeoutMs = 5000, keys = {}, env = process.env } = {}) {
  // A keyed llama.cpp server answers /slots only with its key.
  const root = (url) => url.replace(/\/v1\/?$/, "").replace(/\/$/, "")
  return async ({ lane, lease, signal }) => {
    const name = Object.hasOwn(keys, root(lane.baseURL)) ? keys[root(lane.baseURL)] : undefined
    const key = name ? currentKey(name, env) : undefined
    // The bound is released as soon as the lookup settles, so a finished one holds nothing.
    const bounded = (action) => withTimeout(timeoutMs, (limit) => {
      const stopped = new Promise((_, reject) => {
        if (limit.aborted) reject(limit.reason)
        limit.addEventListener("abort", () => reject(limit.reason), { once: true })
      })
      return Promise.race([Promise.resolve().then(() => action(limit)), stopped])
    }, signal)
    // The lease's own reply, by its id: this check repeats every few seconds while a lane waits,
    // and a long session's whole history (main's, tens of megabytes) was read each time to find it.
    const named = typeof lease.nativeAssistantID === "string"
    // A lane whose policy is manual, or that pins no slot, has no server state to ask.
    const slotted = Number.isSafeInteger(lane.slot) && lane.reconcile !== "manual"
    const [status, reply, slots] = await Promise.all([
      bounded((signal) => client.session.status({ query: { directory: lease.directory }, signal })),
      named ? bounded((signal) => client.session.message({ path: { id: lease.sessionID, messageID: lease.nativeAssistantID }, query: { directory: lease.directory }, signal })) : undefined,
      // Without its key a keyed server would only refuse the request, so it is not asked.
      !slotted || name && !key ? undefined : bounded((signal) => fetch(`${root(lane.baseURL)}/slots`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal }).then((response) => response.ok ? response.json() : undefined)),
    ])
    const sessions = status?.data
    // A reply the runtime does not have is answered as not found, which says no reply matches.
    const missing = !named || reply?.response?.status === 404
    const final = !missing && !reply?.error ? reply?.data : undefined
    const completed = Number.isFinite(final?.info?.time?.completed) && final.info.time.completed > 0
    // A runtime killed mid-reply (the user restarted NurelCode, a crash) never finishes writing its
    // native reply, whichever actor it ran: coder, reviewer, council member or main. That reply,
    // matching the request, with its owner proven dead on this machine still proves the processor
    // ended; the scheduler separately requires this exact server slot to be idle. An owner on
    // another machine, or one naming no host, cannot be proven dead from here.
    const here = lease.host === HOST && thisMachine(lease)
    const local = here && Number.isSafeInteger(lease.pid) && lease.pid > 0
    const exited = local && !alive(lease.pid, lease.host, lease)
    const unsettled = status?.error || sessions === null || typeof sessions !== "object" || Array.isArray(sessions) ? "its native session status could not be read"
      : sessions[lease.sessionID] && sessions[lease.sessionID].type !== "idle" ? "its native session is still busy"
      : !missing && (reply?.error || !reply?.data?.info || typeof reply.data.info !== "object") ? "its native messages could not be read"
      : missing || final.info.id !== lease.nativeAssistantID || final.info.role !== "assistant" || final.info.sessionID !== lease.sessionID || final.info.parentID !== lease.nativeUserID
        ? "no stored native reply matches its assistant, session and parent"
      : completed || exited && Number.isFinite(final.info.time?.created) && final.info.time.created > 0 ? undefined
      : !here ? `its native reply is unfinished and its owner ${lease.host ? `runs on ${machineOf(lease)}, so it` : "names no host, so it"} cannot be proven stopped from here`
      : !local ? "its native reply is unfinished and its owner process is not recorded"
      : !exited ? `its native reply is unfinished and its owner process ${lease.pid} is still running`
      : "its native reply is unfinished and has no valid creation time"
    // The provider's own finish of the exact reply proves its request ended on the server, whatever the
    // session does now; never for an owner on another machine, which this runtime cannot vouch for.
    const finished = here && !missing && !reply?.error && final?.info?.id === lease.nativeAssistantID && final.info.role === "assistant"
      && final.info.sessionID === lease.sessionID && final.info.parentID === lease.nativeUserID && completed && !final.info.error && PROVIDER_FINISHES.has(final.info.finish)
    const serverIdle = slotted && Array.isArray(slots) && slots.some((slot) => slot.id === lane.slot && slot.is_processing === false)
    const reason = finished ? undefined : [unsettled, !slotted ? "NurelCode cannot check that server, and the request's stored reply does not show the provider finished it"
      : serverIdle ? undefined : Array.isArray(slots) ? `server slot ${lane.slot} is busy or not reported`
        : name && !key ? `server slot ${lane.slot} cannot be read without ${name} set` : `server slot ${lane.slot} state could not be read`].filter(Boolean).join("; ")
    return { nativeSettled: !unsettled, serverIdle, ...finished ? { finished: true } : {}, ...!unsettled && !completed ? { ownerExited: true } : {}, ...reason ? { reason } : {} }
  }
}

// A review that ended without a verdict for a reason that is not its candidate's (infrastructure,
// a restart, a reviewer that never recorded its verdict even after its nudge, a verdict its timeout
// voided) gets a fresh review of the same candidate, at most AUTO_FRESH_REVIEWS
// times per candidate. Its round was refunded or never was a content rejection, so the coder's review
// budget is untouched; main hears (from the refund or failure notice) only of a candidate these could
// not bring back.
export const AUTO_FRESH_REVIEWS = 2
export async function freshReviewAvailable(store, task) {
  const history = task.reviewHistory ?? []
  if (history.length <= AUTO_FRESH_REVIEWS) return true
  const ended = await Promise.all(history.map(async (id) => {
    const review = await store.records("reviews").read(`${id}.json`)
    return isDeepStrictEqual(review?.candidate, task.candidate)
      && (Boolean(task.reviewRefunds?.includes(id)) || Boolean(await store.records("review-failures").read(`${id}.json`)))
  }))
  return ended.filter(Boolean).length + Number(Boolean(task.reviewID)) <= AUTO_FRESH_REVIEWS
}

export async function startFreshReview({ store, reviews, directory, readRegistry, chooseReviewer }, task) {
  if (task.state !== "waiting-review" || task.reviewID || !task.candidate) return
  const refund = await blockedReviewRefund(store, task)
  const failure = refund ? undefined : await blockedReviewFailure(store, task)
  const reviewID = refund?.reviewID ?? failure?.review.id
  if (!reviewID) return
  if (!await freshReviewAvailable(store, task)) return
  const review = await store.records("reviews").read(`${reviewID}.json`)
  const prior = review.reviewer.agent
  const voided = refund && await voidedVerdict(store, refund)
  const how = voided ? `timed out and its ${voided.approved ? "approved" : "rejected"} verdict was voided (its native final was not verified before the deadline)`
    : `ended without a verdict (${refund?.reason ?? failure.failure.reason})`
  const load = readRegistry ?? reviews.readRegistry
  const registry = load ? await load().catch(() => undefined) : undefined
  const enabled = registry ? Object.entries(registry.specialists ?? {}).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer").map(([id]) => id) : null
  const offline = refund?.reason === "lane-unavailable" && refund.evidence.source === "final"
  const replacement = offline && registry && replacementReviewer(registry, review, { retired: true })
  // Losing the replacement between stop and admission never waives review.
  if (offline && !replacement) return { waitingForReviewer: true }
  if (enabled && !enabled.length && typeof reviews.direct === "function") {
    const started = await reviews.direct({ sessionID: task.coordinator.sessionID, directory }, { taskID: task.id })
      .catch((error) => ({ error }))
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: started.error
      ? `Review ${reviewID} ${how} and no reviewer is enabled; the root could not start the direct merge gate: ${started.error.message}`
      : `Review ${reviewID} ${how}; no reviewer is enabled, so the root sent task ${task.id} straight to the exact-candidate test gate (${started.approvalID}). No review round was charged.` })
    return started
  }
  const usePrior = !offline && (!enabled || enabled.includes(prior))
  const reviewer = replacement || (usePrior ? prior : (chooseReviewer ? await chooseReviewer(registry) : undefined) ?? enabled[0])
  const started = await reviews.request({ sessionID: task.coordinator.sessionID, directory }, { taskID: task.id, reviewer,
    place: !usePrior && !offline, adoptAny: !usePrior, ...offline ? { candidate: task.candidate, writeEpoch: task.writeEpoch } : {} })
    .catch((error) => ({ error }))
  const chosen = started.reviewer ?? (started.reviewID ? (await store.records("reviews").read(`${started.reviewID}.json`).catch(() => undefined))?.reviewer?.agent : undefined) ?? reviewer
  const verb = started.adopted ? "adopted active review" : "started fresh review"
  await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: started.error
    ? `Review ${reviewID} ${how} and the root could not start a fresh one: ${started.error.message}`
    : `Review ${reviewID} ${how}; the root ${verb} ${started.reviewID} by ${chosen} of the same candidate${usePrior || started.adopted ? "" : offline ? ` (previous route ${review.reviewer.snapshot.model.reference} unavailable)` : ` (previous reviewer ${prior} is disabled)`}. No review round was charged.` })
  return started
}

// The verdict a refunded review's timeout voided, if it had one: a refund is never for a standing
// verdict (src/team-review-refunds.js standingVerdict), so any verdict it has is voided.
async function voidedVerdict(store, refund) {
  return refund.reason === "timeout" ? store.records("review-verdicts").read(`${refund.reviewID}.json`) : undefined
}

// A review the root brings back after the NurelCode process that ran it ended. The Workflow view
// shows it from the note; main hears it once, without a wake, since nothing is asked of it. A task
// notice must wake (src/team-mail.js), so this comes through the task's coder, as notifyFailedReview's.
export async function noteRestartedReview(store, task, source) {
  const detail = `Review restarted after restart: the NurelCode process running review ${source.review.id} by ${source.review.reviewer.agent} ended before it finished (a restart or crash). The team restarts it on the same candidate: it resumes where its reviewer can continue, otherwise a fresh review starts with its round refunded.`
  await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail })
  const key = createHash("sha256").update(`root-review-restarted:${source.review.id}:${source.record?.token ?? "unclaimed"}`).digest("hex")
  return sendMail(store, await store.actor({ sessionID: task.sessionID, directory: task.worktree }), { to: "coordinator", intent: "update",
    body: `Automatic team notice: ${detail} Nothing to do; workflow_inbox brings its outcome.` }, { deliveryKey: key })
}

// Main may not throw away submitted work without saying what is wrong with it (unless NurelCode
// recorded that its review cannot resume, which its own notice tells main to cancel): in two days a
// local coordinator cancelled 41 of 54 tasks, 35 of them approved and waiting at the merge gate,
// after restarts and slow gates, which recover on their own, and started replays of the same work.
const SUBMITTED = ["waiting-review", "reviewing", "approved", "testing", "ready"]
export function submittedCancelRefusal(task, reason) {
  if (!SUBMITTED.includes(task.state) || (typeof reason === "string" && reason.trim().length >= 20)) return undefined
  const stage = { "waiting-review": "is submitted and waits for review", reviewing: "is under review", approved: "passed review",
    testing: "passed review and is at the merge gate", ready: "passed review and its tests, and waits to merge" }[task.state]
  return `Not cancelled: ${task.agent} task ${task.id} (${task.title.slice(0, 200)}) ${stage}; the team merges it on its own. A restart, a slow or queued gate and an interrupted review recover by themselves and are no reason to cancel or replace it: wait for workflow_inbox. If the work itself is wrong or no longer wanted, call workflow_task_cancel again with reason saying what is wrong with it (at least 20 characters).`
}

// Whether NurelCode recorded that the task's current review cannot resume (its notice then tells
// main to cancel), judged as main cancels, as delivery judges it: a record, not an obsolete one or
// another review's, of the review's source as it is now, with no runner that could resume it. A
// delivered record and its mail stay as they were, but once the same review is handed to a new
// runner, or goes on to testing or ready, it no longer describes the review and exempts nothing.
// Review state that cannot be read exempts nothing either: main can still cancel with a reason.
export async function stuckReview({ store, execution }, task) {
  const failures = store.records(`review-resume-failures/${task.id}`)
  const records = (await Promise.all((await failures.list().catch(() => [])).map((name) => failures.read(name).catch(() => undefined))))
    .filter((record) => record?.version === 1 && record.taskID === task.id && record.reviewID === task.reviewID && !record.obsolete)
  if (!records.length) return false
  return store.withStoreLock(async () => (await Promise.all(records.map((record) => currentReviewResumeFailure(execution, record)))).some(Boolean))
    .catch(() => false)
}

// Attempts to bring back a stopped review run (its merge gate included): one per new stop of the
// run, identified by its claim, so a run that keeps stopping cannot loop. "done" when this stop
// was tried already, "unreplayable" when the review has a check its gate refuses to run again
// (unreplayable, src/team-review-checks.js unreplayableCheck), "exhausted" after RECOVERY_ATTEMPTS,
// otherwise "attempt".
export const RECOVERY_ATTEMPTS = 5
export function recoveryStep(tried, reviewID, run, unreplayable) {
  const runs = tried.get(reviewID) ?? new Set()
  tried.set(reviewID, runs)
  if (runs.has(run)) return "done"
  if (unreplayable) return "unreplayable"
  if (runs.size >= RECOVERY_ATTEMPTS) return "exhausted"
  runs.add(run)
  return "attempt"
}
