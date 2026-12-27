import { randomUUID } from "node:crypto"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { recordDigest } from "./record-digest.js"
import { createReviewAdmissions } from "./team-review-admission.js"
import { createReviewExecution, REVIEW_NOTE_LIMIT } from "./team-review-execution.js"
import { requireSessionHere } from "./team-relocation.js"
import { createReviewChecks, unreplayableCheck } from "./team-review-checks.js"
import { createReviewWorktree, rematerializeReviewWorktree, verifyReviewWorktree } from "./team-review-worktree.js"
import { archiveCheckName, checkTrackedArtifactOverlap, describeEnvironmentChange, effectiveGateEnvironment, environmentFailureEligible, makeGateEnvironment, makeGateRefreshClaim, markRefreshTokenActive, gateCheckoutSubject, readGateEnvironment, readGateRefreshClaim, readProvisionalGateEnvironment, refreshClaimActive, releaseRefreshToken, requireGateCheckoutReady, requireNoActiveGateClaims, resolveCurrentEnvironment } from "./team-gate-environment.js"
import { reconcileTestGates } from "./team-test-gates.js"
import { readReview, readReviewTimeout } from "./team-review-record.js"
import { readTaskApproval } from "./team-approval.js"
import { effectiveTaskBase } from "./team-base.js"
import { readTaskBase } from "./team-base-record.js"
import { verifyPinnedCandidate } from "./team-worktree.js"
import { loadRegistry } from "./registry.js"
import { reviewerAssignment, reviewerSystem, reviewerConfig } from "./team-review-config.js"
import { admissionHooks } from "./team-admission-hooks.js"
import { reviewFinalEvidence, reviewInfrastructureEvidence } from "./team-review-input.js"
import { createTaskFixes } from "./team-fixes.js"
import { drainFix } from "./team-broker.js"
import { hasVerdictReminderBudget } from "./team-review-recovery.js"
import { reviewRoundsUsed } from "./team-review-refunds.js"
import { gateFixes } from "./team-review-accounting.js"
import { replacementReviewer } from "./team-placement.js"
import { freshReviewAvailable, notifyFlakyTest, prepareFlakyTestNotice } from "./team-reminders.js"
import { sessionStates, transcript } from "./engine/index.js"
import { HOST, alive } from "./lock.js"
import { parkGate } from "./team-gate-wait.js"
import { pausedRefusal, readTeamPause, refuseWhilePaused } from "./team-pause.js"
import { hiddenCalls, noteHiddenCalls, outageCleared, outageFailed, outageModel, replyOutage, waitForModel } from "./model-outage.js"
import { noteActivity } from "./team-watch.js"
import { clock, reviewerWindow } from "./team-budget.js"
import { agentRole, NO_TIME_LIMIT_MS } from "./team-config.js"
import { logTeam } from "./team-log.js"
import { ENDED } from "./task-states.js"

const runners = new Map()
// A reviewer's fresh time window is decided this long before its window ends (at most a tenth of it).
const WINDOW_LEAD_MS = 10000

// Coordinator Instance reloads reuse their process-owned workspace driver
// deliberately. Detached Instances use only createReviewExecution(store).
export function getReviewRunner(workspace) {
  return runners.get(workspace)?.runner
}

// Internal assembly API. Production enables it only after the complete native
// coder -> review -> fix/check -> integration path has independent evidence.
export function createReviewRunner(options) {
  if (!options.store?.workspace || !options.client?.session) throw new Error("Review runner requires its canonical store and native client")
  for (const key of ["nativeTimeoutMs", "hookTimeoutMs"]) if (options[key] !== undefined && (!Number.isSafeInteger(options[key]) || options[key] < 1 || options[key] > 2147483647))
    throw new Error(`Invalid review runner ${key}`)
  const previous = options.isolated === true ? undefined : runners.get(options.store.workspace)
  if (previous) {
    for (const key of Object.keys(options)) if (key !== "store" && options[key] !== previous.configuration[key])
      throw new Error(`Review driver is already initialized with different ${key}; reuse getReviewRunner(workspace) or initialize a fresh process`)
    return previous.runner
  }
  const configuration = Object.freeze({ ...options })
  const runner = openReviewRunner(configuration)
  if (options.isolated !== true) runners.set(options.store.workspace, { runner, configuration })
  return runner
}

function openReviewRunner(options) {
  const store = options.store
  // The clock every deadline of a review is judged by (options.now; the system's unless a test gives one).
  const now = options.now ?? (() => Date.now())
  const execution = createReviewExecution(store, { now })
  const admissions = createReviewAdmissions(options)
  const checks = createReviewChecks(options)
  const fixes = createTaskFixes({ store })
  const jobs = new Map()
  const tickets = new Map()
  const operations = new Map()
  const cancellations = new Map()
  const refreshTokens = new Map()
  const clearRefreshToken = (id) => {
    const token = refreshTokens.get(id)
    if (!token) return
    refreshTokens.delete(id)
    releaseRefreshToken(token)
  }
  const shutdown = { operation: undefined }
  const nativeFailures = new WeakMap()
  // deadline: a time, or a function that reads it again (a review input's due time, which its credit
  // for healthy extend replies moves later while the reviewer thinks; src/extend-credit.js). The bound
  // is looked at again when it comes, and only a due time still past then ends the action; one that
  // cannot be read then stays as it was last read.
  const bounded = async (label, deadline, action, limit = 30000, reviewID) => {
    const due = typeof deadline === "function" ? deadline : () => deadline
    const first = await due()
    if (now() >= first) throw new Error(`Review ${label} deadline exceeded before dispatch`)
    const operation = reviewID && operations.get(reviewID)
    operation?.controller.signal.throwIfAborted()
    const controller = new AbortController()
    const signal = operation ? AbortSignal.any([controller.signal, operation.controller.signal]) : controller.signal
    const timer = { id: undefined, done: false, started: now(), due: first }
    try {
      return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return action(signal) }), ...(operation ? [operation.stopped.promise] : []), new Promise((_, reject) => {
        const arm = () => {
          const at = Math.min(timer.due, timer.started + limit)
          if (now() < at) {
            timer.id = setTimeout(() => void look(), Math.max(1, Math.min(2147483647, at - now())))
            return
          }
          const error = new Error(`Review ${label} deadline exceeded; completion is unconfirmed`)
          controller.abort(error)
          reject(error)
        }
        const look = async () => {
          timer.due = await Promise.resolve().then(due).catch(() => timer.due)
          if (!timer.done) arm()
        }
        arm()
      })])
    } finally {
      timer.done = true
      clearTimeout(timer.id)
    }
  }
  const native = async (review, operation, args, deadline, cleanup = false) => {
    let response
    try {
      response = await bounded(`native ${operation}`, deadline,
        (signal) => options.client.session[operation]({ ...args, signal }), operation === "prompt" ? 2147483647 : options.nativeTimeoutMs ?? 30000, cleanup ? undefined : review.id)
    } catch (error) {
      if (error && typeof error === "object" && ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"].includes(error.code ?? error.cause?.code))
        nativeFailures.set(error, { operation, reason: "transport", errorName: "TransportError", status: null })
      throw error
    }
    if (response?.error) {
      const error = new Error(`Native review ${operation} was refused`)
      error.status = response.response?.status ?? response.error.status
      if (Number.isSafeInteger(error.status) && (error.status === 429 || error.status >= 500 && error.status <= 599))
        nativeFailures.set(error, { operation, reason: error.status === 429 ? "lane-unavailable" : "transport", errorName: "APIError", status: error.status })
      throw error
    }
    return response?.data
  }
  // A reviewer turn the model behind a nurel gateway failed (src/model-outage.js) is prompted again
  // with its own input (messageID: the native user it bound) once the model serves, so the review goes
  // on from its last step, told which calls of the lost reply ran. Its deadline and a stop still end
  // the wait, and a pause of the user's leaves the review interrupted, for its recovery once the team resumes.
  // Resolves the first reply no outage ended.
  const outlast = async (review, args, deadline, messageID, checkReplacement) => {
    const model = outageModel(review.reviewer.snapshot.model.reference, review.reviewer.snapshot.model.provider)
    const lost = []
    try {
      for (let reply = await native(review, "prompt", args, deadline); ; reply = await native(review, "prompt", { ...args, body: { ...args.body, messageID: await messageID() } }, deadline)) {
        const outage = reply?.info ? replyOutage(reply.info) : undefined
        if (!outage || (await execution.inspect(review.id)).verdict) return reply
        lost.push(...hiddenCalls([reply]))
        const wait = outageFailed(review.sessionID, model, outage, { agent: review.reviewer.agent }, options.env)
        // While it waits, an outage's own pause leaves it alone and does not park it (src/team-pause.js):
        // its next try waits for the resume in the transport. The user's pause stops it. Its quiet is
        // no stall either, as a coder's is not (src/team-watch.js): the root's watchdog sees the wait.
        const waiting = Symbol("outage")
        noteActivity(review.id, "waiting", waiting)
        await store.records("outages").write(`${review.id}.json`, { version: 1, reviewID: review.id, pid: process.pid, host: HOST, model: model.reference,
          name: model.name, since: wait.since, tries: wait.tries, next: wait.next, kind: outage.kind, code: outage.code ?? null, engine: outage.engine })
        const ended = await bounded("model outage wait", deadline, (signal) => waitForModel(review.sessionID, { signal, env: options.env,
          onWait: checkReplacement && model.provider && outage.kind === "refused" && outage.code === "unreachable" ? () => checkReplacement(reply.info, deadline) : undefined,
          stop: async () => {
            const pause = await readTeamPause(store).catch(() => undefined)
            return Boolean(pause && pause.state !== "resuming" && pause.by !== "auto")
          } }), 2147483647, review.id).finally(() => {
          noteActivity(review.id, "dropped", waiting)
          return store.records("outages").remove(`${review.id}.json`).catch(() => undefined)
        })
        if (ended === "stopped") throw new Error(`The team paused while the review waited for ${model.name}; its recovery continues it once the team resumes`)
        noteHiddenCalls(review.sessionID, lost)
      }
    } finally {
      outageCleared(review.sessionID)
    }
  }
  // A reviewer's time window (its --timeout-ms, a time the user set) is a coder's: from its input's
  // dispatch until its run ends, shortly before the window ends, a reviewer that made progress in it gets a fresh one, as a coder
  // does (src/team-budget.js reviewerWindow), recorded before the end so no reader of its due time, the
  // transport's among them, sees it lapse. One that made none keeps its due time, where its review
  // times out as before. Returns the watch's stop.
  const watchWindow = (review) => {
    const windowMs = review.reviewer.snapshot.bounds.timeoutMs
    const watch = { stopped: false, timer: undefined }
    const arm = async () => {
      const current = await execution.inspect(review.id)
      if (watch.stopped || !current.due || current.input.status === "completed") return
      watch.timer = setTimeout(() => void look(current).catch(() => undefined), Math.max(0, Math.min(2147483647, current.due - Math.min(WINDOW_LEAD_MS, Math.floor(windowMs / 10)) - now())))
    }
    const look = async (armed) => {
      const ticket = tickets.get(review.id)
      if (watch.stopped || !ticket) return
      const current = await execution.inspect(review.id)
      if (current.window.through !== armed.window.through || current.input.status === "completed") return arm()
      const messages = await native(review, "messages", { path: { id: review.sessionID }, query: { directory: review.directory } }, now() + (options.nativeTimeoutMs ?? 30000), true)
      const decision = Array.isArray(messages) ? reviewerWindow(review, messages, { since: current.window.through, seen: current.window.seen, due: current.due }) : { reason: "no-transcript" }
      if (watch.stopped || decision.reason) return
      const due = await execution.extendWindow(ticket, { from: current.window.through, through: now(), seen: decision.next.seen })
      await logTeam(store.directory, { type: "note", task: review.taskID, from: "root", detail: `${review.reviewer.agent}'s time window ended while it was making progress; NurelCode gave it a fresh one, to ${clock(due)}` }).catch(() => undefined)
      return arm()
    }
    if (windowMs < NO_TIME_LIMIT_MS) void arm().catch(() => undefined)
    return () => { watch.stopped = true; clearTimeout(watch.timer) }
  }
  // Read through the engine facade (src/engine/README.md sessionStates): only its validated status
  // read establishes idle for a session the runtime's list omits; any other read rejects, with the
  // native call's own error when it failed, so its transport classification (nativeFailures) holds.
  const idle = async (review) => (await sessionStates({ session: { status: (args) => native(review, "status", args, now() + 5000, true).then((data) => ({ data })) } },
    [review.sessionID], { directory: review.directory }).catch((error) => { throw error.cause instanceof Error ? error.cause : error }))[review.sessionID] === "idle"
  const stopNative = async (ticket, review, input, detail) => {
    const prior = await execution.inspect(review.id)
    if (operations.get(review.id)?.cancelling) return false
    if (prior.record?.nativeStop?.status === "confirmed" && await idle(review).catch(() => false)) {
      if (operations.get(review.id)?.cancelling) return false
      await execution.markStop(ticket, { status: "confirmed", detail: "Previously stopped native reviewer is still idle; no redundant abort sent" })
      return true
    }
    await execution.markStop(ticket, { status: "unconfirmed", detail: detail.slice(0, 1000) })
    if (input && input.dispatchedAt !== null && now() >= prior.due && !operations.get(review.id)?.cancelling) {
      await execution.markStop(ticket, { status: "requested", detail: "Frozen review deadline elapsed; requesting native abort" })
      await native(review, "abort", { path: { id: review.sessionID }, query: { directory: review.directory } }, now() + 5000, true).catch(() => {})
    }
    const confirmed = await idle(review).catch(() => false)
    if (operations.get(review.id)?.cancelling) return false
    await execution.markStop(ticket, { status: confirmed ? "confirmed" : "unconfirmed", detail: confirmed ? "Native review is idle; inference remains governed by its lease" : "Native review stop is unconfirmed" })
    return confirmed
  }
  const transition = async (reviewID, state, change = {}) => store.withStoreLock(async (transaction) => {
    const { task } = await readReview(store, reviewID)
    return transaction.transition(task.id, { revision: task.revision, state, phase: state === "approved" ? "reviewing" : ["rejected", "tests-failed"].includes(state) ? "ended" : state, ...change })
  })
  const registeredSession = async (ticket) => {
    const { review, record } = await execution.check(ticket)
    const intent = record.creation?.intent ?? { title: `Nurel review ${review.id}`, parentID: review.coordinator.sessionID, directory: review.directory }
    if (record.sessionID) {
      const session = await native(review, "get", { path: { id: record.sessionID }, query: { directory: review.directory } }, review.taskDeadlineAt)
      await execution.confirmSession(ticket, session)
      await store.registerReviewer({ sessionID: session.id, directory: review.directory, agent: review.reviewer.agent, parentSessionID: intent.parentID })
      return (await execution.check(ticket)).review
    }
    if (now() >= record.setupDeadlineAt) throw new Error("Review setup deadline exceeded; session creation must be reconciled")
    const listed = await native(review, "list", { query: { directory: review.directory, search: intent.title, limit: 10 } }, record.setupDeadlineAt)
    if (!Array.isArray(listed) || listed.length >= 10) throw new Error("Cannot reconcile native review creation intent")
    const matches = listed.filter((session) => session.title === intent.title && session.parentID === intent.parentID && session.directory === intent.directory)
    if (matches.length > 1) throw new Error("Ambiguous native review creation intent")
    if (!matches.length && record.creation && record.creation.status !== "failed") throw new Error("Native review creation remains unconfirmed; another create was not sent")
    let session = matches[0]
    if (!session) {
      const config = reviewerConfig(review, store.workspace, options.env)
      const permission = Object.entries(config.agent[review.reviewer.agent].permission).map(([permission, action]) => ({ permission, pattern: "*", action }))
      await execution.beginCreation(ticket)
      try {
        session = await native(review, "create", { query: { directory: review.directory }, body: { title: intent.title, parentID: intent.parentID, permission } }, record.setupDeadlineAt)
      } catch (error) {
        // A timeout or server error can follow persistence. Only known pre-write
        // refusals permit another create; all other outcomes require adoption.
        if ([400, 401, 403, 404, 405, 413, 415, 422, 429].includes(error.status)
          || ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"].includes(error.code ?? error.cause?.code))
          await execution.failCreation(ticket, error.message)
        throw error
      }
    }
    await execution.confirmSession(ticket, session)
    await store.registerReviewer({ sessionID: session.id, directory: review.directory, agent: review.reviewer.agent, parentSessionID: intent.parentID })
    return (await execution.check(ticket)).review
  }
  const settle = async (ticket) => {
    const { review, task, input, verdict } = await execution.inspect(ticket.reviewID)
    if (input?.status !== "completed" || !verdict) throw new Error("Review settlement requires its confirmed final and structured verdict")
    const environment = await readGateEnvironment(store, task, review)
    await requireGateCheckoutReady(store, review.id, environment)
    const effective = effectiveGateEnvironment(task, review, environment)
    const effectiveReview = environment ? { ...review, artifacts: effective.artifacts } : review
    await verifyReviewWorktree(store.workspace, effectiveReview)
    await execution.check(ticket)
    if (!verdict.approved) {
      if (task.state !== "reviewing") throw new Error("Rejected verdict no longer belongs to a reviewing task")
      if (reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds) return transition(review.id, "rejected", { lastError: verdict.findings })
      await fixes.prepare(review.id, "rejection")
      return store.task(task.id)
    }
    if (task.state === "reviewing") await transition(review.id, "approved", { lastError: null })
    if ((await readReview(store, review.id)).task.state === "approved") await transition(review.id, "testing")
    if ((await readReview(store, review.id)).task.state === "ready") return store.task(task.id)
    const prepared = await store.records("fix-intents").read(`${task.id}-${task.writeEpoch + 1}.json`)
    if (prepared) {
      // Recovery after a durable fix publication must not rerun its already
      // verified test command before adopting the same repair input.
      await fixes.prepare(review.id, "test")
      return store.task(task.id)
    }
    if (environment && effective.setup !== null) {
      const setup = await bounded("setup", task.deadlineAt, (signal) => {
        const promise = checks.execute(review.id, "setup", { signal })
        const op = operations.get(review.id)
        if (op) op.activeCheck = promise
        return promise
      }, 2147483647, review.id)
      await execution.check(ticket)
      if (!setup.skipped && setup.status !== "passed") {
        if (setup.status !== "failed" || setup.verifiedAfter !== true) throw new Error("Broker-run exact-candidate setup completion is unconfirmed")
        return transition(review.id, "tests-failed", { lastError: "Broker-run exact-candidate setup failed" })
      }
    }
    const result = await bounded("test", task.deadlineAt, (signal) => {
      const promise = checks.execute(review.id, "test", { signal })
      const op = operations.get(review.id)
      if (op) op.activeCheck = promise
      return promise
    }, 2147483647, review.id)
    await execution.check(ticket)
    // No test command to run: the task waits at the gate until a project test setting changes.
    if (result.status === "unconfigured") {
      const parked = await parkGate(store, task, review.id)
      return transition(review.id, "testing", { lastError: parked.detail })
    }
    // Fixes after failed gate checks are bounded on their own (gateFixes): past the bound the task ends
    // tests-failed and main decides, as for rejections past theirs.
    const fixed = result.status === "failed" ? await gateFixes(store, task) : 0
    if (result.status === "failed" && reviewRoundsUsed(task) < task.snapshot.team.reviewRounds && fixed < task.snapshot.team.reviewRounds) {
      await fixes.prepare(review.id, "test")
      return store.task(task.id)
    }
    if (result.flaky === true) await prepareFlakyTestNotice(store, await store.task(task.id))
    const settled = await transition(review.id, result.status === "passed" ? "ready" : "tests-failed", { lastError: result.status === "passed" ? null
      : `Broker-run exact-candidate checks failed${fixed >= task.snapshot.team.reviewRounds ? `, after ${fixed} fixes of failed merge-gate checks (team.reviewRounds), so no other fix was started` : ""}` })
    if (result.status === "passed") await notifyFlakyTest(store, settled).catch(() => undefined)
    return settled
  }
  const run = async (reviewID) => {
    const acquired = await execution.acquireForRun(reviewID)
    if (!acquired.acquired) return acquired
    const ticket = acquired.ticket
    if (shutdown.operation) {
      await execution.release(ticket, { interrupted: true })
      return { started: false, reason: "NurelCode is stopping; resume the review after restarting" }
    }
    tickets.set(reviewID, ticket)
    const operation = { controller: new AbortController(), stopped: Promise.withResolvers(), cancelling: false }
    void operation.stopped.promise.catch(() => {})
    operations.set(reviewID, operation)
    let interrupted = true
    let retain = false
    let infrastructure
    // Its time window is watched once its input is dispatched (watchWindow).
    const watching = { stop: undefined }
    // Adopt cleanup responsibility with the claim, before even check() can
    // observe a deadline crossed since acquire's metadata transaction.
    let nativePending = acquired.nativePending
    try {
      // Its reviewer was never prompted, so the attempt ends here as infrastructure and its
      // round is refunded below; the root then starts a fresh review of the same candidate.
      if (acquired.retire) await execution.infrastructure(ticket, { reason: "interrupted", source: "before-dispatch", userID: null, assistantID: null, errorName: null, status: null })
      const initial = acquired.stopOnly || acquired.infrastructure || acquired.retire ? await execution.inspect(reviewID) : await execution.check(ticket)
      if (initial.review.sessionID) await requireSessionHere(store, initial.review.sessionID, initial.review.directory, {
        client: options.client, taskID: initial.task.id, reviewID, reviewer: initial.review.reviewer.agent,
      })
      // A dispatched input can still be running after its previous owner died.
      // Adopt stop responsibility before any setup, status or recovery read.
      nativePending = !!initial.input && initial.input.dispatchedAt !== null && initial.input.status !== "completed"
      if (initial.infrastructure && initial.task.reviewID === reviewID) {
        if (initial.review.sessionID !== null && !await stopNative(ticket, initial.review, initial.input, "Reconciling an infrastructure-ended reviewer")) {
          retain = true
          return { error: "Infrastructure-ended native reviewer stop remains unconfirmed" }
        }
        if (initial.review.sessionID === null) await execution.markStop(ticket, { status: "confirmed", detail: "Recovered infrastructure failure before native dispatch" })
        const task = await execution.refund(ticket, initial.infrastructure.evidence)
        nativePending = false
        interrupted = false
        return { recovered: true, refunded: true, state: task.state }
      }
      if (initial.failure && initial.task.reviewID === reviewID) {
        if (!await idle(initial.review)) throw new Error("Failed review's original native engine is not idle")
        await execution.markStop(ticket, { status: "confirmed", detail: "Recovered immutable failed-review outcome; original native engine reports idle" })
        const task = await execution.fail(ticket, { userID: initial.input.messageID, assistantID: initial.failure.assistantID }, initial.failure.reason)
        nativePending = false
        interrupted = false
        return { recovered: true, state: task.state, blocked: true }
      }
      if (acquired.stopOnly) throw new Error("Review execution deadline exceeded; reconciling the original native reviewer")
      if (initial.input?.status === "completed") {
        // A stored final does not reconcile a carried, unconfirmed native stop.
        // Keep this claim until the original engine is observed idle.
        if (initial.record.nativeStop) {
          retain = true
          await execution.markStop(ticket, { status: "unconfirmed", detail: "Reconciling the completed review input's carried native stop before settlement" })
          if (!await idle(initial.review)) throw new Error("Native reviewer is still busy; completed-input stop remains unconfirmed")
          await execution.markStop(ticket, { status: "confirmed", detail: "Completed review input's original native engine reports idle" })
          retain = false
        }
        const task = await settle(ticket)
        interrupted = false
        return { state: task.state }
      }
      if (!["waiting-review", "reviewing"].includes(initial.task.state)) throw new Error("Unfinished review cannot resume after approval")
      // A checkout that cannot be made or trusted is no fault of the candidate, and a failed creation
      // stays on record, which refuses this review's checkout for good. An attempt whose reviewer was
      // never prompted ends as infrastructure: its round is refunded below, and the root's fresh review
      // gets a checkout of its own. One already prompted keeps its stop as before.
      const effectivePreReview = await gateCheckoutSubject(store, initial.task, initial.review)
      await createReviewWorktree(store.workspace, effectivePreReview).catch(async (error) => {
        if (initial.input && initial.input.dispatchedAt !== null) throw error
        const evidence = { reason: "checkout", source: "before-dispatch", userID: initial.input?.messageID ?? null, assistantID: null, errorName: null, status: null }
        await execution.infrastructure(ticket, evidence).catch((refusal) => {
          if (initial.record.creation?.status !== "unconfirmed") throw refusal
          error.message += `; ${refusal.message}`
          throw error
        })
        infrastructure = evidence
        throw error
      })
      // A bound native input already passed setup. Resuming its final must not
      // re-enter the initial setup allowance after a long reviewer turn.
      if (initial.input?.status === "bound") await verifyReviewWorktree(store.workspace, effectivePreReview)
      if (initial.input?.status !== "bound") {
        const setup = await bounded("setup", initial.record.setupDeadlineAt, (signal) => {
          const promise = checks.execute(reviewID, "setup", { signal })
          operation.activeCheck = promise
          return promise
        }, 2147483647, reviewID)
        if (!setup.skipped && setup.status !== "passed") throw new Error("Broker-run review setup failed")
      }
      if (options.bootstrap) await bounded("bootstrap", initial.task.deadlineAt, (signal) => options.bootstrap(initial.review, { signal }), options.hookTimeoutMs ?? 15000, reviewID)
      if (initial.task.state === "waiting-review") await transition(reviewID, "reviewing")
      // A resumed review is running again: its card stops showing the earlier interruption.
      else if (initial.task.phase === "interrupted") await transition(reviewID, "reviewing", { lastError: null })
      const review = await registeredSession(ticket)
      if (!await idle(review)) throw new Error("Native reviewer is still busy; no duplicate prompt was sent")
      if (initial.record.nativeStop && initial.record.nativeStop.status !== "confirmed")
        await execution.markStop(ticket, { status: "confirmed", detail: "Recovered original native engine reports idle; inference lease remains independent" })
      nativePending = false
      const planned = await execution.admit(ticket, {
        text: reviewerAssignment(initial.task, review), system: reviewerSystem(review), planNotes: true,
      })
      const actor = await store.actor({ sessionID: review.sessionID, directory: review.directory })
      const notes = []
      if (planned.stage !== "frozen") for (const callback of admissionHooks(store.workspace)) {
        const note = await bounded("admission hook", initial.record.setupDeadlineAt, (signal) => callback(actor, { id: planned.id, kind: "review" }, { signal }), options.hookTimeoutMs ?? 15000, reviewID)
        if (note !== undefined && (typeof note !== "string" || note.length > REVIEW_NOTE_LIMIT))
          throw new Error(`Invalid bounded review admission note (${typeof note === "string" ? `${note.length} characters, over ${REVIEW_NOTE_LIMIT}` : "not text"})`)
        if (note) notes.push(note)
      }
      const frozen = await execution.freeze(ticket, notes)
      // When the input is due, read again each time: its frozen deadline plus the credit its healthy extend replies earned.
      const due = async () => (await execution.inspect(reviewID)).due
      const validateFailure = async (assistant, deadline, recovering = false) => {
        // A verdict the reviewer recorded stands whatever ended its closing reply (an abort: the user
        // quitting, the pause parking the review; a 429 or 5xx): its input completes with it and settles.
        const recorded = await execution.inspect(reviewID)
        if (recorded.verdict && transcript.failure(assistant)) return finish({ userID: recorded.input.messageID, assistantID: assistant.id })
        const outage = assistant && replyOutage(assistant)
        const reassign = outage?.kind === "refused" && outage.code === "unreachable" && review.reviewer.snapshot.model.provider.kind === "nurel"
        if (reassign) {
          const registry = await readRegistry().catch(() => undefined)
          if (recorded.reminder || !registry || !replacementReviewer(registry, review, { env: options.env })
            || !await freshReviewAvailable(store, recorded.task)) return
        }
        const evidence = await bounded("failure validation", deadline,
          (signal) => reviewInfrastructureEvidence({ reviewRunner: execution, client: options.client, nativeTimeoutMs: options.nativeTimeoutMs, signal, reassign }, actor, assistant), options.nativeTimeoutMs ?? 30000, reviewID)
        if (!evidence) return
        // Only our own clean shutdown can authorize continuing this exact aborted turn.
        // A provider abort or a dead driver still retires the review.
        const stop = initial.record.nativeStop
        if (recovering && stop?.status === "confirmed" && stop.resumeAssistant === evidence.assistantID
          && evidence.reason === "aborted" && evidence.userID === recorded.input.messageID && !recorded.reminder) return
        infrastructure = evidence
        await execution.infrastructure(ticket, infrastructure)
        throw new Error(`Native review ended because of infrastructure (${infrastructure.reason})`)
      }
      // A recorded verdict settles once the native turn completed, even when its closing text was
      // cut off; without one, the reviewer gets its one verdict nudge whatever ended the turn.
      const finish = async (evidence) => {
        const current = await execution.inspect(reviewID)
        if (current.verdict) {
          await execution.complete(ticket, evidence)
          nativePending = false
          const task = await settle(ticket)
          interrupted = false
          return { state: task.state }
        }
        if (!await idle(review)) throw new Error("Reviewer final has no verdict and native idle is unconfirmed")
        await execution.markStop(ticket, { status: "confirmed", detail: "Verified reviewer final without a structured verdict; native engine reports idle" })
        nativePending = false
        if (current.reminder?.status === "bound") {
          const task = await execution.fail(ticket, evidence)
          interrupted = false
          return { state: task.state, blocked: true }
        }
        const reminder = await execution.prepareVerdictReminder(ticket, evidence)
        if (reminder.status !== "prepared") throw new Error("Verdict reminder delivery is unconfirmed; no second reminder was sent")
        if (!await hasVerdictReminderBudget(store, review, current.input)) {
          if (!await idle(review)) throw new Error("Exhausted reviewer native idle is unconfirmed")
          await execution.markStop(ticket, { status: "confirmed", detail: "Original request budget cannot fit a verdict call and closing generation; native engine reports idle" })
          const task = await execution.fail(ticket, evidence, "missing-verdict-request-budget-exhausted")
          interrupted = false
          return { state: task.state, blocked: true }
        }
        await verifyReviewWorktree(store.workspace, effectivePreReview)
        const dispatched = await execution.dispatchVerdictReminder(ticket)
        nativePending = true
        const response = await outlast(review, { path: { id: review.sessionID }, query: { directory: review.directory }, body: {
          agent: dispatched.payload.agent, model: dispatched.payload.model, parts: dispatched.payload.parts,
        } }, due, async () => (await execution.inspect(reviewID)).reminder?.messageID ?? undefined)
        const ended = await validateFailure(response?.info, due)
        if (ended) return ended
        const final = await bounded("reminder final validation", due, (signal) => reviewFinalEvidence({ reviewRunner: execution, client: options.client, nativeTimeoutMs: options.nativeTimeoutMs, signal }, actor, response?.info), options.nativeTimeoutMs ?? 30000, reviewID)
        return await finish(final)
      }
      if (frozen.messageID) {
        watching.stop ??= watchWindow(review)
        const input = frozen
        const messages = await native(review, "messages", { path: { id: review.sessionID }, query: { directory: review.directory, limit: 1 } }, due)
        if (!Array.isArray(messages)) throw new Error("Cannot verify native review transcript")
        const latest = messages.at(-1)?.info
        const ended = await validateFailure(latest, due, true)
        if (ended) return { ...ended, recovered: true }
        // A completed turn the runtime's loop ended on (a normal stop, or one cut off at a length
        // limit) is the reviewer's final: sending the same input again returns that same turn, so
        // it settles or gets its verdict nudge. A tool step or an errored turn continues on dispatch.
        if (transcript.isComplete(latest) && !latest.error && latest.summary !== true && !transcript.isToolStep(latest)) {
          const evidence = await bounded("final validation", due, (signal) => reviewFinalEvidence({ reviewRunner: execution, client: options.client, nativeTimeoutMs: options.nativeTimeoutMs, signal }, actor, latest), options.nativeTimeoutMs ?? 30000, reviewID)
          return { ...await finish(evidence), recovered: true }
        }
      }
      if ((await execution.inspect(reviewID)).reminder) throw new Error("Verdict reminder delivery has no verified final; no duplicate prompt was sent")
      await verifyReviewWorktree(store.workspace, effectivePreReview)
      await execution.check(ticket)
      const input = await execution.dispatch(ticket)
      watching.stop ??= watchWindow(review)
      nativePending = true
      const response = await outlast(review, { path: { id: review.sessionID }, query: { directory: review.directory }, body: {
        agent: input.payload.agent, model: input.payload.model, parts: input.payload.parts,
        ...(input.messageID ? { messageID: input.messageID } : {}),
      } }, due, async () => (await execution.inspect(reviewID)).input?.messageID ?? input.messageID ?? undefined, validateFailure)
      const ended = await validateFailure(response?.info, due)
      if (ended) return ended
      const evidence = await bounded("final validation", due, (signal) => reviewFinalEvidence({ reviewRunner: execution, client: options.client, nativeTimeoutMs: options.nativeTimeoutMs, signal }, actor, response?.info), options.nativeTimeoutMs ?? 30000, reviewID)
      return await finish(evidence)
    } catch (error) {
      if (error.code === "NUREL_REFRESH_PREPARING") {
        interrupted = false
        return { started: false, reason: error.message }
      }
      // A rejected/timed-out prompt does not prove that the native loop stopped.
      // Retain this owner's claim unless the exact session reports idle. Remote
      // inference is independently quarantined by its generation lease.
      const failed = await execution.inspect(reviewID)
      if (operation.cancelling) retain = true
      // A clean stop before a move left a real aborted reviewer final. Refund that original
      // input only after validating its frozen lineage and observing idle, so the named fresh
      // review action is usable without ever prompting the stale-directory session.
      if (error.code === "NUREL_SESSION_MOVED" && failed.input?.status === "bound" && failed.record.nativeStop?.status === "confirmed"
        && !failed.verdict && !failed.failure && !operation.cancelling) {
        const actor = await store.actor({ sessionID: failed.review.sessionID, directory: failed.review.directory })
        const messages = await native(failed.review, "messages", { path: { id: failed.review.sessionID }, query: { directory: failed.review.directory, limit: 1 } }, now() + 5000, true)
        const evidence = await reviewInfrastructureEvidence({ reviewRunner: execution, client: options.client }, actor, messages?.at(-1)?.info)
        if (evidence && await idle(failed.review)) {
          infrastructure = evidence
          await execution.infrastructure(ticket, evidence)
        }
      }
      const transport = nativeFailures.get(error)
      if (!infrastructure && transport && !operation.cancelling && !failed.verdict && !failed.failure && failed.input?.status !== "completed"
        && failed.record.creation?.status !== "unconfirmed" && ["waiting-review", "reviewing"].includes(failed.task.state)) {
        // A lost HTTP response can follow a persisted semantic final. Recover
        // that transcript instead of refunding an ordinary completed review.
        const messages = failed.review.sessionID === null ? [] : await native(failed.review, "messages", {
          path: { id: failed.review.sessionID }, query: { directory: failed.review.directory, limit: 1 },
        }, now() + 5000, true).catch(() => undefined)
        const users = new Set([failed.input?.messageID, failed.reminder?.status === "bound" ? failed.reminder.messageID : null].filter(Boolean))
        if (Array.isArray(messages) && messages.length <= 1 && messages.every((message) => Array.isArray(message.parts)
          && message.info?.sessionID === failed.review.sessionID && /^[\w-]{1,200}$/.test(message.info.id ?? "")
          && (message.info.role === "user" && users.has(message.info.id)
            || message.info.role === "assistant" && message.info.time?.completed === undefined && users.has(message.info.parentID)
              && message.info.agent === failed.review.reviewer.agent && message.info.summary !== true
              && `${message.info.providerID}/${message.info.modelID}` === failed.review.reviewer.snapshot.model.reference))) {
          infrastructure = { reason: transport.reason, source: failed.input && failed.input.dispatchedAt !== null ? "prompt" : "before-dispatch",
            userID: failed.input?.messageID ?? null, assistantID: null, errorName: transport.errorName, status: transport.status }
          await execution.infrastructure(ticket, infrastructure)
        }
      }
      const expiredInput = failed.input && failed.input.status !== "completed" && failed.input.dispatchedAt !== null && now() >= failed.due
      if ((nativePending || expiredInput || infrastructure && failed.review.sessionID !== null) && !operation.cancelling)
        retain = !await stopNative(ticket, failed.review, failed.input, error.message)
      if (infrastructure && failed.review.sessionID === null && !operation.cancelling)
        await execution.markStop(ticket, { status: "confirmed", detail: "Verified infrastructure refusal before native session dispatch" })
      if (!operation.cancelling && failed.task.state === "cancelled" && failed.record.creation?.status === "unconfirmed" && !failed.record.sessionID) {
        await execution.markStop(ticket, { status: "unconfirmed", detail: "Cancelled during native session creation; reconcile the original creation intent before releasing ownership" })
        retain = true
      }
      if (!retain && infrastructure && !failed.verdict && !operation.cancelling) {
        try {
          const task = await execution.refund(ticket, infrastructure)
          interrupted = false
          return { error: error.message, refunded: true, state: task.state }
        } catch (failure) {
          retain = true
          error.message += `; infrastructure refund settlement failed: ${failure.message}`
        }
      }
      const inputExpired = !retain && !failed.failure && failed.task.state !== "cancelled" && failed.input && failed.input.dispatchedAt !== null
        && failed.input.status !== "completed" && now() >= failed.due
      if (inputExpired) {
        try { await execution.expire(ticket) } catch (failure) {
          error.message += `; timed-out round settlement failed: ${failure.message}`
          retain = true
        }
      }
      await store.withStoreLock(async (transaction) => {
        const { task } = await readReview(store, reviewID, { active: false, deadline: false })
        if (ENDED.has(task.state)) return
        if (task.reviewID !== reviewID || task.counters.reviewRounds !== failed.review.round) return
        const expired = now() >= task.deadlineAt
        await transaction.transition(task.id, { revision: task.revision, state: expired ? "timed-out" : task.state,
          phase: expired ? "ended" : "interrupted", lastError: error.message.slice(0, 2000) })
      }).catch(() => {})
      return { error: error.message }
    } finally {
      watching.stop?.()
      if (operation.activeCheck) await Promise.race([operation.activeCheck.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 4500).unref())])
      clearRefreshToken(reviewID)
      if (!retain && !operation.cancelling) {
        // A release that fails (a store lock timeout on a loaded machine) leaves the record active
        // without a claim; the root's recovery takes it over instead of waiting for a restart.
        await execution.release(ticket, { interrupted }).catch(() => undefined)
        tickets.delete(reviewID)
        operations.delete(reviewID)
      }
      const settled = !interrupted ? await execution.inspect(reviewID) : undefined
      if (settled?.task.state === "fixing") {
        const taskID = settled.task.id
        const intent = await fixes.inspect(taskID).catch(() => undefined)
        await drainFix(taskID).catch(async (error) => {
          if (intent) await fixes.failure(intent, { kind: "review", ...ticket }, error.message).catch(() => {})
        })
      }
    }
  }
  const start = (reviewID) => {
    if (jobs.has(reviewID)) return
    const job = run(reviewID).catch((error) => ({ error: error.message }))
    jobs.set(reviewID, job)
    void job.finally(() => { if (jobs.get(reviewID) === job) jobs.delete(reviewID) })
  }
  const request = async (identity, input) => {
    if (shutdown.operation) throw new Error("NurelCode is stopping; start the review after restarting")
    await refuseWhilePaused(store, "no new review starts")
    const review = await admissions.request(identity, input)
    const prior = await execution.inspect(review.id)
    const existingEnv = await readGateEnvironment(store, prior.task, review).catch(() => undefined)
    const blocked = await requireGateCheckoutReady(store, review.id, existingEnv).then(() => null, (error) => error)
    if (!prior.record && !blocked) start(review.id)
    return { reviewID: review.id, taskID: review.taskID, state: prior.task.state, execution: prior.record?.status ?? (blocked ? "refreshing" : "starting"), ...(review.adopted || review.placed ? { reviewer: review.reviewer.agent } : {}), ...(review.adopted ? { adopted: true } : {}), ...(review.placed ? { placed: review.placed } : {}) }
  }
  const resume = async (identity, reviewID) => {
    if (shutdown.operation) return { started: false, reason: "NurelCode is stopping; resume the review after restarting" }
    const pause = await readTeamPause(store)
    if (pause && pause.state !== "resuming") return { started: false, reason: pausedRefusal(pause, "the review resumes") }
    const actor = await store.actor(identity)
    const { review } = await readReview(store, reviewID, { active: false, deadline: false })
    if (actor.role !== "coordinator" || actor.sessionID !== review.coordinator.sessionID) throw new Error("Only the owning coordinator may resume this review")
    if ((await store.task(review.taskID)).state === "cancelled") return { started: false, reason: "Task was cancelled; only cancellation cleanup may reconcile its original reviewer" }
    if (jobs.has(reviewID)) return { started: false, reason: "busy" }
    const reviewTask = await store.task(review.taskID)
    const reviewEnv = await readGateEnvironment(store, reviewTask, review).catch(() => undefined)
    const preparing = await requireGateCheckoutReady(store, reviewID, reviewEnv).then(() => null, (error) => error)
    if (preparing) return { started: false, reason: preparing.message }
    const stopped = await execution.inspect(reviewID)
    if (stopped.refund && stopped.task.reviewID !== reviewID)
      return { started: false, reason: "Infrastructure-ended review was refunded; request a fresh review of the candidate" }
    const outcome = await readReviewTimeout(store, reviewID)
    if ((outcome && stopped.task.reviewID !== reviewID || ENDED.has(stopped.task.state))
      && stopped.input && stopped.input.status !== "completed" && stopped.input.dispatchedAt !== null && now() >= stopped.due
      && stopped.record?.status !== "active" && stopped.record?.nativeStop?.status === "confirmed" && await idle(review).catch(() => false))
      return { started: false, reason: "Review input expired and was stopped; this review cannot resume or reset its allowance" }
    const ticket = tickets.get(reviewID)
    if (ticket) {
      if (!await idle(review)) {
        const { input, due } = await execution.inspect(reviewID)
        if (!input || input.dispatchedAt === null || now() < due
          || !await stopNative(ticket, review, input, "Explicit resume reconciles an expired native reviewer"))
          return { started: false, reason: "Native reviewer is still busy" }
      }
      await execution.markStop(ticket, { status: "confirmed", detail: "Explicit resume observed the native reviewer idle" })
      await execution.release(ticket, { interrupted: true })
      tickets.delete(reviewID)
    }
    start(reviewID)
    return { started: true, reviewID }
  }
  const wait = async (reviewID) => jobs.get(reviewID) ?? { idle: true }
  const cancel = async (identity, reviewID) => {
    const actor = await store.actor(identity)
    if (/^approval-[a-f0-9]{32}$/.test(reviewID ?? "")) {
      const record = await store.records("approval-carries").read(`${reviewID}.json`)
      if (record?.kind !== "direct") throw new Error("Only a direct merge-gate approval can be cancelled here")
      const task = await store.task(record.taskID)
      if (actor.role !== "coordinator" || actor.sessionID !== task.coordinator.sessionID) throw new Error("Only the owning coordinator may cancel this merge gate")
      if (task.state !== "cancelled") throw new Error("Direct merge-gate cleanup requires an already-cancelled task")
      if (cancellations.has(reviewID)) return cancellations.get(reviewID)
      const job = (async () => {
        const records = store.records("review-cancellations")
        const publish = async (status, detail) => {
          const result = { version: 1, reviewID, taskID: task.id, identityHash: record.digest, nativeSessionID: null, status, detail, at: now() }
          await store.withStoreLock(() => records.write(`${reviewID}.json`, result))
          return result
        }
        const activeClaim = async () => (await store.records("test-gates").read("active.json").catch(() => undefined))?.claims?.find((claim) => claim.reviewID === reviewID && claim.taskID === task.id)
        const prior = await records.read(`${reviewID}.json`)
        const operation = operations.get(reviewID)
        const running = jobs.has(reviewID)
        if (!operation && !running) {
          if (await activeClaim()) return publish("unconfirmed", "Another process still holds the direct merge gate; stop cannot be confirmed here")
          if (prior?.status === "confirmed") return publish("confirmed", "Direct merge-gate stop was already confirmed; no command is running")
          return publish("not-started", "No direct merge-gate run was active; cancelled task blocks future execution")
        }
        if (operation) operation.cancelling = true
        const error = new Error("Direct merge gate cancelled by coordinator; private work retained")
        operation?.controller.abort(error)
        operation?.stopped.reject(error)
        if (jobs.has(reviewID)) await bounded("cancellation cleanup", now() + 5000, () => jobs.get(reviewID), 5000).catch(() => {})
        const settled = !jobs.has(reviewID) && !operations.has(reviewID) && !await activeClaim()
        return publish(settled ? "confirmed" : "unconfirmed", settled
          ? "Direct merge-gate command stopped and its gate slot was released"
          : "Direct merge-gate stop is unconfirmed; retry cancellation cleanup on the original driver")
      })()
      cancellations.set(reviewID, job)
      try { return await job } finally { if (cancellations.get(reviewID) === job) cancellations.delete(reviewID) }
    }
    const initial = await execution.inspect(reviewID)
    if (actor.role !== "coordinator" || actor.sessionID !== initial.review.coordinator.sessionID) throw new Error("Only the owning coordinator may cancel this review")
    if (initial.task.state !== "cancelled") throw new Error("Review cleanup requires an already-cancelled task")
    if (cancellations.has(reviewID)) return cancellations.get(reviewID)
    const job = (async () => {
      const records = store.records("review-cancellations")
      const publish = async (status, detail, nativeSessionID = initial.review.sessionID) => {
        const result = { version: 1, reviewID, taskID: initial.task.id, identityHash: initial.review.identityHash, nativeSessionID, status, detail, at: now() }
        await store.withStoreLock(() => records.write(`${reviewID}.json`, result))
        return result
      }
      if (!initial.record) return publish("not-started", "No native review execution was created; task cancellation blocks admission")
      const prior = await records.read(`${reviewID}.json`)
      if (prior && (prior.version !== 1 || prior.reviewID !== reviewID || prior.taskID !== initial.task.id || prior.identityHash !== initial.review.identityHash
        || !["confirmed", "unconfirmed", "not-started"].includes(prior.status))) throw new Error("Damaged review cancellation evidence")
      if (prior?.status === "confirmed" && initial.record.status !== "active" && initial.record.nativeStop?.status === "confirmed")
        return publish("confirmed", "Original native reviewer stop was already confirmed; no new input or abort sent")
      let ticket = tickets.get(reviewID)
      if (!ticket) {
        const acquired = await execution.acquireCancel(reviewID)
        if (!acquired.acquired) return publish("unconfirmed", "Another live process owns the original reviewer; its native stop is unproven")
        ticket = acquired.ticket
        tickets.set(reviewID, ticket)
      }
      const operation = operations.get(reviewID)
      if (operation) operation.cancelling = true
      const error = new Error("Review cancelled by coordinator; original input and private work retained")
      await execution.markStop(ticket, { status: "requested", detail: error.message })
      operation?.controller.abort(error)
      operation?.stopped.reject(error)
      if (jobs.has(reviewID)) await bounded("cancellation cleanup", now() + 5000, () => jobs.get(reviewID), 5000).catch(() => {})
      const current = await execution.inspect(reviewID)
      let review = current.review
      if (!review.sessionID && current.record.creation && current.record.creation.status !== "failed") {
        try {
          const intent = current.record.creation.intent
          const listed = current.record.sessionID ? [await native(review, "get", { path: { id: current.record.sessionID }, query: { directory: review.directory } }, now() + 5000, true)]
            : await native(review, "list", { query: { directory: review.directory, search: intent.title, limit: 10 } }, now() + 5000, true)
          if (!Array.isArray(listed) || listed.length >= 10) throw new Error("Cannot reconcile cancelled native creation")
          const matches = listed.filter((session) => session?.title === intent.title && session.parentID === intent.parentID && session.directory === intent.directory)
          if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous cancelled native creation intent" : "Native creation may complete late; original intent retained")
          const session = await native(review, "get", { path: { id: matches[0].id }, query: { directory: review.directory } }, now() + 5000, true)
          await execution.confirmCancelledSession(ticket, session)
          review = (await execution.inspect(reviewID)).review
        } catch (failure) {
          await execution.markStop(ticket, { status: "unconfirmed", detail: failure.message.slice(0, 1000) })
          return publish("unconfirmed", failure.message.slice(0, 1000))
        }
      }
      if (review.sessionID) {
        const knownIdle = (!current.input || initial.record.nativeStop?.status === "confirmed") && await idle(review).catch(() => false)
        if (!knownIdle) await native(review, "abort", { path: { id: review.sessionID }, query: { directory: review.directory } }, now() + 5000, true).catch(() => {})
        const confirmed = await idle(review).catch(() => false)
        await execution.markStop(ticket, { status: confirmed ? "confirmed" : "unconfirmed", detail: confirmed
          ? "Cancelled original native reviewer reports idle; inference lease completion remains independent" : "Cancelled original native reviewer stop is unconfirmed; ownership retained" })
        const stopped = await execution.inspect(reviewID)
        if (confirmed && stopped.record.status === "active" && stopped.record.token === ticket.token && !jobs.has(reviewID)) {
          await execution.release(ticket, { interrupted: true })
          tickets.delete(reviewID)
          operations.delete(reviewID)
        }
        return publish(confirmed ? "confirmed" : "unconfirmed", confirmed ? "Original native reviewer stopped; no allowance reset or model replay" : "Native stop is unconfirmed; retry cancellation cleanup on the original driver", review.sessionID)
      }
      await execution.markStop(ticket, { status: "confirmed", detail: "No native session or creation intent was admitted; cancelled task blocks future dispatch" })
      if (jobs.has(reviewID)) await bounded("cancellation cleanup", now() + 5000, () => jobs.get(reviewID), 5000).catch(() => {})
      const stopped = await execution.inspect(reviewID)
      if (stopped.record.status === "active" && stopped.record.token === ticket.token && !jobs.has(reviewID)) {
        await execution.release(ticket, { interrupted: true })
        tickets.delete(reviewID)
        operations.delete(reviewID)
      }
      return publish("not-started", "No native reviewer prompt was admitted; cancellation blocks future dispatch")
    })()
    cancellations.set(reviewID, job)
    try { return await job } finally { if (cancellations.get(reviewID) === job) cancellations.delete(reviewID) }
  }
  const noEnabledReviewer = async () => {
    const registry = options.readRegistry ? await options.readRegistry() : await loadRegistry(options.registry, store.workspace)
    const reviewers = Object.entries(registry.specialists ?? {}).filter(([, specialist]) => specialist.enabled && agentRole(specialist) === "reviewer").map(([id]) => id)
    if (reviewers.length) throw new Error(`At least one reviewer is enabled (${reviewers.join(", ")}); request a review instead of skipping it`)
  }
  const directTransition = (approvalID, taskID, state, change = {}) => store.withStoreLock(async (tx) => {
    const current = await store.task(taskID)
    if (current.approvalID !== approvalID || current.reviewID !== null) throw new Error("Direct merge-gate approval changed during execution")
    return tx.transition(taskID, { revision: current.revision, state, phase: state === "tests-failed" ? "ended" : state, ...change })
  })
  const runDirect = async (approvalID) => {
    if (shutdown.operation) return { started: false, reason: "NurelCode is stopping; resume the merge gate after restarting" }
    const operation = { controller: new AbortController(), stopped: Promise.withResolvers(), cancelling: false }
    void operation.stopped.promise.catch(() => {})
    operations.set(approvalID, operation)
    let interrupted = true
    let taskID
    let activeCheck
    const runCheck = (kind, deadline) => bounded(kind, deadline, (signal) => {
      activeCheck = checks.execute(approvalID, kind, { signal })
      return activeCheck
    }, 2147483647, approvalID)
    try {
      const record = await store.records("approval-carries").read(`${approvalID}.json`)
      if (record?.kind !== "direct") throw new Error("Direct merge-gate run requires a direct approval record")
      taskID = record.taskID
      let task = await store.task(taskID)
      const approved = await readTaskApproval(store, task, { tests: false, states: ["approved", "testing", "ready", "tests-failed"] })
      if (approved.approval?.kind !== "direct" || approved.subject.id !== approvalID) throw new Error("Direct approval is no longer active on this task")
      if (task.state === "ready") {
        await readTaskApproval(store, task)
        await notifyFlakyTest(store, task).catch(() => undefined)
        interrupted = false
        return { state: task.state }
      }
      if (task.state === "tests-failed") {
        if (reviewRoundsUsed(task) < task.snapshot.team.reviewRounds && await gateFixes(store, task) < task.snapshot.team.reviewRounds)
          await fixes.prepare(approvalID, "test")
        interrupted = false
        return { state: (await store.task(taskID)).state }
      }
      const environment = await readGateEnvironment(store, task, approved.subject)
      await requireGateCheckoutReady(store, approvalID, environment)
      const effective = effectiveGateEnvironment(task, approved.subject, environment)
      const effectiveSubject = environment ? { ...approved.subject, artifacts: effective.artifacts } : approved.subject
      await createReviewWorktree(store.workspace, effectiveSubject)
      if (effective.setup !== null) {
        const setup = await runCheck("setup", task.deadlineAt)
        if (!setup.skipped && setup.status !== "passed") {
          if (setup.status !== "failed" || setup.verifiedAfter !== true) throw new Error("Direct merge-gate checkout setup completion is unconfirmed")
          const fixed = await gateFixes(store, task)
          if (reviewRoundsUsed(task) < task.snapshot.team.reviewRounds && fixed < task.snapshot.team.reviewRounds) {
            await fixes.prepare(approvalID, "setup")
            interrupted = false
            return { state: (await store.task(taskID)).state }
          }
          if (task.state === "approved") await directTransition(approvalID, taskID, "testing")
          await directTransition(approvalID, taskID, "tests-failed", { lastError: "Broker-run exact-candidate setup failed" })
          interrupted = false
          return { state: "tests-failed" }
        }
      }
      if ((await store.task(taskID)).state === "approved") task = await directTransition(approvalID, taskID, "testing", { lastError: null })
      else if (task.phase === "interrupted") task = await directTransition(approvalID, taskID, "testing", { lastError: null })
      if ((await store.task(taskID)).state === "ready") {
        interrupted = false
        return { state: "ready" }
      }
      const prepared = await store.records("fix-intents").read(`${task.id}-${task.writeEpoch + 1}.json`)
      if (prepared) {
        await fixes.prepare(approvalID, "test")
        interrupted = false
        return { state: (await store.task(taskID)).state }
      }
      const result = await runCheck("test", task.deadlineAt)
      if (result.status === "unconfigured") {
        const parked = await parkGate(store, await store.task(taskID), approvalID)
        await directTransition(approvalID, taskID, "testing", { lastError: parked.detail })
        interrupted = false
        return { state: "testing", parked: true }
      }
      const current = await store.task(taskID)
      const fixed = result.status === "failed" ? await gateFixes(store, current) : 0
      if (result.status === "failed" && reviewRoundsUsed(current) < current.snapshot.team.reviewRounds && fixed < current.snapshot.team.reviewRounds) {
        await fixes.prepare(approvalID, "test")
        interrupted = false
        return { state: (await store.task(taskID)).state }
      }
      if (result.status === "failed") {
        await directTransition(approvalID, taskID, "tests-failed", { lastError: `Broker-run exact-candidate checks failed${fixed >= current.snapshot.team.reviewRounds ? `, after ${fixed} fixes of failed merge-gate checks (team.reviewRounds), so no other fix was started` : ""}` })
        interrupted = false
        return { state: "tests-failed" }
      }
      if (result.status !== "passed" || result.verifiedAfter !== true) throw new Error("Direct merge-gate test completion is unconfirmed")
      await verifyReviewWorktree(store.workspace, effectiveSubject)
      if (result.flaky === true) await prepareFlakyTestNotice(store, await store.task(taskID))
      const settled = await store.withStoreLock(async (tx) => {
        const latest = await store.task(taskID)
        const fresh = await readTaskApproval(store, latest, { tests: true, states: ["testing"] })
        if (fresh.subject.identityHash !== approved.subject.identityHash) throw new Error("Direct approval changed during testing")
        return tx.transition(taskID, { revision: latest.revision, state: "ready", phase: "ready", lastError: null })
      })
      await notifyFlakyTest(store, settled).catch(() => undefined)
      interrupted = false
      return { state: settled.state }
    } catch (error) {
      if (error.code === "NUREL_REFRESH_PREPARING") {
        interrupted = false
        return { started: false, reason: error.message }
      }
      if (taskID) await store.withStoreLock(async (tx) => {
        const current = await store.task(taskID)
        if (ENDED.has(current.state) || current.approvalID !== approvalID || current.reviewID !== null || !["approved", "testing"].includes(current.state)) return
        const expired = now() >= current.deadlineAt
        await tx.transition(taskID, { revision: current.revision, state: expired ? "timed-out" : current.state,
          phase: expired ? "ended" : "interrupted", lastError: error.message.slice(0, 2000) })
      }).catch(() => {})
      return { error: error.message }
    } finally {
      // Wait for an aborted in-flight check to kill its child process group and release its gate slot.
      if (activeCheck) await Promise.race([activeCheck.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 4500).unref())])
      clearRefreshToken(approvalID)
      operations.delete(approvalID)
      if (!interrupted && taskID) {
        const latest = await store.task(taskID).catch(() => undefined)
        if (latest?.state === "fixing") await drainFix(taskID).catch(() => undefined)
      }
    }
  }
  const startDirect = (approvalID) => {
    if (jobs.has(approvalID)) return
    const job = runDirect(approvalID).catch((error) => ({ error: error.message }))
    jobs.set(approvalID, job)
    void job.finally(() => { if (jobs.get(approvalID) === job) jobs.delete(approvalID) })
  }
  const preflightDirect = async (identity, { taskID }) => {
    await refuseWhilePaused(store, "no merge gate starts: commit your work and stop; submit once the team resumes")
    await noEnabledReviewer()
    const actor = await store.actor(identity)
    const task = await store.task(taskID)
    const allowed = actor.role === "coordinator" && task.coordinator.sessionID === actor.sessionID
      || actor.role === "coder" && actor.taskID === task.id && actor.sessionID === task.sessionID
    if (!allowed) throw new Error("Only the owning coordinator or task coder may submit to the merge gate")
    if (ENDED.has(task.state) || now() >= task.deadlineAt) throw new Error("Task cannot submit to the merge gate after ending or expiring")
    return { direct: true }
  }
  const direct = async (identity, input) => {
    if (shutdown.operation) throw new Error("NurelCode is stopping; start the merge gate after restarting")
    await refuseWhilePaused(store, "no merge gate starts")
    await noEnabledReviewer()
    const actor = await store.actor(identity)
    const task = await store.task(input.taskID)
    const allowed = actor.role === "coordinator" && task.coordinator.sessionID === actor.sessionID
      || actor.role === "coder" && actor.taskID === task.id && actor.sessionID === task.sessionID
    if (!allowed) throw new Error("Only the owning coordinator or task coder may submit to the merge gate")
    const candidate = input.candidate ?? task.candidate
    if (!candidate) throw new Error("Direct merge gate requires a submitted candidate")
    if (task.approvalID && task.reviewID === null && isDeepStrictEqual(task.candidate, candidate) && ["approved", "testing", "ready"].includes(task.state)) {
      const existing = await readTaskApproval(store, task, { tests: false, deadline: false })
      if (existing.approval?.kind !== "direct") throw new Error("Task already holds a non-direct approval")
      const existingEnv = await readGateEnvironment(store, task, existing.subject).catch(() => undefined)
      const preparing = await requireGateCheckoutReady(store, task.approvalID, existingEnv).then(() => null, (error) => error)
      if (["approved", "testing"].includes(task.state) && !jobs.has(task.approvalID) && !preparing) startDirect(task.approvalID)
      return { approvalID: task.approvalID, taskID: task.id, state: task.state, skippedReview: true, adopted: true }
    }
    if (task.state !== "waiting-review" || task.reviewID !== null || task.approvalID !== null
      || !isDeepStrictEqual(task.candidate, candidate) || now() >= task.deadlineAt
      || input.writeEpoch !== undefined && task.writeEpoch !== input.writeEpoch)
      throw new Error("Task is not waiting with this exact candidate for direct merge-gate testing")
    await verifyPinnedCandidate(store.workspace, task, candidate)
    const base = await effectiveTaskBase(store.workspace, task)
    if (candidate.tree === base.tree) throw new Error("An empty candidate cannot enter the merge gate")
    const published = await store.withStoreLock(async (tx) => {
      const current = await store.task(task.id)
      if (current.approvalID && current.reviewID === null && isDeepStrictEqual(current.candidate, candidate) && ["approved", "testing", "ready"].includes(current.state))
        return { approvalID: current.approvalID, state: current.state, created: false }
      if (current.state !== "waiting-review" || current.reviewID !== null || current.approvalID !== null
        || !isDeepStrictEqual(current.candidate, candidate) || now() >= current.deadlineAt
        || input.writeEpoch !== undefined && current.writeEpoch !== input.writeEpoch)
        throw new Error("Task changed before direct merge-gate publication")
      if (!isDeepStrictEqual(await readTaskBase(store, current), base)) throw new Error("Task base changed before direct merge-gate publication")
      const approvalID = `approval-${randomUUID().replaceAll("-", "")}`
      const payload = { version: 1, id: approvalID, kind: "direct", taskID: current.id, snapshotDigest: current.snapshotDigest,
        taskDeadlineAt: current.deadlineAt, directory: path.join(store.workspace, ".nurel/reviews", approvalID),
        candidate, base: { commit: base.commit, tree: base.tree }, baseReceiptID: base.receiptID ?? null,
        artifacts: current.snapshot.team.artifacts ?? [], reason: "no-reviewer-enabled", createdAt: now() }
      await store.records("approval-carries").publish(`${approvalID}.json`, { ...payload, digest: recordDigest(payload) })
      await tx.transition(current.id, { revision: current.revision, state: "approved", phase: "testing", reviewID: null, approvalID, lastError: null })
      return { approvalID, state: "approved", created: true }
    })
    if (published.created) await logTeam(store.directory, { type: "note", task: task.id, from: "root",
      detail: `No reviewer is enabled; sending task ${task.id} straight to the exact-candidate test gate${task.snapshot.team.merge === "auto" ? " and merge" : ""} (${published.approvalID})` })
    if (["approved", "testing"].includes(published.state)) startDirect(published.approvalID)
    return { approvalID: published.approvalID, taskID: task.id, state: published.state, skippedReview: true }
  }
  const resumeDirect = async (identity, approvalID) => {
    if (shutdown.operation) return { started: false, reason: "NurelCode is stopping; resume the merge gate after restarting" }
    const pause = await readTeamPause(store)
    if (pause && pause.state !== "resuming") return { started: false, reason: pausedRefusal(pause, "the merge gate resumes") }
    const actor = await store.actor(identity)
    const record = await store.records("approval-carries").read(`${approvalID}.json`)
    if (record?.kind !== "direct") return { started: false, reason: "Not a direct merge-gate approval" }
    const task = await store.task(record.taskID)
    if (actor.role !== "coordinator" || actor.sessionID !== task.coordinator.sessionID) throw new Error("Only the owning coordinator may resume this merge gate")
    if (ENDED.has(task.state) || task.approvalID !== approvalID || !["approved", "testing"].includes(task.state))
      return { started: false, reason: `Task is ${task.state}; nothing to resume` }
    if (jobs.has(approvalID)) return { started: false, reason: "busy" }
    const directApproved = await readTaskApproval(store, task, { tests: false, states: ["approved", "testing"] }).catch(() => undefined)
    const directEnv = directApproved ? await readGateEnvironment(store, task, directApproved.subject).catch(() => undefined) : undefined
    const preparing = await requireGateCheckoutReady(store, approvalID, directEnv).then(() => null, (error) => error)
    if (preparing) return { started: false, reason: preparing.message }
    startDirect(approvalID)
    return { started: true, approvalID }
  }
  const interrupt = () => {
    shutdown.operation ??= Promise.allSettled([...operations].map(async ([reviewID, operation]) => {
      const ticket = tickets.get(reviewID)
      if (!ticket) {
        operation.cancelling = true
        const error = new Error("NurelCode is stopping; direct merge gate interrupted")
        operation.controller.abort(error)
        operation.stopped.reject(error)
        if (jobs.has(reviewID)) await bounded("exit cleanup", now() + 1000, () => jobs.get(reviewID), 1000).catch(() => {})
        operations.delete(reviewID)
        return
      }
      operation.cancelling = true
      const error = new Error("NurelCode is stopping; review interrupted and its input retained")
      await execution.markStop(ticket, { status: "requested", detail: error.message })
      operation.controller.abort(error)
      operation.stopped.reject(error)
      const current = await execution.inspect(reviewID)
      if (current.review.sessionID) await native(current.review, "abort", { path: { id: current.review.sessionID }, query: { directory: current.review.directory } }, now() + 2000, true).catch(() => {})
      const confirmed = current.review.sessionID ? await idle(current.review).catch(() => false) : !current.record.creation
      const last = confirmed && current.input?.status === "bound" && !current.reminder && !current.verdict
        ? await native(current.review, "messages", { path: { id: current.review.sessionID }, query: { directory: current.review.directory, limit: 1 } }, now() + 2000, true).then((messages) => messages.at(-1)?.info).catch(() => undefined)
        : undefined
      const resume = last && last.time?.completed >= current.record.nativeStop?.at && last.parentID === current.input?.messageID && transcript.failure(last)?.kind === "aborted"
        && last.sessionID === current.review.sessionID && last.role === "assistant"
      await execution.markStop(ticket, { status: confirmed ? "confirmed" : "unconfirmed", ...resume ? { resumeAssistant: last.id } : {}, detail: confirmed ? "Original reviewer stopped; inference remains governed by its generation lease" : "Original reviewer stop is unconfirmed; ownership retained" })
      if (jobs.has(reviewID)) await bounded("exit cleanup", now() + 1000, () => jobs.get(reviewID), 1000).catch(() => {})
      if (confirmed && !jobs.has(reviewID)) {
        await execution.release(ticket, { interrupted: true })
        tickets.delete(reviewID)
        operations.delete(reviewID)
      }
    }))
    return shutdown.operation
  }
  // A coder's review request is refused before its candidate is frozen while the team pauses.
  const preflight = async (...args) => {
    await refuseWhilePaused(store, "no review starts: commit your work and stop; submit once the team resumes")
    return admissions.preflight(...args)
  }
  const readRegistry = () => options.readRegistry ? options.readRegistry() : loadRegistry(options.registry, store.workspace)
  const refreshEnvironment = async (identity, { taskID }) => {
    if (shutdown.operation) throw new Error("NurelCode is stopping; refresh the gate environment after restarting")
    await refuseWhilePaused(store, "the gate environment does not refresh yet")
    const actor = await store.actor(identity)
    const initial = await store.task(taskID)
    if (actor.role !== "coordinator" || actor.sessionID !== initial.coordinator.sessionID)
      throw new Error("Only the owning coordinator may refresh this task's gate environment")
    if (ENDED.has(initial.state) || now() >= initial.deadlineAt)
      throw new Error(`Task ${taskID} has ended or expired (${initial.state}); its gate environment cannot refresh`)
    const resolveSubject = async (currentTask) => {
      if (["approved", "testing", "tests-failed"].includes(currentTask.state)) {
        const approved = await readTaskApproval(store, currentTask, { tests: false, states: ["approved", "testing", "tests-failed"] })
        return { subject: approved.subject, postApproval: true }
      }
      if (["waiting-review", "reviewing"].includes(currentTask.state) && currentTask.reviewID) {
        const { review } = await readReview(store, currentTask.reviewID, { active: true, deadline: true })
        return { subject: review, postApproval: false }
      }
      throw new Error(`Task ${currentTask.id} is ${currentTask.state}; gate environment refresh applies at review setup or the merge gate`)
    }
    const ahead = await resolveSubject(initial)
    if (await unreplayableCheck(store, ahead.subject.id))
      throw new Error("Gate command outcome is unconfirmed (unknown); reconcile it before refreshing the gate environment")
    const next = await resolveCurrentEnvironment({ workspace: store.workspace, registry: await readRegistry(), task: initial, env: options.env ?? process.env })
    await checkTrackedArtifactOverlap(store.workspace, ahead.subject.candidate.tree, next.artifacts)
    const existingAhead = await readGateEnvironment(store, initial, ahead.subject)
    const provisionalAhead = await readProvisionalGateEnvironment(store, initial, ahead.subject, existingAhead)
    const latestAhead = provisionalAhead ?? existingAhead
    const currentAhead = effectiveGateEnvironment(initial, ahead.subject, latestAhead)
    const matchingAhead = Boolean(latestAhead && latestAhead.adopted.setup === next.setup && isDeepStrictEqual(latestAhead.adopted.artifacts, next.artifacts))
    // Only retire a local in-flight job when publishing a genuinely new, eligible environment
    // revision; a duplicate refresh matching the current revision adopts without aborting, and a
    // no-change or ineligible refresh refuses BEFORE touching a healthy running gate.
    if (!matchingAhead) {
      if (currentAhead.setup === next.setup && isDeepStrictEqual(currentAhead.artifacts, next.artifacts))
        throw new Error("Project setup and artifact settings match the task's current gate environment; nothing to refresh")
      await environmentFailureEligible(store, initial, ahead.subject)
      const runningOp = operations.get(ahead.subject.id)
      if (runningOp || jobs.has(ahead.subject.id)) {
        const stopError = new Error("Gate environment refreshed; retiring previous gate attempt")
        runningOp?.controller.abort(stopError)
        runningOp?.stopped.reject(stopError)
        if (jobs.has(ahead.subject.id)) await bounded("refresh retire", now() + 5000, () => jobs.get(ahead.subject.id), 5000).catch(() => {})
      }
      if ((await store.records(`review-checks/${ahead.subject.id}`).read("test.json").catch(() => undefined))?.status === "running")
        await reconcileTestGates(store).catch(() => undefined)
    }
    const published = await store.withStoreLock(async (tx) => {
      const currentTask = await store.task(taskID)
      if (ENDED.has(currentTask.state) || now() >= currentTask.deadlineAt)
        throw new Error(`Task ${taskID} ended or expired before gate environment publication`)
      const resolved = await resolveSubject(currentTask)
      if (resolved.subject.id !== ahead.subject.id || resolved.subject.identityHash !== ahead.subject.identityHash)
        throw new Error("Task approval or candidate changed during gate environment refresh")
      if (await unreplayableCheck(store, resolved.subject.id))
        throw new Error("Gate command outcome is unconfirmed (unknown); reconcile it before refreshing the gate environment")
      const envRecords = store.records("gate-environments")
      const pointer = await readGateEnvironment(store, currentTask, resolved.subject)
      const provisional = await readProvisionalGateEnvironment(store, currentTask, resolved.subject, pointer)
      if (provisional) await envRecords.write(`${resolved.subject.id}.json`, provisional)
      const existing = provisional ?? pointer
      const current = effectiveGateEnvironment(currentTask, resolved.subject, existing)
      const claim = await readGateRefreshClaim(store, resolved.subject.id)
      const checkFolder = store.records(`review-checks/${resolved.subject.id}`)
      if (existing && existing.adopted.setup === next.setup && isDeepStrictEqual(existing.adopted.artifacts, next.artifacts)) {
        const [setupCheck, testCheck, reviewRunner] = await Promise.all([
          checkFolder.read("setup.json").catch(() => undefined),
          checkFolder.read("test.json").catch(() => undefined),
          !["direct", "carry"].includes(resolved.subject.kind) ? store.records("review-runners").read(`${resolved.subject.id}.json`).catch(() => undefined) : undefined,
        ])
        const hasChecks = setupCheck?.environmentDigest === existing.digest || testCheck?.environmentDigest === existing.digest
        const activeReviewRunner = reviewRunner?.status === "active" && alive(reviewRunner.ownerPID, reviewRunner.host, reviewRunner)
        if (refreshClaimActive(claim, existing.digest) || jobs.has(resolved.subject.id) || activeReviewRunner || hasChecks)
          return { mode: "adopt", adopted: true, environment: existing, subject: resolved.subject, task: currentTask, postApproval: resolved.postApproval }
        await requireNoActiveGateClaims(store, resolved.subject)
        const nextClaim = makeGateRefreshClaim({ subjectID: resolved.subject.id, taskID: currentTask.id, environmentDigest: existing.digest, at: now() })
        await store.records("gate-refresh-claims").write(`${resolved.subject.id}.json`, nextClaim)
        markRefreshTokenActive(nextClaim.token)
        const updated = resolved.postApproval && currentTask.state === "tests-failed"
          ? await tx.transition(taskID, { revision: currentTask.revision, state: "approved", phase: "testing", lastError: null })
          : currentTask.phase === "interrupted"
            ? await tx.transition(taskID, { revision: currentTask.revision, state: currentTask.state, phase: resolved.postApproval ? "testing" : "reviewing", lastError: null })
            : currentTask
        return { mode: "recreate", adopted: false, claim: nextClaim, environment: existing, subject: resolved.subject, task: updated, postApproval: resolved.postApproval }
      }
      if (current.setup === next.setup && isDeepStrictEqual(current.artifacts, next.artifacts))
        throw new Error("Project setup and artifact settings match the task's current gate environment; nothing to refresh")
      if (refreshClaimActive(claim))
        throw new Error(`Gate environment refresh is already in progress on ${resolved.subject.id}; wait for it to finish`)
      await requireNoActiveGateClaims(store, resolved.subject)
      await environmentFailureEligible(store, currentTask, resolved.subject)
      const prevRevision = existing?.revision ?? 0
      const archiveFolder = store.records(`gate-environment-checks/${resolved.subject.id}`)
      for (const kind of ["setup", "test"]) {
        const oldCheck = await checkFolder.read(`${kind}.json`)
        if (!oldCheck) continue
        await archiveFolder.write(archiveCheckName(kind, prevRevision), oldCheck)
        await checkFolder.remove(`${kind}.json`)
      }
      const record = makeGateEnvironment({
        task: currentTask,
        subject: resolved.subject,
        previous: { setup: current.setup, artifacts: current.artifacts },
        adopted: { setup: next.setup, artifacts: next.artifacts },
        source: next.source,
        revision: prevRevision + 1,
        at: now(),
      })
      const nextClaim = makeGateRefreshClaim({ subjectID: resolved.subject.id, taskID: currentTask.id, environmentDigest: record.digest, at: now() })
      await store.records("gate-refresh-claims").write(`${resolved.subject.id}.json`, nextClaim)
      await envRecords.publish(`${resolved.subject.id}-${record.revision}.json`, record)
      await envRecords.write(`${resolved.subject.id}.json`, record)
      markRefreshTokenActive(nextClaim.token)
      const updated = resolved.postApproval && currentTask.state === "tests-failed"
        ? await tx.transition(taskID, { revision: currentTask.revision, state: "approved", phase: "testing", lastError: null })
        : currentTask.phase === "interrupted"
          ? await tx.transition(taskID, { revision: currentTask.revision, state: currentTask.state, phase: resolved.postApproval ? "testing" : "reviewing", lastError: null })
          : currentTask
      return { mode: "recreate", adopted: false, claim: nextClaim, environment: record, subject: resolved.subject, task: updated, postApproval: resolved.postApproval }
    })
    if (published.mode === "recreate") {
      const token = published.claim.token
      let launched = false
      try {
        const effectiveSubject = { ...published.subject, artifacts: published.environment.adopted.artifacts }
        await rematerializeReviewWorktree(store.workspace, effectiveSubject)
        await store.withStoreLock(async () => {
          const stored = await readGateRefreshClaim(store, published.subject.id)
          if (stored?.token !== token) throw new Error("Gate environment refresh ownership changed during checkout recreation")
          await store.records("gate-refresh-claims").write(`${published.subject.id}.json`, { ...stored, status: "launched", recreated: true, at: now() })
        })
        const change = describeEnvironmentChange(published.environment.previous, published.environment.adopted)
        await logTeam(store.directory, { type: "note", task: taskID, from: "root",
          detail: `Gate environment refreshed for task ${taskID} (${published.subject.id}, candidate ${published.subject.candidate.commit.slice(0, 12)}): ${change}; ${published.postApproval ? "re-running merge gate on the unchanged approved candidate" : "re-running pre-review setup before review"}.` })
        if (published.subject.kind === "direct") startDirect(published.subject.id)
        if (!["direct", "carry"].includes(published.subject.kind)) start(published.subject.id)
        const job = jobs.get(published.subject.id)
        if (job) {
          launched = true
          refreshTokens.set(published.subject.id, token)
          void job.finally(() => {
            if (refreshTokens.get(published.subject.id) === token) clearRefreshToken(published.subject.id)
          })
        }
      } catch (error) {
        await store.withStoreLock(async () => {
          const stored = await readGateRefreshClaim(store, published.subject.id)
          if (stored?.token !== token) return
          await store.records("gate-refresh-claims").write(`${published.subject.id}.json`, { ...stored, status: "failed", detail: error.message.slice(0, 500), at: now() })
        }).catch(() => undefined)
        throw error
      } finally {
        if (!launched) releaseRefreshToken(token)
      }
    }
    return {
      refreshed: true,
      adopted: published.adopted,
      taskID,
      subjectID: published.subject.id,
      state: published.task.state,
      environment: published.environment,
    }
  }
  return { execution, preflight, preflightDirect, request, direct, resume, resumeDirect, refreshEnvironment, wait, cancel, interrupt, readRegistry }
}
